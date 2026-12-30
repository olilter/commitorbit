//! 基于 git CLI 的行级 Diff、工作区状态与三方合并预检。
//! 全部函数均为同步重 IO，由 Tauri 命令通过 spawn_blocking 放到后台线程执行。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde::Serialize;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_FILE_PATCH_BYTES: usize = 300 * 1024;
const MAX_STORED_PATCH_BYTES: usize = 6 * 1024 * 1024;
const MAX_FILES: usize = 500;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub change_type: String,
    pub additions: i64,
    pub deletions: i64,
    pub is_binary: bool,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffResult {
    pub files: Vec<FileDiff>,
    pub total_files: usize,
    pub additions: i64,
    pub deletions: i64,
    pub truncated: bool,
    pub base_label: String,
    pub head_label: String,
    pub merge_base: Option<String>,
    pub untracked_files: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOverview {
    pub has_changes: bool,
    pub staged: usize,
    pub unstaged: usize,
    pub untracked: usize,
    pub untracked_paths: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreview {
    pub clean: bool,
    pub already_up_to_date: bool,
    pub conflict_count: usize,
    pub conflict_files: Vec<String>,
    pub source_sha: String,
    pub target_sha: String,
    pub merge_base: Option<String>,
}

struct GitOut {
    stdout: Vec<u8>,
    stderr: String,
    code: i32,
    capped: bool,
}

pub(crate) fn validate_rev(rev: &str) -> Result<(), String> {
    if rev.trim().is_empty() {
        return Err("空的提交或分支引用".to_string());
    }
    if rev.starts_with('-') || rev.contains('\0') || rev.contains('\n') || rev.contains('\r') {
        return Err(format!("非法的提交或分支引用: {rev}"));
    }
    Ok(())
}

fn base_command(repo_path: &str) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(repo_path)
        .args(["--no-pager", "-c", "core.quotepath=false", "-c", "color.ui=false"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// 运行 git 并限制 stdout/stderr 读取上限，避免超大 diff 撑爆内存或管道缓冲区死锁。
fn run_git_capped(repo_path: &str, args: &[String], max_bytes: usize) -> Result<GitOut, String> {
    let mut cmd = base_command(repo_path);
    cmd.args(args);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 git（请确认 Git 已安装并在 PATH 中）: {e}"))?;

    let mut out_pipe = child.stdout.take().ok_or("无法读取 git stdout")?;
    let mut err_pipe = child.stderr.take().ok_or("无法读取 git stderr")?;
    let err_handle = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = (&mut err_pipe).take(256 * 1024).read_to_end(&mut b);
        b
    });

    let mut buf = Vec::new();
    let read_res = (&mut out_pipe)
        .take((max_bytes as u64) + 1)
        .read_to_end(&mut buf);

    let capped = buf.len() > max_bytes;
    if capped {
        let mut end = max_bytes.min(buf.len());
        while end > 0 && buf[end - 1] != b'\n' {
            end -= 1;
        }
        if end > 0 {
            buf.truncate(end);
        } else {
            buf.truncate(max_bytes);
        }
        let _ = child.kill();
    }
    let status = child.wait().map_err(|e| format!("等待 git 结束失败: {e}"))?;
    if let Err(e) = read_res {
        return Err(format!("读取 git 输出失败: {e}"));
    }
    let err_bytes = err_handle.join().unwrap_or_default();
    let raw_code = status.code().unwrap_or(-1);
    Ok(GitOut {
        stdout: buf,
        stderr: String::from_utf8_lossy(&err_bytes).trim().to_string(),
        code: if capped { 0 } else { raw_code },
        capped,
    })
}

fn run_git_small(repo_path: &str, args: &[&str]) -> Result<GitOut, String> {
    let owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    run_git_capped(repo_path, &owned, 4 * 1024 * 1024)
}

fn short_sha(sha: &str) -> String {
    sha.chars().take(7).collect()
}

pub(crate) fn resolve_commit(repo_path: &str, rev: &str) -> Result<String, String> {
    validate_rev(rev)?;
    let spec = format!("{rev}^{{commit}}");
    let out = run_git_small(repo_path, &["rev-parse", "--verify", &spec])?;
    if out.code != 0 {
        return Err(format!("无法解析提交 '{rev}': {}", out.stderr));
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.len() != 40 {
        return Err(format!("'{rev}' 不是有效提交"));
    }
    Ok(sha)
}

fn first_parent_or_empty(repo_path: &str, sha: &str) -> Result<String, String> {
    validate_rev(sha)?;
    let out = run_git_small(repo_path, &["rev-list", "--parents", "-n", "1", sha])?;
    if out.code != 0 {
        return Err(format!("读取父提交失败: {}", out.stderr));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parts = text.split_whitespace();
    let _self_sha = parts.next();
    Ok(parts.next().unwrap_or(EMPTY_TREE).to_string())
}

fn head_or_empty(repo_path: &str) -> String {
    run_git_small(repo_path, &["rev-parse", "--verify", "HEAD^{commit}"])
        .ok()
        .filter(|o| o.code == 0)
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| s.len() == 40)
        .unwrap_or_else(|| EMPTY_TREE.to_string())
}

fn parse_name_status_z(bytes: &[u8]) -> Vec<(String, String, Option<String>)> {
    let text = String::from_utf8_lossy(bytes);
    let tokens: Vec<&str> = text.split('\0').filter(|t| !t.is_empty()).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let status = tokens[i];
        let ch = status.chars().next().unwrap_or('M');
        i += 1;
        if ch == 'R' || ch == 'C' {
            if i + 1 < tokens.len() {
                let old_p = tokens[i];
                let new_p = tokens[i + 1];
                i += 2;
                let kind = if ch == 'R' { "RENAME" } else { "COPY" };
                out.push((new_p.to_string(), kind.to_string(), Some(old_p.to_string())));
            } else {
                break;
            }
        } else {
            if i >= tokens.len() {
                break;
            }
            let p = tokens[i];
            i += 1;
            let kind = match ch {
                'A' => "ADD",
                'D' => "DELETE",
                _ => "MODIFY",
            };
            out.push((p.to_string(), kind.to_string(), None));
        }
    }
    out
}

fn split_patch_chunks(text: &str) -> Vec<&str> {
    let mut chunks = Vec::new();
    let mut start: Option<usize> = None;
    let mut offset = 0usize;
    for line in text.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            if let Some(s) = start {
                chunks.push(&text[s..offset]);
            }
            start = Some(offset);
        }
        offset += line.len();
    }
    if let Some(s) = start {
        chunks.push(&text[s..]);
    }
    chunks
}

