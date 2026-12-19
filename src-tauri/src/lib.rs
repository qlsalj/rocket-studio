pub mod commands;
pub mod error;

use commands::mcp::McpState;
use commands::projects::{AllowedImportPaths, AllowedSavePaths};
use commands::publish::PublishState;
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
use tauri::{AppHandle, Manager, RunEvent};

const APP_QUIT_MENU_ID: &str = "app_quit";

/// `rocket-studio mcp`: the stdio bridge for agents (no window).
pub fn run_mcp_bridge() {
    commands::mcp::run_bridge();
}

/// Builds the desktop app menu mirroring Tauri's default menu, except replacing
/// `PredefinedMenuItem::quit` (which invokes `NSApplication.terminate:` on macOS
/// and `PostQuitMessage` on Windows, bypassing `WindowEvent::CloseRequested`)
/// with a custom Quit item bound to `CmdOrCtrl+Q` that closes open windows so
/// the frontend's `onCloseRequested` save-flush hook always runs first.
fn build_app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    let quit_item = MenuItem::with_id(
        app,
        APP_QUIT_MENU_ID,
        format!("退出 {}", pkg_info.name),
        true,
        Some("CmdOrCtrl+Q"),
    )?;

    let window_menu = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    let help_menu = Submenu::with_id_and_items(
        app,
        HELP_SUBMENU_ID,
        "Help",
        true,
        &[
            #[cfg(not(target_os = "macos"))]
            &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    let app_submenu = Submenu::with_items(
        app,
        pkg_info.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit_item,
        ],
    )?;

    #[cfg(not(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    )))]
    let file_submenu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &PredefinedMenuItem::close_window(app, None)?,
            #[cfg(not(target_os = "macos"))]
            &quit_item,
        ],
    )?;

    let edit_submenu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    let view_submenu = Submenu::with_items(
        app,
        "View",
        true,
        &[&PredefinedMenuItem::fullscreen(app, None)?],
    )?;

    #[cfg(any(
        target_os = "linux",
        target_os = "dragonfly",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    ))]
    let linux_file_submenu = Submenu::with_items(app, "File", true, &[&quit_item])?;

    Menu::with_items(
        app,
        &[
            #[cfg(target_os = "macos")]
            &app_submenu,
            #[cfg(not(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            )))]
            &file_submenu,
            #[cfg(any(
                target_os = "linux",
                target_os = "dragonfly",
                target_os = "freebsd",
                target_os = "netbsd",
                target_os = "openbsd"
            ))]
            &linux_file_submenu,
            &edit_submenu,
            #[cfg(target_os = "macos")]
            &view_submenu,
            &window_menu,
            &help_menu,
        ],
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .menu(build_app_menu)
        .on_menu_event(|app, event| {
            if event.id() == APP_QUIT_MENU_ID {
                let windows = app.webview_windows();
                if windows.is_empty() {
                    app.exit(0);
                } else {
                    for win in windows.values() {
                        let _ = win.close();
                    }
                }
            }
        })
        .manage(commands::updates::UpdateState::default())
        .manage(AllowedSavePaths::default())
        .manage(AllowedImportPaths::default())
        .manage(PublishState::default())
        .manage(McpState::default())
        .invoke_handler(tauri::generate_handler![
            commands::updates::check_app_update,
            commands::updates::install_app_update,
            commands::net::fetch_text,
            commands::subscription::read_subscription_file,
            commands::net::resolve_domain,
            commands::net::resolve_test_domain,
            commands::net::probe_exit_ip,
            commands::secrets::secret_storage_status,
            commands::secrets::secret_set,
            commands::secrets::secret_get,
            commands::secrets::secret_delete,
            commands::secrets::secret_get_many,
            commands::projects::project_list,
            commands::projects::project_load,
            commands::projects::project_save,
            commands::projects::project_delete,
            commands::projects::project_export,
            commands::projects::project_import_file,
            commands::projects::list_recent_downloads,
            commands::projects::pick_save_path,
            commands::projects::write_text_file,
            commands::publish::list_lan_ips,
            commands::publish::publish_lan_start,
            commands::publish::publish_lan_stop,
            commands::publish::publish_loopback_once,
            commands::cloudflare::cf_status,
            commands::cloudflare::cf_set_credentials,
            commands::cloudflare::cf_clear_credentials,
            commands::cloudflare::cf_publish,
            commands::cloudflare::cf_unpublish,
            commands::cloudflare::cf_forget_publication,
            commands::rulesets::ruleset_read_cache,
            commands::rulesets::ruleset_fetch,
            commands::rulesets::github_resolve_commit,
            commands::mihomo::mihomo_check,
            commands::mcp::mcp_set_enabled,
            commands::mcp::mcp_status,
            commands::mcp::mcp_respond,
            commands::mcp::mcp_set_tools_version,
            commands::mcp_clients::mcp_clients_status,
            commands::mcp_clients::mcp_client_install,
            commands::mcp_clients::mcp_client_uninstall,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Rocket Studio");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            commands::mcp::shutdown_sync(&app_handle.state::<McpState>());
            commands::publish::shutdown_sync(&app_handle.state::<PublishState>());
        }
    });
}
