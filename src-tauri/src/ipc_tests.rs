//! 基于 Tauri mock runtime 的端到端 IPC 与 .git 监听事件测试（不弹窗口）。
//! 重点验证 JS 侧 camelCase 参数名（loadedShas / threeDot）、元组数组返回格式与 repo-changed 推送。

use std::fs;
use std::process::Command;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::webview::InvokeRequest;
use tauri::Listener;

use crate::graph::AppState;

fn run_git(dir: &std::path::Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn ipc_commands_and_git_watch_event_end_to_end() {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("co-ipc-test-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();

    run_git(&dir, &["init", "-q", "-b", "main"]);
    run_git(&dir, &["config", "user.email", "t@t"]);
    run_git(&dir, &["config", "user.name", "t"]);
    run_git(&dir, &["config", "core.autocrlf", "false"]);
    fs::write(dir.join("code.rs"), "fn a() {}\n").unwrap();
    run_git(&dir, &["add", "code.rs"]);
    run_git(&dir, &["commit", "-qm", "c1"]);

    run_git(&dir, &["checkout", "-qb", "feat"]);
    fs::write(dir.join("code.rs"), "fn a() { println!(\"feat\"); }\nfn b() {}\n").unwrap();
    run_git(&dir, &["commit", "-qam", "feat change"]);

    // 制造与 main 的同文件冲突（main 也改同一行）
    run_git(&dir, &["checkout", "-q", "main"]);
    fs::write(dir.join("code.rs"), "fn a() { println!(\"main\"); }\n").unwrap();
    run_git(&dir, &["commit", "-qam", "main change"]);

    // 工作区留一个未暂存修改
    fs::write(dir.join("code.rs"), "fn a() { println!(\"wt\"); }\n").unwrap();

    let app = tauri::test::mock_builder()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            crate::graph::open_repository,
            crate::graph::get_graph_page,
            crate::graph::get_commit_detail,
            crate::graph::refresh_repository,
            crate::git_cli::get_commit_diff,
            crate::git_cli::compare_commits,
            crate::git_cli::get_worktree_overview,
            crate::git_cli::get_worktree_diff,
            crate::git_cli::get_stash_diff,
            crate::git_cli::preview_merge,
            crate::watcher::stop_repository_watch
        ])
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("build mock app");

    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("build mock webview");

    let invoke = |cmd: &str, args: Value| -> Result<Value, Value> {
        tauri::test::get_ipc_response(
            &webview,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "http://tauri.localhost".parse().unwrap(),
                body: InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map(|body| body.deserialize::<Value>().expect("json response"))
    };

    let repo_path = dir.to_string_lossy().to_string();

    // 1) open_repository → [info, page]
    let opened = invoke("open_repository", json!({ "path": repo_path })).expect("open_repository");
    let arr = opened.as_array().expect("tuple 序列化为数组");
    assert_eq!(arr.len(), 2);
    let info = &arr[0];
    assert!(info.get("gitDir").is_some(), "camelCase gitDir 字段存在");
    assert!(info.get("stashes").is_some(), "stashes 字段存在");
    let page = &arr[1];
    let loaded_shas: Vec<String> = page["commits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["sha"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(loaded_shas.len(), 3, "c1 + feat + main 共 3 个提交");
    let head_main_sha = info["headSha"].as_str().unwrap().to_string();

    // 注册 repo-changed 事件监听（应在 open_repository 已启动 watcher 之后触发）
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let listener_id = app.listen("repo-changed", move |ev| {
        let _ = tx.send(ev.payload().to_string());
    });

    // 2) get_commit_diff：真实行数与 patch
    let diff = invoke("get_commit_diff", json!({ "path": repo_path, "sha": head_main_sha })).expect("get_commit_diff");
    assert_eq!(diff["additions"].as_i64(), Some(1));
    assert_eq!(diff["deletions"].as_i64(), Some(1));
    assert!(diff["files"][0]["patch"].as_str().unwrap().contains("+fn a()"));

    // 3) compare_commits：验证 camelCase threeDot 参数被正确反序列化
    let cmp3 = invoke(
        "compare_commits",
        json!({ "path": repo_path, "base": "main", "head": "feat", "threeDot": true }),
    )
    .expect("compare_commits threeDot");
    assert!(cmp3.get("mergeBase").unwrap().is_string(), "threeDot=true 返回 mergeBase");

    // 4) 工作区扫描与 diff
    let wt = invoke("get_worktree_overview", json!({ "path": repo_path })).expect("worktree overview");
    assert_eq!(wt["hasChanges"].as_bool(), Some(true));
    assert_eq!(wt["unstaged"].as_u64(), Some(1));
    let wtd = invoke("get_worktree_diff", json!({ "path": repo_path, "scope": "unstaged" })).expect("worktree diff");
    assert!(wtd["files"][0]["patch"].as_str().unwrap().contains("+fn a() { println!(\"wt\"); }"));

    // 5) 合并预检：冲突分支与干净分支
    let prev_conflict = invoke("preview_merge", json!({ "path": repo_path, "target": "main", "source": "feat" })).expect("preview_merge conflict");
    assert_eq!(prev_conflict["clean"].as_bool(), Some(false));
    assert_eq!(prev_conflict["conflictCount"].as_u64(), Some(1));
    assert_eq!(prev_conflict["conflictFiles"][0].as_str(), Some("code.rs"));

    run_git(&dir, &["checkout", "-qb", "clean-add", "main"]);
    fs::write(dir.join("only-new.txt"), "hello\n").unwrap();
    run_git(&dir, &["add", "only-new.txt"]);
    run_git(&dir, &["commit", "-qm", "clean add"]);
    // 提交 clean-add 本身应触发 .git watcher 推送 repo-changed（排除对象写入后 1.6s 内必达）
    let ev = rx.recv_timeout(Duration::from_secs(6)).expect("外部 git 分支/commit 应触发 repo-changed 事件");
    assert!(ev.contains(&repo_path.replace('\\', "\\\\")) || ev.contains("gitDir"), "事件负载含仓库路径: {ev}");

    let prev_clean = invoke("preview_merge", json!({ "path": repo_path, "target": "main", "source": "clean-add" })).expect("preview_merge clean");
    assert_eq!(prev_clean["clean"].as_bool(), Some(true));
    assert_eq!(prev_clean["conflictCount"].as_u64(), Some(0));

    // 6) refresh_repository：loadedShas camelCase 参数 + 新提交差集（工作区已切 clean-add 分支）
    let refreshed = invoke("refresh_repository", json!({ "path": repo_path, "loadedShas": loaded_shas })).expect("refresh_repository");
    assert_eq!(refreshed["historyRewritten"].as_bool(), Some(false));
    let added = refreshed["added"].as_array().unwrap();
    assert_eq!(added.len(), 1, "外部提交 clean-add 后新增 1 个提交");
    assert!(refreshed["totalCount"].as_u64().unwrap() >= 4);

    // 收尾：停止监听并清理临时目录
    app.unlisten(listener_id);
    let _ = invoke("stop_repository_watch", json!({}));
    drop(webview);
    drop(app);
    std::thread::sleep(Duration::from_millis(200));
    let _ = fs::remove_dir_all(&dir);
}
