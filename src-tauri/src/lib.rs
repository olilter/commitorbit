mod attribution;
mod git_cli;
mod graph;
mod ops;
mod watcher;
mod window_fit;

#[cfg(test)]
mod ipc_tests;

use tauri::Manager;

/// 启动时按当前显示器工作区校正主窗口：外框超出工作区时缩小并居中，避免窗口底部被任务栏遮挡。
fn fit_main_window(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let monitor = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let (Ok(outer), Ok(inner)) = (win.outer_size(), win.inner_size()) else {
        return;
    };
    let work = monitor.work_area();
    let margin = (12.0 * monitor.scale_factor()).round() as u32;
    let Some(fit) = window_fit::fit_outer_to_work_area(
        (outer.width, outer.height),
        (inner.width, inner.height),
        window_fit::Rect {
            x: work.position.x,
            y: work.position.y,
            width: work.size.width,
            height: work.size.height,
        },
        margin,
    ) else {
        return;
    };
    let _ = win.set_size(tauri::PhysicalSize::new(fit.inner_size.0, fit.inner_size.1));
    let _ = win.set_position(tauri::PhysicalPosition::new(fit.position.0, fit.position.1));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(graph::AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            fit_main_window(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            graph::open_repository,
            graph::get_graph_page,
            graph::get_commit_detail,
            graph::refresh_repository,
            git_cli::get_commit_diff,
            git_cli::compare_commits,
            git_cli::get_worktree_overview,
            git_cli::get_worktree_changes,
            git_cli::get_worktree_diff,
            git_cli::get_stash_diff,
            git_cli::preview_merge,
            ops::create_branch,
            ops::switch_branch,
            ops::create_tag,
            ops::list_undo_stack,
            ops::undo_last,
            ops::find_conflict_commits,
            ops::stage_paths,
            ops::unstage_paths,
            ops::stage_all,
            ops::unstage_all,
            ops::commit_worktree,
            attribution::analyze_divergence,
            attribution::get_file_conflict_sides,
            watcher::stop_repository_watch
        ])
        .run(tauri::generate_context!())
        .expect("error while running CommitOrbit");
}
