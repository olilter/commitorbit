use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use gix::bstr::ByteSlice;
use gix::hash::ObjectId;
use gix::revision::walk::Sorting;
use serde::Serialize;
use tauri::State;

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

struct CachedCommit {
    oid: ObjectId,
    sha: String,
    parents: Vec<String>,
}

struct RepoSession {
    info: RepoInfo,
    order: Vec<CachedCommit>,
}

#[derive(Default, Clone)]
pub struct AppState {
    sessions: Arc<Mutex<HashMap<String, RepoSession>>>,
}

fn short_ref_name(full: &str) -> String {
    for p in ["refs/heads/", "refs/remotes/", "refs/tags/"] {
        if let Some(rest) = full.strip_prefix(p) {
            return rest.to_string();
        }
    }
    full.to_string()
}

fn open_and_load(path: &str) -> Result<RepoSession, String> {
    let mut repo = gix::open(path).map_err(|e| format!("无法打开 Git 仓库: {e}"))?;
    repo.object_cache_size(32 * 1024 * 1024);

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

    if let Ok(platform) = repo.references() {
      if let Ok(iter) = platform.all() {
        for item in iter {
            let Ok(mut r) = item else { continue };
            let full_name = r.name().to_string();
            if full_name.contains("/HEAD") {
                continue;
            }
            let kind = if full_name.starts_with("refs/heads/") {
                "branch"
            } else if full_name.starts_with("refs/remotes/") {
                "remote"
            } else if full_name.starts_with("refs/tags/") {
                "tag"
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
                    tip_oids.push(oid);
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

    // 使用 git log --date-order 等价的拓扑+时间排序遍历全部 refs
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

    let info = RepoInfo {
        path: path.to_string(),
        git_dir: repo.path().display().to_string(),
        head_sha,
        head_branch,
        default_branch,
        refs: refs_out,
    };
    Ok(RepoSession { info, order })
}

fn ensure_session(path: &str, state: &AppState) -> Result<(), String> {
    {
        let map = state.sessions.lock().map_err(|_| "内部锁错误")?;
        if map.contains_key(path) {
            return Ok(());
        }
    }
    let session = open_and_load(path)?;
    let mut map = state.sessions.lock().map_err(|_| "内部锁错误")?;
    map.insert(path.to_string(), session);
    Ok(())
}

#[tauri::command]
pub async fn open_repository(
    path: String,
    state: State<'_, AppState>,
) -> Result<(RepoInfo, GraphPage), String> {
    let canonical = std::fs::canonicalize(&path)
        .map_err(|e| format!("路径不存在: {e}"))?
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_string();

    // 在阻塞线程中做首次遍历，避免占用 Tauri 异步主线程
    let sessions_arc = state.sessions.clone();
    let canonical_clone = canonical.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<RepoInfo, String> {
        let session = open_and_load(&canonical_clone)?;
        let info = session.info.clone();
        let mut map = sessions_arc.lock().map_err(|_| "内部锁错误")?;
        map.insert(canonical_clone, session);
        Ok(info)
    })
    .await
    .map_err(|e| format!("后台任务失败: {e}"))??;

    let map = state.sessions.lock().map_err(|_| "内部锁错误")?;
    let session = map.get(&canonical).ok_or("会话未找到")?;
    let page = build_page(&canonical, 0, 400, session)?;
    Ok((session.info.clone(), page))
}

fn build_page(
    _repo_path: &str,
    offset: usize,
    limit: usize,
    session: &RepoSession,
) -> Result<GraphPage, String> {
    let repo = gix::open(&_repo_path).map_err(|e| format!("无法重新打开仓库: {e}"))?;
    let total = session.order.len();
    let end = (offset + limit).min(total);
    let slice = if offset >= total { &[][..] } else { &session.order[offset..end] };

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

    let has_more = end < total;
    Ok(GraphPage {
        commits,
        next_cursor: if has_more { Some(end.to_string()) } else { None },
        has_more,
    })
}

#[tauri::command]
pub fn get_graph_page(
    path: String,
    cursor: Option<String>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<GraphPage, String> {
    ensure_session(&path, state.inner())?;
    let map = state.sessions.lock().map_err(|_| "内部锁错误")?;
    let session = map.get(&path).ok_or("仓库会话不存在，请先 open_repository")?;
    let offset = cursor.and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
    build_page(&path, offset, limit.unwrap_or(400), session)
}

#[tauri::command]
pub fn get_commit_detail(
    path: String,
    sha: String,
    state: State<'_, AppState>,
) -> Result<CommitDetail, String> {
    ensure_session(&path, state.inner())?;
    get_commit_detail_inner(&path, &sha)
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
            files.push(FileChange {
                path: ch.location().to_str_lossy().into_owned(),
                change_type: kind.to_string(),
                additions: 0,
                deletions: 0,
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

        // 详情读取
        let first_sha = session.order[0].sha.clone();
        let detail = get_commit_detail_inner(repo_path, &first_sha);
        assert!(detail.is_ok(), "detail ok: {:?}", detail.err());
        let d = detail.unwrap();
        assert_eq!(d.sha, first_sha);
        assert!(!d.message.is_empty());
        println!("commits total: {}, refs: {}, files in HEAD commit: {}", session.order.len(), session.info.refs.len(), d.files.len());
    }
}
