//! M3 本地 Git 写操作闭环与安全网（分支/标签/检出、Undo 快照、冲突来源定位）。
//! 全部走 git CLI 子进程：stdin 关闭、禁终端提示、禁编辑器弹窗、Windows 隐藏窗口、超时 kill，
//! 并在 spawn_blocking 中执行。测试写操作只在 std::env::temp_dir() 临时仓库运行。

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde::Serialize;
use tauri::State;

use crate::git_cli::{
    is_head_unborn, parse_numstat_z_vec, resolve_commit, validate_rev, worktree_changes_inner, WorktreeChanges,
};
use crate::graph::{AppState, RepoInfo};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const OP_TIMEOUT: Duration = Duration::from_secs(25);
const SHORT_TIMEOUT: Duration = Duration::from_secs(8);
/// M5：提交可能触发较慢的 pre-commit / commit-msg hooks，单独给足 60 秒
const COMMIT_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_COMMIT_MESSAGE_CHARS: usize = 4000;
const MAX_UNDO_ENTRIES: usize = 50;

// ---------- 数据结构 ----------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpsError {
    pub code: String,
    pub message: String,
    pub files: Vec<String>,
    pub stderr: Option<String>,
}

impl OpsError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            files: Vec::new(),
            stderr: None,
        }
    }

    pub fn git(message: impl Into<String>) -> Self {
        Self::new("GIT_ERROR", message)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefSnapshot {
    pub ref_full_name: String,
    pub old_oid: Option<String>,
    pub new_oid: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoEntry {
    pub id: u64,
    pub label: String,
    pub kind: String, // switch | ref-update
    pub prev_head_ref: Option<String>,
    pub prev_head_oid: Option<String>,
    /// 本工具操作完成后预期的 HEAD 分支引用与提交，Undo 前校验外部未漂移
    pub expected_head_ref: Option<String>,
    pub expected_head_oid: Option<String>,
    pub changes: Vec<RefSnapshot>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    pub info: RepoInfo,
    pub changes: WorktreeChanges,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDone {
    pub info: RepoInfo,
    pub oid: String,
    pub subject: String,
    pub files: usize,
    pub insertions: usize,
    pub deletions: usize,
    /// 提交后检测到外部并发修改 HEAD/分支时给出说明（此时不登记撤销条目，避免回退误伤外部提交）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

pub(crate) struct CmdOut {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub code: i32,
}

// ---------- 安全子进程执行器 ----------

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            } else {
                // 跳过单个 ESC 转义序列字符
                let _ = chars.next();
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn trim_cap(mut s: String, max_chars: usize) -> String {
    if s.chars().count() > max_chars {
        s = s.chars().take(max_chars).collect::<String>() + "\n…（输出过长已截断）";
    }
    s
}

/// 读取管道但只保留前 max_store 字节，继续排空剩余输出防止子进程因管道写满而阻塞。
fn spawn_pipe_drain<R: Read + Send + 'static>(mut pipe: R, max_store: usize) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut stored = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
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

pub(crate) fn run_git_ops(
    repo_path: &str,
    args: &[String],
    timeout: Duration,
    max_stdout: usize,
) -> Result<CmdOut, OpsError> {
    run_git_ops_inner(repo_path, args, timeout, max_stdout, None)
}

/// 与 `run_git_ops` 相同，但把 `stdin_data` 写入子进程标准输入（如 `git commit -F -` 提交信息走 stdin，避免命令行参数长度/编码限制）。
pub(crate) fn run_git_ops_with_stdin(
    repo_path: &str,
    args: &[String],
    timeout: Duration,
    max_stdout: usize,
    stdin_data: &[u8],
) -> Result<CmdOut, OpsError> {
    run_git_ops_inner(repo_path, args, timeout, max_stdout, Some(stdin_data))
}

fn run_git_ops_inner(
    repo_path: &str,
    args: &[String],
    timeout: Duration,
    max_stdout: usize,
    stdin_data: Option<&[u8]>,
) -> Result<CmdOut, OpsError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(repo_path)
        .args(["--no-pager", "-c", "core.quotepath=false", "-c", "color.ui=false"])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .env("LC_ALL", "C");
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| OpsError::git(format!("无法启动 git（请确认 Git 已安装并在 PATH 中）: {e}")))?;

    // stdin 写入放在独立线程：数据量很小（提交信息 ≤ 4000 字符），写完后 drop 关闭管道即 EOF；
    // 子进程提前退出或超时被杀时写入失败直接忽略，不会阻塞主循环的超时轮询。
    if let Some(data) = stdin_data {
        if let Some(mut pipe) = child.stdin.take() {
            let owned = data.to_vec();
            std::thread::spawn(move || {
                use std::io::Write;
                let _ = pipe.write_all(&owned);
                let _ = pipe.flush();
            });
        }
    }

    let out_pipe = child.stdout.take().ok_or_else(|| OpsError::git("无法读取 git stdout"))?;
    let err_pipe = child.stderr.take().ok_or_else(|| OpsError::git("无法读取 git stderr"))?;
    let out_handle = spawn_pipe_drain(out_pipe, max_stdout);
    let err_handle = spawn_pipe_drain(err_pipe, 256 * 1024);

    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if started.elapsed() >= timeout {
                    crate::git_cli::kill_process_tree(&mut child);
                    timed_out = true;
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                crate::git_cli::kill_process_tree(&mut child);
                return Err(OpsError::git(format!("等待 git 进程结束失败: {e}")));
            }
        }
    };

    // 超时路径下 drain 线程若因外部残留句柄未 EOF 也不阻塞主流程 join
    let out_bytes_res = join_with_timeout(out_handle, if timed_out { Duration::from_millis(300) } else { Duration::from_secs(5) });
    let err_bytes_res = join_with_timeout(err_handle, Duration::from_secs(5));
    let err_bytes = err_bytes_res.unwrap_or_default();
    let stderr_final = trim_cap(strip_ansi(&String::from_utf8_lossy(&err_bytes)).trim().to_string(), 4000);
    let out_bytes = out_bytes_res.unwrap_or_default();

    if timed_out {
        let stderr = stderr_final;
        return Err(OpsError::new(
            "TIMEOUT",
            format!(
                "Git 命令超过 {} 秒未完成，已强制终止子进程（可能是 hooks 卡住或签名/凭据弹窗被拦截）。{}",
                timeout.as_secs(),
                if stderr.is_empty() { String::new() } else { format!("\nGit 输出：{stderr}") }
            ),
        ));
    }

    Ok(CmdOut {
        stdout: out_bytes,
        stderr: stderr_final,
        code: status.and_then(|s| s.code()).unwrap_or(-1),
    })
}

/// 有界等待后台管道排空线程，防止极端情况下孙进程残留导致主流程无限 join。
fn join_with_timeout<T: Send + 'static>(
    handle: std::thread::JoinHandle<T>,
    timeout: Duration,
) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(handle.join());
    });
    rx.recv_timeout(timeout).ok().and_then(|r| r.ok())
}

pub(crate) fn run_git_strs(
    repo_path: &str,
    args: &[&str],
    timeout: Duration,
    max_stdout: usize,
) -> Result<CmdOut, OpsError> {
    let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    run_git_ops(repo_path, &owned, timeout, max_stdout)
}

fn parse_overwritten_files(stderr: &str) -> Vec<String> {
    let mut files = Vec::new();
    let mut collecting = false;
    for raw in stderr.lines() {
        let line = raw.trim_end_matches('\r');
        if line.contains("would be overwritten by") {
            collecting = true;
            continue;
        }
        if collecting {
            if line.starts_with('\t') || line.starts_with("  ") {
                let p = line.trim();
                if !p.is_empty() {
                    files.push(p.to_string());
                    if files.len() >= 200 {
                        break;
                    }
                }
            } else {
                collecting = false;
            }
        }
    }
    files
}

pub(crate) fn classify_failure(context: &str, out: &CmdOut) -> OpsError {
    let stderr = trim_cap(strip_ansi(&out.stderr).trim().to_string(), 4000);
    let lower = stderr.to_lowercase();

    if stderr.contains("would be overwritten by")
        || (stderr.contains("Your local changes") && stderr.contains("commit your changes"))
    {
        let files = parse_overwritten_files(&stderr);
        let message = if files.is_empty() {
            format!("{context}已取消：当前未提交改动会被覆盖，请先提交或 stash 后再操作。")
        } else {
            let preview = files.iter().take(10).cloned().collect::<Vec<_>>().join("\n  · ");
            let more = if files.len() > 10 { format!("\n  … 共 {} 个文件", files.len()) } else { String::new() };
            format!("{context}已取消：切换会覆盖以下文件的未提交修改，请先提交或 stash。\n  · {preview}{more}")
        };
        let mut err = OpsError::new("WORKTREE_DIRTY_CONFLICT", message);
        err.files = files;
        err.stderr = Some(stderr);
        return err;
    }

    let is_lock = ((stderr.contains("index.lock") || lower.contains(".git/refs"))
        && (lower.contains("file exists") || lower.contains("another git process")))
        || lower.contains("another git process seems to be running");
    if is_lock {
        let mut err = OpsError::new(
            "INDEX_LOCKED",
            format!("另一个 Git 进程正在操作该仓库（锁文件占用），请稍后重试。\n{stderr}"),
        );
        err.stderr = Some(stderr);
        return err;
    }

    if lower.contains("invalid reference") || lower.contains("not a valid ref") {
        let mut err = OpsError::new("INVALID_REV", format!("{context}失败：目标分支或提交不存在。\n{stderr}"));
        err.stderr = Some(stderr);
        return err;
    }

    if stderr.contains("already exists") {
        let mut err = OpsError::new("REF_EXISTS", format!("{context}失败：同名分支或标签已存在，请换一个名称。"));
        err.stderr = Some(stderr);
        return err;
    }

    let message = if stderr.is_empty() {
        format!("{context}失败（退出码 {}），无 stderr 输出", out.code)
    } else {
        format!("{context}失败：\n{stderr}")
    };
    let mut err = OpsError::git(message);
    err.stderr = Some(stderr);
    err
}

// ---------- 校验与快照辅助 ----------

fn basic_no_dash_name(name: &str, kind_label: &str) -> Result<(), OpsError> {
    if name.is_empty() || name.trim() != name {
        return Err(OpsError::new("INVALID_REF_NAME", format!("{kind_label}不能为空，也不能包含首尾空格")));
    }
    if name.starts_with('-') {
        return Err(OpsError::new("INVALID_REF_NAME", format!("{kind_label}不能以 '-' 开头（防参数注入）")));
    }
    if name.contains('\0') || name.contains('\n') || name.contains('\r') || name.contains("@{") {
        return Err(OpsError::new("INVALID_REF_NAME", format!("非法的{kind_label}: {name}")));
    }
    Ok(())
}

pub(crate) fn validate_branch_name(repo_path: &str, name: &str) -> Result<(), OpsError> {
    basic_no_dash_name(name, "分支名")?;
    let out = run_git_strs(
        repo_path,
        &["check-ref-format", "--branch", name],
        SHORT_TIMEOUT,
        64 * 1024,
    )?;
    if out.code != 0 {
        let detail = out.stderr.trim();
        return Err(OpsError::new(
            "INVALID_REF_NAME",
            if detail.is_empty() {
                format!("非法的分支名 '{name}'")
            } else {
                format!("非法的分支名 '{name}'：{detail}")
            },
        ));
    }
    Ok(())
}

fn validate_tag_name(repo_path: &str, name: &str) -> Result<(), OpsError> {
    basic_no_dash_name(name, "标签名")?;
    if name.contains(' ') || name.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(OpsError::new("INVALID_REF_NAME", format!("标签名不能包含空白或控制字符: {name}")));
    }
    let full = format!("refs/tags/{name}");
    let out = run_git_strs(repo_path, &["check-ref-format", &full], SHORT_TIMEOUT, 64 * 1024)?;
    if out.code != 0 {
        return Err(OpsError::new("INVALID_REF_NAME", format!("非法的标签名 '{name}'")));
    }
    Ok(())
}

pub(crate) fn resolve_commit_checked(repo_path: &str, rev: &str) -> Result<String, OpsError> {
    validate_rev(rev).map_err(|m| OpsError::new("INVALID_REV", m))?;
    resolve_commit(repo_path, rev).map_err(|m| OpsError::new("INVALID_REV", m))
}

