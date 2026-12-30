mod graph;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(graph::AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            graph::open_repository,
            graph::get_graph_page,
            graph::get_commit_detail
        ])
        .run(tauri::generate_context!())
        .expect("error while running CommitOrbit");
}
