mod commands;
mod daemon_manager;
mod instance_lock;
mod process_lifecycle;
mod spawn_paths;
mod tray;
mod window_focus;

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

pub fn run() {
    let state_dir = match resolve_state_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("[agent-delegate-desktop] failed to resolve stateDir: {}", err);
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
            eprintln!(
                "[agent-delegate-desktop] failed to acquire single-instance lock: {}",
                err
            );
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
                eprintln!("[agent-delegate-desktop] daemon startup failed: {}", err);
                return Err(std::io::Error::new(std::io::ErrorKind::Other, err).into());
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
        .build(tauri::generate_context!())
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