fn head_snapshot(repo_path: &str) -> (Option<String>, Option<String>) {
    let sym = run_git_strs(repo_path, &["symbolic-ref", "-q", "HEAD"], SHORT_TIMEOUT, 64 * 1024).ok();
    let head_ref = sym
        .filter(|o| o.code == 0)
        .and_then(|o| {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if s.is_empty() { None } else { Some(s) }
        });
    let oid_out = run_git_strs(repo_path, &["rev-parse", "--verify", "HEAD^{commit}"], SHORT_TIMEOUT, 64 * 1024).ok();
    let head_oid = oid_out
        .filter(|o| o.code == 0)
        .and_then(|o| {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if s.len() == 40 { Some(s) } else { None }
        });
    (head_ref, head_oid)
}

/// HEAD 为符号引用（指向某个分支）时返回完整引用名；游离 HEAD（或读取失败）返回 None。
fn symbolic_head_ref(repo_path: &str) -> Option<String> {
    let out = run_git_strs(repo_path, &["symbolic-ref", "-q", "HEAD"], SHORT_TIMEOUT, 64 * 1024).ok()?;
    if out.code != 0 {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

fn short_ref_display(full: &Option<String>) -> String {
    full.as_deref()
        .map(|s| s.strip_prefix("refs/heads/").unwrap_or(s).to_string())
        .unwrap_or_else(|| "游离 HEAD".to_string())
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn push_undo_entry(st: &AppState, canonical_path: &str, mut entry: UndoEntry) {
    entry.id = st.undo_seq.fetch_add(1, Ordering::Relaxed) + 1;
    entry.created_at = now_millis();
    if let Ok(mut map) = st.undo_stacks.lock() {
        let stack = map.entry(canonical_path.to_string()).or_default();
        stack.push_back(entry);
        while stack.len() > MAX_UNDO_ENTRIES {
            stack.pop_front();
        }
    }
}

/// 校验仓库已在工作台中打开（切回压测模式 / 未打开仓库时拒绝一切写命令）
fn require_open_session(st: &AppState, path: &str) -> Result<String, OpsError> {
    let canonical = AppState::canonical_key(path).map_err(OpsError::git)?;
    if !st.has_session(&canonical) {
        return Err(OpsError::new(
            "SESSION_NOT_FOUND",
            "当前仓库未在工作台会话中打开（或已切回压测模式），已拒绝执行写操作。请先打开本地仓库。",
        ));
    }
    Ok(canonical)
}

// ---------- M3-A：分支 / 标签创建与检出 ----------

pub(crate) fn create_branch_inner(
    st: &AppState,
    canonical_path: &str,
    name: &str,
    start_point: Option<String>,
    checkout: bool,
) -> Result<RepoInfo, OpsError> {
    validate_branch_name(canonical_path, name)?;
    let sp_rev = start_point
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD");
    let start_sha = resolve_commit_checked(canonical_path, sp_rev)?;

    let (prev_head_ref, prev_head_oid) = head_snapshot(canonical_path);
    let args: Vec<String> = if checkout {
        vec!["switch".into(), "-c".into(), name.to_string(), start_sha.clone()]
    } else {
        vec!["branch".into(), name.to_string(), start_sha.clone()]
    };
    let ctx = if checkout { format!("创建并切换分支 {name}") } else { format!("创建分支 {name}") };
    let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
    if out.code != 0 {
        return Err(classify_failure(&ctx, &out));
    }

    let (expected_head_ref, expected_head_oid) = if checkout {
        head_snapshot(canonical_path)
    } else {
        (None, None)
    };
    let full_ref = format!("refs/heads/{name}");
    push_undo_entry(
        st,
        canonical_path,
        UndoEntry {
            id: 0,
            label: if checkout { format!("创建并切换到 {name}") } else { format!("新建分支 {name}") },
            kind: if checkout { "switch".to_string() } else { "ref-update".to_string() },
            prev_head_ref,
            prev_head_oid,
            expected_head_ref,
            expected_head_oid,
            changes: vec![RefSnapshot {
                ref_full_name: full_ref,
                old_oid: None,
                new_oid: Some(start_sha),
            }],
            created_at: 0,
        },
    );

    st.reload_info(canonical_path).map_err(OpsError::git)
}

pub(crate) fn switch_branch_inner(
    st: &AppState,
    canonical_path: &str,
    name: &str,
    detach: bool,
) -> Result<RepoInfo, OpsError> {
    basic_no_dash_name(name, "检出目标")?;
    let (prev_head_ref, prev_head_oid) = head_snapshot(canonical_path);
    let from_label = match &prev_head_ref {
        Some(r) => short_ref_display(&Some(r.clone())),
        None => prev_head_oid.as_deref().map(|s| s.chars().take(7).collect()).unwrap_or_else(|| "空仓库".into()),
    };

    let (args, label): (Vec<String>, String) = if detach {
        let sha = resolve_commit_checked(canonical_path, name)?;
        let short: String = sha.chars().take(7).collect();
        (
            vec!["switch".into(), "--detach".into(), sha],
            format!("游离检出 {from_label} → {short}"),
        )
    } else {
        validate_branch_name(canonical_path, name)?;
        (
            vec!["switch".into(), name.to_string()],
            format!("切换分支 {from_label} → {name}"),
        )
    };

    let ctx = if detach { format!("游离 HEAD 检出 '{name}'") } else { format!("切换到分支 '{name}'") };
    let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
    if out.code != 0 {
        return Err(classify_failure(&ctx, &out));
    }

    let (expected_head_ref, expected_head_oid) = head_snapshot(canonical_path);
    push_undo_entry(
        st,
        canonical_path,
        UndoEntry {
            id: 0,
            label,
            kind: "switch".to_string(),
            prev_head_ref,
            prev_head_oid,
            expected_head_ref,
            expected_head_oid,
            changes: Vec::new(),
            created_at: 0,
        },
    );

    st.reload_info(canonical_path).map_err(OpsError::git)
}

pub(crate) fn create_tag_inner(
    st: &AppState,
    canonical_path: &str,
    name: &str,
    target_sha: &str,
    message: Option<String>,
) -> Result<RepoInfo, OpsError> {
    validate_tag_name(canonical_path, name)?;
    let commit_sha = resolve_commit_checked(canonical_path, target_sha)?;
    let msg_clean = message.as_deref().map(str::trim).filter(|m| !m.is_empty());
    if let Some(m) = msg_clean {
        if m.contains('\0') || m.chars().count() > 2000 {
            return Err(OpsError::new("INVALID_REF_NAME", "附注标签说明过长（上限 2000 字符）或包含非法 NUL 字符"));
        }
    }

    let (prev_head_ref, prev_head_oid) = head_snapshot(canonical_path);
    let args: Vec<String> = match msg_clean {
        Some(m) => vec!["tag".into(), "-a".into(), name.to_string(), commit_sha.clone(), "-m".into(), m.to_string()],
        None => vec!["tag".into(), name.to_string(), commit_sha.clone()],
    };
    let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
    if out.code != 0 {
        return Err(classify_failure(&format!("创建标签 {name}"), &out));
    }

    // 附注标签 ref 指向 tag 对象 OID，而非 commit OID；CAS 删除必须用真实 ref OID
    let ref_full = format!("refs/tags/{name}");
    let ref_oid_out = run_git_strs(canonical_path, &["rev-parse", "--verify", &ref_full], SHORT_TIMEOUT, 64 * 1024)?;
    if ref_oid_out.code != 0 {
        return Err(OpsError::git(format!("标签已创建，但读取标签引用失败: {}", ref_oid_out.stderr)));
    }
    let ref_oid = String::from_utf8_lossy(&ref_oid_out.stdout).trim().to_string();

    push_undo_entry(
        st,
        canonical_path,
        UndoEntry {
            id: 0,
            label: format!("新建标签 {name}"),
            kind: "ref-update".to_string(),
            prev_head_ref,
            prev_head_oid,
            expected_head_ref: None,
            expected_head_oid: None,
            changes: vec![RefSnapshot {
                ref_full_name: ref_full,
                old_oid: None,
                new_oid: Some(ref_oid),
            }],
            created_at: 0,
        },
    );

    st.reload_info(canonical_path).map_err(OpsError::git)
}

// ---------- Tauri IPC 命令 ----------

// ---------- M3-B：全局 Undo 快照（仅撤销本工具发起的写操作） ----------

fn validate_internal_ref_name(ref_full_name: &str) -> Result<(), OpsError> {
    // 游离 HEAD 上的提交撤销以 "HEAD" 作为移动目标（配合 update-ref --no-deref，不会顺着 HEAD 动分支）
    if ref_full_name == "HEAD" {
        return Ok(());
    }
    if !ref_full_name.starts_with("refs/")
        || ref_full_name.starts_with('-')
        || ref_full_name.contains('\0')
        || ref_full_name.contains('\n')
        || ref_full_name.contains('\r')
        || ref_full_name.contains("..")
        || ref_full_name.chars().any(char::is_whitespace)
    {
        return Err(OpsError::git(format!("内部撤销记录包含非法引用名: {ref_full_name}")));
    }
    Ok(())
}

fn validate_hex_oid(oid: &str) -> Result<(), OpsError> {
    if oid.len() != 40 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(OpsError::git(format!("内部撤销记录包含非法对象 OID: {oid}")));
    }
    Ok(())
}

fn read_ref_oid(repo_path: &str, ref_full_name: &str) -> Result<Option<String>, OpsError> {
    validate_internal_ref_name(ref_full_name)?;
    let out = run_git_strs(repo_path, &["rev-parse", "--verify", ref_full_name], SHORT_TIMEOUT, 64 * 1024)?;
    if out.code != 0 {
        return Ok(None);
    }
    let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(if oid.is_empty() { None } else { Some(oid) })
}

fn cas_conflict_error(snap: &RefSnapshot, current: Option<&str>) -> OpsError {
    let subject = if snap.ref_full_name == "HEAD" {
        "HEAD 已不在待撤销的游离提交上（可能已切换到分支或外部已有新提交）"
    } else if snap.ref_full_name.starts_with("refs/heads/") {
        "分支在你操作后又有新提交（或分支指针被外部移动）"
    } else {
        "标签/引用在你操作后已被外部修改"
    };
    let mut err = OpsError::new(
        "CAS_CONFLICT",
        format!(
            "{subject}，直接回退可能丢失外部新提交，已取消。\n引用：{}\n当前指向：{}\n操作后记录值：{}",
            snap.ref_full_name,
            current.unwrap_or("（已被删除）"),
            snap.new_oid.as_deref().unwrap_or("（无）")
        ),
    );
    err.stderr = None;
    err
}

/// 回退前预检：当前引用值必须仍等于本工具操作后的 new_oid
fn check_snapshot_cas(repo_path: &str, snap: &RefSnapshot) -> Result<(), OpsError> {
    let cur = read_ref_oid(repo_path, &snap.ref_full_name)?;
    if cur != snap.new_oid {
        return Err(cas_conflict_error(snap, cur.as_deref()));
    }
    Ok(())
}

/// 实际执行原子 update-ref CAS 回退（第三个参数为 Git 的期望值）
fn apply_snapshot_undo(repo_path: &str, snap: &RefSnapshot) -> Result<(), OpsError> {
    let expected_new = snap.new_oid.as_deref().ok_or_else(|| OpsError::git("撤销记录缺少 new_oid，无法执行 CAS 回退"))?;
    validate_hex_oid(expected_new)?;
    let out = if snap.ref_full_name == "HEAD" {
        // R9-1：--no-deref 会直接覆盖 .git/HEAD。执行前再次确认 HEAD 仍为游离（防预检与执行之间的竞态）：
        // 若 HEAD 已是符号引用，绝不能用 --no-deref 改写它，直接按 HEAD_DRIFTED 取消且不动任何引用。
        if let Some(sym_ref) = symbolic_head_ref(repo_path) {
            return Err(OpsError::new(
                "HEAD_DRIFTED",
                format!(
                    "当前 HEAD 已指向分支 {}（不再是游离 HEAD），直接改写会破坏分支引用，已取消本次撤销且未改动任何引用。",
                    sym_ref.strip_prefix("refs/heads/").unwrap_or(&sym_ref)
                ),
            ));
        }
        // 游离 HEAD 回退必须带 --no-deref：普通 update-ref HEAD 会顺着符号引用移动其指向的分支
        let old = snap
            .old_oid
            .as_deref()
            .ok_or_else(|| OpsError::git("撤销记录缺少 old_oid，无法回退游离 HEAD"))?;
        validate_hex_oid(old)?;
        run_git_strs(
            repo_path,
            &["update-ref", "--no-deref", "HEAD", old, expected_new],
            OP_TIMEOUT,
            2 * 1024 * 1024,
        )?
    } else {
        match snap.old_oid.as_deref() {
            Some(old) => {
                validate_hex_oid(old)?;
                run_git_strs(
                    repo_path,
                    &["update-ref", &snap.ref_full_name, old, expected_new],
                    OP_TIMEOUT,
                    2 * 1024 * 1024,
                )?
            }
            None => run_git_strs(
                repo_path,
                &["update-ref", "-d", &snap.ref_full_name, expected_new],
                OP_TIMEOUT,
                2 * 1024 * 1024,
            )?,
        }
    };
    if out.code != 0 {
        // CAS 值不匹配导致的 cannot lock ref 与普通锁占用区分开
        if out.stderr.contains("is at") && out.stderr.contains("expected") {
            let cur = read_ref_oid(repo_path, &snap.ref_full_name).unwrap_or(None);
            return Err(cas_conflict_error(snap, cur.as_deref()));
        }
        return Err(classify_failure("撤销引用变更", &out));
    }
    Ok(())
}

fn undo_switch_head(repo_path: &str, prev_head_ref: &Option<String>, prev_head_oid: &Option<String>) -> Result<(), OpsError> {
    let out = if let Some(full_ref) = prev_head_ref {
        let branch = full_ref.strip_prefix("refs/heads/").unwrap_or(full_ref);
        validate_branch_name(repo_path, branch)?;
        run_git_strs(repo_path, &["switch", branch], OP_TIMEOUT, 2 * 1024 * 1024)?
    } else if let Some(oid) = prev_head_oid {
        validate_hex_oid(oid)?;
        run_git_strs(repo_path, &["switch", "--detach", oid], OP_TIMEOUT, 2 * 1024 * 1024)?
    } else {
        return Err(OpsError::new("UNDO_CONFLICT", "撤销记录中缺少原 HEAD 位置信息，已安全中止回退。"));
    };

    if out.code != 0 {
        return Err(classify_failure("Undo 切回原 HEAD（工作区保护未通过）", &out));
    }
    Ok(())
}

fn remove_undo_entry(st: &AppState, canonical_path: &str, id: u64) {
    if let Ok(mut map) = st.undo_stacks.lock() {
        if let Some(stack) = map.get_mut(canonical_path) {
            if stack.back().map(|e| e.id) == Some(id) {
                stack.pop_back();
            } else if stack.iter().any(|e| e.id == id) {
                // 兜底：按 id 精确移除（正常串行下不会走到这里）
                stack.retain(|e| e.id != id);
            }
        }
        if map.get(canonical_path).map(|s| s.is_empty()).unwrap_or(false) {
            map.remove(canonical_path);
        }
    }
}

pub(crate) fn undo_last_inner(st: &AppState, canonical_path: &str) -> Result<RepoInfo, OpsError> {
    let entry = {
        let map = st.undo_stacks.lock().map_err(|_| OpsError::git("撤销栈锁错误"))?;
        map.get(canonical_path)
            .and_then(|s| s.back().cloned())
            .ok_or_else(|| {
                OpsError::new(
                    "UNDO_EMPTY",
                    "本次会话内暂无可撤销的 CommitOrbit 写操作（撤销栈仅存内存、重启清空；外部终端命令不会被记录）。",
                )
            })?
    };

    // 1) 先对所有涉及的引用做 CAS 预检；若外部已推进分支，直接拒绝回退，保持 HEAD 与工作区不动
    for snap in &entry.changes {
        if snap.ref_full_name == "HEAD" {
            // R9-1：游离 HEAD 的提交撤销依赖 `update-ref --no-deref HEAD` 直接改写 .git/HEAD。
            // 若外部在待撤销提交顶端建了分支并切过去（如 `git switch -c tmp`），HEAD 变成符号引用但解析值仍是 new_oid，
            // 单纯 CAS 会通过，随后 --no-deref 会把符号 HEAD 覆盖成裸 OID（分支 tmp 不动、撤销未生效）。
            // 这里要求 HEAD 必须仍为游离，否则返回 HEAD_DRIFTED 并保留栈顶（不动任何引用）。
            if let Some(sym_ref) = symbolic_head_ref(canonical_path) {
                if read_ref_oid(canonical_path, "HEAD")?.as_deref() == snap.new_oid.as_deref() {
                    return Err(OpsError::new(
                        "HEAD_DRIFTED",
                        format!(
                            "当前 HEAD 已不再游离，而是指向分支 {}（仍停在待撤销的提交上）。此时撤销会把 HEAD 从分支上脱离而分支本身不动，已取消本次撤销；请先在终端确认该分支（如需撤销，可 git switch --detach 回到该提交后重试）。",
                            sym_ref.strip_prefix("refs/heads/").unwrap_or(&sym_ref)
                        ),
                    ));
                }
            }
        }
        if let Err(mut e) = check_snapshot_cas(canonical_path, snap) {
        // 过期且永远无法安全自动回退的记录移出栈顶，避免卡死整个撤销栈；工作区与分支保持原样
            remove_undo_entry(st, canonical_path, entry.id);
            e.message = format!("{}\n（已将该条过期撤销记录移出栈，仓库保持原样；你仍可继续撤销更早的操作。）", e.message);
            return Err(e);
        }
    }

    // 2) 检出类回退：用 git switch 切回原 HEAD（Git 自带脏工作区保护；绝不 reset --hard）。
    //    若脏工作区会丢改动，git switch 在修改任何文件前即报错，条目保留在栈内供稍后重试。
    if entry.kind == "switch" {
        // 外部 HEAD 漂移校验：本工具切到 B 后用户在外部切到了 C，不能盲目把用户从 C 切回 A
        if entry.expected_head_ref.is_some() || entry.expected_head_oid.is_some() {
            let (cur_ref, cur_oid) = head_snapshot(canonical_path);
            let expected_label = entry
                .expected_head_ref
                .as_deref()
                .map(|r| short_ref_display(&Some(r.to_string())))
                .or_else(|| entry.expected_head_oid.as_deref().map(|o| o.chars().take(7).collect()))
                .unwrap_or_else(|| "原分支".to_string());
            let current_label = cur_ref
                .as_deref()
                .map(|r| short_ref_display(&Some(r.to_string())))
                .or_else(|| cur_oid.as_deref().map(|o| format!("{} (游离)", &o[..7])))
                .unwrap_or_else(|| "未知".to_string());
            let matches_expected = if let Some(exp_ref) = &entry.expected_head_ref {
                cur_ref.as_deref() == Some(exp_ref.as_str())
            } else {
                cur_ref.is_none() && cur_oid == entry.expected_head_oid
            };
            if !matches_expected {
                return Err(OpsError::new(
                    "HEAD_DRIFTED",
                    format!(
                        "当前分支已在外部变更（当前为 {current_label}，预期为 {expected_label}），为避免切走你在外部终端刚切换的工作分支，已取消本次撤销。请手动确认分支后再重试。"
                    ),
                ));
            }
        }
        undo_switch_head(canonical_path, &entry.prev_head_ref, &entry.prev_head_oid)?;
    }

    // 3) 引用回退：逆序执行 update-ref CAS（如删除 create+switch 新建的分支、删除新建 tag）
    for snap in entry.changes.iter().rev() {
        if let Err(e) = apply_snapshot_undo(canonical_path, snap) {
            let is_cas = e.code == "CAS_CONFLICT";
            if is_cas {
                remove_undo_entry(st, canonical_path, entry.id);
            }
            return Err(e);
        }
    }

    remove_undo_entry(st, canonical_path, entry.id);
    st.reload_info(canonical_path).map_err(OpsError::git)
}

#[tauri::command]
pub async fn list_undo_stack(
    path: String,
    state: State<'_, AppState>,
) -> Result<Vec<UndoEntry>, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = AppState::canonical_key(&path).unwrap_or(path);
        let map = st.undo_stacks.lock().map_err(|_| OpsError::git("撤销栈锁错误"))?;
        // 栈顶（最近一次操作）放在数组首位，方便前端直接取 [0] 做 tooltip
        let list = map
            .get(&canonical)
            .map(|s| s.iter().rev().cloned().collect())
            .unwrap_or_default();
        Ok(list)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn undo_last(
    path: String,
    state: State<'_, AppState>,
) -> Result<RepoInfo, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = require_open_session(&st, &path)?;
        let _guard = st.op_lock.lock().map_err(|_| OpsError::git("写操作锁错误"))?;
        undo_last_inner(&st, &canonical)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

// ---------- M3-C：冲突前路径定位（纯 rev-list 只读查询） ----------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictCommits {
    pub merge_base: String,
    pub source_shas: Vec<String>,
    pub target_shas: Vec<String>,
}

pub(crate) fn find_conflict_commits_inner(
    canonical_path: &str,
    target_rev: &str,
    source_rev: &str,
    files: &[String],
) -> Result<ConflictCommits, OpsError> {
    let target_sha = resolve_commit_checked(canonical_path, target_rev)?;
    let source_sha = resolve_commit_checked(canonical_path, source_rev)?;

    let mb_out = run_git_strs(
        canonical_path,
        &["merge-base", &target_sha, &source_sha],
        SHORT_TIMEOUT,
        64 * 1024,
    )?;
    let merge_base = String::from_utf8_lossy(&mb_out.stdout).trim().to_string();
    if mb_out.code != 0 || merge_base.len() != 40 {
        if mb_out.code != 1 {
            return Err(OpsError::git(format!(
                "查询共同祖先 (merge-base) 失败 (exit {})：{}",
                mb_out.code, mb_out.stderr
            )));
        }
        return Err(OpsError::git(
            "两个分支没有共同祖先 (merge-base)，无法定位分叉后的冲突来源提交。",
        ));
    }

    // 文件路径统一放在 `--` 之后，过滤 NUL 并去重，上限 200 个；即使文件名以 '-' 开头也只是路径参数
    let mut seen_files = std::collections::HashSet::new();
    let clean_files: Vec<&str> = files
        .iter()
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty() && !s.contains('\0'))
        .filter(|s| seen_files.insert((*s).to_string()))
        .take(200)
        .collect();

    if clean_files.is_empty() {
        return Ok(ConflictCommits {
            merge_base,
            source_shas: Vec::new(),
            target_shas: Vec::new(),
        });
    }

    let rev_list = |tip_sha: &str| -> Result<Vec<String>, OpsError> {
        let mut args: Vec<String> = vec![
            "--literal-pathspecs".into(),
            "rev-list".into(),
            "-n".into(),
            "5000".into(),
            format!("{merge_base}..{tip_sha}"),
            "--".into(),
        ];
        for f in &clean_files {
            args.push((*f).to_string());
        }
        let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 4 * 1024 * 1024)?;
        if out.code != 0 {
            return Err(classify_failure("查询冲突文件历史提交", &out));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        Ok(text
            .lines()
            .map(str::trim)
            .filter(|l| l.len() == 40 && l.bytes().all(|b| b.is_ascii_hexdigit()))
            .map(str::to_string)
            .collect())
    };

    // mergeBase..sourceSha 与 mergeBase..targetSha 均为 40 位十六进制拼接，不可能被解析为选项
    let source_shas = rev_list(&source_sha)?;
    let target_shas = rev_list(&target_sha)?;

    Ok(ConflictCommits {
        merge_base,
        source_shas,
        target_shas,
    })
}

