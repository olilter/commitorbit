//! 基于 git CLI 的行级 Diff、工作区状态与三方合并预检。
//! 全部函数均为同步重 IO，由 Tauri 命令通过 spawn_blocking 放到后台线程执行。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde::Serialize;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_FILE_PATCH_BYTES: usize = 300 * 1024;
const MAX_STORED_PATCH_BYTES: usize = 6 * 1024 * 1024;
const MAX_FILES: usize = 500;
const GIT_DEFAULT_TIMEOUT: Duration = Duration::from_secs(45);
const GIT_MERGE_TREE_TIMEOUT: Duration = Duration::from_secs(90);

/// Windows 下连同孙进程一起终止进程树，避免超时 kill 后管道被孙进程占用导致 join 卡死。
pub(crate) fn kill_process_tree(child: &mut std::process::Child) {
    let pid = child.id();
    #[cfg(target_os = "windows")]
    {
        let mut tk = Command::new("taskkill");
        tk.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = tk.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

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
    /// status 输出超过 4MiB 被截断时为 true：计数仅为部分统计，前端提示「已截断」而非静默少列
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeChange {
    pub path: String,
    pub old_path: Option<String>,
    /// porcelain v1 XY 的 X（暂存区状态：' '=无, M/A/D/R/C/U/? 等）
    pub index_status: String,
    /// porcelain v1 XY 的 Y（工作区状态）
    pub worktree_status: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeChanges {
    pub entries: Vec<WorktreeChange>,
    /// status 输出超过 4MiB 被截断时为 true（仅列出已解析部分）
    pub truncated: bool,
    /// 空仓库（尚无任何提交）时为 true，供前端提示首次提交与取消暂存回退策略
    pub head_unborn: bool,
    /// 暂存区有改动的文件数：与 entries 是否截断解耦（truncated 时由 `git diff --cached` 精确统计，
    /// 避免截断漏掉已暂存条目时前端误判「没有已暂存改动」而禁用提交，R9-4）
    pub staged_count: usize,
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
    /// stdout 超过 4MB 上限被截断、或 merge-tree 超时保守降级时为 true；此时 clean 必为 false（保守不判干净）
    pub truncated: bool,
    /// R7-1：预检超时降级时的说明（存在即表示结果不完整、冲突文件列表不可用，保守按存在冲突处理）；正常结果不序列化
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

struct GitOut {
    stdout: Vec<u8>,
    stderr: String,
    code: i32,
    capped: bool,
}

/// `run_git_capped` 的结构化失败原因：区分「超时被杀」与其他失败，
/// 供合并预检在超时时走保守降级；普通调用方仍可用 `?` 自动转成 `String` 错误消息。
#[derive(Debug)]
struct GitRunErr {
    timed_out: bool,
    message: String,
}

impl GitRunErr {
    fn other(message: impl Into<String>) -> Self {
        Self { timed_out: false, message: message.into() }
    }

    fn timeout(message: impl Into<String>) -> Self {
        Self { timed_out: true, message: message.into() }
    }
}

impl From<GitRunErr> for String {
    fn from(e: GitRunErr) -> Self {
        e.message
    }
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
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .env("LC_ALL", "C");
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// 持续排空管道直到 EOF，只保留前 max_store 字节（防 EPIPE/SIGPIPE 提前失败与写满死锁）。
fn drain_pipe<R: Read + Send + 'static>(
    mut pipe: R,
    max_store: usize,
    total_bytes: Arc<AtomicUsize>,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut stored = Vec::new();
        let mut chunk = [0u8; 16384];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    total_bytes.fetch_add(n, Ordering::Relaxed);
                    if stored.len() < max_store {
                        let take = (max_store - stored.len()).min(n);
                        stored.extend_from_slice(&chunk[..take]);
                    }
                }
            }
        }
        stored
    })
}

/// 按分隔符（普通文本 `\n`，`-z` 输出 `\0`）把缓冲区截到最后一个完整边界，避免半个 token。
fn truncate_to_boundary(buf: &mut Vec<u8>, max_bytes: usize, sep: u8) {
    let limit = max_bytes.min(buf.len());
    let mut end = limit;
    while end > 0 && buf[end - 1] != sep {
        end -= 1;
    }
    if end > 0 {
        buf.truncate(end);
    } else {
        buf.truncate(limit);
    }
}

/// 运行 git 并限制存储上限；超限时设置 capped=true 并保留真实退出码，绝不伪造 code=0。
fn run_git_capped(
    repo_path: &str,
    args: &[String],
    max_bytes: usize,
    timeout: Duration,
    nul_delimited: bool,
) -> Result<GitOut, GitRunErr> {
    let mut cmd = base_command(repo_path);
    cmd.args(args);
    let mut child = cmd
        .spawn()
        .map_err(|e| GitRunErr::other(format!("无法启动 git（请确认 Git 已安装并在 PATH 中）: {e}")))?;

    let out_pipe = child.stdout.take().ok_or_else(|| GitRunErr::other("无法读取 git stdout"))?;
    let err_pipe = child.stderr.take().ok_or_else(|| GitRunErr::other("无法读取 git stderr"))?;
    let out_total = Arc::new(AtomicUsize::new(0));
    let capped_flag = Arc::new(AtomicBool::new(false));
    let out_handle = drain_pipe(out_pipe, max_bytes, out_total.clone());
    let err_total = Arc::new(AtomicUsize::new(0));
    let err_handle = drain_pipe(err_pipe, 256 * 1024, err_total);

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if out_total.load(Ordering::Relaxed) > max_bytes {
                    capped_flag.store(true, Ordering::Relaxed);
                    kill_process_tree(&mut child);
                    break child
                        .try_wait()
                        .ok()
                        .flatten()
                        .expect("child.wait inside kill_process_tree caches status");
                }
                if started.elapsed() >= timeout {
                    kill_process_tree(&mut child);
                    return Err(GitRunErr::timeout(format!(
                        "git 命令超过 {} 秒未完成，已终止（可能是外部 diff 工具或锁等待挂起）",
                        timeout.as_secs()
                    )));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                kill_process_tree(&mut child);
                return Err(GitRunErr::other(format!("等待 git 结束失败: {e}")));
            }
        }
    };

    let mut buf = out_handle.join().unwrap_or_default();
    let capped = capped_flag.load(Ordering::Relaxed)
        || out_total.load(Ordering::Relaxed) > max_bytes
        || buf.len() > max_bytes;
    if capped {
        truncate_to_boundary(&mut buf, max_bytes, if nul_delimited { b'\0' } else { b'\n' });
    }
    let err_bytes = err_handle.join().unwrap_or_default();
    Ok(GitOut {
        stdout: buf,
        stderr: String::from_utf8_lossy(&err_bytes).trim().to_string(),
        code: status.code().unwrap_or(-1),
        capped,
    })
}