fn run_diff_and_parse(
    repo_path: &str,
    rev_args: Vec<String>,
    extra_flags: &[&str],
    base_label: String,
    head_label: String,
    merge_base: Option<String>,
    untracked_files: Vec<String>,
) -> Result<DiffResult, String> {
    for r in &rev_args {
        validate_rev(r)?;
    }
    let mut patch_args = vec![
        "diff".to_string(),
        "--no-color".to_string(),
        "-M".to_string(),
    ];
    for f in extra_flags {
        patch_args.push((*f).to_string());
    }
    patch_args.extend(rev_args.iter().cloned());
    patch_args.push("--".to_string());

    let mut ns_args = vec![
        "diff".to_string(),
        "--name-status".to_string(),
        "-z".to_string(),
        "-M".to_string(),
    ];
    for f in extra_flags {
        ns_args.push((*f).to_string());
    }
    ns_args.extend(rev_args.iter().cloned());
    ns_args.push("--".to_string());

    let patch_out = run_git_capped(repo_path, &patch_args, 24 * 1024 * 1024)?;
    if patch_out.code != 0 {
        return Err(format!("git diff 失败: {}", patch_out.stderr));
    }
    let ns_out = run_git_capped(repo_path, &ns_args, 8 * 1024 * 1024)?;
    let entries = if ns_out.code == 0 {
        parse_name_status_z(&ns_out.stdout)
    } else {
        Vec::new()
    };

    let patch_text = String::from_utf8_lossy(&patch_out.stdout);
    let chunks = split_patch_chunks(&patch_text);
    let total_files = entries.len().max(chunks.len());
    let mut files = Vec::new();
    let mut additions = 0i64;
    let mut deletions = 0i64;
    let mut stored_bytes = 0usize;
    let mut budget_truncated = patch_out.capped;

    for (idx, chunk) in chunks.iter().enumerate() {
        let (path, kind, old_path) = entries.get(idx).cloned().unwrap_or_else(|| {
            (format!("file-{}", idx + 1), "MODIFY".to_string(), None)
        });

        let mut body_start: Option<usize> = None;
        let mut pos = 0usize;
        let mut in_hunk = false;
        let mut add = 0i64;
        let mut del = 0i64;
        let mut binary_notice: Option<String> = None;

        for line_raw in chunk.split_inclusive('\n') {
            let line = line_raw
                .strip_suffix('\n')
                .unwrap_or(line_raw)
                .trim_end_matches('\r');
            if body_start.is_none() {
                if line.starts_with("@@ ") {
                    body_start = Some(pos);
                    in_hunk = true;
                } else if line.starts_with("Binary files") || line.starts_with("GIT binary patch") {
                    body_start = Some(pos);
                    binary_notice = Some(format!("{line}\n"));
                    in_hunk = false;
                }
            }
            if in_hunk {
                if line.starts_with('+') && !line.starts_with("+++") {
                    add += 1;
                } else if line.starts_with('-') && !line.starts_with("---") {
                    del += 1;
                }
            }
            pos += line_raw.len();
        }

        additions += add;
        deletions += del;
        let is_binary = binary_notice.is_some();
        let raw_body = match body_start {
            Some(s) => &chunk[s..],
            None => "",
        };

        let allow_store = files.len() < MAX_FILES
            && (stored_bytes < MAX_STORED_PATCH_BYTES || raw_body.is_empty());
        let mut file_truncated = false;
        let patch = if is_binary {
            binary_notice.unwrap_or_default()
        } else if allow_store {
            stored_bytes += raw_body.len().min(MAX_FILE_PATCH_BYTES);
            if raw_body.len() > MAX_FILE_PATCH_BYTES {
                file_truncated = true;
                let mut end = MAX_FILE_PATCH_BYTES;
                while end > 0 && !raw_body.is_char_boundary(end) {
                    end -= 1;
                }
                format!(
                    "{}\n... [此文件补丁过长，行级内容已截断]",
                    &raw_body[..end]
                )
            } else {
                raw_body.to_string()
            }
        } else {
            file_truncated = !raw_body.is_empty();
            budget_truncated = true;
            String::new()
        };

        if file_truncated {
            budget_truncated = true;
        }
        files.push(FileDiff {
            path,
            old_path,
            change_type: kind,
            additions: add,
            deletions: del,
            is_binary,
            patch,
            truncated: file_truncated,
        });
    }

    Ok(DiffResult {
        files,
        total_files,
        additions,
        deletions,
        truncated: budget_truncated || total_files > MAX_FILES,
        base_label,
        head_label,
        merge_base,
        untracked_files,
    })
}