#[tauri::command]
pub async fn find_conflict_commits(
    path: String,
    target: String,
    source: String,
    files: Vec<String>,
) -> Result<ConflictCommits, OpsError> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = AppState::canonical_key(&path).map_err(OpsError::git)?;
        find_conflict_commits_inner(&canonical, &target, &source, &files)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn create_branch(
    path: String,
    name: String,
    start_point: Option<String>,
    checkout: bool,
    state: State<'_, AppState>,
) -> Result<RepoInfo, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = require_open_session(&st, &path)?;
        let _guard = st.op_lock.lock().map_err(|_| OpsError::git("写操作锁错误"))?;
        create_branch_inner(&st, &canonical, &name, start_point, checkout)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn switch_branch(
    path: String,
    name: String,
    detach: Option<bool>,
    state: State<'_, AppState>,
) -> Result<RepoInfo, OpsError> {
    let st = state.inner().clone();
    let is_detach = detach.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = require_open_session(&st, &path)?;
        let _guard = st.op_lock.lock().map_err(|_| OpsError::git("写操作锁错误"))?;
        switch_branch_inner(&st, &canonical, &name, is_detach)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn create_tag(
    path: String,
    name: String,
    target_sha: String,
    message: Option<String>,
    state: State<'_, AppState>,
) -> Result<RepoInfo, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = require_open_session(&st, &path)?;
        let _guard = st.op_lock.lock().map_err(|_| OpsError::git("写操作锁错误"))?;
        create_tag_inner(&st, &canonical, &name, &target_sha, message)
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

// ---------- M5：工作区暂存 / 提交工作台 ----------

/// 文件路径安全校验：拒绝空路径、NUL、绝对路径与 `..` 路径段；不执行任何 git 子进程。
/// 合法路径随后统一放在 `--` 之后并配合全局 `--literal-pathspecs` 原样传给 git（不当通配符、不当选项）。
pub(crate) fn validate_worktree_path(path: &str) -> Result<(), OpsError> {
    if path.is_empty() {
        return Err(OpsError::new("INVALID_PATH", "文件路径不能为空。"));
    }
    if path.contains('\0') {
        return Err(OpsError::new("INVALID_PATH", "文件路径包含非法 NUL 字符，已拒绝。"));
    }
    let bytes = path.as_bytes();
    let is_abs = path.starts_with('/') || path.starts_with('\\') || (bytes.len() >= 2 && bytes[1] == b':');
    if is_abs {
        return Err(OpsError::new(
            "INVALID_PATH",
            format!("仅允许仓库内的相对路径，已拒绝绝对路径：{path}"),
        ));
    }
    if path.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(OpsError::new(
            "INVALID_PATH",
            format!("文件路径不能包含 '..' 路径段，已拒绝：{path}"),
        ));
    }
    if path.split(['/', '\\']).all(|seg| seg.is_empty() || seg == ".") {
        return Err(OpsError::new("INVALID_PATH", format!("非法的文件路径：{path}")));
    }
    Ok(())
}

