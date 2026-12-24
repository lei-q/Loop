//! Tray icon (UI_SPEC §4: badge only for things that need a human). Closing the window hides
//! it; Loop keeps running. The tray title shows the「需要你」count (macOS menu bar text).

use crate::engine::Engine;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.emit("loop://desktop-open", "workbench");
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

pub fn install(app: &AppHandle, engine: Arc<Engine>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开 Loop", true, None::<&str>)?;
    let quit = MenuItem::with_id(
        app,
        "quit",
        "退出 Loop（停止所有手机上的工作）",
        true,
        None::<&str>,
    )?;
    let chat = MenuItem::with_id(app, "chat", "独立对话", true, None::<&str>)?;
    let orb = MenuItem::with_id(app, "orb", "桌面生命体", true, None::<&str>)?;
    let tasks = MenuItem::with_id(app, "tasks", "任务进度", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &chat, &tasks, &orb, &quit])?;
    let mut b = TrayIconBuilder::with_id("loop")
        .tooltip("Loop")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "open" => show(app),
            "chat" | "tasks" | "orb" => {
                let _ = app.emit_to("main", "loop://desktop-open", ev.id().as_ref());
            }
            "quit" => {
                if let Some(st) = app.try_state::<crate::commands::AppState>() {
                    st.engine
                        .stop
                        .store(true, std::sync::atomic::Ordering::SeqCst);
                    st.mgr.stop_all();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = ev
            {
                show(tray.app_handle());
            }
        });
    // Monochrome template icon: macOS tints it for light / dark menu bars.
    match tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")) {
        Ok(icon) => b = b.icon(icon).icon_as_template(cfg!(target_os = "macos")),
        Err(_) => {
            if let Some(icon) = app.default_window_icon() {
                b = b.icon(icon.clone());
            }
        }
    }
    let tray = b.build(app)?;
    // Keep the badge current.
    tauri::async_runtime::spawn(async move {
        let mut last = -1i64;
        loop {
            let n = loop_core::view::asks(&engine.store)
                .map(|a| a.len() as i64)
                .unwrap_or(0)
                + loop_core::view::drafts(&engine.store)
                    .map(|d| d.len() as i64)
                    .unwrap_or(0);
            if n != last {
                last = n;
                let _ = tray.set_title(if n > 0 {
                    Some(format!("{n}"))
                } else {
                    None::<String>
                });
                let _ = tray.set_tooltip(Some(if n > 0 {
                    format!("Loop · {n} 件事需要你")
                } else {
                    "Loop · 都处理好了".into()
                }));
            }
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            if engine.stop.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
        }
    });
    Ok(())
}