/// 供 CommitDetail 填充真实增删行数：key 为新路径（删除文件则为原路径）。
pub fn commit_numstat_map(repo_path: &str, sha: &str) -> HashMap<String, (i64, i64)> {
    let mut map = HashMap::new();
    let Ok(base) = first_parent_or_empty(repo_path, sha) else { return map };
    let args: Vec<String> = vec![
        "diff".into(),
        "--numstat".into(),
        "-z".into(),
        "-M".into(),
        base,
        sha.into(),
        "--".into(),
    ];
    if let Ok(out) = run_git_capped(repo_path, &args, 8 * 1024 * 1024) {
        if out.code == 0 {
            let text = String::from_utf8_lossy(&out.stdout);
            let tokens: Vec<&str> = text.split('\0').filter(|t| !t.is_empty()).collect();
            let mut i = 0;
            while i < tokens.len() {
                let mut parts = tokens[i].splitn(3, '\t');
                let a = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
                let d = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
                let p = parts.next().unwrap_or("");
                i += 1;
                if p.is_empty() {
                    // rename with -z: "<a>\t<d>\t\0<old>\0<new>\0"
                    let _old_p = tokens.get(i).copied().unwrap_or("");
                    let new_p = tokens.get(i + 1).copied().unwrap_or("");
                    i += 2;
                    if !new_p.is_empty() {
                        map.insert(new_p.to_string(), (a, d));
                    }
                } else {
                    map.insert(p.to_string(), (a, d));
                }
            }
        }
    }
    map
}

pub fn commit_diff_inner(repo_path: &str, sha: &str) -> Result<DiffResult, String> {
    validate_rev(sha)?;
    let head_sha = resolve_commit(repo_path, sha)?;
    let base_sha = first_parent_or_empty(repo_path, &head_sha)?;
    let base_label = if base_sha == EMPTY_TREE {
        "空树 (初始提交)".to_string()
    } else {
        format!("{} (第一父)", short_sha(&base_sha))
    };
    run_diff_and_parse(
        repo_path,
        vec![base_sha, head_sha.clone()],
        &[],
        base_label,
        short_sha(&head_sha),
        None,
        Vec::new(),
    )
}

