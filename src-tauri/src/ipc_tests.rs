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
            crate::git_cli::get_worktree_changes,
            crate::git_cli::get_worktree_diff,
            crate::git_cli::get_stash_diff,
            crate::git_cli::preview_merge,
            crate::ops::create_branch,
            crate::ops::switch_branch,
            crate::ops::create_tag,
            crate::ops::list_undo_stack,
            crate::ops::undo_last,
            crate::ops::find_conflict_commits,
            crate::ops::stage_paths,
            crate::ops::unstage_paths,
            crate::ops::stage_all,
            crate::ops::unstage_all,
            crate::ops::commit_worktree,
            crate::attribution::analyze_divergence,
            crate::attribution::get_file_conflict_sides,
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
    assert_eq!(wt["truncated"].as_bool(), Some(false));
    let wtd = invoke("get_worktree_diff", json!({ "path": repo_path, "scope": "unstaged" })).expect("worktree diff");
    assert!(wtd["files"][0]["patch"].as_str().unwrap().contains("+fn a() { println!(\"wt\"); }"));

    // 5) 合并预检：冲突分支与干净分支
    let prev_conflict = invoke("preview_merge", json!({ "path": repo_path, "target": "main", "source": "feat" })).expect("preview_merge conflict");
    assert_eq!(prev_conflict["clean"].as_bool(), Some(false));
    assert_eq!(prev_conflict["conflictCount"].as_u64(), Some(1));
    assert_eq!(prev_conflict["conflictFiles"][0].as_str(), Some("code.rs"));
    assert!(prev_conflict.get("note").is_none(), "R7-1：正常预检结果不应序列化 note 字段");

    // M3-C：find_conflict_commits camelCase conflictFiles 列表查询，精确返回两侧改冲突文件的提交
    let feat_sha = page["commits"].as_array().unwrap().iter()
        .find(|c| c["subject"] == "feat change").unwrap()["sha"].as_str().unwrap().to_string();
    let main_sha = page["commits"].as_array().unwrap().iter()
        .find(|c| c["subject"] == "main change").unwrap()["sha"].as_str().unwrap().to_string();
    let cc = invoke(
        "find_conflict_commits",
        json!({ "path": repo_path, "target": "main", "source": "feat", "files": ["code.rs"] }),
    )
    .expect("find_conflict_commits");
    assert_eq!(cc["sourceShas"].as_array().unwrap().len(), 1);
    assert_eq!(cc["sourceShas"][0].as_str(), Some(feat_sha.as_str()));
    assert_eq!(cc["targetShas"][0].as_str(), Some(main_sha.as_str()));
    assert!(cc["mergeBase"].as_str().unwrap().len() == 40);

    // M4-A IPC：analyze_divergence camelCase 返回 mergeBaseSha / aheadShas / behindShas / aheadCount / behindCount
    let div = invoke(
        "analyze_divergence",
        json!({ "path": repo_path, "a": "main", "b": "feat" }),
    )
    .expect("analyze_divergence");
    assert_eq!(div["aheadCount"].as_u64(), Some(1));
    assert_eq!(div["behindCount"].as_u64(), Some(1));
    assert_eq!(div["aheadShas"].as_array().unwrap().len(), 1);
    assert_eq!(div["behindShas"].as_array().unwrap().len(), 1);
    assert_eq!(div["mergeBaseSha"].as_str().unwrap().len(), 40);

    // M4-B IPC：get_file_conflict_sides camelCase 返回 targetSide / sourceSide / mergeBase
    let fcs = invoke(
        "get_file_conflict_sides",
        json!({ "path": repo_path, "base": null, "target": "main", "source": "feat", "file": "code.rs" }),
    )
    .expect("get_file_conflict_sides");
    assert_eq!(fcs["file"].as_str(), Some("code.rs"));
    assert_eq!(fcs["mergeBase"].as_str().unwrap().len(), 40);
    assert!(fcs["targetSide"]["patch"].as_str().unwrap().contains("println!(\"main\")"));
    assert!(fcs["sourceSide"]["patch"].as_str().unwrap().contains("println!(\"feat\")"));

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
    assert_eq!(refreshed["addedTotal"].as_u64(), Some(1));
    assert!(refreshed["totalCount"].as_u64().unwrap() >= 4);

    // 7) M3 写命令：未 open 仓库路径拒绝执行；已打开仓库 camelCase 参数序列化正常
    // 注：dir 已 open；另用一个未 open 的临时路径测试会话守卫
    let unopened_dir = std::env::temp_dir().join(format!("co-ipc-unopened-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&unopened_dir).unwrap();
    run_git(&unopened_dir, &["init", "-q", "-b", "main"]);
    let unopened_path = unopened_dir.to_string_lossy().to_string();
    let denied = invoke(
        "create_branch",
        json!({ "path": unopened_path, "name": "blocked-br", "checkout": true }),
    )
    .expect_err("未打开会话必须拒绝分支写操作");
    assert_eq!(denied["code"].as_str(), Some("SESSION_NOT_FOUND"), "结构化 OpsError 序列化: {denied}");
    let _ = fs::remove_dir_all(&unopened_dir);

    // 用另一个干净临时仓库验证 camelCase startPoint / targetSha / detach
    let ops_dir = std::env::temp_dir().join(format!("co-ipc-ops-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&ops_dir).unwrap();
    run_git(&ops_dir, &["init", "-q", "-b", "main"]);
    run_git(&ops_dir, &["config", "user.email", "t@t"]);
    run_git(&ops_dir, &["config", "user.name", "t"]);
    run_git(&ops_dir, &["config", "core.autocrlf", "false"]);
    fs::write(ops_dir.join("f.txt"), "v1\n").unwrap();
    run_git(&ops_dir, &["add", "f.txt"]);
    run_git(&ops_dir, &["commit", "-qm", "init"]);
    let ops_path = ops_dir.to_string_lossy().to_string();
    let opened_ops = invoke("open_repository", json!({ "path": ops_path })).expect("open ops repo");
    let base_sha = opened_ops[0]["headSha"].as_str().unwrap().to_string();

    let created = invoke(
        "create_branch",
        json!({ "path": ops_path, "name": "feature/ipc", "startPoint": base_sha, "checkout": true }),
    )
    .expect("create_branch camelCase");
    assert_eq!(created["headBranch"].as_str(), Some("feature/ipc"));

    let tagged = invoke(
        "create_tag",
        json!({ "path": ops_path, "name": "v0.1", "targetSha": base_sha, "message": "ipc tag" }),
    )
    .expect("create_tag camelCase");
    assert!(tagged["refs"].as_array().unwrap().iter().any(|r| r["name"] == "v0.1" && r["kind"] == "tag"));

    let detached = invoke(
        "switch_branch",
        json!({ "path": ops_path, "name": "v0.1", "detach": true }),
    )
    .expect("switch_branch detach=true");
    assert!(detached["headBranch"].is_null(), "tag detach 后 headBranch 为 null");
    assert!(detached["headSha"].as_str().is_some());

    // M3-B IPC：list_undo_stack 返回 camelCase 字段且栈顶在前；undo_last 切回游离前所在分支
    let ustack = invoke("list_undo_stack", json!({ "path": ops_path })).expect("list_undo_stack");
    let uarr = ustack.as_array().expect("undo stack array");
    assert!(uarr.len() >= 3, "应至少有 branch/tag/detach 三条记录: {ustack}");
    assert!(uarr[0].get("prevHeadRef").is_some(), "UndoEntry camelCase prevHeadRef");
    let undone = invoke("undo_last", json!({ "path": ops_path })).expect("undo_last detach");
    assert_eq!(undone["headBranch"].as_str(), Some("feature/ipc"));

    // M5 IPC：get_worktree_changes / stage_paths / unstage_paths / commit_worktree camelCase 往返
    fs::write(ops_dir.join("f.txt"), "v2 staged by ipc\n").unwrap();
    let wc = invoke("get_worktree_changes", json!({ "path": ops_path })).expect("get_worktree_changes");
    assert_eq!(wc["headUnborn"].as_bool(), Some(false));
    assert_eq!(wc["truncated"].as_bool(), Some(false));
    let entries = wc["entries"].as_array().unwrap();
    let f_entry = entries.iter().find(|e| e["path"] == "f.txt").expect("f.txt entry");
    assert_eq!(f_entry["indexStatus"].as_str(), Some(" "));
    assert_eq!(f_entry["worktreeStatus"].as_str(), Some("M"));
    assert!(f_entry.get("oldPath").is_some(), "oldPath 字段存在（可为 null）");

    let staged = invoke("stage_paths", json!({ "path": ops_path, "paths": ["f.txt"] })).expect("stage_paths");
    assert_eq!(staged["info"]["path"].as_str(), Some(ops_path.as_str()));
    let staged_entry = staged["changes"]["entries"].as_array().unwrap().iter().find(|e| e["path"] == "f.txt").unwrap().clone();
    assert_eq!(staged_entry["indexStatus"].as_str(), Some("M"));
    let unstaged = invoke("unstage_paths", json!({ "path": ops_path, "paths": ["f.txt"] })).expect("unstage_paths");
    let unstaged_entry = unstaged["changes"]["entries"].as_array().unwrap().iter().find(|e| e["path"] == "f.txt").unwrap().clone();
    assert_eq!(unstaged_entry["indexStatus"].as_str(), Some(" "));
    let staged_all = invoke("stage_all", json!({ "path": ops_path })).expect("stage_all");
    assert!(staged_all["changes"]["entries"].as_array().unwrap().iter().any(|e| e["path"] == "f.txt" && e["indexStatus"] == "M"));

    let committed = invoke(
        "commit_worktree",
        json!({ "path": ops_path, "message": "ipc: commit camelCase roundtrip\n\nbody line" }),
    )
    .expect("commit_worktree camelCase");
    let new_oid = committed["oid"].as_str().expect("oid string");
    assert_eq!(new_oid.len(), 40);
    assert_eq!(committed["subject"].as_str(), Some("ipc: commit camelCase roundtrip"));
    assert_eq!(committed["files"].as_u64(), Some(1));
    assert_eq!(committed["insertions"].as_u64(), Some(1));
    assert_eq!(committed["deletions"].as_u64(), Some(1));
    assert!(committed.get("note").is_none(), "正常提交不序列化 note");
    assert_eq!(committed["info"]["headSha"].as_str(), Some(new_oid));
    let ustack2 = invoke("list_undo_stack", json!({ "path": ops_path })).expect("list_undo_stack after commit");
    assert_eq!(ustack2[0]["kind"].as_str(), Some("commit"), "提交后撤销栈顶为 commit 条目: {ustack2}");
    assert!(ustack2[0]["label"].as_str().unwrap().starts_with("提交 "));
    let undone_commit = invoke("undo_last", json!({ "path": ops_path })).expect("undo_last commit");
    assert!(undone_commit["headSha"].as_str().is_some());
    assert_ne!(undone_commit["headSha"].as_str(), Some(new_oid), "撤销提交后 HEAD 回到旧提交");
    // 撤销后改动仍在暂存区
    let after_undo = invoke("get_worktree_changes", json!({ "path": ops_path })).expect("changes after undo");
    assert!(after_undo["entries"].as_array().unwrap().iter().any(|e| e["path"] == "f.txt" && e["indexStatus"] == "M"));
    // 未打开会话路径拒绝提交（SESSION_NOT_FOUND）
    let commit_unopened_dir = std::env::temp_dir().join(format!("co-ipc-commit-unopened-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&commit_unopened_dir).unwrap();
    run_git(&commit_unopened_dir, &["init", "-q", "-b", "main"]);
    let commit_unopened_path = commit_unopened_dir.to_string_lossy().to_string();
    let denied_commit = invoke("commit_worktree", json!({ "path": commit_unopened_path, "message": "blocked" }))
        .expect_err("未打开会话必须拒绝提交");
    assert_eq!(denied_commit["code"].as_str(), Some("SESSION_NOT_FOUND"));
    let _ = fs::remove_dir_all(&commit_unopened_dir);

    // 收尾：停止监听并清理临时目录
    app.unlisten(listener_id);
    let _ = invoke("stop_repository_watch", json!({}));
    drop(webview);
    drop(app);
    std::thread::sleep(Duration::from_millis(200));
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&ops_dir);
}
