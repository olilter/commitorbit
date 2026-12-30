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

use crate::git_cli::{resolve_commit, validate_rev};
use crate::graph::{AppState, RepoInfo};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const OP_TIMEOUT: Duration = Duration::from_secs(25);
const SHORT_TIMEOUT: Duration = Duration::from_secs(8);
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
    let mut cmd = Command::new("git");
    cmd.current_dir(repo_path)
        .args(["--no-pager", "-c", "core.quotepath=false", "-c", "color.ui=false"])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .env("LC_ALL", "C");
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| OpsError::git(format!("无法启动 git（请确认 Git 已安装并在 PATH 中）: {e}")))?;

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
    let subject = if snap.ref_full_name.starts_with("refs/heads/") {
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
    let out = match snap.old_oid.as_deref() {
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
        assert_eq!(err.message.contains("stash"), true);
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
}
