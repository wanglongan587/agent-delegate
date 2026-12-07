use crate::daemon_manager::{DaemonConnectionPayload, DaemonManager};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use crate::daemon_manager::CREATE_NO_WINDOW;

pub struct AppState {
    pub daemon: DaemonManager,
    pub quitting: AtomicBool,
}

#[tauri::command]
pub fn get_daemon_connection(
    state: tauri::State<'_, AppState>,
) -> Result<DaemonConnectionPayload, String> {
    state.daemon.get_connection()
}

#[tauri::command]
pub async fn pick_local_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel::<Option<String>>(1);
    app.dialog().file().pick_folder(move |folder| {
        let selected = folder.map(|file_path| match file_path.into_path() {
            Ok(pb) => strip_windows_verbatim_prefix(&pb),
            Err(fp) => fp.to_string(),
        });
        let _ = tx.try_send(selected);
    });
    Ok(rx.recv().await.flatten())
}

#[tauri::command]
pub fn open_external_editor(editor: String, target_path: String) -> Result<(), String> {
    let exe_stem = match editor.as_str() {
        "agy" => "agy",
        "cursor" => "cursor",
        "code" => "code",
        _ => return Err(format!("Unsupported external editor: {}", editor)),
    };

    let canonical = std::fs::canonicalize(&target_path)
        .map_err(|err| format!("Failed to resolve target path '{}': {}", target_path, err))?;
    if !canonical.exists() {
        return Err(format!("Target path does not exist: {}", canonical.display()));
    }

    let clean_target = strip_windows_verbatim_prefix(&canonical);
    validate_safe_arg(&clean_target, "target path")?;

    spawn_whitelisted_editor(exe_stem, &clean_target)
}

#[tauri::command]
pub fn tray_quit_app(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    state.quitting.store(true, Ordering::SeqCst);
    state.daemon.shutdown_blocking();
    app.exit(0);
    Ok(())
}

pub fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", rest)
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    }
}

fn validate_safe_arg(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("Empty {}", label));
    }
    if value
        .chars()
        .any(|c| matches!(c, '"' | '\r' | '\n' | '\0'))
    {
        return Err(format!("Unsafe character in {}", label));
    }
    Ok(())
}

fn validate_safe_cmd_arg(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("Empty {}", label));
    }
    if value.chars().any(|c| {
        matches!(
            c,
            '&' | '|' | '<' | '>' | '(' | ')' | '^' | '%' | '!' | '"' | '\r' | '\n' | '\0'
        )
    }) {
        return Err(format!("Unsafe cmd.exe metacharacter in {}", label));
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn build_windows_cmd_raw_arg(cmd_path: &str, clean_target: &str) -> Result<String, String> {
    validate_safe_cmd_arg(cmd_path, "editor launcher path")?;
    validate_safe_cmd_arg(clean_target, "target path")?;
    Ok(format!("\"\"{}\" \"{}\"\"", cmd_path, clean_target))
}

#[cfg(windows)]
fn spawn_whitelisted_editor(exe_stem: &str, clean_target: &str) -> Result<(), String> {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let search_dirs: Vec<PathBuf> = std::env::split_paths(&path_var).collect();

    let exe_name = format!("{}.exe", exe_stem);
    for dir in &search_dirs {
        let candidate = dir.join(&exe_name);
        if candidate.is_file() {
            Command::new(&candidate)
                .arg(clean_target)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|err| format!("Failed to launch {}: {}", candidate.display(), err))?;
            return Ok(());
        }
    }

    let cmd_name = format!("{}.cmd", exe_stem);
    for dir in &search_dirs {
        let candidate = dir.join(&cmd_name);
        if candidate.is_file() {
            let cmd_path = candidate.to_string_lossy().into_owned();
            let raw_cmdline = build_windows_cmd_raw_arg(&cmd_path, clean_target)?;
            let comspec = std::env::var_os("ComSpec")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("cmd.exe"));
            Command::new(comspec)
                .args(["/d", "/s", "/c"])
                .raw_arg(&raw_cmdline)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|err| format!("Failed to launch {}: {}", cmd_path, err))?;
            return Ok(());
        }
    }

    Err(format!(
        "Editor executable '{}.exe' or '{}.cmd' was not found on PATH",
        exe_stem, exe_stem
    ))
}

#[cfg(not(windows))]
fn spawn_whitelisted_editor(exe_stem: &str, clean_target: &str) -> Result<(), String> {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_stem);
        if candidate.is_file() {
            Command::new(&candidate)
                .arg(clean_target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|err| format!("Failed to launch {}: {}", candidate.display(), err))?;
            return Ok(());
        }
    }

    Err(format!("Editor executable '{}' was not found on PATH", exe_stem))
}

#[cfg(test)]
mod tests {
    use super::{build_windows_cmd_raw_arg, strip_windows_verbatim_prefix, validate_safe_cmd_arg};
    use std::path::Path;

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_unc_and_plain_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\D:\project\my repo")),
            r"D:\project\my repo"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\repo")),
            r"\\server\share\repo"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"D:\project\agent-delegate")),
            r"D:\project\agent-delegate"
        );
    }

    #[test]
    fn validate_safe_cmd_arg_allows_spaces_and_rejects_cmd_metacharacters() {
        assert!(validate_safe_cmd_arg(r"D:\project\my repo", "target path").is_ok());
        assert!(validate_safe_cmd_arg(
            r"C:\Program Files\Microsoft VS Code\bin\code.cmd",
            "editor launcher path"
        )
        .is_ok());

        for unsafe_val in [
            "",
            r"D:\repo&calc",
            r"D:\repo|whoami",
            r"D:\repo<in",
            r"D:\repo>out",
            r"D:\repo(1)",
            r"D:\repo^caret",
            r"D:\repo\%PATH%",
            r"D:\repo!VAR!",
            "D:\\repo\"quoted",
            "D:\\repo\rcr",
            "D:\\repo\nlf",
            "D:\\repo\0nul",
        ] {
            assert!(
                validate_safe_cmd_arg(unsafe_val, "target path").is_err(),
                "expected rejection for {:?}",
                unsafe_val
            );
        }
    }

    #[test]
    fn build_windows_cmd_raw_arg_quotes_cmd_and_target_with_spaces() {
        let raw = build_windows_cmd_raw_arg(
            r"C:\Program Files\Microsoft VS Code\bin\code.cmd",
            r"D:\project\my repo",
        )
        .expect("safe paths with spaces should format cleanly");
        assert_eq!(
            raw,
            r#"""C:\Program Files\Microsoft VS Code\bin\code.cmd" "D:\project\my repo"""#
        );

        assert!(build_windows_cmd_raw_arg(
            r"C:\Program Files\VS Code\bin\code.cmd",
            r"D:\repo&calc"
        )
        .is_err());
        assert!(
            build_windows_cmd_raw_arg(r"C:\bad&path\code.cmd", r"D:\project\my repo").is_err()
        );
    }
}
