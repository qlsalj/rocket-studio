// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        rocket_studio_lib::run_mcp_bridge();
        return;
    }
    rocket_studio_lib::run()
}