fn validate_paths_list(paths: &[String]) -> Result<(), OpsError> {
    if paths.is_empty() {
        return Err(OpsError::new("INVALID_PATH", "未指定要操作的文件路径（路径列表为空），已拒绝。"));
    }
    for p in paths {
        validate_worktree_path(p)?;
    }
    Ok(())
}

/// 写操作统一守卫：必须已在工作台打开仓库会话（压测/未打开一律拒绝），并串行化本工具写操作。
fn with_open_session<T>(
    st: &AppState,
    path: &str,
    f: impl FnOnce(&AppState, &str) -> Result<T, OpsError>,
) -> Result<T, OpsError> {
    let canonical = require_open_session(st, path)?;
    let _guard = st.op_lock.lock().map_err(|_| OpsError::git("写操作锁错误"))?;
    f(st, &canonical)
}

fn finish_update(st: &AppState, canonical_path: &str) -> Result<UpdateResult, OpsError> {
    let info = st.reload_info(canonical_path).map_err(OpsError::git)?;
    let changes = worktree_changes_inner(canonical_path).map_err(OpsError::git)?;
    Ok(UpdateResult { info, changes })
}

pub(crate) fn stage_paths_inner(st: &AppState, canonical_path: &str, paths: &[String]) -> Result<UpdateResult, OpsError> {
    // 先整体校验再执行：任何一个非法路径都不会触发 git 子进程
    validate_paths_list(paths)?;
    for p in paths {
        let args: Vec<String> = vec![
            "--literal-pathspecs".into(),
            "add".into(),
            "--".into(),
            p.clone(),
        ];
        let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
        if out.code != 0 {
            return Err(classify_failure(&format!("暂存文件 {p}"), &out));
        }
    }
    finish_update(st, canonical_path)
}

pub(crate) fn unstage_paths_inner(st: &AppState, canonical_path: &str, paths: &[String]) -> Result<UpdateResult, OpsError> {
    validate_paths_list(paths)?;
    let unborn = is_head_unborn(canonical_path);
    for p in paths {
        let args: Vec<String> = if unborn {
            // 空仓库（还没有任何提交）没有 HEAD 可 restore，只能把条目从 index 移除（工作区文件保留）
            vec![
                "--literal-pathspecs".into(),
                "rm".into(),
                "--cached".into(),
                "-q".into(),
                "--".into(),
                p.clone(),
            ]
        } else {
            vec![
                "--literal-pathspecs".into(),
                "restore".into(),
                "--staged".into(),
                "--".into(),
                p.clone(),
            ]
        };
        let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
        if out.code != 0 {
            return Err(classify_failure(&format!("取消暂存 {p}"), &out));
        }
    }
    finish_update(st, canonical_path)
}

pub(crate) fn stage_all_inner(st: &AppState, canonical_path: &str) -> Result<UpdateResult, OpsError> {
    // 与 Git 语义一致：尊重 .gitignore，新增/修改/删除全部纳入暂存区
    let args: Vec<String> = vec!["--literal-pathspecs".into(), "add".into(), "-A".into()];
    let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
    if out.code != 0 {
        return Err(classify_failure("全部暂存", &out));
    }
    finish_update(st, canonical_path)
}

pub(crate) fn unstage_all_inner(st: &AppState, canonical_path: &str) -> Result<UpdateResult, OpsError> {
    if is_head_unborn(canonical_path) {
        let args: Vec<String> = vec![
            "--literal-pathspecs".into(),
            "rm".into(),
            "-r".into(),
            "--cached".into(),
            "-q".into(),
            "--".into(),
            ".".into(),
        ];
        let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
        // index 本来就是空的时候 git rm 会报 "pathspec '.' did not match any files"，等价于无事可做
        if out.code != 0 && !out.stderr.contains("did not match any files") {
            return Err(classify_failure("全部取消暂存", &out));
        }
    } else {
        let args: Vec<String> = vec![
            "--literal-pathspecs".into(),
            "restore".into(),
            "--staged".into(),
            "--".into(),
            ".".into(),
        ];
        let out = run_git_ops(canonical_path, &args, OP_TIMEOUT, 2 * 1024 * 1024)?;
        if out.code != 0 {
            return Err(classify_failure("全部取消暂存", &out));
        }
    }
    finish_update(st, canonical_path)
}

/// 仓库是否处于合并 / 变基 / 拣选中间态：此时提交可能把「半个合并」固化进历史，直接阻断。
fn repo_in_merge_state(canonical_path: &str) -> Result<bool, OpsError> {
    let out = run_git_strs(canonical_path, &["rev-parse", "--absolute-git-dir"], SHORT_TIMEOUT, 64 * 1024)?;
    if out.code != 0 {
        return Ok(false);
    }
    let git_dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if git_dir.is_empty() {
        return Ok(false);
    }
    let gd = std::path::Path::new(&git_dir);
    Ok(gd.join("MERGE_HEAD").exists()
        || gd.join("rebase-merge").exists()
        || gd.join("rebase-apply").exists()
        || gd.join("CHERRY_PICK_HEAD").exists())
}

/// 读取提交统计（files / insertions / deletions）：独立 `--numstat -z`，二进制文件行数按 0 计。
fn commit_stats(canonical_path: &str, oid: &str) -> (usize, usize, usize) {
    let args: Vec<String> = vec![
        "show".into(),
        "--format=".into(),
        "--numstat".into(),
        "-z".into(),
        "--no-ext-diff".into(),
        oid.to_string(),
        "--".into(),
    ];
    let Ok(out) = run_git_ops(canonical_path, &args, OP_TIMEOUT, 8 * 1024 * 1024) else {
        return (0, 0, 0);
    };
    if out.code != 0 {
        return (0, 0, 0);
    }
    let entries = parse_numstat_z_vec(&out.stdout);
    let files = entries.len();
    let insertions = entries.iter().map(|(_, a, _)| (*a).max(0) as usize).sum();
    let deletions = entries.iter().map(|(_, _, d)| (*d).max(0) as usize).sum();
    (files, insertions, deletions)
}

/// 新提交的第一父是否等于提交前快照（根提交则要求没有父提交），用于外部并发提交的竞态校验。
fn first_parent_matches(canonical_path: &str, new_oid: &str, prev_head_oid: Option<&str>) -> bool {
    let Ok(out) = run_git_strs(canonical_path, &["rev-list", "--parents", "-n", "1", new_oid], SHORT_TIMEOUT, 64 * 1024)
    else {
        return false;
    };
    if out.code != 0 {
        return false;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parts = text.split_whitespace();
    let Some(self_oid) = parts.next() else { return false };
    if self_oid != new_oid {
        return false;
    }
    match prev_head_oid {
        Some(prev) => parts.next() == Some(prev),
        None => parts.next().is_none(),
    }
}

pub(crate) fn commit_worktree_inner(st: &AppState, canonical_path: &str, message: &str) -> Result<CommitDone, OpsError> {
    // 1) 提交信息校验：trim 后为空 / 超长或含 NUL 直接拒绝，不启动 git
    if message.trim().is_empty() {
        return Err(OpsError::new("EMPTY_MESSAGE", "请输入提交信息。"));
    }
    if message.contains('\0') || message.chars().count() > MAX_COMMIT_MESSAGE_CHARS {
        return Err(OpsError::new(
            "MESSAGE_TOO_LONG",
            format!("提交信息过长（上限 {MAX_COMMIT_MESSAGE_CHARS} 字符）或包含非法 NUL 字符，请精简后重试。"),
        ));
    }

    // 2) 合并 / 变基 / 拣选中间态阻断
    if repo_in_merge_state(canonical_path)? {
        return Err(OpsError::new(
            "REPO_IN_MERGE_STATE",
            "仓库正处于合并/变基/拣选中间态，请先在终端完成或中止后再提交。",
        ));
    }

    // 3) 暂存区必须非空：git diff --cached --quiet 退出码 0 = 无暂存差异
    let staged = run_git_strs(canonical_path, &["diff", "--cached", "--quiet"], OP_TIMEOUT, 64 * 1024)?;
    if staged.code == 0 {
        return Err(OpsError::new("NOTHING_STAGED", "没有已暂存的改动，请先勾选要提交的文件。"));
    }
    if staged.code != 1 {
        return Err(classify_failure("检查暂存区", &staged));
    }

    let (prev_head_ref, prev_head_oid) = head_snapshot(canonical_path);

    // 4) git commit -F -：提交信息走 stdin，多行原样落库（不跳过任何用户 hooks）
    let mut input = message.to_string();
    if !input.ends_with('\n') {
        input.push('\n');
    }
    let args: Vec<String> = vec!["commit".into(), "-F".into(), "-".into()];
    let out = match run_git_ops_with_stdin(canonical_path, &args, COMMIT_TIMEOUT, 2 * 1024 * 1024, input.as_bytes()) {
        Ok(o) => o,
        Err(e) if e.code == "TIMEOUT" => {
            return Err(OpsError::new(
                "COMMIT_TIMEOUT",
                format!(
                    "提交超时（超过 {} 秒），可能被 pre-commit / commit-msg 等 hook 阻塞；仓库未被修改。",
                    COMMIT_TIMEOUT.as_secs()
                ),
            ));
        }
        Err(e) => return Err(e),
    };

    if out.code != 0 {
        let stderr = trim_cap(strip_ansi(&out.stderr).trim().to_string(), 4000);
        let lower = stderr.to_lowercase();
        if stderr.contains("Please tell me who you are")
            || lower.contains("unable to auto-detect email")
            || lower.contains("empty ident name")
        {
            let mut err = OpsError::new(
                "IDENTITY_MISSING",
                "Git 尚未配置提交者身份（user.name / user.email），请先在终端执行：\n  git config --global user.name \"你的名字\"\n  git config --global user.email \"you@example.com\"",
            );
            err.stderr = Some(stderr);
            return Err(err);
        }
        let classified = classify_failure("提交", &out);
        if classified.code == "INDEX_LOCKED" {
            return Err(classified);
        }
        let mut err = OpsError::new(
            "COMMIT_FAILED",
            if stderr.is_empty() {
                format!("提交失败（退出码 {}），可能被仓库 hook 拒绝。", out.code)
            } else {
                format!("提交失败（可能被仓库 hook 拒绝）：\n{stderr}")
            },
        );
        err.stderr = Some(stderr);
        return Err(err);
    }

    // 5) 读取新提交并做外部并发竞态校验（父提交 / 当前分支须与提交前快照一致才登记撤销）
    let (new_head_ref, new_head_oid) = head_snapshot(canonical_path);
    let new_oid = new_head_oid
        .clone()
        .ok_or_else(|| OpsError::git("提交命令已返回，但无法读取新的 HEAD 提交。"))?;
    let parent_ok = first_parent_matches(canonical_path, &new_oid, prev_head_oid.as_deref());
    let ref_ok = new_head_ref == prev_head_ref;

    let subject_out = run_git_strs(canonical_path, &["log", "-1", "--format=%s", &new_oid], SHORT_TIMEOUT, 64 * 1024).ok();
    let subject = subject_out
        .filter(|o| o.code == 0)
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| message.trim().lines().next().unwrap_or("").trim().to_string());
    let (files, insertions, deletions) = commit_stats(canonical_path, &new_oid);

    let mut note = None;
    if parent_ok && ref_ok {
        let short_subject: String = subject.chars().take(40).collect();
        let target_ref = prev_head_ref
            .clone()
            .unwrap_or_else(|| "HEAD".to_string());
        let expected_ref = prev_head_ref.clone();
        push_undo_entry(
            st,
            canonical_path,
            UndoEntry {
                id: 0,
                label: format!("提交 {:?}", short_subject),
                kind: "commit".to_string(),
                prev_head_ref: prev_head_ref.clone(),
                prev_head_oid: prev_head_oid.clone(),
                expected_head_ref: expected_ref,
                expected_head_oid: Some(new_oid.clone()),
                changes: vec![RefSnapshot {
                    ref_full_name: target_ref,
                    old_oid: prev_head_oid.clone(),
                    new_oid: Some(new_oid.clone()),
                }],
                created_at: 0,
            },
        );
    } else {
        note = Some(
            "提交已完成，但提交期间有外部进程修改了 HEAD/分支（父提交或当前分支与提交前快照不一致），已跳过撤销记录以避免回退误伤外部提交。"
                .to_string(),
        );
    }

    let info = st.reload_info(canonical_path).map_err(OpsError::git)?;
    Ok(CommitDone {
        info,
        oid: new_oid,
        subject,
        files,
        insertions,
        deletions,
        note,
    })
}

