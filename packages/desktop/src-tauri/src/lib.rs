mod commands;
mod daemon_manager;
mod instance_lock;
mod process_lifecycle;
mod spawn_paths;
mod tray;
mod window_focus;
#[cfg(windows)]
mod windows_daemon;

use commands::{
    get_daemon_connection, open_external_editor, pick_local_folder, reveal_in_file_explorer,
    tray_quit_app, AppState,
};
use daemon_manager::DaemonManager;
use instance_lock::{DesktopInstanceLock, InstanceLockOutcome};
use spawn_paths::resolve_state_dir;
use window_focus::focus_existing_desktop_window;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Manager, RunEvent, WindowEvent};

fn startup_error(message: &str) {
    eprintln!("[agent-delegate-desktop] {}", message);
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let text: Vec<u16> = message.encode_utf16().chain([0]).collect();
        let title: Vec<u16> = "Agent Delegate 启动失败".encode_utf16().chain([0]).collect();
        unsafe {
            MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_ICONERROR | MB_OK);
        }
    }
}

/// Build the Tauri application context only outside `#[cfg(test)]`.
///
/// `cargo test` and `cargo clippy --all-targets` compile the `lib` crate and
/// its `--test` harness in parallel against the same `OUT_DIR`. Expanding
/// `tauri::generate_context!()` in both processes races on `tauri-codegen`'s
/// non-atomic brotli cache under `OUT_DIR/tauri-codegen-assets/`, which can
/// embed a half-written `.js` asset into `libagent_delegate_desktop_lib.rlib`.
#[cfg(not(test))]
fn build_tauri_context() -> tauri::Context {
    tauri::generate_context!()
}

#[cfg(test)]
fn build_tauri_context() -> tauri::Context {
    unreachable!("desktop runtime context is not constructed in unit tests")
}

pub fn run() {
    let state_dir = match resolve_state_dir() {
        Ok(dir) => dir,
        Err(err) => {
            startup_error(&format!("无法定位数据目录。\n{err}"));
            std::process::exit(1);
        }
    };

    let instance_lock = match DesktopInstanceLock::try_acquire(&state_dir) {
        Ok(InstanceLockOutcome::Acquired(lock)) => lock,
        Ok(InstanceLockOutcome::AlreadyLocked { primary_pid }) => {
            let _ = focus_existing_desktop_window(primary_pid);
            eprintln!(
                "[agent-delegate-desktop] instance already running for {}; exiting cleanly",
                state_dir.display()
            );
            return;
        }
        Err(err) => {
            startup_error(&format!("无法获取桌面单实例锁。\n{err}"));
            std::process::exit(1);
        }
    };

    let state_dir_for_setup = state_dir.clone();
    let mut lock_opt = Some(instance_lock);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let resource_dir = app.path().resource_dir().ok();
            let daemon = DaemonManager::new_with_lock(
                resource_dir,
                state_dir_for_setup.clone(),
                lock_opt.take(),
            );
            if let Err(err) = daemon.start() {
                let log = state_dir_for_setup.join("logs").join("desktop-daemon.log");
                startup_error(&format!("后台服务启动失败。\n{err}\n\n日志位置\n{}", log.display()));
                return Err(std::io::Error::other(err).into());
            }

            app.manage(AppState {
                daemon,
                quitting: AtomicBool::new(false),
            });

            tray::setup_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                if !state.quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_daemon_connection,
            pick_local_folder,
            open_external_editor,
            reveal_in_file_explorer,
            tray_quit_app
        ])
        .build(build_tauri_context())
        .expect("error while building Agent Delegate desktop application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.quitting.store(true, Ordering::SeqCst);
                    state.daemon.shutdown_blocking();
                }
            }
        });
}
