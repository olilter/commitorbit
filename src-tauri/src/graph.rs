use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use gix::bstr::ByteSlice;
use gix::hash::ObjectId;
use gix::revision::walk::Sorting;
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::{git_cli, watcher};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefInfo {
    pub name: String,
    pub full_name: String,
    pub sha: String,
    pub kind: String, // branch | remote | tag | stash
    pub is_head: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashInfo {
    pub index: usize,
    pub selector: String,
    pub virtual_sha: String,
    pub oid: String,
    pub base_sha: Option<String>,
    pub message: String,
    pub time: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactCommit {
    pub sha: String,
    pub parents: Vec<String>,
    pub author: String,
    pub time: i64,
    pub subject: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphPage {
    pub commits: Vec<CompactCommit>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub path: String,
    pub git_dir: String,
    pub head_sha: Option<String>,
    pub head_branch: Option<String>,
    pub default_branch: String,
    pub refs: Vec<RefInfo>,
    pub stashes: Vec<StashInfo>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub change_type: String,
    pub additions: i64,
    pub deletions: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub sha: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub message: String,
    pub files: Vec<FileChange>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshResult {
    pub info: RepoInfo,
    pub added: Vec<CompactCommit>,
    pub head_page: GraphPage,
    pub total_count: usize,
    pub history_rewritten: bool,
    /// 单次刷新 added 数组超过上限（2000）被截断时为 true
    pub added_truncated: bool,
    /// 截断前真实新增提交总数；addedTotal > 0 且 !addedIsPrefix 时 headPage 返回覆盖「已加载旧集+全部新增」的一致前缀切片
    pub added_total: usize,
    /// R4-1：added 未截断且恰好是新 order 的前 addedTotal 条（纯前缀新增、未与未加载旧历史交错）时为 true；
    /// 此时前端可直接前插 added 并按 added.length 偏移游标，后端 headPage 保持轻量首屏切片即可
    pub added_is_prefix: bool,
}

#[derive(Clone)]
struct CachedCommit {
    oid: ObjectId,
    sha: String,
    parents: Vec<String>,
}

struct RepoSession {
    info: RepoInfo,
    order: Vec<CachedCommit>,
}

type SessionMap = HashMap<String, RepoSession>;

#[derive(Default, Clone)]
pub struct AppState {
    sessions: Arc<Mutex<SessionMap>>,
    pub(crate) watchers: Arc<Mutex<watcher::WatchMap>>,
    /// 串行化本工具发起的写操作与 Undo，避免并发双击互相踩踏
    pub(crate) op_lock: Arc<Mutex<()>>,
    pub(crate) undo_stacks: Arc<Mutex<HashMap<String, std::collections::VecDeque<crate::ops::UndoEntry>>>>,
    pub(crate) undo_seq: Arc<std::sync::atomic::AtomicU64>,
}

impl AppState {
    pub(crate) fn canonical_key(path: &str) -> Result<String, String> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|e| format!("路径不存在: {e}"))?
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .trim_end_matches(['\\', '/'])
            .to_string();
        Ok(canonical)
    }

    pub(crate) fn has_session(&self, canonical_path: &str) -> bool {
        self.sessions
            .lock()
            .map(|m| m.contains_key(canonical_path))
            .unwrap_or(false)
    }

    /// 写操作成功后立即重算会话骨架与 refs，返回最新 RepoInfo（前端再主动 performRefresh）
    pub(crate) fn reload_info(&self, canonical_path: &str) -> Result<RepoInfo, String> {
        let session = open_and_load(canonical_path)?;
        let info = session.info.clone();
        let mut map = self.sessions.lock().map_err(|_| "内部锁错误".to_string())?;
        map.insert(canonical_path.to_string(), session);
        Ok(info)
    }
}

fn short_ref_name(full: &str) -> String {
    if full == "refs/stash" {
        return "stash".to_string();
    }
    for p in ["refs/heads/", "refs/remotes/", "refs/tags/"] {
        if let Some(rest) = full.strip_prefix(p) {
            return rest.to_string();
        }
    }
    full.to_string()
}

fn clean_path_str(p: &Path) -> String {
    p.to_string_lossy()
        .trim_start_matches(r"\\?\")
        .trim_end_matches(['\\', '/'])
        .to_string()
}

/// linked worktree 的 `.git/worktrees/<name>` 内含 `commondir` 指针文件，stash reflog 与共享 refs 在公共 git dir。
fn resolve_common_git_dir(git_dir: &str) -> PathBuf {
    let base = PathBuf::from(git_dir);
    if let Ok(cd) = std::fs::read_to_string(base.join("commondir")) {
        let raw = cd.trim();
        if !raw.is_empty() {
            let p = PathBuf::from(raw);
            let resolved = if p.is_absolute() { p } else { base.join(p) };
            if let Ok(canon) = std::fs::canonicalize(&resolved) {
                return PathBuf::from(clean_path_str(&canon));
            }
            return resolved;
        }
    }
    base
}

fn collect_stashes(repo: &gix::Repository, git_dir: &str) -> Vec<StashInfo> {
    let mut out = Vec::new();
    let common_dir = resolve_common_git_dir(git_dir);
    let log_path = common_dir.join("logs").join("refs").join("stash");
    let Ok(content) = std::fs::read_to_string(log_path) else {
        return out;
    };
    for (index, line) in content.lines().rev().take(50).enumerate() {
        let (meta, msg) = line.split_once('\t').unwrap_or((line, ""));
        let mut parts = meta.split_whitespace();
        let _old = parts.next();
        let new_sha = parts.next().unwrap_or("");
        let Ok(oid) = ObjectId::from_hex(new_sha.as_bytes()) else { continue };
        let Ok(commit) = repo.find_commit(oid) else { continue };
        let base_sha = commit.parent_ids().next().map(|p| p.to_string());
        let time = commit.time().map(|t| t.seconds).unwrap_or(0);
        let fallback_msg = commit
            .message_raw()
            .map(|m| m.to_str_lossy().lines().next().unwrap_or("").to_string())
            .unwrap_or_else(|_| "Stash".to_string());
        let message = if msg.trim().is_empty() { fallback_msg } else { msg.trim().to_string() };
        let oid_hex = oid.to_string();
        out.push(StashInfo {
            index,
            selector: format!("stash@{{{index}}}"),
            virtual_sha: format!("STASH-{}", &oid_hex[..12]),
            oid: oid_hex,
            base_sha,
            message,
            time,
        });
    }
    out
}

fn open_and_load(path: &str) -> Result<RepoSession, String> {
    let mut repo = gix::open(path).map_err(|e| format!("无法打开 Git 仓库: {e}"))?;
    repo.object_cache_size(32 * 1024 * 1024);

    let git_dir = clean_path_str(repo.path());
    let head_sha = repo.head_id().ok().map(|id| id.to_string());
    let head_branch = repo
        .head_name()
        .ok()
        .flatten()
        .map(|n| short_ref_name(&n.to_string()))
        .filter(|s| !s.is_empty());

    let mut refs_out: Vec<RefInfo> = Vec::new();
    let mut seen_refs = HashSet::new();
    let mut tip_oids: Vec<ObjectId> = Vec::new();
    let mut seen_tips = HashSet::new();

    if let Ok(platform) = repo.references() {
        if let Ok(iter) = platform.all() {
            for item in iter {
                let Ok(mut r) = item else { continue };
                let full_name = r.name().to_string();
                if full_name.contains("/HEAD") && full_name != "refs/stash" {
                    continue;
                }
                let kind = if full_name.starts_with("refs/heads/") {
                    "branch"
                } else if full_name.starts_with("refs/remotes/") {
                    "remote"
                } else if full_name.starts_with("refs/tags/") {
                    "tag"
                } else if full_name == "refs/stash" {
                    "stash"
                } else {
                    continue;
                };
                let sha_id = if kind == "tag" {
                    r.peel_to_commit().map(|c| c.id).or_else(|_| r.peel_to_id().map(|i| i.detach()))
                } else {
                    r.peel_to_id().map(|i| i.detach())
                };
                if let Ok(oid) = sha_id {
                    if seen_refs.insert(full_name.clone()) {
                        // stash 真实内部提交（含 index 父提交）不进主拓扑遍历，图谱上用 Stash 虚拟节点表达
                        if kind != "stash" && seen_tips.insert(oid) {
                            tip_oids.push(oid);
                        }
                        refs_out.push(RefInfo {
                            name: short_ref_name(&full_name),
                            full_name,
                            sha: oid.to_string(),
                            kind: kind.to_string(),
                            is_head: false,
                        });
                    }
                }
            }
        }
    }

    // detached HEAD 下确保 HEAD 提交也在遍历起点内
    if let Some(hs) = &head_sha {
        if let Ok(oid) = ObjectId::from_hex(hs.as_bytes()) {
            if seen_tips.insert(oid) {
                tip_oids.push(oid);
            }
        }
    }

    if let Some(hs) = &head_sha {
        for r in &mut refs_out {
            if r.kind == "branch" && &r.sha == hs && Some(&r.name) == head_branch.as_ref() {
                r.is_head = true;
            }
        }
    }

    let default_branch = head_branch
        .clone()
        .or_else(|| {
            if refs_out.iter().any(|r| r.kind == "branch" && r.name == "main") {
                Some("main".to_string())
            } else if refs_out.iter().any(|r| r.kind == "branch" && r.name == "master") {
                Some("master".to_string())
            } else {
                refs_out
                    .iter()
                    .find(|r| r.kind == "branch")
                    .map(|r| r.name.clone())
            }
        })
        .unwrap_or_else(|| "main".to_string());

    let mut order: Vec<CachedCommit> = Vec::new();
    if !tip_oids.is_empty() {
        let walk = repo
            .rev_walk(tip_oids.iter().copied())
            .sorting(Sorting::DateOrder)
            .all()
            .map_err(|e| format!("初始化提交遍历失败: {e}"))?;
        for item in walk {
            let info = item.map_err(|e| format!("遍历提交失败: {e}"))?;
            let parents: Vec<String> = info.parent_ids.iter().map(|id| id.to_string()).collect();
            let sha = info.id.to_string();
            order.push(CachedCommit { oid: info.id, sha, parents });
        }
    }

    let stashes = collect_stashes(&repo, &git_dir);

    let info = RepoInfo {
        path: path.to_string(),
        git_dir,
        head_sha,
        head_branch,
        default_branch,
        refs: refs_out,
        stashes,
    };
    Ok(RepoSession { info, order })
}

fn ensure_session_in(path: &str, sessions: &Arc<Mutex<SessionMap>>) -> Result<(), String> {
    {
        let map = sessions.lock().map_err(|_| "内部锁错误")?;
        if map.contains_key(path) {
            return Ok(());
        }
    }
    let session = open_and_load(path)?;
    let mut map = sessions.lock().map_err(|_| "内部锁错误")?;
    map.insert(path.to_string(), session);
    Ok(())
}

#[tauri::command]
pub async fn open_repository<R: tauri::Runtime>(
    app: AppHandle<R>,
    path: String,
    state: State<'_, AppState>,
) -> Result<(RepoInfo, GraphPage), String> {
    let canonical = AppState::canonical_key(&path)?;

    let sessions_arc = state.sessions.clone();
    let canonical_clone = canonical.clone();
    let (info, page, git_dir) = tauri::async_runtime::spawn_blocking(move || {
        let session = open_and_load(&canonical_clone)?;
        let info = session.info.clone();
        let git_dir = info.git_dir.clone();
        let page = build_page(&canonical_clone, 0, 400, &session)?;
        let mut map = sessions_arc.lock().map_err(|_| "内部锁错误")?;
        map.insert(canonical_clone, session);
        Ok::<_, String>((info, page, git_dir))
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))??;

    // 非致命：即使监听失败也不影响打开仓库（仍可手动刷新）；监听公共 git dir 以覆盖 linked worktree 共享 refs
    let watch_root = clean_path_str(&resolve_common_git_dir(&git_dir));
    if let Err(e) = watcher::ensure_watching(&app, &state.watchers, &canonical, &watch_root, &canonical) {
        eprintln!("git dir watch unavailable: {e}");
    }

    Ok((info, page))
}

fn build_page(
    repo_path: &str,
    offset: usize,
    limit: usize,
    session: &RepoSession,
) -> Result<GraphPage, String> {
    let (slice, end, has_more) = page_slice_from_order(&session.order, offset, limit);
    let commits = decode_commits(repo_path, &slice)?;
    Ok(GraphPage {
        commits,
        next_cursor: if has_more { Some(end.to_string()) } else { None },
        has_more,
    })
}

fn page_slice_from_order(
    order: &[CachedCommit],
    offset: usize,
    limit: usize,
) -> (Vec<CachedCommit>, usize, bool) {
    let total = order.len();
    let end = offset.saturating_add(limit).min(total);
    let slice: Vec<CachedCommit> = if offset >= total { Vec::new() } else { order[offset..end].to_vec() };
    (slice, end, end < total)
}

fn decode_commits(repo_path: &str, slice: &[CachedCommit]) -> Result<Vec<CompactCommit>, String> {
    let repo = gix::open(repo_path).map_err(|e| format!("无法重新打开仓库: {e}"))?;
    let mut commits = Vec::with_capacity(slice.len());
    for c in slice {
        let mut author = String::new();
        let mut time = 0i64;
        let mut subject = String::new();
        if let Ok(commit) = repo.find_commit(c.oid) {
            time = commit.time().map(|t| t.seconds).unwrap_or(0);
            if let Ok(a) = commit.author() {
                author = a.name.to_str_lossy().into_owned();
            }
            if let Ok(raw) = commit.message_raw() {
                subject = raw
                    .to_str_lossy()
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
            }
        }
        commits.push(CompactCommit {
            sha: c.sha.clone(),
            parents: c.parents.clone(),
            author,
            time,
            subject,
        });
    }
    Ok(commits)
}

fn get_graph_page_inner(
    canonical: &str,
    cursor: Option<&str>,
    limit: Option<usize>,
    sessions: &Arc<Mutex<SessionMap>>,
) -> Result<GraphPage, String> {
    ensure_session_in(canonical, sessions)?;
    let offset = match cursor.map(str::trim).filter(|s| !s.is_empty()) {
        None => 0,
        Some(s) => s.parse::<usize>().map_err(|_| format!("非法的分页游标 cursor: '{s}'"))?,
    };
    let limit = limit.unwrap_or(400).clamp(1, 2000);

    // 锁内只克隆分页所需的轻量骨架切片，释放锁后再解码提交详情，避免并发请求串行解码
    let (slice, end, has_more) = {
        let map = sessions.lock().map_err(|_| "内部锁错误")?;
        let session = map.get(canonical).ok_or("仓库会话不存在，请先 open_repository")?;
        page_slice_from_order(&session.order, offset, limit)
    };
    let commits = decode_commits(canonical, &slice)?;
    Ok(GraphPage {
        commits,
        next_cursor: if has_more { Some(end.to_string()) } else { None },
        has_more,
    })
}

#[tauri::command]
pub async fn get_graph_page(
    path: String,
    cursor: Option<String>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<GraphPage, String> {
    let canonical = AppState::canonical_key(&path)?;
    let sessions = state.sessions.clone();
    tauri::async_runtime::spawn_blocking(move || {
        get_graph_page_inner(&canonical, cursor.as_deref(), limit, &sessions)
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))?
}

const MAX_REFRESH_ADDED: usize = 2000;
const MAX_LOADED_SHAS_FOR_REWRITE: usize = 50_000;

fn refresh_repository_inner(
    canonical: &str,
    loaded_shas: Option<Vec<String>>,
    sessions_arc: &Arc<Mutex<SessionMap>>,
) -> Result<(RefreshResult, String), String> {
    let new_session = open_and_load(canonical)?;
    let loaded = loaded_shas.unwrap_or_default();

    let (mut added_cached, history_rewritten) = {
        let map = sessions_arc.lock().map_err(|_| "内部锁错误")?;
        if let Some(old) = map.get(canonical) {
            let old_set: HashSet<&str> = old.order.iter().map(|c| c.sha.as_str()).collect();
            let mut added = Vec::new();
            for c in &new_session.order {
                if !old_set.contains(c.sha.as_str()) {
                    added.push(c.clone());
                }
            }
            let new_set: HashSet<&str> = new_session.order.iter().map(|c| c.sha.as_str()).collect();
            let rewritten = loaded.iter().any(|s| !new_set.contains(s.as_str()));
            (added, rewritten)
        } else {
            let all = new_session.order.clone();
            (all, false)
        }
    };

    // added_total 记录截断前真实新增总数；added 数组本身上限 2000，非前缀时通过一致前缀 headPage 与分页游标连续下发
    let added_total = added_cached.len();
    let added_truncated = added_total > MAX_REFRESH_ADDED;
    // R4-1：仅当新增未截断且全部占据新 order 的头部区间（前 added_total 条全是新增）时，前插拼装才不会漏掉交错旧提交
    let added_is_prefix = !added_truncated
        && new_session.order.len() >= added_total
        && new_session.order[..added_total]
            .iter()
            .zip(added_cached.iter())
            .all(|(a, b)| a.sha == b.sha);
    if added_truncated {
        added_cached.truncate(MAX_REFRESH_ADDED);
    }

    // 锁外解码新增提交与首屏历史切片，不在持有 sessions Mutex 时执行 gix 解码
    let added = decode_commits(canonical, &added_cached)?;
    let head_limit = if added_total > 0 && !added_is_prefix {
        // NEW-1 / NEW-4：非前缀（新增与未加载旧历史交错）或 added 截断时，
        // 返回覆盖「已加载旧集 + 全部新增」的一致前缀切片（受 5 万上限保护），前端整体替换并以 headPage 游标续拉
        loaded
            .len()
            .saturating_add(added_total)
            .clamp(400, MAX_LOADED_SHAS_FOR_REWRITE)
    } else if history_rewritten {
        // 历史改写恢复已加载数量的历史切片（不封顶 2000，避免把已加载几万条静默裁成 2000）
        loaded.len().clamp(400, MAX_LOADED_SHAS_FOR_REWRITE)
    } else {
        // R4-1：纯前缀新增或零新增时前端走增量前插 / 原地更新，无需大切片；headPage 封顶 2000 避免每次监听解码数万提交
        loaded.len().clamp(400, MAX_REFRESH_ADDED)
    };
    let head_page = build_page(canonical, 0, head_limit, &new_session)?;
    let total_count = new_session.order.len();
    let info = new_session.info.clone();
    let git_dir = info.git_dir.clone();

    {
        let mut map = sessions_arc.lock().map_err(|_| "内部锁错误")?;
        map.insert(canonical.to_string(), new_session);
    }
    Ok((
        RefreshResult {
            info,
            added,
            head_page,
            total_count,
            history_rewritten,
            added_truncated,
            added_total,
            added_is_prefix,
        },
        git_dir,
    ))
}

#[tauri::command]
pub async fn refresh_repository<R: tauri::Runtime>(
    app: AppHandle<R>,
    path: String,
    loaded_shas: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<RefreshResult, String> {
    let canonical = AppState::canonical_key(&path)?;

    let sessions_arc = state.sessions.clone();
    let canonical_clone = canonical.clone();
    let (result, git_dir) = tauri::async_runtime::spawn_blocking(move || {
        refresh_repository_inner(&canonical_clone, loaded_shas, &sessions_arc)
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))??;

    let watch_root = clean_path_str(&resolve_common_git_dir(&git_dir));
    let _ = watcher::ensure_watching(&app, &state.watchers, &canonical, &watch_root, &canonical);
    Ok(result)
}

#[tauri::command]
pub async fn get_commit_detail(
    path: String,
    sha: String,
    state: State<'_, AppState>,
) -> Result<CommitDetail, String> {
    let canonical = AppState::canonical_key(&path)?;
    let sessions = state.sessions.clone();
    tauri::async_runtime::spawn_blocking(move || {
        ensure_session_in(&canonical, &sessions)?;
        get_commit_detail_inner(&canonical, &sha)
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))?
}

fn get_commit_detail_inner(path: &str, sha: &str) -> Result<CommitDetail, String> {
    let repo = gix::open(path).map_err(|e| format!("无法打开仓库: {e}"))?;
    let oid = ObjectId::from_hex(sha.as_bytes()).map_err(|e| format!("SHA 格式错误: {e}"))?;
    let commit = repo.find_commit(oid).map_err(|e| format!("提交不存在: {e}"))?;

    let time = commit.time().map(|t| t.seconds).unwrap_or(0);
    let (author_name, email) = match commit.author() {
        Ok(a) => (a.name.to_str_lossy().into_owned(), a.email.to_str_lossy().into_owned()),
        Err(_) => (String::new(), String::new()),
    };
    let message = commit
        .message_raw()
        .map(|m| m.to_str_lossy().into_owned())
        .unwrap_or_default();
    let parents: Vec<String> = commit.parent_ids().map(|p| p.to_string()).collect();

    let tree = commit.tree().map_err(|e| format!("读取提交目录失败: {e}"))?;
    let parent_tree = commit
        .parent_ids()
        .next()
        .and_then(|pid| repo.find_commit(pid).ok())
        .and_then(|pc| pc.tree().ok());

    let numstat = git_cli::commit_numstat_map(path, sha);
    let mut files = Vec::new();
    // NEW-6：显式开启重命名检测（与 git diff -M 默认 50% 相似度一致、不检测 copy），不读取用户 diff.renames=false，
    // 避免详情把一次改名拆成 phantom 0/0 DELETE + ADD，同时保持与 commit_numstat_map / commit_diff 分类口径一致
    let diff_opts =
        gix::diff::Options::default().with_rewrites(Some(gix::diff::Rewrites::default()));
    if let Ok(changes) = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), diff_opts) {
        use gix::object::tree::diff::ChangeDetached as C;
        for ch in changes {
            let is_tree = match &ch {
                C::Addition { entry_mode, .. }
                | C::Deletion { entry_mode, .. }
                | C::Modification { entry_mode, .. }
                | C::Rewrite { entry_mode, .. } => entry_mode.is_tree(),
            };
            if is_tree {
                continue;
            }
            let kind = match &ch {
                C::Addition { .. } => "ADD",
                C::Deletion { .. } => "DELETE",
                C::Modification { .. } => "MODIFY",
                C::Rewrite { copy, .. } => {
                    if *copy { "COPY" } else { "RENAME" }
                }
            };
            let location = ch.location().to_str_lossy().into_owned();
            let (additions, deletions) = numstat.get(&location).copied().unwrap_or((0, 0));
            files.push(FileChange {
                path: location,
                change_type: kind.to_string(),
                additions,
                deletions,
            });
            if files.len() >= 500 {
                break;
            }
        }
    }

    Ok(CommitDetail {
        sha: sha.to_string(),
        parents,
        author: author_name,
        email,
        time,
        message,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::tests::{git_ok, make_temp_repo};
    use std::fs;
    use std::process::Command;

    #[test]
    fn topo_order_pagination_and_detail_on_self_contained_repo() {
        // 自包含临时仓库（不依赖本机固定绝对路径，也不对 E:\IDEA\codehub 做任何读取以外的假设）
        let tr = make_temp_repo("graph-topo");
        // 追加 12 个分叉提交 + 1 次合并，制造真实分叉与 merge 父子边
        for i in 0..8 {
            let f = format!("f{i}.txt");
            fs::write(tr.path.join(&f), format!("v{i}\n")).unwrap();
            git_ok(&tr.path, &["add", &f]);
            git_ok(&tr.path, &["commit", "-qm", &format!("main commit {i}")]);
        }
        git_ok(&tr.path, &["checkout", "-q", "dev"]);
        git_ok(&tr.path, &["merge", "--no-ff", "-q", "-m", "merge main into dev", "main"]);

        let repo_path = tr.path.to_string_lossy().to_string();
        let session = open_and_load(&repo_path).expect("open temp repo");
        assert!(session.order.len() >= 11, "graph must have >=11 commits, got {}", session.order.len());
        assert!(session.info.refs.iter().any(|r| r.kind == "branch"), "branches found");

        // 严格拓扑校验：每个提交的父节点下标必须大于它自身下标
        let mut pos = HashMap::new();
        for (i, c) in session.order.iter().enumerate() {
            pos.insert(c.sha.clone(), i);
        }
        let mut checked_edges = 0usize;
        for (i, c) in session.order.iter().enumerate() {
            for p in &c.parents {
                if let Some(&pi) = pos.get(p) {
                    assert!(pi > i, "parent must appear after child: {} (parent idx {pi}) before child idx {i}", c.sha);
                    checked_edges += 1;
                }
            }
        }
        assert!(checked_edges >= 10, "应检查到足够多的真实父子边，实际 {checked_edges}");

        // 分页游标无重叠、连续
        let page_size = 5usize;
        let p1 = build_page(&repo_path, 0, page_size, &session).unwrap();
        let p2 = build_page(&repo_path, page_size, page_size, &session).unwrap();
        assert_eq!(p1.commits.len(), page_size);
        assert!(p2.commits.len() == page_size);
        let set1: HashSet<_> = p1.commits.iter().map(|c| c.sha.clone()).collect();
        for c in &p2.commits {
            assert!(!set1.contains(&c.sha), "page overlap on {}", c.sha);
            assert!(!c.subject.is_empty(), "decoded subject non-empty");
        }

        // 详情读取 + 真实增删行数
        let first_sha = session.order[0].sha.clone();
        let detail = get_commit_detail_inner(&repo_path, &first_sha);
        assert!(detail.is_ok(), "detail ok: {:?}", detail.err());
        let d = detail.unwrap();
        assert_eq!(d.sha, first_sha);
        assert!(!d.message.is_empty());
        assert!(!d.files.is_empty() && (d.files.iter().any(|f| f.additions > 0 || f.deletions > 0)), "merge commit detail 文件列表可读");
    }

    #[test]
    fn stash_refs_and_virtual_sha_are_isolated_from_main_topo() {
        let tr = make_temp_repo("graph-stash-iso");
        // 明确创建 stash，杜绝无 stash 时零迭代假绿
        fs::write(tr.path.join("shared.txt"), "stashed change\nkeep\n").unwrap();
        git_ok(&tr.path, &["stash", "push", "-m", "test stash for isolation"]);

        let path = tr.path.to_string_lossy().to_string();
        let session = open_and_load(&path).unwrap();
        assert!(!session.info.stashes.is_empty(), "自建仓已创建 stash，必须枚举到 stash（防假绿）");
        let stash_oids: HashSet<&str> = session.info.stashes.iter().map(|s| s.oid.as_str()).collect();
        assert!(session.info.refs.iter().any(|r| r.kind == "stash" && r.full_name == "refs/stash"));
        for r in session.info.refs.iter().filter(|r| r.kind == "stash") {
            assert_eq!(r.full_name, "refs/stash");
            assert!(stash_oids.contains(r.sha.as_str()), "stash ref 指向 stash oid");
        }
        for st in &session.info.stashes {
            assert!(st.virtual_sha.starts_with("STASH-"));
            assert_ne!(st.virtual_sha, st.oid);
            assert!(!session.order.iter().any(|c| c.sha == st.oid), "stash 内部提交不得进入主拓扑 order");
        }
    }

    #[test]
    fn graph_page_rejects_bad_cursor_and_survives_max_limit() {
        let tr = make_temp_repo("graph-page-limits");
        let canonical = AppState::canonical_key(&tr.path.to_string_lossy()).unwrap();
        let sessions: Arc<Mutex<SessionMap>> = Arc::new(Mutex::new(HashMap::new()));

        // 非数字 cursor 返回明确参数错误而非静默回第 0 页
        let bad = get_graph_page_inner(&canonical, Some("abc"), Some(100), &sessions);
        assert!(bad.is_err() && bad.unwrap_err().contains("非法的分页游标"));

        // limit = usize::MAX 不触发 offset+limit 溢出 panic，且被 clamp 到安全页大小
        let big = get_graph_page_inner(&canonical, Some("1"), Some(usize::MAX), &sessions).unwrap();
        assert!(big.commits.len() <= 2000);
    }

    #[test]
    fn stash_reflog_enumeration_and_refresh_delta_on_temp_repo() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("co-graph-test-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let run_git = |args: &[&str]| {
            let mut cmd = Command::new("git");
            cmd.current_dir(&dir)
                .args(args)
                .env("LC_ALL", "C")
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(std::process::Stdio::null());
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            let out = cmd.output().unwrap();
            assert!(out.status.success(), "git {:?}: {}", args, String::from_utf8_lossy(&out.stderr));
            out
        };
        run_git(&["init", "-q", "-b", "main"]);
        run_git(&["config", "user.email", "t@t"]);
        run_git(&["config", "user.name", "t"]);
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        run_git(&["add", "a.txt"]);
        run_git(&["commit", "-qm", "c1"]);
        let base_sha = String::from_utf8(run_git(&["rev-parse", "HEAD"]).stdout).unwrap().trim().to_string();

        fs::write(dir.join("a.txt"), "2\n").unwrap();
        run_git(&["stash", "push", "-m", "first stash"]);
        fs::write(dir.join("a.txt"), "3\n").unwrap();
        run_git(&["stash", "push", "-m", "second stash"]);

        let p = dir.to_string_lossy().to_string();
        let s1 = open_and_load(&p).unwrap();
        assert_eq!(s1.info.stashes.len(), 2, "应枚举出 2 个 stash");
        assert_eq!(s1.info.stashes[0].selector, "stash@{0}");
        assert!(s1.info.stashes[0].message.contains("second stash"), "最新 stash 应在 stash@{{0}}: {}", s1.info.stashes[0].message);
        assert_eq!(s1.info.stashes[0].base_sha.as_deref(), Some(base_sha.as_str()));
        assert!(s1.info.refs.iter().any(|r| r.kind == "stash" && r.full_name == "refs/stash"));
        let stash_real_oids: HashSet<String> = s1.info.stashes.iter().map(|s| s.oid.clone()).collect();
        assert!(!s1.order.iter().any(|c| stash_real_oids.contains(&c.sha)), "stash 内部提交不应进入主拓扑 order");
        assert_ne!(s1.info.stashes[0].virtual_sha, s1.info.stashes[1].virtual_sha);

        // 模拟外部提交新节点：新 session order 差集恰为新增提交
        run_git(&["stash", "pop", "-q"]);
        fs::write(dir.join("b.txt"), "hello\n").unwrap();
        run_git(&["add", "b.txt"]);
        run_git(&["commit", "-qm", "external commit c2"]);
        let s2 = open_and_load(&p).unwrap();
        let old_set: HashSet<&str> = s1.order.iter().map(|c| c.sha.as_str()).collect();
        let added: Vec<&CachedCommit> = s2.order.iter().filter(|c| !old_set.contains(c.sha.as_str())).collect();
        assert_eq!(added.len(), 1, "外部 commit 后差集应有 1 个新提交");
        assert_eq!(added[0].parents, vec![base_sha.clone()]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refresh_added_truncated_returns_consistent_head_page_and_added_total() {
        use std::io::Write;
        use std::process::Stdio;

        let tr = make_temp_repo("graph-refresh-trunc");
        let p = tr.path.to_string_lossy().to_string();
        let canonical = AppState::canonical_key(&p).unwrap();

        // 旧会话（未刷新前已打开仓库的状态）
        let s_old = open_and_load(&p).unwrap();
        let old_tip = s_old.info.head_sha.clone().unwrap();
        let old_all_shas: Vec<String> = s_old.order.iter().map(|c| c.sha.clone()).collect();
        let old_partial_shas: Vec<String> = old_all_shas.iter().take(1).cloned().collect();

        let run_git_stdin = |args: &[&str], input: &[u8]| {
            let mut cmd = Command::new("git");
            cmd.current_dir(&tr.path)
                .args(args)
                .env("LC_ALL", "C")
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            let mut child = cmd.spawn().unwrap();
            child.stdin.take().unwrap().write_all(input).unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success(), "git {:?}: {}", args, String::from_utf8_lossy(&out.stderr));
        };

        // 用 fast-import 一次构造 3000 个新提交到独立分支 refs/heads/bulk（不改动工作区文件，秒级完成）
        const FRESH_N: usize = 3000;
        let mut stream = String::new();
        for k in 0..FRESH_N {
            let msg = format!("bulk commit {k}\n");
            stream.push_str(&format!(
                "commit refs/heads/bulk\nmark :{}\ncommitter T <t@t> {} +0000\ndata {}\n{msg}",
                k + 1,
                2_000_000_000i64 + k as i64, // 时间戳明确新于旧提交，确保 DateOrder 稳定
                msg.len()
            ));
            if k == 0 {
                stream.push_str(&format!("from {old_tip}\n\n"));
            } else {
                stream.push_str(&format!("from :{k}\n\n"));
            }
        }
        stream.push_str("done\n");
        run_git_stdin(&["fast-import", "--quiet"], stream.as_bytes());
        let bulk_tip = git_ok(&tr.path, &["rev-parse", "refs/heads/bulk"]);

        let sessions: Arc<Mutex<SessionMap>> = Arc::new(Mutex::new(HashMap::new()));
        // 用真正的旧会话覆盖（不含 bulk 分支提交）
        sessions.lock().unwrap().insert(canonical.clone(), RepoSession {
            info: s_old.info.clone(),
            order: s_old.order.clone(),
        });

        // 场景 A：旧历史未全部加载（loadedShas 仅部分提交，对应前端 nextCursor 非空），新增 3000 > 2000 触发 addedTruncated
        let (res_a, _) = refresh_repository_inner(&canonical, Some(old_partial_shas.clone()), &sessions).unwrap();
        assert!(res_a.added_truncated && !res_a.history_rewritten);
        assert!(!res_a.added_is_prefix, "截断时 addedIsPrefix 必须为 false");
        assert_eq!(res_a.added_total, FRESH_N, "addedTotal 必须是截断前真实新增数");
        assert_eq!(res_a.added.len(), MAX_REFRESH_ADDED, "added 数组仍限制在 2000 条");
        assert_eq!(res_a.head_page.commits.len(), old_partial_shas.len() + FRESH_N);
        assert_eq!(
            res_a.head_page.next_cursor.as_deref(),
            Some(res_a.head_page.commits.len().to_string().as_str())
        );
        assert!(res_a.head_page.has_more, "旧历史还有未加载部分，hasMore 必须保持 true");

        // 从 headPage 游标继续翻页直到结束：必须拼出完整且无重复的全集，3000 个新提交一个不少
        let mut seen = HashSet::new();
        for c in &res_a.head_page.commits {
            assert!(seen.insert(c.sha.clone()), "headPage 内不得有重复 SHA");
        }
        let mut cursor = res_a.head_page.next_cursor.clone();
        let mut more = res_a.head_page.has_more;
        while more {
            let page = get_graph_page_inner(&canonical, cursor.as_deref(), Some(500), &sessions).unwrap();
            for c in &page.commits {
                assert!(seen.insert(c.sha.clone()), "翻页切片不得与已加载重叠: {}", c.sha);
            }
            more = page.has_more;
            cursor = page.next_cursor;
        }
        assert_eq!(seen.len(), res_a.total_count, "拼接后已加载数必须等于后端 totalCount（零丢失）");
        for c in &s_old.order {
            assert!(seen.contains(&c.sha), "旧提交不得丢失");
        }

        // 验证后端新会话 order 本身严格拓扑（父下标 > 子下标）
        {
            let map = sessions.lock().unwrap();
            let cur = map.get(&canonical).unwrap();
            let mut pos = HashMap::new();
            for (i, c) in cur.order.iter().enumerate() { pos.insert(c.sha.as_str(), i); }
            for (i, c) in cur.order.iter().enumerate() {
                for par in &c.parents {
                    if let Some(&pi) = pos.get(par.as_str()) { assert!(pi > i, "父下标必须大于子下标"); }
                }
            }
        }

        // 场景 B：先删 bulk ref 回到旧历史，恢复旧会话后重新挂上 bulk ref，模拟旧历史已全部加载（nextCursor=null / hasMore=false）
        run_git_stdin(&["update-ref", "-d", "refs/heads/bulk"], b"");
        let s_old_again = open_and_load(&p).unwrap();
        assert_eq!(s_old_again.order.len(), old_all_shas.len());
        sessions.lock().unwrap().insert(canonical.clone(), s_old_again);
        run_git_stdin(&["update-ref", "refs/heads/bulk", &bulk_tip], b"");

        let (res_b, _) = refresh_repository_inner(&canonical, Some(old_all_shas.clone()), &sessions).unwrap();
        assert!(res_b.added_truncated && !res_b.history_rewritten);
        assert!(!res_b.added_is_prefix);
        assert_eq!(res_b.added_total, FRESH_N);
        assert_eq!(res_b.head_page.commits.len(), old_all_shas.len() + FRESH_N, "全部旧历史已加载时须一次覆盖全部新提交");
        assert_eq!(res_b.head_page.next_cursor, None);
        assert!(!res_b.head_page.has_more, "全部加载完毕后 hasMore 必须为 false");
        let b_shas: HashSet<&str> = res_b.head_page.commits.iter().map(|c| c.sha.as_str()).collect();
        assert_eq!(b_shas.len(), old_all_shas.len() + FRESH_N, "headPage 无重复提交");
    }

    #[test]
    fn refresh_non_truncated_interleaved_returns_consistent_head_page() {
        use std::io::Write;
        use std::process::Stdio;

        let tr = make_temp_repo("graph-refresh-interleaved");
        let p = tr.path.to_string_lossy().to_string();
        let canonical = AppState::canonical_key(&p).unwrap();

        // 只保留 main 单链，避免 dev 分支提交干扰旧 order 下标计算
        git_ok(&tr.path, &["update-ref", "-d", "refs/heads/dev"]);
        let base_tip = git_ok(&tr.path, &["rev-parse", "refs/heads/main"]);
        let base_ts: i64 = git_ok(&tr.path, &["log", "-1", "--format=%ct", &base_tip])
            .parse::<i64>()
            .unwrap();

        let run_fast_import = |stream: &str| {
            let mut cmd = Command::new("git");
            cmd.current_dir(&tr.path)
                .args(["fast-import", "--quiet"])
                .env("LC_ALL", "C")
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            let mut child = cmd.spawn().unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(stream.as_bytes())
                .unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(
                out.status.success(),
                "fast-import: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        };

        // 旧 main 追加 600 个线性提交：k=0 为链根、k=599 为 tip，时间戳随提交顺序递增 base_ts + 10000 + k*10
        let chain_base_ts = base_ts + 10_000;
        let mut old_stream = String::new();
        for k in 0..600usize {
            let msg = format!("old chain {k}\n");
            let ts = chain_base_ts + k as i64 * 10;
            old_stream.push_str(&format!(
                "commit refs/heads/main\nmark :{}\ncommitter T <t@t> {ts} +0000\ndata {}\n{msg}",
                k + 1,
                msg.len()
            ));
            if k == 0 {
                old_stream.push_str(&format!("from {base_tip}\n\n"));
            } else {
                old_stream.push_str(&format!("from :{}\n\n", k));
            }
        }
        old_stream.push_str("done\n");
        run_fast_import(&old_stream);

        let s_old = open_and_load(&p).unwrap();
        assert_eq!(s_old.order.len(), 601, "600 个链提交 + 1 个初始提交");
        let loaded_partial: Vec<String> = s_old
            .order
            .iter()
            .take(400)
            .map(|c| c.sha.clone())
            .collect();
        let base_old_sha = s_old.order[520].sha.clone();

        // 外部拉入 300 个历史分支提交（<=2000 不截断），时间戳 BASE+1300..BASE+2107 横跨旧 old[400] 的 BASE+2000，
        // 使新增与未加载旧提交在 DateOrder 中真实交错，且父提交时间早于所有子提交
        const FRESH_N: usize = 300;
        let mut fresh_stream = String::new();
        for f in 0..FRESH_N {
            let msg = format!("legacy branch {f}\n");
            let ts = chain_base_ts + 1300 + (f as i64 * 27) / 10;
            fresh_stream.push_str(&format!(
                "commit refs/heads/legacy\nmark :{}\ncommitter T <t@t> {ts} +0000\ndata {}\n{msg}",
                f + 1,
                msg.len()
            ));
            if f == 0 {
                fresh_stream.push_str(&format!("from {base_old_sha}\n\n"));
            } else {
                fresh_stream.push_str(&format!("from :{}\n\n", f));
            }
        }
        fresh_stream.push_str("done\n");
        run_fast_import(&fresh_stream);

        let sessions: Arc<Mutex<SessionMap>> = Arc::new(Mutex::new(HashMap::new()));
        sessions.lock().unwrap().insert(canonical.clone(), s_old);

        let (res, _) =
            refresh_repository_inner(&canonical, Some(loaded_partial.clone()), &sessions).unwrap();
        assert!(!res.added_truncated, "300 <= 2000 不应标记 addedTruncated");
        assert!(!res.added_is_prefix, "NEW-4：与旧历史交错的非截断新增 addedIsPrefix 必须为 false");
        assert!(!res.history_rewritten);
        assert_eq!(res.added_total, FRESH_N);
        assert_eq!(res.added.len(), FRESH_N);
        assert_eq!(
            res.head_page.commits.len(),
            loaded_partial.len() + FRESH_N,
            "NEW-4：非截断新增也必须返回 loaded + addedTotal 长度的一致前缀切片"
        );
        assert_eq!(
            res.head_page.next_cursor.as_deref(),
            Some(res.head_page.commits.len().to_string().as_str())
        );
        assert!(res.head_page.has_more);

        // 证明 added 并不是新 order 的前 300 条（确有新增落在 FRESH_N 之后且混有旧提交），旧前端游标偏移假设在此不成立
        let added_set: HashSet<&str> = res.added.iter().map(|c| c.sha.as_str()).collect();
        assert!(
            res.head_page.commits[FRESH_N..]
                .iter()
                .any(|c| added_set.contains(c.sha.as_str())),
            "测试夹具必须真实构成交错：部分新增提交应排在新 order 的 FRESH_N 之后"
        );

        // 从 headPage 游标翻页至结束：零重复、零丢失，全部已加载旧提交与全部新增提交都在
        let mut seen: HashSet<String> = res
            .head_page
            .commits
            .iter()
            .map(|c| c.sha.clone())
            .collect();
        assert_eq!(seen.len(), res.head_page.commits.len(), "headPage 内无重复");
        let mut cursor = res.head_page.next_cursor.clone();
        let mut more = res.head_page.has_more;
        while more {
            let page =
                get_graph_page_inner(&canonical, cursor.as_deref(), Some(500), &sessions).unwrap();
            for c in &page.commits {
                assert!(
                    seen.insert(c.sha.clone()),
                    "翻页不得与已加载重叠: {}",
                    c.sha
                );
            }
            more = page.has_more;
            cursor = page.next_cursor;
        }
        assert_eq!(
            seen.len(),
            res.total_count,
            "拼接后总数必须等于后端 totalCount"
        );
        for sha in &loaded_partial {
            assert!(seen.contains(sha), "已加载旧提交不得丢失");
        }
        for sha in &added_set {
            assert!(seen.contains(*sha), "新增提交不得丢失");
        }
    }

    #[test]
    fn refresh_pure_prefix_sets_added_is_prefix_with_small_head_page() {
        use std::io::Write;
        use std::process::Stdio;

        let tr = make_temp_repo("graph-refresh-prefix-50k");
        let p = tr.path.to_string_lossy().to_string();
        let canonical = AppState::canonical_key(&p).unwrap();
        git_ok(&tr.path, &["update-ref", "-d", "refs/heads/dev"]);
        let base_tip = git_ok(&tr.path, &["rev-parse", "refs/heads/main"]);
        let base_ts: i64 = git_ok(&tr.path, &["log", "-1", "--format=%ct", &base_tip])
            .parse::<i64>()
            .unwrap();

        let run_fast_import = |stream: &str| {
            let mut cmd = Command::new("git");
            cmd.current_dir(&tr.path)
                .args(["fast-import", "--quiet"])
                .env("LC_ALL", "C")
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            let mut child = cmd.spawn().unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(stream.as_bytes())
                .unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(
                out.status.success(),
                "fast-import: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        };

        // 构造 50,000 个时间戳严格递增的线性旧提交（空 tree 复用父 tree，fast-import 秒级完成）
        const OLD_N: usize = 50_000;
        let mut old_stream = String::new();
        for k in 0..OLD_N {
            let msg = format!("old {k}\n");
            let ts = base_ts + 10_000 + k as i64;
            old_stream.push_str(&format!(
                "commit refs/heads/main\nmark :{}\ncommitter T <t@t> {ts} +0000\ndata {}\n{msg}",
                k + 1,
                msg.len()
            ));
            if k == 0 {
                old_stream.push_str(&format!("from {base_tip}\n\n"));
            } else {
                old_stream.push_str(&format!("from :{}\n\n", k));
            }
        }
        old_stream.push_str("done\n");
        run_fast_import(&old_stream);

        let s_old = open_and_load(&p).unwrap();
        assert_eq!(s_old.order.len(), OLD_N + 1);
        // 前端最多传 50,000 个 loadedShas（R4-3 的 5 万已加载边界）
        let loaded_50k: Vec<String> = s_old
            .order
            .iter()
            .take(50_000)
            .map(|c| c.sha.clone())
            .collect();
        let oldest_loaded_sha = loaded_50k.last().unwrap().clone();

        // 外部纯前缀新增 5 个提交（时间戳远大于全部旧提交，新 order 前 5 条全部是新增）
        const FRESH_N: usize = 5;
        let mut fresh_stream = String::new();
        for f in 0..FRESH_N {
            let msg = format!("fresh {f}\n");
            let ts = base_ts + 1_000_000 + f as i64;
            fresh_stream.push_str(&format!(
                "commit refs/heads/topic\nmark :{}\ncommitter T <t@t> {ts} +0000\ndata {}\n{msg}",
                f + 1,
                msg.len()
            ));
            if f == 0 {
                fresh_stream.push_str(&format!("from {}\n\n", s_old.order[0].sha));
            } else {
                fresh_stream.push_str(&format!("from :{}\n\n", f));
            }
        }
        fresh_stream.push_str("done\n");
        run_fast_import(&fresh_stream);

        let sessions: Arc<Mutex<SessionMap>> = Arc::new(Mutex::new(HashMap::new()));
        sessions.lock().unwrap().insert(canonical.clone(), s_old);

        let (res, _) =
            refresh_repository_inner(&canonical, Some(loaded_50k.clone()), &sessions).unwrap();
        assert!(res.added_is_prefix, "纯前缀新增必须标记 addedIsPrefix=true");
        assert!(!res.added_truncated && !res.history_rewritten);
        assert_eq!(res.added_total, FRESH_N);
        assert_eq!(res.added.len(), FRESH_N);
        assert_eq!(
            res.head_page.commits.len(),
            MAX_REFRESH_ADDED,
            "R4-1：前缀新增时 headPage 应封顶 2000 而非解码/下发 50,005 条"
        );
        assert!(res.head_page.has_more);

        // 模拟前端快路径：[...added, ...loaded_50k] 后游标从 50,000 偏移到 50,005，继续翻页至末尾零缺口零重复
        let mut seen: HashSet<String> = res.added.iter().map(|c| c.sha.clone()).collect();
        for sha in &loaded_50k {
            assert!(seen.insert(sha.clone()), "added 不得与已加载旧集重复");
        }
        assert_eq!(seen.len(), 50_000 + FRESH_N);
        assert!(
            seen.contains(&oldest_loaded_sha),
            "最旧已加载提交不得被挤出"
        );

        let mut cursor: Option<String> = Some(format!("{}", loaded_50k.len() + FRESH_N));
        loop {
            let page =
                get_graph_page_inner(&canonical, cursor.as_deref(), Some(5000), &sessions).unwrap();
            for c in &page.commits {
                assert!(
                    seen.insert(c.sha.clone()),
                    "快路径游标续拉不得产生重复: {}",
                    c.sha
                );
            }
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
        }
        assert_eq!(
            seen.len(),
            res.total_count,
            "快路径游标偏移后续拉必须覆盖全部 {} 个提交（含被前端 5 万截断未传的剩余旧提交）",
            res.total_count
        );
    }

    #[test]
    fn commit_detail_detects_rename_even_when_config_disables_it() {
        let tr = make_temp_repo("graph-detail-rename");
        let p = tr.path.to_string_lossy().to_string();

        let lines: String = (1..=100).map(|i| format!("line {i}\n")).collect();
        fs::write(tr.path.join("many.txt"), &lines).unwrap();
        git_ok(&tr.path, &["add", "many.txt"]);
        git_ok(&tr.path, &["commit", "-qm", "add many.txt"]);

        git_ok(&tr.path, &["mv", "many.txt", "moved.txt"]);
        let mut edited: Vec<String> = lines.lines().map(|s| s.to_string()).collect();
        edited[10] = "line 11 changed".to_string();
        edited[50] = "line 51 changed".to_string();
        fs::write(
            tr.path.join("moved.txt"),
            format!("{}\n", edited.join("\n")),
        )
        .unwrap();
        git_ok(&tr.path, &["config", "diff.renames", "false"]);
        git_ok(&tr.path, &["add", "-A"]);
        git_ok(&tr.path, &["commit", "-qm", "rename with small edits"]);
        let sha = git_ok(&tr.path, &["rev-parse", "HEAD"]);

        let detail = get_commit_detail_inner(&p, &sha).unwrap();
        let diff = git_cli::commit_diff_inner(&p, &sha).unwrap();
        assert_eq!(diff.files.len(), 1);
        assert_eq!(diff.files[0].change_type, "RENAME");
        assert_eq!(
            detail.files.len(),
            1,
            "详情不得多出 0/0 phantom DELETE: {:?}",
            detail
                .files
                .iter()
                .map(|f| (&f.path, &f.change_type))
                .collect::<Vec<_>>()
        );
        let f = &detail.files[0];
        assert_eq!(f.path, "moved.txt");
        assert_eq!(f.change_type, "RENAME");
        assert_eq!(
            (f.additions, f.deletions),
            (diff.files[0].additions, diff.files[0].deletions)
        );
    }
}
