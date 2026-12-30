//! M4 纯本地确定性归因算法（只读，不联网、不调用 LLM、不修改仓库任何引用或工作区）：
//! - M4-A `analyze_divergence`：merge-base + 两侧独有提交统计与列表（SHA 列表上限 5000 保护）
//! - M4-B `get_file_conflict_sides`：单文件相对 merge-base 的两侧 patch（target 侧 / source 侧），供前端区间重叠算法消费
//!
//! 子进程安全复用 ops.rs：stdin null、GIT_TERMINAL_PROMPT=0、隐藏窗口、超时 kill、双线程排空管道防死锁。

use serde::Serialize;

use crate::git_cli::validate_rev;
use crate::graph::AppState;
use crate::ops::{
    classify_failure, resolve_commit_checked, run_git_ops, run_git_strs, OpsError,
};
use std::time::Duration;

const SHORT_TIMEOUT: Duration = Duration::from_secs(8);
const OP_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_DIVERGENCE_LIST: usize = 5000;
const MAX_SIDE_STDOUT: usize = 12 * 1024 * 1024;
const MAX_SIDE_PATCH_BYTES: usize = 2 * 1024 * 1024;

// ---------- 数据结构 ----------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DivergenceResult {
    pub a_sha: String,
    pub b_sha: String,
    pub merge_base_sha: Option<String>,
    pub merge_base_subject: String,
    /// A（第一参数 / ① 侧）自共同祖先以来的独有提交 SHA（新→旧）
    pub ahead_shas: Vec<String>,
    /// B（第二参数 / ② 侧）自共同祖先以来的独有提交 SHA（新→旧）
    pub behind_shas: Vec<String>,
    /// 精确总数（不受列表 5000 条上限影响）
    pub ahead_count: usize,
    pub behind_count: usize,
    pub list_truncated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideFileDiff {
    pub sha: String,
    pub patch: String,
    pub additions: i64,
    pub deletions: i64,
    pub is_binary: bool,
    pub truncated: bool,
    pub change_type: String,
    pub old_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileConflictSides {
    pub file: String,
    pub merge_base: String,
    pub target_sha: String,
    pub source_sha: String,
    /// 目标分支（合入目的地，merge-base → target）
    pub target_side: SideFileDiff,
    /// 源分支（被合入方，merge-base → source）
    pub source_side: SideFileDiff,
}

// ---------- M4-A：分叉归因 ----------

fn count_revs(repo_path: &str, range: &str) -> Result<usize, OpsError> {
    let out = run_git_strs(
        repo_path,
        &["rev-list", "--count", range],
        SHORT_TIMEOUT,
        64 * 1024,
    )?;
    if out.code != 0 {
        return Err(OpsError::git(format!(
            "统计分叉提交数失败: {}",
            out.stderr
        )));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.trim()
        .parse::<usize>()
        .map_err(|e| OpsError::git(format!("解析提交计数失败: {e}")))
}

fn list_revs(repo_path: &str, range: &str) -> Result<Vec<String>, OpsError> {
    let cap = format!("-n {MAX_DIVERGENCE_LIST}");
    let out = run_git_strs(
        repo_path,
        &["rev-list", &cap, range],
        OP_TIMEOUT,
        4 * 1024 * 1024,
    )?;
    // cap 是固定字符串 "-n 5000"，不会含用户输入
    if out.code != 0 {
        return Err(OpsError::git(format!("读取分叉提交列表失败: {}", out.stderr)));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(text
        .lines()
        .map(str::trim)
        .filter(|l| l.len() == 40 && l.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_string)
        .collect())
}

pub(crate) fn analyze_divergence_inner(
    canonical_path: &str,
    a_rev: &str,
    b_rev: &str,
) -> Result<DivergenceResult, OpsError> {
    let a_sha = resolve_commit_checked(canonical_path, a_rev)?;
    let b_sha = resolve_commit_checked(canonical_path, b_rev)?;

    let mb_out = run_git_strs(
        canonical_path,
        &["merge-base", &a_sha, &b_sha],
        SHORT_TIMEOUT,
        64 * 1024,
    )?;
    let mb = String::from_utf8_lossy(&mb_out.stdout).trim().to_string();
    if mb_out.code == 1 {
        // 仅退出码 1 表示确实无共同祖先（无关历史），对象库损坏等 128+ 致命错误必须报错
        return Ok(DivergenceResult {
            a_sha,
            b_sha,
            merge_base_sha: None,
            merge_base_subject: String::new(),
            ahead_shas: Vec::new(),
            behind_shas: Vec::new(),
            ahead_count: 0,
            behind_count: 0,
            list_truncated: false,
        });
    }
    if mb_out.code != 0 || mb.len() != 40 || !mb.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(OpsError::git(format!(
            "查询 merge-base 失败 (exit {})：{}",
            mb_out.code,
            if mb_out.stderr.trim().is_empty() { "共同祖先输出异常或对象缺失" } else { mb_out.stderr.trim() }
        )));
    }

    let subj_out = run_git_strs(
        canonical_path,
        &["log", "-1", "--format=%s", &mb],
        SHORT_TIMEOUT,
        64 * 1024,
    )?;
    let merge_base_subject = String::from_utf8_lossy(&subj_out.stdout).trim().to_string();

    let range_a = format!("{mb}..{a_sha}");
    let range_b = format!("{mb}..{b_sha}");
    let ahead_count = count_revs(canonical_path, &range_a)?;
    let behind_count = count_revs(canonical_path, &range_b)?;
    let ahead_shas = if ahead_count > 0 {
        list_revs(canonical_path, &range_a)?
    } else {
        Vec::new()
    };
    let behind_shas = if behind_count > 0 {
        list_revs(canonical_path, &range_b)?
    } else {
        Vec::new()
    };
    let list_truncated = ahead_shas.len() < ahead_count || behind_shas.len() < behind_count;

    Ok(DivergenceResult {
        a_sha,
        b_sha,
        merge_base_sha: Some(mb),
        merge_base_subject,
        ahead_shas,
        behind_shas,
        ahead_count,
        behind_count,
        list_truncated,
    })
}

#[tauri::command]
pub async fn analyze_divergence(
    path: String,
    a: String,
    b: String,
) -> Result<DivergenceResult, OpsError> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_rev(&a).map_err(|m| OpsError::new("INVALID_REV", m))?;
        validate_rev(&b).map_err(|m| OpsError::new("INVALID_REV", m))?;
        let canonical = AppState::canonical_key(&path).map_err(OpsError::git)?;
        analyze_divergence_inner(&canonical, &a, &b)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

// ---------- M4-B：单文件两侧相对 merge-base 的 Diff ----------

fn validate_conflict_file(file: &str) -> Result<(), OpsError> {
    if file.trim().is_empty() {
        return Err(OpsError::new("INVALID_FILE", "冲突文件路径不能为空"));
    }
    if file.len() > 4096 || file.contains('\0') || file.contains('\n') || file.contains('\r') {
        return Err(OpsError::new("INVALID_FILE", "冲突文件路径含有非法字符或过长"));
    }
    Ok(())
}

fn parse_side_file_diff(sha: &str, raw: &[u8]) -> SideFileDiff {
    let text = String::from_utf8_lossy(raw);
    let mut is_binary = false;
    let mut change_type = "MODIFY".to_string();
    let mut old_path: Option<String> = None;
    let mut body_start: Option<usize> = None;
    let mut pos = 0usize;

    for line_raw in text.split_inclusive('\n') {
        let line = line_raw
            .strip_suffix('\n')
            .unwrap_or(line_raw)
            .trim_end_matches('\r');
        if line.starts_with("Binary files") || line.starts_with("GIT binary patch") {
            is_binary = true;
        } else if line.starts_with("new file mode") {
            change_type = "ADD".to_string();
        } else if line.starts_with("deleted file mode") {
            change_type = "DELETE".to_string();
        } else if let Some(from) = line.strip_prefix("rename from ") {
            change_type = "RENAME".to_string();
            old_path = Some(from.to_string());
        } else if line.starts_with("@@ ") && body_start.is_none() {
            body_start = Some(pos);
        }
        pos += line_raw.len();
    }

    let raw_body = match body_start {
        Some(s) => &text[s..],
        None => "",
    };
    let mut additions = 0i64;
    let mut deletions = 0i64;
    for line_raw in raw_body.split_inclusive('\n') {
        if line_raw.starts_with('+') {
            additions += 1;
        } else if line_raw.starts_with('-') {
            deletions += 1;
        }
    }

    let mut truncated = false;
    let patch = if is_binary {
        String::new()
    } else if raw_body.len() > MAX_SIDE_PATCH_BYTES {
        truncated = true;
        let mut end = MAX_SIDE_PATCH_BYTES;
        while end > 0 && !raw_body.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}\n... [单侧补丁过长已截断]", &raw_body[..end])
    } else {
        raw_body.to_string()
    };

    SideFileDiff {
        sha: sha.to_string(),
        patch,
        additions,
        deletions,
        is_binary,
        truncated,
        change_type,
        old_path,
    }
}

fn diff_side_file(
    repo_path: &str,
    base_sha: &str,
    tip_sha: &str,
    file: &str,
) -> Result<SideFileDiff, OpsError> {
    // --literal-pathspecs 确保形如 :(glob)* 或 !(...) 的文件名也被当普通字面路径处理；
    // `--` 之后的路径即便以 '-' 开头也不会被解析为命令行选项。
    let args = vec![
        "--literal-pathspecs".to_string(),
        "diff".to_string(),
        "--no-color".to_string(),
        "--no-ext-diff".to_string(),
        "-U3".to_string(),
        "-M".to_string(),
        base_sha.to_string(),
        tip_sha.to_string(),
        "--".to_string(),
        file.to_string(),
    ];
    let out = run_git_ops(repo_path, &args, OP_TIMEOUT, MAX_SIDE_STDOUT)?;
    if out.code != 0 {
        return Err(classify_failure("读取冲突文件两侧差异", &out));
    }
    Ok(parse_side_file_diff(tip_sha, &out.stdout))
}

pub(crate) fn get_file_conflict_sides_inner(
    canonical_path: &str,
    base_rev: Option<&str>,
    target_rev: &str,
    source_rev: &str,
    file: &str,
) -> Result<FileConflictSides, OpsError> {
    validate_conflict_file(file)?;
    validate_rev(target_rev).map_err(|m| OpsError::new("INVALID_REV", m))?;
    validate_rev(source_rev).map_err(|m| OpsError::new("INVALID_REV", m))?;
    let target_sha = resolve_commit_checked(canonical_path, target_rev)?;
    let source_sha = resolve_commit_checked(canonical_path, source_rev)?;

    let merge_base = match base_rev.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => {
            validate_rev(b).map_err(|m| OpsError::new("INVALID_REV", m))?;
            resolve_commit_checked(canonical_path, b)?
        }
        None => {
            let mb_out = run_git_strs(
                canonical_path,
                &["merge-base", &target_sha, &source_sha],
                SHORT_TIMEOUT,
                64 * 1024,
            )?;
            let mb = String::from_utf8_lossy(&mb_out.stdout).trim().to_string();
            if mb_out.code != 0 || mb.len() != 40 {
                if mb_out.code != 1 {
                    return Err(OpsError::git(format!(
                        "查询共同祖先 (merge-base) 失败 (exit {})：{}",
                        mb_out.code, mb_out.stderr
                    )));
                }
                return Err(OpsError::git(
                    "目标与源分支没有共同祖先 (merge-base)，无法进行行级归因对比。",
                ));
            }
            mb
        }
    };

    let target_side = diff_side_file(canonical_path, &merge_base, &target_sha, file)?;
    let source_side = diff_side_file(canonical_path, &merge_base, &source_sha, file)?;

    Ok(FileConflictSides {
        file: file.to_string(),
        merge_base,
        target_sha,
        source_sha,
        target_side,
        source_side,
    })
}