fn run_git_small(repo_path: &str, args: &[&str]) -> Result<GitOut, String> {
    let owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let nul = args.iter().any(|a| *a == "-z" || a.contains("--porcelain"));
    run_git_capped(repo_path, &owned, 4 * 1024 * 1024, GIT_DEFAULT_TIMEOUT, nul).map_err(String::from)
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
        "--no-ext-diff".to_string(),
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
        "--no-ext-diff".to_string(),
        "-M".to_string(),
    ];
    for f in extra_flags {
        ns_args.push((*f).to_string());
    }
    ns_args.extend(rev_args.iter().cloned());
    ns_args.push("--".to_string());

    let mut numstat_args = vec![
        "diff".to_string(),
        "--numstat".to_string(),
        "-z".to_string(),
        "--no-ext-diff".to_string(),
        "-M".to_string(),
    ];
    for f in extra_flags {
        numstat_args.push((*f).to_string());
    }
    numstat_args.extend(rev_args.iter().cloned());
    numstat_args.push("--".to_string());

    let patch_out = run_git_capped(repo_path, &patch_args, 24 * 1024 * 1024, GIT_DEFAULT_TIMEOUT, false)?;
    if patch_out.code != 0 && !patch_out.capped {
        return Err(format!("git diff 失败: {}", patch_out.stderr));
    }
    let ns_out = run_git_capped(repo_path, &ns_args, 8 * 1024 * 1024, GIT_DEFAULT_TIMEOUT, true)?;
    let entries = if ns_out.code == 0 || ns_out.capped {
        parse_name_status_z(&ns_out.stdout)
    } else {
        Vec::new()
    };
    // 精确增删统计独立走 --numstat -z，与 patch 文本截断完全解耦
    let numstat_out = run_git_capped(repo_path, &numstat_args, 8 * 1024 * 1024, GIT_DEFAULT_TIMEOUT, true)?;
    let numstat_entries: Vec<(String, i64, i64)> = if numstat_out.code == 0 || numstat_out.capped {
        parse_numstat_z_vec(&numstat_out.stdout)
    } else {
        Vec::new()
    };
    let numstat_map: HashMap<&str, (i64, i64)> = numstat_entries
        .iter()
        .map(|(p, a, d)| (p.as_str(), (*a, *d)))
        .collect();

    let patch_text = String::from_utf8_lossy(&patch_out.stdout);
    let chunks = split_patch_chunks(&patch_text);
    let total_files = entries.len().max(chunks.len()).max(numstat_entries.len());
    let mut files = Vec::new();
    let mut additions = 0i64;
    let mut deletions = 0i64;
    let mut stored_bytes = 0usize;
    let mut budget_truncated = patch_out.capped || numstat_out.capped || ns_out.capped;

    for (idx, chunk) in chunks.iter().enumerate() {
        let (path, kind, old_path) = entries.get(idx).cloned().unwrap_or_else(|| {
            (format!("file-{}", idx + 1), "MODIFY".to_string(), None)
        });

        let mut body_start: Option<usize> = None;
        let mut pos = 0usize;
        let mut in_hunk = false;
        let mut hunk_add = 0i64;
        let mut hunk_del = 0i64;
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
            // hunk 内首字符即增删标记：内容为 "--" 的删除行输出 "---"，不能被误判为文件头
            if in_hunk {
                if line.starts_with('+') {
                    hunk_add += 1;
                } else if line.starts_with('-') {
                    hunk_del += 1;
                }
            }
            pos += line_raw.len();
        }

        let (add, del) = numstat_map.get(path.as_str()).copied().unwrap_or((hunk_add, hunk_del));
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

pub(crate) fn parse_numstat_z_vec(bytes: &[u8]) -> Vec<(String, i64, i64)> {
    let text = String::from_utf8_lossy(bytes);
    let tokens: Vec<&str> = text.split('\0').collect();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        let tok = tokens[i];
        if tok.is_empty() {
            i += 1;
            continue;
        }
        let mut parts = tok.splitn(3, '\t');
        let a = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
        let d = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
        let p = parts.next().unwrap_or("");
        i += 1;
        if p.is_empty() {
            // rename with -z: "<a>\t<d>\t\0<old>\0<new>\0"
            if i + 1 >= tokens.len() {
                break; // 截断残尾，丢弃不完整记录
            }
            let _old_p = tokens[i];
            let new_p = tokens[i + 1];
            i += 2;
            if !new_p.is_empty() {
                out.push((new_p.to_string(), a, d));
            }
        } else {
            out.push((p.to_string(), a, d));
        }
    }
    out
}

