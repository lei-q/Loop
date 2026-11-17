mod commands;

use commands::AppState;
use loop_core::Store;
use loop_device::{adb, scrcpy::SessionManager, ws};
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info,tungstenite=warn"))
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let jar = app
                .path()
                .resolve("resources/scrcpy-server", tauri::path::BaseDirectory::Resource)?;
            let mgr = SessionManager::new(jar);
            let store = Store::open(&app.path().app_data_dir()?.join("echo-hand.db"))?;

            let remotes = store.remote_addrs().unwrap_or_default();
            let info = tauri::async_runtime::block_on(ws::start(mgr.clone()))?;
            log::info!("ws server on 127.0.0.1:{}", info.port);

            // Reconnect remembered WiFi / cloud phones in the background.
            tauri::async_runtime::spawn(async move {
                for addr in remotes {
                    match adb::connect(&addr).await {
                        Ok(m) => log::info!("{m}"),
                        Err(e) => log::warn!("reconnect {addr}: {e}"),
                    }
                }
            });

            app.manage(AppState { mgr, store, ws_port: info.port, ws_token: info.token });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                window.state::<AppState>().mgr.stop_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::server_config,
            commands::list_devices,
            commands::save_device_meta,
            commands::forget_device,
            commands::connect_remote,
            commands::disconnect_remote,
            commands::enable_wifi,
            commands::stop_mirror,
            commands::set_mirror_options,
            commands::batch_shell,
            commands::batch_install,
            commands::batch_push,
            commands::batch_reboot,
            commands::batch_launch,
            commands::adb_location,
            commands::observe,
            commands::act,
            commands::device_info,
            commands::run_skill,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