pub fn compare_commits_inner(
    repo_path: &str,
    base_rev: &str,
    head_rev: &str,
    three_dot: bool,
) -> Result<DiffResult, String> {
    let head_sha = resolve_commit(repo_path, head_rev)?;
    let resolved_base = resolve_commit(repo_path, base_rev)?;
    if three_dot {
        let mb_out = run_git_small(repo_path, &["merge-base", &resolved_base, &head_sha])?;
        if mb_out.code != 0 {
            return Err(format!("两点提交没有共同祖先，无法做三点对比: {}", mb_out.stderr));
        }
        let mb_sha = String::from_utf8_lossy(&mb_out.stdout).trim().to_string();
        if mb_sha.len() != 40 {
            return Err("未找到共同祖先 (merge-base)".to_string());
        }
        run_diff_and_parse(
            repo_path,
            vec![mb_sha.clone(), head_sha.clone()],
            &[],
            format!("merge-base {}", short_sha(&mb_sha)),
            short_sha(&head_sha),
            Some(mb_sha),
            Vec::new(),
        )
    } else {
        run_diff_and_parse(
            repo_path,
            vec![resolved_base.clone(), head_sha.clone()],
            &[],
            short_sha(&resolved_base),
            short_sha(&head_sha),
            None,
            Vec::new(),
        )
    }
}

pub fn worktree_overview_inner(repo_path: &str) -> Result<WorktreeOverview, String> {
    let out = run_git_small(
        repo_path,
        &["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
    )?;
    if out.code != 0 {
        return Err(format!("扫描工作区状态失败: {}", out.stderr));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let tokens: Vec<&str> = text.split('\0').collect();
    let mut staged = 0usize;
    let mut unstaged = 0usize;
    let mut untracked = 0usize;
    let mut untracked_paths = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        let rec = tokens[i];
        if rec.len() < 3 {
            i += 1;
            continue;
        }
        let bytes = rec.as_bytes();
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let path = &rec[3..];
        i += 1;
        if x == '?' && y == '?' {
            untracked += 1;
            if untracked_paths.len() < 200 {
                untracked_paths.push(path.to_string());
            }
            continue;
        }
        if x == 'R' || x == 'C' {
            // -z 重命名格式为 "XY new\0old\0"，跳过紧随的原路径
            i += 1;
        }
        if x != ' ' && x != '!' {
            staged += 1;
        }
        if y != ' ' && y != '!' {
            unstaged += 1;
        }
    }
    Ok(WorktreeOverview {
        has_changes: staged + unstaged + untracked > 0,
        staged,
        unstaged,
        untracked,
        untracked_paths,
    })
}

pub fn worktree_diff_inner(repo_path: &str, scope: &str) -> Result<DiffResult, String> {
    let head = head_or_empty(repo_path);
    match scope {
        "unstaged" => run_diff_and_parse(
            repo_path,
            Vec::new(),
            &[],
            "暂存区 (Index)".to_string(),
            "工作区".to_string(),
            None,
            Vec::new(),
        ),
        "staged" => run_diff_and_parse(
            repo_path,
            vec![head],
            &["--cached"],
            "HEAD".to_string(),
            "暂存区 (Index)".to_string(),
            None,
            Vec::new(),
        ),
        _ => {
            let ov = worktree_overview_inner(repo_path)?;
            let untracked = if scope == "all" { ov.untracked_paths } else { Vec::new() };
            run_diff_and_parse(
                repo_path,
                vec![head],
                &[],
                "HEAD".to_string(),
                "工作区(含暂存)".to_string(),
                None,
                untracked,
            )
        }
    }
}

pub fn stash_diff_inner(repo_path: &str, stash_oid: &str) -> Result<DiffResult, String> {
    let base = first_parent_or_empty(repo_path, stash_oid)?;
    let base_label = format!("{} (stash 基提交)", short_sha(&base));
    run_diff_and_parse(
        repo_path,
        vec![base, stash_oid.to_string()],
        &[],
        base_label,
        "Stash 快照".to_string(),
        None,
        Vec::new(),
    )
}

pub fn preview_merge_inner(
    repo_path: &str,
    target_rev: &str,
    source_rev: &str,
) -> Result<MergePreview, String> {
    let target_sha = resolve_commit(repo_path, target_rev)?;
    let source_sha = resolve_commit(repo_path, source_rev)?;

    let merge_base = run_git_small(repo_path, &["merge-base", &target_sha, &source_sha])
        .ok()
        .filter(|o| o.code == 0)
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| s.len() == 40);

    let already = run_git_small(
        repo_path,
        &["merge-base", "--is-ancestor", &source_sha, &target_sha],
    )
    .map(|o| o.code == 0)
    .unwrap_or(false);

    let run_mt = |extra: &[&str]| -> Result<GitOut, String> {
        let mut args: Vec<String> = vec![
            "merge-tree".into(),
            "--write-tree".into(),
            "--no-messages".into(),
            "--name-only".into(),
            "-z".into(),
        ];
        for e in extra {
            args.push((*e).to_string());
        }
        args.push(target_sha.clone());
        args.push(source_sha.clone());
        run_git_capped(repo_path, &args, 4 * 1024 * 1024)
    };

    let mut out = run_mt(&[])?;
    if out.code != 0 && out.code != 1 && out.stderr.contains("unrelated histories") {
        out = run_mt(&["--allow-unrelated-histories"])?;
    }
    if out.code != 0 && out.code != 1 {
        return Err(format!("merge-tree 预检失败 (exit {}): {}", out.code, out.stderr));
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let mut tokens = text.split('\0');
    let _tree_oid = tokens.next();
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    if !already {
        for t in tokens {
            let p = t.trim_matches(|c| c == '\r' || c == '\n');
            if !p.is_empty() && seen.insert(p.to_string()) {
                files.push(p.to_string());
            }
        }
    }
    let clean = out.code == 0 || already;
    let conflict_count = if clean { 0 } else { files.len() };
    if clean {
        files.clear();
    }

    Ok(MergePreview {
        clean,
        already_up_to_date: already,
        conflict_count,
        conflict_files: files.into_iter().take(200).collect(),
        source_sha,
        target_sha,
        merge_base,
    })
}

// ---------- Tauri IPC 命令（全部走 spawn_blocking，不阻塞主线程） ----------

#[tauri::command]
pub async fn get_commit_diff(path: String, sha: String) -> Result<DiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || commit_diff_inner(&path, &sha))
        .await
        .map_err(|e| format!("后台任务失败: {e}"))?
}