/// 供 CommitDetail 填充真实增删行数：key 为新路径（删除文件则为原路径）。
pub fn commit_numstat_map(repo_path: &str, sha: &str) -> HashMap<String, (i64, i64)> {
    let mut map = HashMap::new();
    let Ok(base) = first_parent_or_empty(repo_path, sha) else { return map };
    let args: Vec<String> = vec![
        "diff".into(),
        "--numstat".into(),
        "-z".into(),
        "--no-ext-diff".into(),
        // R-3：显式 -M 覆盖用户 diff.renames=false 配置，保证详情增删行数与 get_commit_diff 口径恒定
        "-M".into(),
        base,
        sha.into(),
        "--".into(),
    ];
    if let Ok(out) = run_git_capped(repo_path, &args, 8 * 1024 * 1024, GIT_DEFAULT_TIMEOUT, true) {
        for (p, a, d) in parse_numstat_z_vec(&out.stdout) {
            map.insert(p, (a, d));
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
            // merge-base 仅退出码 1 表示无共同祖先；128（对象损坏/读取失败等）必须如实报错，不能误报为「没有共同祖先」
            if mb_out.code == 1 {
                return Err("两点提交没有共同祖先，无法做三点对比".to_string());
            }
            return Err(format!(
                "计算共同祖先 (merge-base) 失败 (exit {})：{}",
                mb_out.code, mb_out.stderr
            ));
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
    worktree_overview_with_limit(repo_path, 4 * 1024 * 1024)
}

fn worktree_overview_with_limit(
    repo_path: &str,
    max_bytes: usize,
) -> Result<WorktreeOverview, String> {
    let args: Vec<String> = ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]
        .into_iter()
        .map(str::to_string)
        .collect();
    let out = run_git_capped(repo_path, &args, max_bytes, GIT_DEFAULT_TIMEOUT, true)?;
    parse_worktree_overview(&out)
}

fn parse_worktree_overview(out: &GitOut) -> Result<WorktreeOverview, String> {
    // NEW-5：超上限截断时 run_git_capped 会 kill_process_tree 终止 git，退出码非 0（Windows 实测为 1）属预期，
    // 必须与 run_diff_and_parse 一样放行 capped，否则永远走 Err，WorktreeOverview.truncated 不可达
    if out.code != 0 && !out.capped {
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
        truncated: out.capped,
    })
}

/// 解析 `git status --porcelain=v1 -z -uall` 输出。
/// `-z` 下每条记录形如 `XY path\0`；重命名/复制条目（X 或 Y 为 R/C）在 path 之后再跟一个 NUL 分隔的原路径
/// —— 即 `XY new_path\0old_path\0`（字段顺序与普通输出相反：先新路径后旧路径）。
pub(crate) fn parse_status_z(bytes: &[u8]) -> Vec<WorktreeChange> {
    let text = String::from_utf8_lossy(bytes);
    let tokens: Vec<&str> = text.split('\0').collect();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        let rec = tokens[i];
        i += 1;
        if rec.len() < 4 {
            continue;
        }
        let b = rec.as_bytes();
        if b[2] != b' ' {
            continue;
        }
        let x = b[0] as char;
        let y = b[1] as char;
        let path = &rec[3..];
        if path.is_empty() {
            continue;
        }
        let mut old_path = None;
        if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
            if i < tokens.len() && !tokens[i].is_empty() {
                old_path = Some(tokens[i].to_string());
            }
            i += 1;
        }
        out.push(WorktreeChange {
            path: path.to_string(),
            old_path,
            index_status: x.to_string(),
            worktree_status: y.to_string(),
        });
    }
    out
}

/// 仓库是否处于「尚无任何提交」（unborn HEAD）状态。
pub(crate) fn is_head_unborn(repo_path: &str) -> bool {
    match run_git_small(repo_path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) {
        Ok(o) => o.code != 0,
        Err(_) => false,
    }
}

pub fn worktree_changes_inner(repo_path: &str) -> Result<WorktreeChanges, String> {
    worktree_changes_with_limit(repo_path, 4 * 1024 * 1024)
}

fn is_staged_entry(e: &WorktreeChange) -> bool {
    let x = e.index_status.as_str();
    x != " " && x != "?" && x != "!"
}

/// 统计暂存区有改动的文件数（仅 status 列表被截断时调用，正常路径直接数已解析 entries）。
/// 显式 `-M` 与 git status 的重命名检测口径对齐，避免用户 `diff.renames=false` 把一次重命名算成两个文件。
fn count_staged_files(repo_path: &str) -> Option<usize> {
    let args: Vec<String> = ["diff", "--cached", "--name-only", "-z", "-M"]
        .into_iter()
        .map(str::to_string)
        .collect();
    let out = run_git_capped(repo_path, &args, 8 * 1024 * 1024, GIT_DEFAULT_TIMEOUT, true).ok()?;
    if out.code != 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).split('\0').filter(|s| !s.is_empty()).count())
}

