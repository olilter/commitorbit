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

fn collect_stashes(repo: &gix::Repository, git_dir: &str) -> Vec<StashInfo> {
    let mut out = Vec::new();
    let log_path = PathBuf::from(git_dir).join("logs").join("refs").join("stash");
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

    // 非致命：即使监听失败也不影响打开仓库（仍可手动刷新）
    if let Err(e) = watcher::ensure_watching(&app, &state.watchers, &canonical, &git_dir, &canonical) {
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
    let total = session.order.len();
    let end = (offset + limit).min(total);
    let slice: &[CachedCommit] = if offset >= total { &[] } else { &session.order[offset..end] };
    let commits = decode_commits(repo_path, slice)?;
    let has_more = end < total;
    Ok(GraphPage {
        commits,
        next_cursor: if has_more { Some(end.to_string()) } else { None },
        has_more,
    })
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

#[tauri::command]
pub async fn get_graph_page(
    path: String,
    cursor: Option<String>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<GraphPage, String> {
    let sessions = state.sessions.clone();
    tauri::async_runtime::spawn_blocking(move || {
        ensure_session_in(&path, &sessions)?;
        let map = sessions.lock().map_err(|_| "内部锁错误")?;
        let session = map.get(&path).ok_or("仓库会话不存在，请先 open_repository")?;
        let offset = cursor.and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
        build_page(&path, offset, limit.unwrap_or(400), session)
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))?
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
        let new_session = open_and_load(&canonical_clone)?;
        let mut map = sessions_arc.lock().map_err(|_| "内部锁错误")?;
        let loaded = loaded_shas.unwrap_or_default();

        let mut added_cached: Vec<CachedCommit> = Vec::new();
        let history_rewritten;
        {
            if let Some(old) = map.get(&canonical_clone) {
                let old_set: HashSet<&str> = old.order.iter().map(|c| c.sha.as_str()).collect();
                for c in &new_session.order {
                    if !old_set.contains(c.sha.as_str()) {
                        added_cached.push(c.clone());
                    }
                }
            } else {
                added_cached = new_session.order.clone();
            }
            let new_set: HashSet<&str> = new_session.order.iter().map(|c| c.sha.as_str()).collect();
            history_rewritten = loaded.iter().any(|s| !new_set.contains(s.as_str()));
        }

        let added = decode_commits(&canonical_clone, &added_cached)?;
        let head_limit = loaded.len().clamp(400, 2000);
        let head_page = build_page(&canonical_clone, 0, head_limit, &new_session)?;
        let total_count = new_session.order.len();
        let info = new_session.info.clone();
        let git_dir = info.git_dir.clone();

        map.insert(canonical_clone.clone(), new_session);
        Ok::<_, String>((
            RefreshResult {
                info,
                added,
                head_page,
                total_count,
                history_rewritten,
            },
            git_dir,
        ))
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))??;

    let _ = watcher::ensure_watching(&app, &state.watchers, &canonical, &git_dir, &canonical);
    Ok(result)
}

#[tauri::command]
pub async fn get_commit_detail(
    path: String,
    sha: String,
    state: State<'_, AppState>,
) -> Result<CommitDetail, String> {
    let sessions = state.sessions.clone();
    tauri::async_runtime::spawn_blocking(move || {
        ensure_session_in(&path, &sessions)?;
        get_commit_detail_inner(&path, &sha)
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
    if let Ok(changes) = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None) {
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
    use std::path::Path;

    #[test]
    fn topo_order_pagination_and_detail_on_local_repo() {
        let repo_path = r"E:\IDEA\codehub";
        if !Path::new(repo_path).exists() {
            eprintln!("skip: test repo not present");
            return;
        }
        let session = open_and_load(repo_path).expect("open codehub repo");
        assert!(!session.order.is_empty(), "graph must have commits");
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
        assert!(checked_edges > 0);

        // 分页游标无重叠、连续（按仓库实际大小取页大小）
        let page_size = 5usize.min(session.order.len().max(1));
        let p1 = build_page(repo_path, 0, page_size, &session).unwrap();
        let p2 = build_page(repo_path, page_size, page_size, &session).unwrap();
        assert_eq!(p1.commits.len(), page_size);
        assert!(p2.commits.len() <= page_size);
        let set1: HashSet<_> = p1.commits.iter().map(|c| c.sha.clone()).collect();
        for c in &p2.commits {
            assert!(!set1.contains(&c.sha), "page overlap on {}", c.sha);
            assert!(!c.subject.is_empty(), "decoded subject non-empty");
        }

        // 详情读取 + 真实增删行数
        let first_sha = session.order[0].sha.clone();
        let detail = get_commit_detail_inner(repo_path, &first_sha);
        assert!(detail.is_ok(), "detail ok: {:?}", detail.err());
        let d = detail.unwrap();
        assert_eq!(d.sha, first_sha);
        assert!(!d.message.is_empty());
        println!("commits total: {}, refs: {}, files in HEAD commit: {}", session.order.len(), session.info.refs.len(), d.files.len());
    }

    #[test]
    fn stash_refs_and_virtual_sha_are_isolated_from_main_topo() {
        let path = r"E:\commitorbit";
        if !Path::new(path).exists() {
            return;
        }
        let session = open_and_load(path).unwrap();
        for r in session.info.refs.iter().filter(|r| r.kind == "stash") {
            assert_eq!(r.full_name, "refs/stash");
        }
        for st in &session.info.stashes {
            assert!(st.virtual_sha.starts_with("STASH-"));
            assert_ne!(st.virtual_sha, st.oid);
        }
    }

    #[test]
    fn stash_reflog_enumeration_and_refresh_delta_on_temp_repo() {
        use std::fs;
        use std::process::Command;
        use std::time::{SystemTime, UNIX_EPOCH};

        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("co-graph-test-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let run_git = |args: &[&str]| {
            let out = Command::new("git").current_dir(&dir).args(args).output().unwrap();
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
}