#[tauri::command]
pub async fn compare_commits(
    path: String,
    base: String,
    head: String,
    three_dot: Option<bool>,
) -> Result<DiffResult, String> {
    let three = three_dot.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || compare_commits_inner(&path, &base, &head, three))
        .await
        .map_err(|e| format!("后台任务失败: {e}"))?
}

#[tauri::command]
pub async fn get_worktree_overview(path: String) -> Result<WorktreeOverview, String> {
    tauri::async_runtime::spawn_blocking(move || worktree_overview_inner(&path))
        .await
        .map_err(|e| format!("后台任务失败: {e}"))?
}

#[tauri::command]
pub async fn get_worktree_diff(path: String, scope: String) -> Result<DiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || worktree_diff_inner(&path, &scope))
        .await
        .map_err(|e| format!("后台任务失败: {e}"))?
}

#[tauri::command]
pub async fn get_stash_diff(path: String, sha: String) -> Result<DiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || stash_diff_inner(&path, &sha))
        .await
        .map_err(|e| format!("后台任务失败: {e}"))?
}

#[tauri::command]
pub async fn preview_merge(
    path: String,
    target: String,
    source: String,
) -> Result<MergePreview, String> {
    tauri::async_runtime::spawn_blocking(move || preview_merge_inner(&path, &target, &source))
        .await
        .map_err(|e| format!("后台任务失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempRepo {
        path: PathBuf,
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn git(dir: &PathBuf, args: &[&str]) {
        let mut cmd = Command::new("git");
        cmd.current_dir(dir).args(args);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd.output().expect("run git in temp repo");
        assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
    }

    fn make_repo() -> TempRepo {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("commitorbit-test-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        git(&path, &["init", "-q", "-b", "main"]);
        git(&path, &["config", "user.email", "test@local"]);
        git(&path, &["config", "user.name", "test"]);
        git(&path, &["config", "core.autocrlf", "false"]);
        fs::write(path.join("hello.txt"), "line1\nline2\nline3\n").unwrap();
        git(&path, &["add", "hello.txt"]);
        git(&path, &["commit", "-q", "-m", "init"]);
        TempRepo { path }
    }

    #[test]
    fn diff_worktree_and_merge_preview_end_to_end() {
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();

        // 分支 feat 修改 hello.txt 并新增带空格文件
        git(dir, &["checkout", "-q", "-b", "feat"]);
        fs::write(dir.join("hello.txt"), "line1\nfeat-change\nline3\n").unwrap();
        fs::write(dir.join("space name.txt"), "a\nb\n").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-q", "-m", "feat change"]);

        let head_diff = commit_diff_inner(&p, "feat").unwrap();
        assert_eq!(head_diff.total_files, 2);
        assert_eq!(head_diff.additions, 3);
        assert_eq!(head_diff.deletions, 1);
        let txt_diff = head_diff.files.iter().find(|f| f.path == "hello.txt").unwrap();
        assert!(txt_diff.patch.contains("-line2") && txt_diff.patch.contains("+feat-change"));
        assert_eq!(txt_diff.change_type, "MODIFY");
        let new_f = head_diff.files.iter().find(|f| f.path == "space name.txt").unwrap();
        assert_eq!(new_f.change_type, "ADD");
        assert_eq!(new_f.additions, 2);

        // 三点对比 merge-base→feat 与两点对比 main→feat 在此处应一致
        let cmp3 = compare_commits_inner(&p, "main", "feat", true).unwrap();
        assert!(cmp3.merge_base.is_some());
        assert_eq!(cmp3.additions, 3);

        // 冲突预检：main 与 feat 改同一行 → 冲突
        git(dir, &["checkout", "-q", "main"]);
        fs::write(dir.join("hello.txt"), "line1\nmain-change\nline3\n").unwrap();
        git(dir, &["commit", "-qam", "main change"]);

        let prev = preview_merge_inner(&p, "main", "feat").unwrap();
        assert!(!prev.clean, "预期冲突");
        assert_eq!(prev.conflict_count, 1);
        assert_eq!(prev.conflict_files, vec!["hello.txt".to_string()]);

        // 可干净合并预检：新增无冲突文件
        git(dir, &["checkout", "-q", "-b", "clean-branch"]);
        fs::write(dir.join("other.txt"), "ok\n").unwrap();
        git(dir, &["add", "other.txt"]);
        git(dir, &["commit", "-qm", "clean add"]);
        let prev_clean = preview_merge_inner(&p, "main", "clean-branch").unwrap();
        assert!(prev_clean.clean, "预期可干净合并: {prev_clean:?}");
        assert_eq!(prev_clean.conflict_count, 0);
        // 预检不应修改工作区或 index（clean-branch 上文件均已提交）
        let ov_before = worktree_overview_inner(&p).unwrap();
        assert!(!ov_before.has_changes, "merge-tree 预检不得污染工作区");

        // 工作区扫描：未暂存修改 + 已暂存新增 + 未跟踪文件
        fs::write(dir.join("hello.txt"), "line1\nwt-edit\nline3\n").unwrap();
        fs::write(dir.join("staged.txt"), "s1\ns2\n").unwrap();
        git(dir, &["add", "staged.txt"]);
        fs::write(dir.join("untracked.txt"), "u1\n").unwrap();

        let ov = worktree_overview_inner(&p).unwrap();
        assert!(ov.has_changes);
        assert_eq!(ov.staged, 1);
        assert_eq!(ov.unstaged, 1);
        assert!(ov.untracked >= 1);

        let all_diff = worktree_diff_inner(&p, "all").unwrap();
        assert!(all_diff.untracked_files.iter().any(|f| f == "untracked.txt"));
        let h_all = all_diff.files.iter().find(|f| f.path == "hello.txt").unwrap();
        assert!(h_all.patch.contains("+wt-edit"));

        let staged_diff = worktree_diff_inner(&p, "staged").unwrap();
        assert!(staged_diff.files.iter().any(|f| f.path == "staged.txt"));

        // Stash 入图与 diff
        git(dir, &["stash", "push", "-u", "-m", "test stash"]);
        let ov_clean = worktree_overview_inner(&p).unwrap();
        assert!(!ov_clean.has_changes, "stash 后工作区应干净");
        let sd = stash_diff_inner(&p, "stash@{0}").unwrap();
        assert!(sd.files.iter().any(|f| f.path == "hello.txt"));
    }
}