fn worktree_changes_with_limit(repo_path: &str, max_bytes: usize) -> Result<WorktreeChanges, String> {
    let args: Vec<String> = ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
        .into_iter()
        .map(str::to_string)
        .collect();
    let out = run_git_capped(repo_path, &args, max_bytes, GIT_DEFAULT_TIMEOUT, true)?;
    // 与 worktree_overview 相同：capped 时子进程被 kill，非零退出码属预期，仍返回部分解析结果
    if out.code != 0 && !out.capped {
        return Err(format!("扫描工作区文件状态失败: {}", out.stderr));
    }
    let entries = parse_status_z(&out.stdout);
    let head_unborn = is_head_unborn(repo_path);
    let entries_staged = entries.iter().filter(|e| is_staged_entry(e)).count();
    // 未截断时 entries 完整，直接以列表为准；截断时列表可能漏掉已暂存条目，改用 diff --cached 的精确计数
    let staged_count = if out.capped {
        count_staged_files(repo_path).unwrap_or(entries_staged)
    } else {
        entries_staged
    };
    Ok(WorktreeChanges {
        entries,
        truncated: out.capped,
        head_unborn,
        staged_count,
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
    preview_merge_with_timeout(repo_path, target_rev, source_rev, GIT_MERGE_TREE_TIMEOUT)
}

/// 与 `preview_merge_inner` 相同，但 `merge_tree_timeout` 可注入（产品路径固定 `GIT_MERGE_TREE_TIMEOUT`，
/// 单测用极短超时确定性覆盖超时降级、用宽松超时覆盖超 4MiB 截断而避免慢机误伤）。
fn preview_merge_with_timeout(
    repo_path: &str,
    target_rev: &str,
    source_rev: &str,
    merge_tree_timeout: Duration,
) -> Result<MergePreview, String> {
    let target_sha = resolve_commit(repo_path, target_rev)?;
    let source_sha = resolve_commit(repo_path, source_rev)?;

    let mb_out = run_git_small(repo_path, &["merge-base", &target_sha, &source_sha])?;
    let merge_base = if mb_out.code == 0 && !mb_out.capped {
        let s = String::from_utf8_lossy(&mb_out.stdout).trim().to_string();
        if s.len() == 40 { Some(s) } else { None }
    } else if mb_out.code == 1 {
        None
    } else {
        return Err(format!("merge-base 查询失败 (exit {})：{}", mb_out.code, mb_out.stderr));
    };

    let already = run_git_small(
        repo_path,
        &["merge-base", "--is-ancestor", &source_sha, &target_sha],
    )
    .map(|o| o.code == 0 && !o.capped)
    .unwrap_or(false);

    let run_mt = |extra: &[&str]| -> Result<GitOut, GitRunErr> {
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
        run_git_capped(repo_path, &args, 4 * 1024 * 1024, merge_tree_timeout, true)
    };

    // R7-1：merge-tree 超时（大仓库冲突文件极多 + 慢机）不再直接报错，改为保守降级为「存在冲突」：
    // clean=false、truncated=true、冲突文件列表为空，并用 note 说明原因，绝不误判为可干净合并。
    let timeout_preview = || -> MergePreview {
        let timeout_text = if merge_tree_timeout.as_secs() >= 1 {
            format!("{} 秒", merge_tree_timeout.as_secs())
        } else {
            format!("{} 毫秒", merge_tree_timeout.as_millis())
        };
        MergePreview {
            clean: false,
            already_up_to_date: already,
            conflict_count: 0,
            conflict_files: Vec::new(),
            source_sha: source_sha.clone(),
            target_sha: target_sha.clone(),
            merge_base: merge_base.clone(),
            truncated: true,
            note: Some(format!(
                "合并预检超时（超过 {timeout_text}未完成），已保守按「存在冲突」处理且不列出冲突文件；请用真实 git merge 或缩小分支差异范围复核。"
            )),
        }
    };

    let mut out = match run_mt(&[]) {
        Ok(o) => o,
        Err(e) if e.timed_out => return Ok(timeout_preview()),
        Err(e) => return Err(e.into()),
    };
    if !out.capped && out.code != 0 && out.code != 1 && out.stderr.contains("unrelated histories") {
        out = match run_mt(&["--allow-unrelated-histories"]) {
            Ok(o) => o,
            Err(e) if e.timed_out => return Ok(timeout_preview()),
            Err(e) => return Err(e.into()),
        };
    }
    // capped 时退出码可能因强制终止而被系统置为 1/非0/非1，不能据此判错误也不能判干净；
    // 未截断时只允许退出码 0（干净）与 1（冲突）。
    if !out.capped && out.code != 0 && out.code != 1 {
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
    let truncated = out.capped;
    // 核心安全承诺：capped（结果过大已截断）时绝不判为 clean
    let clean = !truncated && (out.code == 0 || already);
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
        truncated,
        note: None,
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
pub async fn get_worktree_changes(path: String) -> Result<WorktreeChanges, String> {
    tauri::async_runtime::spawn_blocking(move || worktree_changes_inner(&path))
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
        let out = git_out(dir, args);
        assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
    }

    fn git_out(dir: &PathBuf, args: &[&str]) -> std::process::Output {
        let mut cmd = Command::new("git");
        cmd.current_dir(dir)
            .args(args)
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.output().expect("run git in temp repo")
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
        git(&path, &["config", "commit.gpgsign", "false"]);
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

    #[test]
    fn diff_counts_dash_dash_content_and_numstat_exact() {
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();
        // 文件原有 "--\n--x\n--y\n"（不含 "++" 避免被 git 匹配为公共上下文），新内容为 "++\n+++\nplain\n"
        // 真实 git diff 将输出 "---"、"---x"、"---y"（内容以 -- 开头的删除行）与 "++"、"++++"（内容以 ++ 开头的新增行）
        fs::write(dir.join("dash.txt"), "--\n--x\n--y\n").unwrap();
        git(dir, &["add", "dash.txt"]);
        git(dir, &["commit", "-qm", "add dash content"]);
        let base_sha = git_out(dir, &["rev-parse", "HEAD"]);
        let base_sha = String::from_utf8(base_sha.stdout).unwrap().trim().to_string();

        fs::write(dir.join("dash.txt"), "++\n+++\nplain\n").unwrap();
        git(dir, &["add", "dash.txt"]);
        git(dir, &["commit", "-qm", "modify dash lines"]);

        let d = commit_diff_inner(&p, "HEAD").unwrap();
        assert_eq!(d.additions, 3, "含 +++ 内容的新增行必须计入: {d:?}");
        assert_eq!(d.deletions, 3, "含 --- 内容的删除行必须计入: {d:?}");
        assert_eq!(d.files[0].additions, 3);
        assert_eq!(d.files[0].deletions, 3);
        assert_ne!(base_sha.len(), 0);
        assert!(!worktree_overview_inner(&p).unwrap().truncated, "小工作区 status 不应标记 truncated");
    }

    #[test]
    fn commit_numstat_map_keeps_rename_consistency_when_config_disables_renames() {
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();

        let lines: String = (1..=100).map(|i| format!("line {i}\n")).collect();
        fs::write(dir.join("many.txt"), &lines).unwrap();
        git(dir, &["add", "many.txt"]);
        git(dir, &["commit", "-qm", "add many.txt"]);

        git(dir, &["mv", "many.txt", "moved.txt"]);
        let mut edited: Vec<String> = lines.lines().map(|s| s.to_string()).collect();
        edited[10] = "line 11 changed".to_string();
        edited[50] = "line 51 changed".to_string();
        fs::write(dir.join("moved.txt"), format!("{}\n", edited.join("\n"))).unwrap();
        git(dir, &["add", "-A"]);
        // 用户关闭 rename 检测时，详情 numstat 仍须与显式 -M 的 get_commit_diff 保持一致
        git(dir, &["config", "diff.renames", "false"]);
        git(dir, &["commit", "-qm", "rename with small edits"]);
        let sha = git_out(dir, &["rev-parse", "HEAD"]);
        let sha = String::from_utf8(sha.stdout).unwrap().trim().to_string();

        let map = commit_numstat_map(&p, &sha);
        let numstat_entry = map.get("moved.txt").copied().expect("moved.txt in numstat map");
        assert!(numstat_entry.0 <= 4 && numstat_entry.1 <= 4, "rename 不应退化为整文件 100/100 行统计: {numstat_entry:?}");

        let diff = commit_diff_inner(&p, &sha).unwrap();
        let f = diff.files.iter().find(|f| f.path == "moved.txt").expect("moved.txt in commit diff");
        assert_eq!((numstat_entry.0, numstat_entry.1), (f.additions, f.deletions), "numstat_map 与 get_commit_diff 口径必须一致");
    }

    #[test]
    fn worktree_overview_capped_status_returns_partial_result_instead_of_error() {
        // 确定性单测：被 kill_process_tree 终止（code=1）且 capped=true 时必须返回 Ok(truncated=true)
        let killed_out = GitOut {
            stdout: b"?? untracked-a.txt\0M  staged-b.txt\0".to_vec(),
            stderr: "terminated".to_string(),
            code: 1,
            capped: true,
        };
        let ov = parse_worktree_overview(&killed_out).expect("capped 非零退出码不得报 Err");
        assert!(ov.truncated && ov.has_changes);
        assert_eq!(ov.untracked, 1);
        assert_eq!(ov.staged, 1);
        assert_eq!(ov.unstaged, 0, "M  仅暂存修改，不计入未暂存");

        // 未截断的真实错误（如非 git 目录 / 严重故障退出码 128）仍必须报错
        let failed_out = GitOut {
            stdout: Vec::new(),
            stderr: "fatal: not a git repository".to_string(),
            code: 128,
            capped: false,
        };
        assert!(parse_worktree_overview(&failed_out).is_err());

        // 真实子进程路径：注入较小字节上限，验证 run_git_capped -> worktree_overview 端到端返回截断结果
        let tr = make_repo();
        let dir = &tr.path;
        for i in 0..600usize {
            let name = format!("u{i:04}-{}.txt", "a".repeat(180));
            fs::write(dir.join(name), b"x\n").unwrap();
        }
        let p = dir.to_string_lossy().to_string();
        let capped_ov = worktree_overview_with_limit(&p, 16 * 1024)
            .expect("真实超上限 status 必须返回 Ok 而非 Err");
        assert!(capped_ov.truncated, "输出超过注入上限时必须标记 truncated");
        assert!(capped_ov.has_changes && capped_ov.untracked > 0);
        assert!(capped_ov.untracked < 600, "截断后的计数只是部分下限");
        assert!(capped_ov.untracked_paths.len() <= capped_ov.untracked);
    }

    #[test]
    fn three_dot_compare_distinguishes_unrelated_from_merge_base_error() {
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();

        git(dir, &["checkout", "-q", "-b", "feat"]);
        fs::write(dir.join("feat.txt"), "feat\n").unwrap();
        git(dir, &["add", "feat.txt"]);
        git(dir, &["commit", "-qm", "feat commit"]);
        git(dir, &["checkout", "-q", "main"]);
        fs::write(dir.join("main.txt"), "main2\n").unwrap();
        git(dir, &["add", "main.txt"]);
        git(dir, &["commit", "-qm", "main second commit"]);

        // 制造无关历史（orphan 分支）：merge-base 退出码为 1 -> 提示「没有共同祖先」
        git(dir, &["checkout", "--orphan", "orphan"]);
        git(dir, &["commit", "-qm", "orphan root", "--allow-empty"]);
        git(dir, &["checkout", "-q", "main"]);
        let err_unrelated = compare_commits_inner(&p, "main", "orphan", true).unwrap_err();
        assert!(err_unrelated.contains("没有共同祖先"), "退出码 1 才是无共同祖先: {err_unrelated}");

        // 隐藏共同祖先（父提交）的松散对象文件，使 merge-base 遍历报 bad object（退出码 128），
        // 而 rev-parse 解析两端 tip 仍成功，从而验证 compare_commits_inner 走「merge-base 失败」分支而非「无共同祖先」。
        let feat_sha = git_out(dir, &["rev-parse", "feat"]);
        let feat_sha = String::from_utf8(feat_sha.stdout).unwrap().trim().to_string();
        let main_sha = git_out(dir, &["rev-parse", "main"]);
        let main_sha = String::from_utf8(main_sha.stdout).unwrap().trim().to_string();
        let common_parent = git_out(dir, &["rev-parse", &format!("{main_sha}~1")]);
        let common_parent = String::from_utf8(common_parent.stdout).unwrap().trim().to_string();
        let obj_rel = format!(".git/objects/{}/{}", &common_parent[..2], &common_parent[2..]);
        let obj_path = dir.join(&obj_rel);
        assert!(obj_path.exists(), "测试夹具要求祖先提交为松散对象: {obj_rel}");
        let hidden_path = dir.join(format!("{obj_rel}.hidden"));
        fs::rename(&obj_path, &hidden_path).unwrap();

        let mb_check = git_out(dir, &["merge-base", &main_sha, &feat_sha]);
        let mb_code = mb_check.status.code().unwrap_or(-1);
        assert!(mb_code != 0 && mb_code != 1, "夹具应触发非 0/1 的 merge-base 错误，实际 code={mb_code}");

        let err_corrupt = compare_commits_inner(&p, &main_sha, &feat_sha, true).unwrap_err();
        assert!(!err_corrupt.contains("没有共同祖先"), "对象库错误不得误报为无共同祖先: {err_corrupt}");
        assert!(err_corrupt.contains("merge-base"), "错误信息应指出 merge-base 计算失败: {err_corrupt}");

        // 恢复对象文件以便 TempRepo 后续清理或其它断言不受影响
        fs::rename(&hidden_path, &obj_path).unwrap();
    }

    fn git_with_stdin(dir: &PathBuf, args: &[&str], input: &[u8]) -> String {
        let mut cmd = Command::new("git");
        cmd.current_dir(dir)
            .args(args)
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let mut child = cmd.spawn().expect("spawn git stdin");
        child.stdin.take().unwrap().write_all(input).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "git {:?}: {}", args, String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    use std::io::Write;

    #[test]
    fn run_git_capped_truncates_at_nul_boundary_and_keeps_capped_flag() {
        let tr = make_repo();
        // 输出 300_000 个 NUL 分隔 token（约 3.6MB）与 400_000 个（约 4.8MB > 4MiB 上限）
        // 使用 git 内置 hash-object 不需要文件：直接用一个大的别名脚本太长，改用 git ls-tree 输出大量对象：
        // 先构造一棵 12_000 项的树，ls-tree -z 输出即包含大量路径
        let blob = git_with_stdin(&tr.path, &["hash-object", "-w", "--stdin"], b"hello\n");
        let mut tree_in = String::new();
        for i in 0..12_000 {
            tree_in.push_str(&format!("100644 blob {blob}\tdirectory-name-padding-{i:05}-file.txt\0"));
        }
        // git mktree -z 要求输入 NUL 分隔
        let tree_sha = git_with_stdin(&tr.path, &["mktree", "-z"], tree_in.as_bytes());
        let out = run_git_capped(
            &tr.path.to_string_lossy(),
            &["ls-tree".into(), "-r".into(), "-z".into(), "--name-only".into(), tree_sha],
            64 * 1024,
            GIT_DEFAULT_TIMEOUT,
            true,
        )
        .unwrap();
        assert!(out.capped, "超过 64KB 必须标记 capped");
        assert_eq!(out.code, 0, "子进程正常完成时保留真实退出码 0");
        assert!(out.stdout.len() <= 64 * 1024);
        assert_eq!(out.stdout.last().copied(), Some(b'\0'), "NUL 分隔截断后最后一个字节必须是完整边界 NUL");
        assert!(!String::from_utf8_lossy(&out.stdout).contains('\n'));
    }

    #[test]
    fn merge_preview_timeout_degrades_to_conservative_conflict() {
        // R7-1：merge-tree 超时必须保守降级为「存在冲突」而不是直接报错
        // （大仓库数万冲突文件 + 慢机不再只看到错误提示，也绝不误判为可干净合并）
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();
        git(dir, &["checkout", "-q", "-b", "feat"]);
        fs::write(dir.join("hello.txt"), "line1\nfeat-change\nline3\n").unwrap();
        git(dir, &["commit", "-qam", "feat change"]);
        git(dir, &["checkout", "-q", "main"]);
        fs::write(dir.join("hello.txt"), "line1\nmain-change\nline3\n").unwrap();
        git(dir, &["commit", "-qam", "main change"]);

        // 超时设 0：merge-tree 子进程在首次轮询即被 kill_process_tree 终止，无需真实等待
        let prev = preview_merge_with_timeout(&p, "main", "feat", Duration::ZERO)
            .expect("超时应降级为保守结果而不是 Err");
        assert!(!prev.clean, "超时降级绝不能判 clean=true");
        assert!(prev.truncated, "超时降级必须标记 truncated=true（结果不完整）");
        assert!(prev.conflict_files.is_empty(), "超时拿不到冲突文件列表，不得伪造路径");
        assert_eq!(prev.conflict_count, 0);
        assert!(!prev.already_up_to_date);
        assert!(prev.merge_base.is_some(), "merge-base 在 merge-tree 之前已算出，降级结果应保留");
        let note = prev.note.as_deref().expect("超时降级必须带 note 说明");
        assert!(note.contains("保守按「存在冲突」处理"), "note 需说明保守处理: {note}");
        assert!(note.contains("未完成"), "note 需说明超时: {note}");
        assert_eq!(prev.source_sha.len(), 40);
        assert_eq!(prev.target_sha.len(), 40);

        // 只有 merge-tree 超时才降级：正常超时预算下得到真实冲突结果，非法分支等真实错误仍报 Err
        let normal = preview_merge_inner(&p, "main", "feat").unwrap();
        assert!(!normal.clean);
        assert!(!normal.truncated && normal.note.is_none());
        assert_eq!(normal.conflict_files, vec!["hello.txt".to_string()]);
        assert!(preview_merge_inner(&p, "main", "no-such-branch").is_err(), "非超时错误不得被吞成保守结果");
    }

    #[test]
    fn merge_preview_over_4mib_never_reports_clean() {
        // P1-1 复现：大量冲突文件使 merge-tree -z 输出超过 4MiB
        // R7-1：规模由 32,000 × 132B 调整为 26,000 × 173B（输出约 4.50MB = 4.29MiB 仍 >4MiB，merge-tree 耗时降约 20%），
        // 并给测试单独注入 240s 宽松超时，避免慢机/CI 在 90s 临界抖动；即便仍超时也会走保守降级分支，
        // 下方「绝不判 clean」断言对 capped 与 timeout-degrade 两条路径都成立（超时分支另有确定性单测覆盖）。
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();
        let n = 26_000usize;
        // 为节省对象写入时间：用 git fast-import 一次性导入两个分支的冲突文件提交（单进程秒级完成）
        let blob_a = git_with_stdin(dir, &["hash-object", "-w", "--stdin"], b"side A\n");
        let blob_b = git_with_stdin(dir, &["hash-object", "-w", "--stdin"], b"side B\n");
        assert_ne!(blob_a, blob_b);

        // 直接用 mktree 构造三棵树，避免 26,000 次写工作区文件
        // 文件名 172 字节，使 26,000 个冲突路径的 -z 输出 ≈ 26,000 × 173B ≈ 4.50MB（4.29MiB）> 4MiB（上限 4,194,304B）
        let long_pad = "x".repeat(160);
        let mk_tree = |content_oid: &str| -> String {
            let mut s = String::new();
            for i in 0..n {
                s.push_str(&format!("100644 blob {content_oid}\tf-{i:05}-{long_pad}.txt\n"));
            }
            git_with_stdin(dir, &["mktree"], s.as_bytes())
        };
        let tb = mk_tree(&blob_a);
        // side A 与 side B 需基于同一个 base 分叉：把 side A 与 side B 都写成不同 OID 且父提交为 base
        let tc = mk_tree(&blob_b);
        let commit_of = |tree: &str, parent: Option<&str>| -> String {
            let mut cmd = Command::new("git");
            cmd.current_dir(dir).args(match parent {
                Some(p) => vec!["commit-tree", tree, "-p", p, "-m", "side"],
                None => vec!["commit-tree", tree, "-m", "base"],
            });
            #[cfg(target_os = "windows")]
            cmd.creation_flags(CREATE_NO_WINDOW);
            let out = cmd.output().unwrap();
            assert!(out.status.success());
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        let c_base = commit_of(&mk_tree(&git_with_stdin(dir, &["hash-object", "-w", "--stdin"], b"base\n")), None);
        let c_a = commit_of(&tb, Some(&c_base));
        let c_b = commit_of(&tc, Some(&c_base));

        // 直接验证 preview_merge 内部路径（26,000 文件 merge-tree 单次约 25~70s，不重复跑裸命令）：
        // 若未被 cap 且 code=1 则 clean 必为 false 且 truncated=false；一旦 cap 命中也绝不能判 clean=true。
        // 为确保测试真正覆盖 >4MiB 截断分支，要求 truncated=true（26,000 × 173B ≈ 4.29MiB > 4MiB）。
        let prev = preview_merge_with_timeout(&p, &c_a, &c_b, Duration::from_secs(240)).unwrap();
        assert!(!prev.clean, "P1-1 回归：超过 4MiB 的冲突预检绝不能判 clean=true");
        assert!(prev.truncated, "capped 或超时降级时必须标记 truncated=true");
        assert!(!prev.already_up_to_date);
    }

    // ---------- M5：工作区文件级状态解析（R1） ----------

    #[test]
    fn status_z_parses_plain_and_rename() {
        let raw: &[u8] = b"M  staged.txt\0 M unstaged.txt\0MM both.txt\0?? new.txt\0A  added.txt\0D  deleted.txt\0R  new-name.txt\0old-name.txt\0 R wt-new.txt\0wt-old.txt\0";
        let entries = parse_status_z(raw);
        assert_eq!(entries.len(), 8, "重命名只产出一条记录: {entries:?}");

        let find = |p: &str| entries.iter().find(|e| e.path == p).unwrap_or_else(|| panic!("missing {p} in {entries:?}"));

        let m_staged = find("staged.txt");
        assert_eq!((m_staged.index_status.as_str(), m_staged.worktree_status.as_str()), ("M", " "));
        assert_eq!(m_staged.old_path, None);

        let m_wt = find("unstaged.txt");
        assert_eq!((m_wt.index_status.as_str(), m_wt.worktree_status.as_str()), (" ", "M"));

        let mm = find("both.txt");
        assert_eq!((mm.index_status.as_str(), mm.worktree_status.as_str()), ("M", "M"));

        let untracked = find("new.txt");
        assert_eq!((untracked.index_status.as_str(), untracked.worktree_status.as_str()), ("?", "?"));
        assert_eq!(untracked.old_path, None);

        let added = find("added.txt");
        assert_eq!((added.index_status.as_str(), added.worktree_status.as_str()), ("A", " "));
        let deleted = find("deleted.txt");
        assert_eq!((deleted.index_status.as_str(), deleted.worktree_status.as_str()), ("D", " "));

        let renamed = find("new-name.txt");
        assert_eq!((renamed.index_status.as_str(), renamed.worktree_status.as_str()), ("R", " "));
        assert_eq!(renamed.old_path.as_deref(), Some("old-name.txt"));
        assert!(entries.iter().all(|e| e.path != "old-name.txt"), "旧路径不得单独成为一条记录");

        let wt_renamed = find("wt-new.txt");
        assert_eq!(wt_renamed.old_path.as_deref(), Some("wt-old.txt"));
        assert_eq!((wt_renamed.index_status.as_str(), wt_renamed.worktree_status.as_str()), (" ", "R"));
    }

    #[test]
    fn worktree_changes_real_status_rename_unborn_and_truncated() {
        // 真实仓库：重命名（staged）+ 未暂存修改 + 未跟踪，验证 -z 配对与状态字段
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();
        git(dir, &["mv", "hello.txt", "renamed.txt"]);
        fs::write(dir.join("renamed.txt"), "line1\nline2\nline3\nwt edit\n").unwrap();
        fs::write(dir.join("untracked file.txt"), "u\n").unwrap();
        let res = worktree_changes_inner(&p).unwrap();
        assert!(!res.head_unborn);
        assert!(!res.truncated);
        assert_eq!(res.staged_count, 1, "重命名已暂存条目应计为 1 个暂存文件");
        let ren = res.entries.iter().find(|e| e.path == "renamed.txt").expect("renamed entry");
        assert_eq!(ren.old_path.as_deref(), Some("hello.txt"));
        assert_eq!(ren.index_status, "R");
        assert_eq!(ren.worktree_status, "M");
        let untracked = res.entries.iter().find(|e| e.path == "untracked file.txt").expect("untracked entry");
        assert_eq!(untracked.index_status, "?");
        assert_eq!(untracked.worktree_status, "?");
        assert!(res.entries.iter().all(|e| e.path != "hello.txt"), "旧路径不单独出现");

        // 4MiB 级别截断：注入较小上限后应返回 truncated=true 且仍有部分条目（绝不报 Err）
        for i in 0..500usize {
            let name = format!("u{i:04}-{}.txt", "b".repeat(180));
            fs::write(dir.join(name), b"x\n").unwrap();
        }
        let capped = worktree_changes_with_limit(&p, 16 * 1024).expect("超上限 status 必须返回 Ok 部分结果");
        assert!(capped.truncated, "超过注入上限必须标记 truncated");
        assert!(!capped.entries.is_empty() && capped.entries.len() < 500);
        assert_eq!(capped.staged_count, 1, "截断时 staged_count 仍由 diff --cached 精确统计（重命名 1 项）");

        // 空仓库：head_unborn=true，暂存的新文件为 A （index 有值）
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let empty = std::env::temp_dir().join(format!("commitorbit-unborn-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&empty).unwrap();
        git(&empty, &["init", "-q", "-b", "main"]);
        fs::write(empty.join("first.txt"), "hello\n").unwrap();
        let empty_p = empty.to_string_lossy().to_string();
        let unborn = worktree_changes_inner(&empty_p).unwrap();
        assert!(unborn.head_unborn, "空仓库必须 head_unborn=true");
        assert_eq!(unborn.staged_count, 0, "空仓库无暂存文件");
        assert_eq!(unborn.entries.len(), 1);
        assert_eq!(unborn.entries[0].path, "first.txt");
        assert_eq!(unborn.entries[0].index_status, "?");
        git(&empty, &["add", "first.txt"]);
        let staged = worktree_changes_inner(&empty_p).unwrap();
        assert!(staged.head_unborn);
        assert_eq!(staged.staged_count, 1, "unborn 仓库暂存后由 diff --cached 正确计数");
        assert_eq!(staged.entries[0].index_status, "A");
        assert_eq!(staged.entries[0].worktree_status, " ");
        let _ = fs::remove_dir_all(&empty);
    }

    #[test]
    fn worktree_changes_truncated_staged_count_is_decoupled_from_entries() {
        // R9-4：截断导致 entries 只解析到部分记录时，staged_count 仍按 diff --cached 精确给出总数
        let tr = make_repo();
        let dir = &tr.path;
        let p = dir.to_string_lossy().to_string();
        fs::write(dir.join("a.txt"), "a staged\n").unwrap();
        fs::write(dir.join("b.txt"), "b staged\n").unwrap();
        git(dir, &["add", "a.txt", "b.txt"]);

        // 完整列表：2 项均为暂存
        let full = worktree_changes_inner(&p).unwrap();
        assert!(!full.truncated);
        assert_eq!(full.staged_count, 2);
        assert_eq!(full.entries.len(), 2);

        // 注入上限 10 字节（一条记录 `M  a.txt\0` 为 9 字节）：截断后 entries 只能解析出 1 条，
        // 但 staged_count 必须仍为 2（不随截断列表缩水）
        let partial = worktree_changes_with_limit(&p, 10).expect("截断仍返回 Ok");
        assert!(partial.truncated);
        assert_eq!(partial.entries.len(), 1, "截断后只解析出部分条目: {:?}", partial.entries);
        assert_eq!(partial.staged_count, 2, "staged_count 由 diff --cached 精确统计，不受列表截断影响");

        // 上限极小（2 字节，连一条完整记录都放不下）：entries 为空但 staged_count 仍正确，前端不会误禁用提交
        let empty_entries = worktree_changes_with_limit(&p, 2).expect("极小上限仍返回 Ok");
        assert!(empty_entries.truncated);
        assert!(empty_entries.entries.is_empty());
        assert_eq!(empty_entries.staged_count, 2);
    }
}