#[tauri::command]
pub async fn get_file_conflict_sides(
    path: String,
    base: Option<String>,
    target: String,
    source: String,
    file: String,
) -> Result<FileConflictSides, OpsError> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = AppState::canonical_key(&path).map_err(OpsError::git)?;
        get_file_conflict_sides_inner(&canonical, base.as_deref(), &target, &source, &file)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::tests::{git_ok, make_temp_repo};
    use std::fs;

    #[test]
    fn m4a_divergence_counts_and_merge_base() {
        let tr = make_temp_repo("m4a-div");
        let p = tr.path.to_string_lossy().to_string();
        let base_sha = git_ok(&tr.path, &["merge-base", "main", "dev"]);

        // main 侧再加 2 个提交，dev 侧原有 1 个提交
        fs::write(tr.path.join("m1.txt"), "m1\n").unwrap();
        git_ok(&tr.path, &["add", "m1.txt"]);
        git_ok(&tr.path, &["commit", "-qm", "main extra 1"]);
        fs::write(tr.path.join("m2.txt"), "m2\n").unwrap();
        git_ok(&tr.path, &["add", "m2.txt"]);
        git_ok(&tr.path, &["commit", "-qm", "main extra 2"]);

        let d = analyze_divergence_inner(&p, "main", "dev").unwrap();
        assert_eq!(d.merge_base_sha.as_deref(), Some(base_sha.as_str()));
        assert_eq!(d.merge_base_subject, "c1 base");
        assert_eq!(d.ahead_count, 2, "main 独有 2 个提交");
        assert_eq!(d.behind_count, 1, "dev 独有 1 个提交");
        assert_eq!(d.ahead_shas.len(), 2);
        assert_eq!(d.behind_shas.len(), 1);
        assert!(!d.list_truncated);

        // 互换顺序后两侧计数对调
        let rev = analyze_divergence_inner(&p, "dev", "main").unwrap();
        assert_eq!(rev.ahead_count, 1);
        assert_eq!(rev.behind_count, 2);

        // 祖先关系：main 包含 dev？此处 dev 不在 main 祖先链，换用 dev~1 不行，直接用 base_sha..main
        let linear = analyze_divergence_inner(&p, "main", &base_sha).unwrap();
        assert_eq!(linear.ahead_count, 2);
        assert_eq!(linear.behind_count, 0);
        assert_eq!(linear.merge_base_sha.as_deref(), Some(base_sha.as_str()));

        // 参数注入拦截：以 '-' 开头的 rev 必须拒绝
        let err = analyze_divergence_inner(&p, "--all", "dev").unwrap_err();
        assert_eq!(err.code, "INVALID_REV");

        // 无关历史：orphan 分支无 merge-base，返回 merge_base_sha = None 而非 panic
        git_ok(&tr.path, &["checkout", "-q", "--orphan", "orphan-x"]);
        fs::write(tr.path.join("orphan.txt"), "o\n").unwrap();
        git_ok(&tr.path, &["add", "orphan.txt"]);
        git_ok(&tr.path, &["commit", "-qm", "orphan root"]);
        let unrel = analyze_divergence_inner(&p, "main", "orphan-x").unwrap();
        assert!(unrel.merge_base_sha.is_none(), "无关历史 mergeBaseSha 应为 null");
    }

    #[test]
    fn m4b_file_sides_and_special_filenames() {
        let tr = make_temp_repo("m4b-sides");
        let p = tr.path.to_string_lossy().to_string();

        // main 侧改第 1 行 + 新增一行；dev 侧已有改动，再额外修改第 2 行
        fs::write(tr.path.join("shared.txt"), "main-line\nbase keep\nextra main\n").unwrap();
        git_ok(&tr.path, &["commit", "-qam", "main edit"]);

        git_ok(&tr.path, &["checkout", "-q", "dev"]);
        fs::write(tr.path.join("shared.txt"), "dev-line-2\nkeep\n").unwrap();
        git_ok(&tr.path, &["commit", "-qam", "dev edit2"]);
        git_ok(&tr.path, &["checkout", "-q", "main"]);

        let sides = get_file_conflict_sides_inner(&p, None, "main", "dev", "shared.txt").unwrap();
        assert_eq!(sides.merge_base.len(), 40);
        assert!(!sides.target_side.is_binary && !sides.source_side.is_binary);
        assert!(sides.target_side.patch.contains("+main-line") && sides.target_side.patch.contains("-base-line"));
        assert!(sides.target_side.patch.contains("+extra main"));
        assert!(sides.source_side.patch.contains("+dev-line") && sides.source_side.patch.contains("-base-line"));
        assert_eq!(sides.target_side.additions, 3);
        assert_eq!(sides.target_side.deletions, 2);

        // 特殊文件名：以 '-' 开头 + 空格 + 通配符括号（Windows 合法），均须按字面路径安全处理
        let weird_name = "-dash [x] (1).txt";
        fs::write(tr.path.join(weird_name), "one\ntwo\n").unwrap();
        git_ok(&tr.path, &["add", "--", weird_name]);
        git_ok(&tr.path, &["commit", "-qm", "add weird on main"]);
        git_ok(&tr.path, &["checkout", "-q", "dev"]);
        fs::write(tr.path.join(weird_name), "one-dev\ntwo\n").unwrap();
        git_ok(&tr.path, &["add", "--", weird_name]);
        git_ok(&tr.path, &["commit", "-qm", "add weird on dev"]);
        git_ok(&tr.path, &["checkout", "-q", "main"]);

        // 注意：main 上的 weird 文件是在 merge-base 之后新增的，双方都在 merge-base 后新增同一文件（add/add）
        let weird_sides = get_file_conflict_sides_inner(&p, None, "main", "dev", weird_name).unwrap();
        assert_eq!(weird_sides.target_side.change_type, "ADD");
        assert_eq!(weird_sides.source_side.change_type, "ADD");
        assert!(weird_sides.target_side.additions >= 2);
        assert!(weird_sides.source_side.additions >= 2);

        // 空 base 参数走自动 merge-base；显式传空文件/带 NUL 文件拒绝
        let empty_b = get_file_conflict_sides_inner(&p, Some(""), "main", "dev", weird_name).unwrap();
        assert_eq!(empty_b.merge_base.len(), 40);
        assert_eq!(
            get_file_conflict_sides_inner(&p, None, "main", "dev", "").unwrap_err().code,
            "INVALID_FILE"
        );
        assert_eq!(
            get_file_conflict_sides_inner(&p, None, "-bad", "dev", "shared.txt").unwrap_err().code,
            "INVALID_REV"
        );

        // 二进制文件识别（含 NUL 字节）
        fs::write(tr.path.join("bin.dat"), b"abc\0def\n").unwrap();
        git_ok(&tr.path, &["add", "bin.dat"]);
        git_ok(&tr.path, &["commit", "-qm", "bin main"]);
        git_ok(&tr.path, &["checkout", "-q", "dev"]);
        fs::write(tr.path.join("bin.dat"), b"xyz\0qwe\n").unwrap();
        git_ok(&tr.path, &["add", "bin.dat"]);
        git_ok(&tr.path, &["commit", "-qm", "bin dev"]);
        git_ok(&tr.path, &["checkout", "-q", "main"]);
        let bin_sides = get_file_conflict_sides_inner(&p, None, "main", "dev", "bin.dat").unwrap();
        assert!(bin_sides.target_side.is_binary && bin_sides.source_side.is_binary);
    }
}
