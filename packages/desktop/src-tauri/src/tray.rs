use crate::commands::{show_main_window, AppState};
use std::sync::atomic::Ordering;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

pub fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open_workbench", "打开工作台", true, None::<&str>)?;
    let restart_item = MenuItem::with_id(app, "restart_daemon", "重启后台引擎", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit_app", "彻底退出", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&open_item, &restart_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("agent-delegate-tray")
        .menu(&menu)
        .tooltip("Agent Delegate")
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "open_workbench" => {
                show_main_window(app_handle);
            }
            "restart_daemon" => {
                let handle = app_handle.clone();
                std::thread::spawn(move || {
                    let state = handle.state::<AppState>();
                    match state.daemon.restart() {
                        Ok(_) => {
                            let _ = handle.emit("daemon:reconnected", ());
                        }
                        Err(err) => {
                            eprintln!("[agent-delegate-desktop] tray daemon restart failed: {}", err);
                        }
                    }
                });
            }
            "quit_app" => {
                let state = app_handle.state::<AppState>();
                state.quitting.store(true, Ordering::SeqCst);
                state.daemon.shutdown_blocking();
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    // Dedicated 32×32 micro-seal (full-bleed ink tile + 2px achromatic rim + solid
    // chevron-A). The raw RGBA payload avoids the PNG decoder feature and keeps
    // the tray legible on both light and dark Windows taskbars.
    let tray_icon = tauri::image::Image::new(
        include_bytes!("../icons/tray.rgba"),
        32,
        32,
    );
    builder = builder.icon(tray_icon);

    builder.build(app)?;
    Ok(())
}
