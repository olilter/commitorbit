//! `.git` 目录实时监听（notify）+ 防抖合并 + repo-changed 事件推送。
//! 只 watch 当前打开的仓库 `.git`，过滤 objects / logs / *.lock 噪音，绝不扫描工作区源码目录。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

pub type WatchMap = HashMap<String, RepoWatcherHandle>;

pub struct RepoWatcherHandle {
    _watcher: RecommendedWatcher,
    stop: Arc<AtomicBool>,
}

impl Drop for RepoWatcherHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoChangedPayload {
    pub path: String,
    pub git_dir: String,
}

fn is_noise_path(rel: &Path) -> bool {
    let mut comps = rel.components();
    if let Some(first) = comps.next() {
        let name = first.as_os_str().to_string_lossy().to_ascii_lowercase();
        // objects：对象库高频写入；logs：reflog 与 refs 同步写，合并掉；worktrees 下的 index 仍保留
        if name == "objects" || name == "logs" || name == "hooks" {
            return true;
        }
    }
    if let Some(fname) = rel.file_name() {
        let f = fname.to_string_lossy().to_ascii_lowercase();
        if f.ends_with(".lock") || f == "gc.log" || f.ends_with(".tmp") {
            return true;
        }
    }
    false
}

fn event_is_relevant(ev: &Event, git_dir: &Path) -> bool {
    if matches!(ev.kind, EventKind::Access(_) | EventKind::Other) {
        return false;
    }
    if ev.paths.is_empty() {
        return false;
    }
    for p in &ev.paths {
        if let Ok(rel) = p.strip_prefix(git_dir) {
            if !rel.as_os_str().is_empty() && !is_noise_path(rel) {
                return true;
            }
        } else {
            // Windows 路径大小写或 \\?\ 前缀差异时，按组件兜底判断
            let s = p.to_string_lossy();
            if !s.contains("\\objects\\") && !s.ends_with(".lock") {
                return true;
            }
        }
    }
    false
}

/// 只为当前活跃仓库保持监听；重复打开同一仓库幂等。
pub fn ensure_watching<R: tauri::Runtime>(
    app: &AppHandle<R>,
    map_arc: &Arc<Mutex<WatchMap>>,
    repo_key: &str,
    git_dir: &str,
    repo_path: &str,
) -> Result<(), String> {
    let clean_git_dir = git_dir.trim_end_matches(['\\', '/']).to_string();
    let git_dir_path = PathBuf::from(&clean_git_dir);

    {
        let mut map = map_arc.lock().map_err(|_| "监听器锁错误".to_string())?;
        if map.contains_key(repo_key) {
            return Ok(());
        }
        // 关闭旧仓库监听，避免切换多个仓库后后台线程堆积
        map.clear();
    }

    let (tx, rx) = mpsc::channel::<notify::Result<Event>>();
    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = tx.send(res);
    })
    .map_err(|e| format!("创建文件监听器失败: {e}"))?;

    watcher
        .watch(Path::new(&clean_git_dir), RecursiveMode::Recursive)
        .map_err(|e| format!("监听 .git 失败 ({clean_git_dir}): {e}"))?;

    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let app_handle = app.clone();
    let payload = RepoChangedPayload {
        path: repo_path.to_string(),
        git_dir: clean_git_dir.clone(),
    };
    let git_dir_for_thread = git_dir_path.clone();

    std::thread::Builder::new()
        .name("commitorbit-git-watch".to_string())
        .spawn(move || {
            let quiet = Duration::from_millis(350);
            let max_delay = Duration::from_millis(1600);
            let mut dirty = false;
            let mut first_ev: Option<Instant> = None;
            let mut last_ev = Instant::now();

            loop {
                if stop_thread.load(Ordering::Relaxed) {
                    break;
                }
                match rx.recv_timeout(Duration::from_millis(120)) {
                    Ok(Ok(ev)) => {
                        if event_is_relevant(&ev, &git_dir_for_thread) {
                            dirty = true;
                            let now = Instant::now();
                            if first_ev.is_none() {
                                first_ev = Some(now);
                            }
                            last_ev = now;
                        }
                    }
                    Ok(Err(_)) => {}
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }

                if dirty {
                    let now = Instant::now();
                    let quiet_ok = now.duration_since(last_ev) >= quiet;
                    let max_ok = first_ev
                        .map(|t| now.duration_since(t) >= max_delay)
                        .unwrap_or(false);
                    if quiet_ok || max_ok {
                        dirty = false;
                        first_ev = None;
                        if stop_thread.load(Ordering::Relaxed) {
                            break;
                        }
                        let _ = app_handle.emit("repo-changed", payload.clone());
                    }
                }
            }
        })
        .map_err(|e| format!("启动监听线程失败: {e}"))?;

    let mut map = map_arc.lock().map_err(|_| "监听器锁错误".to_string())?;
    map.insert(
        repo_key.to_string(),
        RepoWatcherHandle {
            _watcher: watcher,
            stop,
        },
    );
    Ok(())
}

pub fn stop_all_watching(map_arc: &Arc<Mutex<WatchMap>>) {
    if let Ok(mut map) = map_arc.lock() {
        map.clear();
    }
}

#[tauri::command]
pub fn stop_repository_watch(state: tauri::State<'_, crate::graph::AppState>) -> Result<(), String> {
    stop_all_watching(&state.watchers);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise_filter_ignores_objects_and_locks() {
        let base = Path::new(r"E:\demo\.git");
        assert!(is_noise_path(Path::new("objects/pack/pack-abc.idx")));
        assert!(is_noise_path(Path::new("index.lock")));
        assert!(is_noise_path(Path::new("refs/heads/main.lock")));
        assert!(is_noise_path(Path::new("logs/HEAD")));
        assert!(!is_noise_path(Path::new("HEAD")));
        assert!(!is_noise_path(Path::new("refs/heads/main")));
        assert!(!is_noise_path(Path::new("packed-refs")));
        assert!(!is_noise_path(Path::new("index")));

        let mut ev = Event::new(EventKind::Modify(notify::event::ModifyKind::Data(
            notify::event::DataChange::Content,
        )));
        ev.paths = vec![base.join("objects/ab/cdef"), base.join("index.lock")];
        assert!(!event_is_relevant(&ev, base));
        ev.paths = vec![base.join("refs/heads/main")];
        assert!(event_is_relevant(&ev, base));
    }
}
