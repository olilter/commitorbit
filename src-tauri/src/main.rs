#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 部分 Windows 机器的安全策略/防护软件会拦截 WebView2 默认渲染沙箱，
    // 导致渲染进程启动即退出（Breadcrumbs 记录 RenderProcessGone，窗口纯黑）。
    // 仅在当前进程内为 CommitOrbit 设置 --no-sandbox（仅影响本应用的 WebView2，不影响系统其他软件）；
    // 若外部已显式配置 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS，则尊重外部设置。
    #[cfg(target_os = "windows")]
    if std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() {
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--no-sandbox");
    }

    commitorbit_lib::run();
}
