mod attribution;
mod git_cli;
mod graph;
mod ops;
mod watcher;

#[cfg(test)]
mod ipc_tests;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(graph::AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            graph::open_repository,
            graph::get_graph_page,
            graph::get_commit_detail,
            graph::refresh_repository,
            git_cli::get_commit_diff,
            git_cli::compare_commits,
            git_cli::get_worktree_overview,
            git_cli::get_worktree_diff,
            git_cli::get_stash_diff,
            git_cli::preview_merge,
            ops::create_branch,
            ops::switch_branch,
            ops::create_tag,
            ops::list_undo_stack,
            ops::undo_last,
            ops::find_conflict_commits,
            attribution::analyze_divergence,
            attribution::get_file_conflict_sides,
            watcher::stop_repository_watch
        ])
        .run(tauri::generate_context!())
        .expect("error while running CommitOrbit");
}