#[tauri::command]
pub async fn stage_paths(path: String, paths: Vec<String>, state: State<'_, AppState>) -> Result<UpdateResult, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || with_open_session(&st, &path, |st, c| stage_paths_inner(st, c, &paths)))
        .await
        .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn unstage_paths(path: String, paths: Vec<String>, state: State<'_, AppState>) -> Result<UpdateResult, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || with_open_session(&st, &path, |st, c| unstage_paths_inner(st, c, &paths)))
        .await
        .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn stage_all(path: String, state: State<'_, AppState>) -> Result<UpdateResult, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || with_open_session(&st, &path, stage_all_inner))
        .await
        .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn unstage_all(path: String, state: State<'_, AppState>) -> Result<UpdateResult, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || with_open_session(&st, &path, unstage_all_inner))
        .await
        .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[tauri::command]
pub async fn commit_worktree(path: String, message: String, state: State<'_, AppState>) -> Result<CommitDone, OpsError> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        with_open_session(&st, &path, |st, c| commit_worktree_inner(st, c, &message))
    })
    .await
    .map_err(|e| OpsError::git(format!("后台任务失败: {e}")))?
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    pub(crate) struct TempRepo {
        pub path: PathBuf,
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    pub(crate) fn run_raw_git(dir: &PathBuf, args: &[&str]) -> std::process::Output {
        let mut cmd = Command::new("git");
        cmd.current_dir(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.output().expect("spawn git in temp repo")
    }

    pub(crate) fn git_ok(dir: &PathBuf, args: &[&str]) -> String {
        let out = run_raw_git(dir, args);
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    pub(crate) fn make_temp_repo(tag: &str) -> TempRepo {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("co-ops-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        git_ok(&path, &["init", "-q", "-b", "main"]);
        git_ok(&path, &["config", "user.email", "t@t"]);
        git_ok(&path, &["config", "user.name", "t"]);
        git_ok(&path, &["config", "core.autocrlf", "false"]);
        git_ok(&path, &["config", "commit.gpgsign", "false"]);
        git_ok(&path, &["config", "tag.gpgsign", "false"]);
        fs::write(path.join("shared.txt"), "base-line\nkeep\n").unwrap();
        git_ok(&path, &["add", "shared.txt"]);
        git_ok(&path, &["commit", "-qm", "c1 base"]);

        // dev 分支修改同一文件同一行，切过去必然与脏工作区冲突
        git_ok(&path, &["checkout", "-qb", "dev"]);
        fs::write(path.join("shared.txt"), "dev-line\nkeep\n").unwrap();
        git_ok(&path, &["commit", "-qam", "dev change"]);
        git_ok(&path, &["checkout", "-q", "main"]);
        TempRepo { path }
    }

    #[test]
    fn m3a_branch_tag_switch_and_dirty_protection() {
        let tr = make_temp_repo("m3a");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();

        // 1) 仅创建分支不切换
        let info = create_branch_inner(&st, &p, "topic/one", None, false).unwrap();
        assert_eq!(info.head_branch.as_deref(), Some("main"));
        assert!(info.refs.iter().any(|r| r.kind == "branch" && r.name == "topic/one"));

        // 2) 创建并切换
        let info = create_branch_inner(&st, &p, "feat-new", Some("main".into()), true).unwrap();
        assert_eq!(info.head_branch.as_deref(), Some("feat-new"));

        // 3) 普通切换到 dev
        let info = switch_branch_inner(&st, &p, "dev", false).unwrap();
        assert_eq!(info.head_branch.as_deref(), Some("dev"));
        assert_eq!(fs::read_to_string(tr.path.join("shared.txt")).unwrap(), "dev-line\nkeep\n");

        // 4) 脏工作区切回 main（会覆盖 dev-line）必须被拒绝且文件不被改动
        fs::write(tr.path.join("shared.txt"), "dirty-local-edit\nkeep\n").unwrap();
        let err = switch_branch_inner(&st, &p, "main", false).unwrap_err();
        assert_eq!(err.code, "WORKTREE_DIRTY_CONFLICT", "err = {err:?}");
        assert!(err.files.iter().any(|f| f == "shared.txt"), "files = {:?}", err.files);
        assert!(err.message.contains("stash"));
        assert_eq!(fs::read_to_string(tr.path.join("shared.txt")).unwrap(), "dirty-local-edit\nkeep\n");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "--abbrev-ref", "HEAD"]), "dev");

        // 恢复干净后继续游离检出 tag / commit
        git_ok(&tr.path, &["checkout", "--", "shared.txt"]);
        let info = create_tag_inner(&st, &p, "v1.0", "dev", None).unwrap();
        assert!(info.refs.iter().any(|r| r.kind == "tag" && r.name == "v1.0"));

        let tag_msg = "release v1.1 note";
        let info = create_tag_inner(&st, &p, "v1.1", "HEAD", Some(tag_msg.into())).unwrap();
        assert!(info.refs.iter().any(|r| r.kind == "tag" && r.name == "v1.1"));
        assert_eq!(git_ok(&tr.path, &["cat-file", "-t", "refs/tags/v1.1"]), "tag");
        assert_eq!(git_ok(&tr.path, &["tag", "-l", "--format=%(contents:subject)", "v1.1"]), tag_msg);

        let info = switch_branch_inner(&st, &p, "v1.0", true).unwrap();
        assert_eq!(info.head_branch, None, "tag detach 后应为游离 HEAD");
        assert!(info.head_sha.is_some());

        // 5) 非法分支名 / tag 名拒绝执行，仓库状态不被破坏
        for bad in ["-foo", "a b", "", "a..b", "x;rm -rf"] {
            let e = create_branch_inner(&st, &p, bad, None, true).unwrap_err();
            assert_eq!(e.code, "INVALID_REF_NAME", "bad name {bad}: {e:?}");
            assert!(tr.path.join("shared.txt").exists(), "仓库目录未被破坏");
        }
        let bad_tag = create_tag_inner(&st, &p, "-vbad", "HEAD", None).unwrap_err();
        assert_eq!(bad_tag.code, "INVALID_REF_NAME");
        let bad_sp = create_branch_inner(&st, &p, "ok-name", Some("--force".into()), false).unwrap_err();
        assert_eq!(bad_sp.code, "INVALID_REV");

        // 未改动的分支名在重复创建时走 REF_EXISTS / 友好报错
        let dup = create_tag_inner(&st, &p, "v1.0", "HEAD", None).unwrap_err();
        assert_eq!(dup.code, "REF_EXISTS", "dup err = {dup:?}");

        // Undo 栈已记录 M3-A 发起的操作
        let undo_count = st.undo_stacks.lock().unwrap().get(&p).map(|s| s.len()).unwrap_or(0);
        assert!(undo_count >= 4, "undo entries recorded: {undo_count}");
    }

    #[test]
    fn m3b_undo_switch_cas_and_dirty_guard() {
        let tr = make_temp_repo("m3b");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();

        // A) 正常 switch main -> dev -> Undo 回到 main，文件内容恢复
        switch_branch_inner(&st, &p, "dev", false).unwrap();
        assert_eq!(git_ok(&tr.path, &["rev-parse", "--abbrev-ref", "HEAD"]), "dev");
        let back = undo_last_inner(&st, &p).unwrap();
        assert_eq!(back.head_branch.as_deref(), Some("main"));
        assert_eq!(fs::read_to_string(tr.path.join("shared.txt")).unwrap(), "base-line\nkeep\n");

        // B) 游离 HEAD 回退到分支：main -> detach(tag) -> Undo 回到 main
        create_tag_inner(&st, &p, "anchor-tag", "main", None).unwrap();
        undo_last_inner(&st, &p).unwrap(); // 先撤销上面这个 tag，保持栈干净
        switch_branch_inner(&st, &p, "dev", true).unwrap();
        assert_eq!(undo_head_branch(&p), None);
        let back2 = undo_last_inner(&st, &p).unwrap();
        assert_eq!(back2.head_branch.as_deref(), Some("main"));

        // C) 脏工作区冲突时 Undo 拒绝且文件内容不变；条目保留，清理后可重试成功
        switch_branch_inner(&st, &p, "dev", false).unwrap();
        fs::write(tr.path.join("shared.txt"), "uncommitted-keep-me\nkeep\n").unwrap();
        let dirty_err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(dirty_err.code, "WORKTREE_DIRTY_CONFLICT", "err={dirty_err:?}");
        assert_eq!(fs::read_to_string(tr.path.join("shared.txt")).unwrap(), "uncommitted-keep-me\nkeep\n");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "--abbrev-ref", "HEAD"]), "dev");
        assert_eq!(st.undo_stacks.lock().unwrap().get(&p).map(|s| s.len()).unwrap_or(0), 1, "失败时保留栈顶供重试");
        git_ok(&tr.path, &["checkout", "--", "shared.txt"]);
        let retried = undo_last_inner(&st, &p).unwrap();
        assert_eq!(retried.head_branch.as_deref(), Some("main"));

        // D) 空栈时友好 UNDO_EMPTY
        let empty_err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(empty_err.code, "UNDO_EMPTY");
    }

    fn undo_head_branch(p: &str) -> Option<String> {
        let path = PathBuf::from(p);
        Some(git_ok(&path, &["rev-parse", "--abbrev-ref", "HEAD"])).filter(|s| s != "HEAD")
    }

    #[test]
    fn m3b_undo_cas_rejects_external_commits_and_protects_tags() {
        let tr = make_temp_repo("m3b-cas");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();

        // A) 创建并切换分支 -> 外部新增提交 -> Undo 被 CAS 拒绝且外部提交保留、HEAD 不动
        let created = create_branch_inner(&st, &p, "cas-feat", None, true).unwrap();
        assert_eq!(created.head_branch.as_deref(), Some("cas-feat"));
        fs::write(tr.path.join("external.txt"), "external work\n").unwrap();
        git_ok(&tr.path, &["add", "external.txt"]);
        git_ok(&tr.path, &["commit", "-qm", "external new commit"]);
        let ext_sha = git_ok(&tr.path, &["rev-parse", "HEAD"]);

        let cas_err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(cas_err.code, "CAS_CONFLICT", "cas_err={cas_err:?}");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/cas-feat"]), ext_sha, "分支外部新提交必须保留");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), ext_sha, "CAS 预检失败时 HEAD 不应移动");

        // B) 仅创建分支（未切换）正常 Undo 用 update-ref -d CAS 删除；外部推进后拒绝删除
        create_branch_inner(&st, &p, "temp-b1", None, false).unwrap();
        undo_last_inner(&st, &p).unwrap();
        assert!(run_raw_git(&tr.path, &["show-ref", "--verify", "--quiet", "refs/heads/temp-b1"]).status.code() == Some(1));

        create_branch_inner(&st, &p, "temp-b2", None, false).unwrap();
        git_ok(&tr.path, &["branch", "-f", "temp-b2", "dev"]); // 外部移动 temp-b2 指针
        let b2_err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(b2_err.code, "CAS_CONFLICT");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/temp-b2"]), git_ok(&tr.path, &["rev-parse", "dev"]));

        // C) 附注标签：正常 Undo 用 tag 对象 OID 正确删除；被外部 force 更新后 CAS 拒绝删除
        create_tag_inner(&st, &p, "ann-ok", "main", Some("msg".into())).unwrap();
        let tag_obj_oid = git_ok(&tr.path, &["rev-parse", "refs/tags/ann-ok"]);
        let main_commit_oid = git_ok(&tr.path, &["rev-parse", "main"]);
        assert_ne!(tag_obj_oid, main_commit_oid, "附注标签 ref 指向 tag 对象");
        undo_last_inner(&st, &p).unwrap();
        assert!(run_raw_git(&tr.path, &["show-ref", "--verify", "--quiet", "refs/tags/ann-ok"]).status.code() == Some(1));

        create_tag_inner(&st, &p, "ann-moved", "main", None).unwrap();
        git_ok(&tr.path, &["tag", "-f", "ann-moved", "dev"]);
        let t_err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(t_err.code, "CAS_CONFLICT");
        assert!(run_raw_git(&tr.path, &["show-ref", "--verify", "--quiet", "refs/tags/ann-moved"]).status.success());
    }

    #[test]
    fn m3c_find_conflict_commits_and_dash_filename() {
        let tr = make_temp_repo("m3c");
        let p = tr.path.to_string_lossy().to_string();

        // main 侧也修改同一文件制造真实双侧冲突来源
        fs::write(tr.path.join("shared.txt"), "main-line\nkeep\n").unwrap();
        git_ok(&tr.path, &["commit", "-qam", "main change"]);

        // 再加一个以 '-' 开头的合法文件名（commit 在 dev 分支上）
        git_ok(&tr.path, &["checkout", "-q", "dev"]);
        fs::write(tr.path.join("-dash.txt"), "dash-dev\n").unwrap();
        git_ok(&tr.path, &["add", "--", "-dash.txt"]);
        git_ok(&tr.path, &["commit", "-qm", "add dash file"]);
        let dev_tip = git_ok(&tr.path, &["rev-parse", "HEAD"]);

        let mb_expected = git_ok(&tr.path, &["merge-base", "main", "dev"]);
        let res = find_conflict_commits_inner(&p, "main", "dev", &["shared.txt".to_string()]).unwrap();
        assert_eq!(res.merge_base, mb_expected);
        assert_eq!(res.source_shas.len(), 1, "dev 侧只有 1 个提交改过 shared.txt: {:?}", res.source_shas);
        assert_eq!(res.target_shas.len(), 1, "main 侧只有 1 个提交改过 shared.txt: {:?}", res.target_shas);
        assert_ne!(res.source_shas[0], res.target_shas[0]);
        assert!(!res.source_shas.contains(&dev_tip), "仅改 -dash.txt 的提交不应因改别的文件混入 shared.txt 结果");

        // '-' 开头文件名放在 `--` 后正常识别；包含 NUL 的路径被过滤不导致命令失败
        let dash = find_conflict_commits_inner(
            &p,
            "main",
            "dev",
            &["-dash.txt".to_string(), "bad\0name".to_string()],
        )
        .unwrap();
        assert_eq!(dash.source_shas, vec![dev_tip]);
        assert!(dash.target_shas.is_empty(), "main 侧未改过 -dash.txt");

        // P2-1 回归：通配符/字符类文件名必须按字面匹配，不得误归因到匹配文件名的提交。
        // 两文件都先建在共同基点 main 上，再从基点拉 lit-a 分支只改 a1.txt（保证 mb..lit-a 区间仅含该提交）。
        git_ok(&tr.path, &["checkout", "-q", "main"]);
        for f in ["a[1].txt", "a1.txt"] {
            fs::write(tr.path.join(f), "init\n").unwrap();
            git_ok(&tr.path, &["add", "--", f]);
        }
        git_ok(&tr.path, &["commit", "-qm", "add literal test files"]);
        git_ok(&tr.path, &["checkout", "-qb", "lit-a"]);
        fs::write(tr.path.join("a1.txt"), "lit-a-only-a1\n").unwrap();
        git_ok(&tr.path, &["commit", "-qam", "modify only a1.txt"]);
        let lit_a_sha = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        let literal = find_conflict_commits_inner(&p, "main", "lit-a", &["a[1].txt".to_string()]).unwrap();
        assert!(literal.source_shas.is_empty(), "lit-a 未改过 a[1].txt，sourceShas 应为空: {:?}", literal.source_shas);
        let literal_a1 = find_conflict_commits_inner(&p, "main", "lit-a", &["a1.txt".to_string()]).unwrap();
        assert_eq!(literal_a1.source_shas, vec![lit_a_sha]);
        git_ok(&tr.path, &["checkout", "-q", "main"]);

        // 超过 200 个文件时截断且不报错
        let many: Vec<String> = (0..260).map(|i| format!("nonexist-{i}.txt")).collect();
        let capped = find_conflict_commits_inner(&p, "main", "dev", &many).unwrap();
        assert!(capped.source_shas.is_empty());
    }

    #[test]
    fn undo_switch_rejects_external_head_drift() {
        let tr = make_temp_repo("undo-drift");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();

        // 本工具 main -> dev
        switch_branch_inner(&st, &p, "dev", false).unwrap();
        assert_eq!(git_ok(&tr.path, &["rev-parse", "--abbrev-ref", "HEAD"]), "dev");

        // 外部终端切回 main 并新建/切到外部新分支 other-branch
        git_ok(&tr.path, &["checkout", "-qb", "other-branch"]);
        assert_eq!(git_ok(&tr.path, &["rev-parse", "--abbrev-ref", "HEAD"]), "other-branch");

        let err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(err.code, "HEAD_DRIFTED", "外部切分支后 Undo 必须拒绝并返回 HEAD_DRIFTED: {err:?}");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "--abbrev-ref", "HEAD"]), "other-branch", "不得切走用户外部切出的分支");
        assert!(err.message.contains("other-branch") && err.message.contains("dev"));

        // 用户手动切回 dev（预期的切换后分支）后，Undo 可正常执行
        git_ok(&tr.path, &["switch", "dev"]);
        let info = undo_last_inner(&st, &p).unwrap();
        assert_eq!(info.head_branch.as_deref(), Some("main"));
    }

    #[test]
    fn m3a_dirty_conflict_parser_handles_multi_files_and_ansi() {
        let stderr = "\u{1b}[31merror:\u{1b}[m Your local changes to the following files would be overwritten by checkout:\n\ta.txt\n\tdir/b name.txt\nPlease commit your changes or stash them before you switch branches.\nAborting\n";
        let out = CmdOut { stdout: Vec::new(), stderr: strip_ansi(stderr), code: 1 };
        let err = classify_failure("切换分支", &out);
        assert_eq!(err.code, "WORKTREE_DIRTY_CONFLICT");
        assert_eq!(err.files, vec!["a.txt".to_string(), "dir/b name.txt".to_string()]);
    }

    // ---------- M5：暂存 / 提交 / 撤销（R2–R16） ----------

    fn make_empty_repo(tag: &str) -> TempRepo {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("co-m5-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        git_ok(&path, &["init", "-q", "-b", "main"]);
        git_ok(&path, &["config", "user.email", "t@t"]);
        git_ok(&path, &["config", "user.name", "t"]);
        git_ok(&path, &["config", "core.autocrlf", "false"]);
        git_ok(&path, &["config", "commit.gpgsign", "false"]);
        TempRepo { path }
    }

    fn staged_names(dir: &PathBuf) -> Vec<String> {
        let out = git_ok(dir, &["-c", "core.quotepath=false", "diff", "--cached", "--name-only"]);
        out.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect()
    }

    fn undo_len(st: &AppState, p: &str) -> usize {
        st.undo_stacks.lock().unwrap().get(p).map(|s| s.len()).unwrap_or(0)
    }

    #[test]
    fn r2_stage_paths_literal_handles_special_names() {
        let tr = make_temp_repo("r2");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();

        // 校验层：放行 `*`、`:(top)` 等魔法前缀/通配符字样（靠 --literal-pathspecs 字面处理）
        for ok in ["*", ":(top)x", "-dash.txt", "dir/sub file.txt", "a[1].txt", "中文 文件.txt"] {
            assert!(validate_worktree_path(ok).is_ok(), "应放行合法相对路径: {ok}");
        }

        // Windows 文件名不允许 `*` / `:`，用 Windows 合法的特殊名验证字面匹配不误伤同目录其他文件
        let names = ["a b.txt", "中文 文件.txt", "a[1].txt", "a1.txt", "-dash.txt", "deps (1).txt"];
        for n in names {
            fs::write(tr.path.join(n), format!("content of {n}\n")).unwrap();
        }
        // 单独暂存 a[1].txt：不得被当成通配符把 a1.txt 一起吞掉
        stage_paths_inner(&st, &p, &["a[1].txt".to_string()]).unwrap();
        assert_eq!(staged_names(&tr.path), vec!["a[1].txt".to_string()], "字符类文件名必须按字面匹配");

        for n in ["a b.txt", "中文 文件.txt", "a1.txt", "-dash.txt", "deps (1).txt"] {
            let res = stage_paths_inner(&st, &p, &[n.to_string()]).unwrap_or_else(|e| panic!("stage {n} 失败: {e:?}"));
            assert!(res.changes.entries.iter().any(|e| e.path == n), "返回的最新列表应包含 {n}");
        }
        let mut staged = staged_names(&tr.path);
        staged.sort();
        let mut expected: Vec<String> = names.iter().map(|s| s.to_string()).collect();
        expected.sort();
        assert_eq!(staged, expected, "全部特殊文件名应精确暂存");
        assert!(!staged.iter().any(|s| s == "shared.txt"), "未改动的 tracked 文件不应被误暂存");
    }

    #[test]
    fn r3_unstage_paths_restores_index() {
        let tr = make_temp_repo("r3");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join("shared.txt"), "staged-edit\nkeep\n").unwrap();
        let content_before = fs::read(tr.path.join("shared.txt")).unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        assert_eq!(staged_names(&tr.path), vec!["shared.txt".to_string()]);

        let mtime_before = fs::metadata(tr.path.join("shared.txt")).unwrap().modified().unwrap();
        unstage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        assert!(staged_names(&tr.path).is_empty(), "取消暂存后 index 恢复原状");
        assert_eq!(fs::read(tr.path.join("shared.txt")).unwrap(), content_before, "工作区文件内容不变");
        let mtime_after = fs::metadata(tr.path.join("shared.txt")).unwrap().modified().unwrap();
        assert_eq!(mtime_before, mtime_after, "取消暂存不得重写工作区文件");
        // 改动仍在工作区（未暂存），可再次暂存
        let st_out = String::from_utf8_lossy(&run_raw_git(&tr.path, &["status", "--porcelain=v1"]).stdout).to_string();
        assert!(st_out.contains(" M shared.txt"), "改动应回到未暂存状态: {st_out:?}");
    }

    #[test]
    fn r4_stage_all_and_unstage_all_respect_gitignore() {
        let tr = make_temp_repo("r4");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join(".gitignore"), "ignored.log\n").unwrap();
        fs::write(tr.path.join("ignored.log"), "secret\n").unwrap();
        fs::write(tr.path.join("fresh.txt"), "new file\n").unwrap();
        fs::remove_file(tr.path.join("shared.txt")).unwrap(); // 删除也算改动

        let res = stage_all_inner(&st, &p).unwrap();
        assert!(!res.changes.head_unborn);
        let staged = staged_names(&tr.path);
        for n in [".gitignore", "fresh.txt", "shared.txt"] {
            assert!(staged.iter().any(|s| s == n), "stage_all 后应包含 {n}: {staged:?}");
        }
        assert!(!staged.iter().any(|s| s == "ignored.log"), "不得吞入 .gitignore 忽略项: {staged:?}");
        let tracked = git_ok(&tr.path, &["ls-files"]);
        assert!(!tracked.lines().any(|l| l == "ignored.log"), "忽略项不得进入 index");
        // 返回列表里 ignored.log 不出现（被忽略项 status 不显示）
        assert!(res.changes.entries.iter().all(|e| e.path != "ignored.log"));

        unstage_all_inner(&st, &p).unwrap();
        assert!(staged_names(&tr.path).is_empty(), "unstage_all 后暂存区清空");
        assert!(!tr.path.join("shared.txt").exists(), "取消暂存不还原工作区删除");
        assert!(tr.path.join("fresh.txt").exists(), "未跟踪新文件仍在工作区");
        let por = String::from_utf8_lossy(&run_raw_git(&tr.path, &["status", "--porcelain=v1"]).stdout).to_string();
        assert!(por.contains("?? fresh.txt") && por.contains(" D shared.txt"), "改动回到未暂存: {por:?}");
        assert!(!por.contains("ignored.log"), "忽略项不出现");
    }

    #[test]
    fn r5_unstage_on_unborn_head_uses_rm_cached() {
        let tr = make_empty_repo("r5");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join("first.txt"), "hello\n").unwrap();

        // 空 index 时 unstage_all 容忍 git rm 的 "did not match any files"
        let empty_all = unstage_all_inner(&st, &p).unwrap();
        assert!(empty_all.changes.head_unborn);
        assert!(empty_all.changes.entries.iter().all(|e| e.path != "first.txt" || e.index_status == "?"));

        let res = stage_paths_inner(&st, &p, &["first.txt".to_string()]).unwrap();
        assert!(res.changes.head_unborn);
        let e = res.changes.entries.iter().find(|e| e.path == "first.txt").unwrap();
        assert_eq!(e.index_status, "A");
        assert_eq!(git_ok(&tr.path, &["ls-files"]), "first.txt");

        let un = unstage_paths_inner(&st, &p, &["first.txt".to_string()]).unwrap();
        assert!(un.changes.head_unborn);
        assert!(git_ok(&tr.path, &["ls-files"]).is_empty(), "index 应被清空");
        assert!(tr.path.join("first.txt").exists(), "工作区文件必须保留");
        assert!(staged_names(&tr.path).is_empty());

        // unborn 下 stage_all / unstage_all 成对可用
        stage_all_inner(&st, &p).unwrap();
        assert_eq!(git_ok(&tr.path, &["ls-files"]), "first.txt");
        unstage_all_inner(&st, &p).unwrap();
        assert!(git_ok(&tr.path, &["ls-files"]).is_empty());
        assert!(tr.path.join("first.txt").exists());
    }

    #[test]
    fn r6_stage_rejects_invalid_paths_without_spawning_git() {
        let st = AppState::default();
        // 传入不存在的仓库目录：若在校验前尝试启动 git 会因 current_dir 不存在而得到 GIT_ERROR 而非 INVALID_PATH
        let bogus = std::env::temp_dir().join("co-m5-nonexistent-repo-dir-xyz").to_string_lossy().to_string();
        let cases: Vec<Vec<String>> = vec![
            vec![],
            vec![String::new()],
            vec!["..\\etc".to_string()],
            vec!["../etc/passwd".to_string()],
            vec!["a/../b.txt".to_string()],
            vec!["C:\\Windows\\win.ini".to_string()],
            vec!["/etc/passwd".to_string()],
            vec!["bad\0name".to_string()],
            vec!["good.txt".to_string(), "../escape.txt".to_string()],
        ];
        for bad in &cases {
            let e = stage_paths_inner(&st, &bogus, bad).unwrap_err();
            assert_eq!(e.code, "INVALID_PATH", "stage 应拒绝 {bad:?}: {e:?}");
            let e2 = unstage_paths_inner(&st, &bogus, bad).unwrap_err();
            assert_eq!(e2.code, "INVALID_PATH", "unstage 应拒绝 {bad:?}: {e2:?}");
        }
    }

    #[test]
    fn r7_commit_requires_nonempty_message() {
        let tr = make_temp_repo("r7");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join("shared.txt"), "changed\nkeep\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let head_before = git_ok(&tr.path, &["rev-parse", "HEAD"]);

        let e_empty = commit_worktree_inner(&st, &p, "").unwrap_err();
        assert_eq!(e_empty.code, "EMPTY_MESSAGE");
        let e_ws = commit_worktree_inner(&st, &p, "   \n\t\r\n ").unwrap_err();
        assert_eq!(e_ws.code, "EMPTY_MESSAGE");
        assert!(e_ws.message.contains("请输入提交信息"), "文案要点: {}", e_ws.message);

        let long = "字".repeat(4001);
        let e_long = commit_worktree_inner(&st, &p, &long).unwrap_err();
        assert_eq!(e_long.code, "MESSAGE_TOO_LONG");
        let e_nul = commit_worktree_inner(&st, &p, "ok\0bad").unwrap_err();
        assert_eq!(e_nul.code, "MESSAGE_TOO_LONG");

        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), head_before, "HEAD 不得变化");
        assert_eq!(undo_len(&st, &p), 0, "拒绝时不得压入撤销条目");
        assert_eq!(staged_names(&tr.path), vec!["shared.txt".to_string()], "暂存状态原样保留");
    }

    #[test]
    fn r8_commit_nothing_staged_is_rejected() {
        let tr = make_temp_repo("r8");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        let head_before = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        let e = commit_worktree_inner(&st, &p, "nothing here").unwrap_err();
        assert_eq!(e.code, "NOTHING_STAGED", "{e:?}");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), head_before);
        assert_eq!(undo_len(&st, &p), 0);
        assert_eq!(git_ok(&tr.path, &["rev-list", "--count", "HEAD"]), "1", "不得产生提交对象或分支推进");
    }

    #[test]
    fn r9_commit_refused_in_merge_state() {
        let tr = make_temp_repo("r9");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join("shared.txt"), "conflict-side\nkeep\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let head_before = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        let git_dir = tr.path.join(".git");

        fs::write(git_dir.join("MERGE_HEAD"), "0000000000000000000000000000000000000000\n").unwrap();
        let e = commit_worktree_inner(&st, &p, "half merge").unwrap_err();
        assert_eq!(e.code, "REPO_IN_MERGE_STATE", "{e:?}");
        assert!(e.message.contains("合并/变基/拣选中间态"));
        fs::remove_file(git_dir.join("MERGE_HEAD")).unwrap();

        fs::create_dir_all(git_dir.join("rebase-merge")).unwrap();
        let e2 = commit_worktree_inner(&st, &p, "half rebase").unwrap_err();
        assert_eq!(e2.code, "REPO_IN_MERGE_STATE");
        fs::remove_dir_all(git_dir.join("rebase-merge")).unwrap();

        fs::create_dir_all(git_dir.join("rebase-apply")).unwrap();
        let e3 = commit_worktree_inner(&st, &p, "half rebase apply").unwrap_err();
        assert_eq!(e3.code, "REPO_IN_MERGE_STATE");
        fs::remove_dir_all(git_dir.join("rebase-apply")).unwrap();

        fs::write(git_dir.join("CHERRY_PICK_HEAD"), "0000000000000000000000000000000000000000\n").unwrap();
        let e4 = commit_worktree_inner(&st, &p, "half cherry-pick").unwrap_err();
        assert_eq!(e4.code, "REPO_IN_MERGE_STATE");
        fs::remove_file(git_dir.join("CHERRY_PICK_HEAD")).unwrap();

        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), head_before, "中间态阻断后 HEAD 不变");
        assert_eq!(undo_len(&st, &p), 0);
        // 中间态解除后可正常提交
        let done = commit_worktree_inner(&st, &p, "merge resolved").unwrap();
        assert_ne!(done.oid, head_before);
    }

    #[test]
    fn r10_commit_creates_commit_with_multiline_message() {
        let tr = make_temp_repo("r10");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join("shared.txt"), "one\ntwo\nthree\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let old_head = git_ok(&tr.path, &["rev-parse", "HEAD"]);

        let msg = "feat: 多行提交标题\n\n第一行说明\nsecond body line\n";
        let done = commit_worktree_inner(&st, &p, msg).unwrap();
        let new_head = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        assert_eq!(done.oid, new_head);
        assert_ne!(new_head, old_head);
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD^1"]), old_head, "HEAD^1 必须是提交前快照");
        assert_eq!(done.subject, "feat: 多行提交标题");
        assert_eq!(done.note, None);

        // 多行信息逐字保留（git log %B 末尾有一个换行，trim 后应与输入一致）
        let stored = git_ok(&tr.path, &["log", "-1", "--format=%B"]);
        assert_eq!(stored.trim_end(), msg.trim_end(), "多行提交信息必须原样落库");
        assert!(stored.contains("\n\n第一行说明\nsecond body line"), "正文换行保留: {stored:?}");

        // 统计字段与 --numstat 一致
        let ns = git_ok(&tr.path, &["-c", "core.quotepath=false", "diff", "--numstat", &old_head, &new_head]);
        let parts: Vec<&str> = ns.split_whitespace().collect();
        let exp_add: usize = parts[0].parse().unwrap();
        let exp_del: usize = parts[1].parse().unwrap();
        assert_eq!((done.files, done.insertions, done.deletions), (1, exp_add, exp_del), "统计应对齐 numstat: {ns}");

        // 撤销条目：kind=commit、标签含截断 subject、分支 ref 移动快照
        let stack = st.undo_stacks.lock().unwrap();
        let entries: Vec<UndoEntry> = stack.get(&p).unwrap().iter().cloned().collect();
        drop(stack);
        assert_eq!(entries.len(), 1);
        let e = &entries[0];
        assert_eq!(e.kind, "commit");
        assert_eq!(e.label, "提交 \"feat: 多行提交标题\"");
        assert!(e.id >= 1);
        assert_eq!(e.prev_head_ref.as_deref(), Some("refs/heads/main"));
        assert_eq!(e.prev_head_oid.as_deref(), Some(old_head.as_str()));
        assert_eq!(e.expected_head_ref.as_deref(), Some("refs/heads/main"));
        assert_eq!(e.expected_head_oid.as_deref(), Some(new_head.as_str()));
        assert_eq!(e.changes.len(), 1);
        assert_eq!(e.changes[0].ref_full_name, "refs/heads/main");
        assert_eq!(e.changes[0].old_oid.as_deref(), Some(old_head.as_str()));
        assert_eq!(e.changes[0].new_oid.as_deref(), Some(new_head.as_str()));

        // 第二次提交：id 递增且标签截断到 40 字符
        fs::write(tr.path.join("shared.txt"), "second change\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let long_subject = format!("second {}", "很长的标题".repeat(20));
        let done2 = commit_worktree_inner(&st, &p, &long_subject).unwrap();
        assert_ne!(done2.oid, new_head);
        let stack = st.undo_stacks.lock().unwrap();
        let entries2: Vec<UndoEntry> = stack.get(&p).unwrap().iter().cloned().collect();
        drop(stack);
        assert_eq!(entries2.len(), 2);
        assert!(entries2[1].id > entries2[0].id, "撤销条目 id 必须递增");
        let expected_subject: String = long_subject.chars().take(40).collect();
        assert_eq!(entries2[1].label, format!("提交 {:?}", expected_subject));
    }

    #[test]
    fn r11_commit_hook_failure_preserves_state() {
        let tr = make_temp_repo("r11");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        let hook = tr.path.join(".git").join("hooks").join("pre-commit");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, "#!/bin/sh\necho hook-rejects-commit >&2\nexit 1\n").unwrap();

        fs::write(tr.path.join("shared.txt"), "hook blocked\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let head_before = git_ok(&tr.path, &["rev-parse", "HEAD"]);

        let e = commit_worktree_inner(&st, &p, "should fail").unwrap_err();
        assert_eq!(e.code, "COMMIT_FAILED", "{e:?}");
        let stderr = e.stderr.as_deref().unwrap_or("");
        assert!(stderr.contains("hook-rejects-commit"), "必须透传 hook 输出: {stderr}");
        assert!(e.message.contains("hook-rejects-commit"), "message 也应含 hook 文本: {}", e.message);
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), head_before, "hook 失败 HEAD 不得移动");
        assert_eq!(staged_names(&tr.path), vec!["shared.txt".to_string()], "暂存内容仍在");
        assert_eq!(undo_len(&st, &p), 0, "失败不得压入撤销条目");
        assert!(!git_ok(&tr.path, &["status", "--porcelain=v1"]).lines().any(|l| l.starts_with("UU")), "不得留下冲突标记");
    }

    #[test]
    fn r12_commit_undo_moves_branch_back_keeping_index_staged() {
        let tr = make_temp_repo("r12");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join("shared.txt"), "undo me\nkeep\n").unwrap();
        let content_before = fs::read(tr.path.join("shared.txt")).unwrap();
        let mtime_before = fs::metadata(tr.path.join("shared.txt")).unwrap().modified().unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let old_head = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        let done = commit_worktree_inner(&st, &p, "commit to undo").unwrap();
        let new_head = done.oid.clone();
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), new_head);

        let info = undo_last_inner(&st, &p).unwrap();
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/main"]), old_head, "分支应指回旧提交");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), old_head, "HEAD 仍可解析且等于旧提交");
        assert_eq!(info.head_sha.as_deref(), Some(old_head.as_str()));
        assert_eq!(staged_names(&tr.path), vec!["shared.txt".to_string()], "改动应原地回到已暂存");
        assert_eq!(fs::read(tr.path.join("shared.txt")).unwrap(), content_before, "工作区文件字节不变");
        let mtime_after = fs::metadata(tr.path.join("shared.txt")).unwrap().modified().unwrap();
        assert_eq!(mtime_before, mtime_after, "撤销提交不得触碰工作区文件");
        // 提交对象仍可从 reflog 找回
        assert_eq!(git_ok(&tr.path, &["rev-parse", "main@{1}"]), new_head, "被撤销的提交仍可从 reflog 取到");
        assert_eq!(undo_len(&st, &p), 0, "撤销条目已出栈");

        // 撤销后可以继续提交（暂存区保持提交后的树）
        let again = commit_worktree_inner(&st, &p, "re-commit after undo").unwrap();
        assert_ne!(again.oid, old_head);
    }

    #[test]
    fn r13_commit_undo_blocked_after_external_commit() {
        let tr = make_temp_repo("r13");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();

        // 更早的撤销条目：新建未切换的分支
        create_branch_inner(&st, &p, "earlier-branch", None, false).unwrap();
        fs::write(tr.path.join("shared.txt"), "committed by tool\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let done = commit_worktree_inner(&st, &p, "tool commit").unwrap();
        assert_eq!(undo_len(&st, &p), 2);

        // 外部终端又提交一次
        fs::write(tr.path.join("external.txt"), "external work\n").unwrap();
        git_ok(&tr.path, &["add", "external.txt"]);
        git_ok(&tr.path, &["commit", "-qm", "external commit"]);
        let ext_sha = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        assert_ne!(ext_sha, done.oid);

        let err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(err.code, "CAS_CONFLICT", "{err:?}");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/main"]), ext_sha, "外部提交必须保留");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), ext_sha, "分支停在外提交不动");
        assert_eq!(undo_len(&st, &p), 1, "过期 commit 条目应被移出栈，更早条目保留");

        // 更早条目仍可正常撤销
        undo_last_inner(&st, &p).unwrap();
        assert!(
            run_raw_git(&tr.path, &["show-ref", "--verify", "--quiet", "refs/heads/earlier-branch"]).status.code() == Some(1),
            "earlier-branch 应被撤销删除"
        );
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), ext_sha, "撤销更早条目不影响外部提交");
        assert_eq!(undo_len(&st, &p), 0);
    }

    #[test]
    fn r14_commit_undo_on_unborn_root_deletes_branch() {
        let tr = make_empty_repo("r14");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        fs::write(tr.path.join("first.txt"), "root content\n").unwrap();
        let staged = stage_paths_inner(&st, &p, &["first.txt".to_string()]).unwrap();
        assert!(staged.changes.head_unborn);

        let done = commit_worktree_inner(&st, &p, "root commit").unwrap();
        assert_eq!(done.files, 1);
        assert_eq!(done.insertions, 1);
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/main"]), done.oid);
        // 根提交撤销快照：old_oid 为 None
        {
            let stack = st.undo_stacks.lock().unwrap();
            let top = stack.get(&p).unwrap().back().cloned().unwrap();
            assert_eq!(top.changes[0].old_oid, None);
            assert_eq!(top.changes[0].new_oid.as_deref(), Some(done.oid.as_str()));
        }

        undo_last_inner(&st, &p).unwrap();
        assert!(
            run_raw_git(&tr.path, &["show-ref", "--verify", "--quiet", "refs/heads/main"]).status.code() == Some(1),
            "根提交撤销后分支引用应消失"
        );
        assert!(
            run_raw_git(&tr.path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).status.code() != Some(0),
            "HEAD 回到 unborn（无法解析出提交）"
        );
        assert_eq!(git_ok(&tr.path, &["ls-files"]), "first.txt", "index 保留暂存");
        assert_eq!(staged_names(&tr.path), vec!["first.txt".to_string()], "diff --cached 仍列出该文件");
        assert_eq!(fs::read_to_string(tr.path.join("first.txt")).unwrap(), "root content\n", "工作区文件仍在");
    }

    #[test]
    fn r15_commit_undo_in_detached_head_uses_no_deref() {
        let tr = make_temp_repo("r15");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        let main_before = git_ok(&tr.path, &["rev-parse", "refs/heads/main"]);
        git_ok(&tr.path, &["switch", "--detach", "main"]);
        let old_head = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        assert_eq!(old_head, main_before);

        fs::write(tr.path.join("shared.txt"), "detached edit\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let done = commit_worktree_inner(&st, &p, "detached commit").unwrap();
        assert_ne!(done.oid, old_head);
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), done.oid);
        assert!(run_raw_git(&tr.path, &["symbolic-ref", "-q", "HEAD"]).status.code() != Some(0), "提交后仍为游离 HEAD");
        {
            let stack = st.undo_stacks.lock().unwrap();
            let top = stack.get(&p).unwrap().back().cloned().unwrap();
            assert_eq!(top.changes[0].ref_full_name, "HEAD", "游离场景快照 ref 为 HEAD");
            assert_eq!(top.expected_head_ref, None, "detached 的 expected_head_ref 为 None");
            assert_eq!(top.prev_head_oid.as_deref(), Some(old_head.as_str()));
        }

        undo_last_inner(&st, &p).unwrap();
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), old_head, "HEAD 应回到旧 OID");
        assert!(run_raw_git(&tr.path, &["symbolic-ref", "-q", "HEAD"]).status.code() != Some(0), "撤销后仍是游离 HEAD");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/main"]), main_before, "任何分支引用均不得被移动");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/dev"]), git_ok(&tr.path, &["rev-parse", "dev"]));
        assert_eq!(staged_names(&tr.path), vec!["shared.txt".to_string()], "改动回到暂存区");
        assert_eq!(undo_len(&st, &p), 0);
    }

    #[test]
    fn r17_commit_undo_detached_rejected_when_head_attached_to_new_branch() {
        // R9-1：detached 提交后外部 `git switch -c tmp` 在顶端建分支并切过去，
        // 撤销必须返回 HEAD_DRIFTED、保留栈顶，且绝不把符号 HEAD 改写成裸 OID。
        let tr = make_temp_repo("r17");
        let p = tr.path.to_string_lossy().to_string();
        let st = AppState::default();
        let main_before = git_ok(&tr.path, &["rev-parse", "refs/heads/main"]);
        git_ok(&tr.path, &["switch", "--detach", "main"]);
        let old_head = git_ok(&tr.path, &["rev-parse", "HEAD"]);
        assert_eq!(old_head, main_before);

        fs::write(tr.path.join("shared.txt"), "detached edit for r17\n").unwrap();
        stage_paths_inner(&st, &p, &["shared.txt".to_string()]).unwrap();
        let done = commit_worktree_inner(&st, &p, "detached commit r17").unwrap();
        assert_ne!(done.oid, old_head);
        assert_eq!(undo_len(&st, &p), 1);

        // 外部：在待撤销提交顶端建分支 tmp 并切过去（HEAD 变为符号引用 refs/heads/tmp）
        git_ok(&tr.path, &["switch", "-c", "tmp"]);
        assert_eq!(git_ok(&tr.path, &["symbolic-ref", "-q", "HEAD"]), "refs/heads/tmp");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), done.oid);
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/tmp"]), done.oid);
        let head_file_before = fs::read_to_string(tr.path.join(".git").join("HEAD")).unwrap();

        let err = undo_last_inner(&st, &p).unwrap_err();
        assert_eq!(err.code, "HEAD_DRIFTED", "err = {err:?}");
        assert!(err.message.contains("tmp"), "错误文案应指出分支名: {}", err.message);
        assert_eq!(undo_len(&st, &p), 1, "HEAD_DRIFTED 必须保留栈顶供修复后重试");
        // 任何引用与 .git/HEAD 均不得被改动
        assert_eq!(git_ok(&tr.path, &["symbolic-ref", "-q", "HEAD"]), "refs/heads/tmp", "HEAD 必须仍挂在 tmp 分支上");
        assert_eq!(
            fs::read_to_string(tr.path.join(".git").join("HEAD")).unwrap(),
            head_file_before,
            ".git/HEAD 文件内容不得被改写为裸 OID"
        );
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), done.oid);
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/tmp"]), done.oid, "tmp 分支不得被回退");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/main"]), main_before, "main 不得被移动");
        assert!(staged_names(&tr.path).is_empty(), "提交后暂存区干净，撤销被拒后仍保持原样");
        assert_eq!(fs::read_to_string(tr.path.join("shared.txt")).unwrap(), "detached edit for r17\n", "工作区文件内容不变");

        // 回到该提交的游离 HEAD 后，重试撤销应成功；tmp 分支仍停在新提交，不被误伤
        git_ok(&tr.path, &["switch", "--detach", &done.oid]);
        undo_last_inner(&st, &p).unwrap();
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), old_head, "HEAD 回到旧 OID");
        assert!(
            run_raw_git(&tr.path, &["symbolic-ref", "-q", "HEAD"]).status.code() != Some(0),
            "撤销后仍为游离 HEAD"
        );
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/tmp"]), done.oid, "tmp 分支不受游离撤销影响");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "refs/heads/main"]), main_before);
        assert_eq!(staged_names(&tr.path), vec!["shared.txt".to_string()], "游离撤销后改动回到暂存区");
        assert_eq!(undo_len(&st, &p), 0);
    }

    #[test]
    fn r16_commit_rejected_without_open_session() {
        let tr = make_temp_repo("r16");
        let p = tr.path.to_string_lossy().to_string();
        fs::write(tr.path.join("shared.txt"), "no session\n").unwrap();
        // 直接用无会话的 AppState（模拟未打开仓库 / 压测模式语义）
        let st = AppState::default();
        let head_before = git_ok(&tr.path, &["rev-parse", "HEAD"]);

        let err = with_open_session(&st, &p, |st, c| commit_worktree_inner(st, c, "blocked")).unwrap_err();
        assert_eq!(err.code, "SESSION_NOT_FOUND", "{err:?}");
        let err_stage = with_open_session(&st, &p, |st, c| {
            stage_paths_inner(st, c, &["shared.txt".to_string()])
        })
        .unwrap_err();
        assert_eq!(err_stage.code, "SESSION_NOT_FOUND");
        assert_eq!(git_ok(&tr.path, &["rev-parse", "HEAD"]), head_before, "无会话不得执行 git commit");
        assert!(staged_names(&tr.path).is_empty(), "无会话不得执行 git add");
        assert_eq!(undo_len(&st, &p), 0);
    }
}
