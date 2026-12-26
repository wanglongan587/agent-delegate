use crate::daemon_manager::DaemonManager;
use crate::process_lifecycle::DaemonConnectionPayload;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use crate::process_lifecycle::CREATE_NO_WINDOW;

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
pub async fn pick_local_folder(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Option<String>, String> {
    let (tx, mut rx) = tauri::async_runtime::channel::<Option<String>>(1);
    app.dialog()
        .file()
        .set_parent(&window)
        .pick_folder(move |folder| {
            let selected = folder.map(|file_path| match file_path.into_path() {
                Ok(pb) => strip_windows_verbatim_prefix(&pb),
                Err(fp) => fp.to_string(),
            });
            let _ = tx.try_send(selected);
        });
    Ok(rx.recv().await.flatten())
}

#[tauri::command]
pub fn open_external_editor(
    editor: String,
    target_path: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<(), String> {
    let exe_stem = match editor.as_str() {
        "agy" => "agy",
        "cursor" => "cursor",
        "code" => "code",
        _ => return Err(format!("Unsupported external editor: {}", editor)),
    };

    let canonical = canonicalize_editor_target(&target_path)?;

    let clean_target = strip_windows_verbatim_prefix(&canonical);
    validate_safe_arg(&clean_target, "target path")?;

    let args = build_editor_args(exe_stem, &clean_target, canonical.is_file(), line, column);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    spawn_whitelisted_editor(exe_stem, &arg_refs)
}

fn canonicalize_editor_target(target_path: &str) -> Result<PathBuf, String> {
    let canonical = std::fs::canonicalize(target_path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            format!(
                "TARGET_NOT_FOUND: Target path '{}' does not exist: {}",
                target_path, err
            )
        } else {
            format!("Failed to resolve target path '{}': {}", target_path, err)
        }
    })?;
    if !canonical.exists() {
        return Err(format!(
            "TARGET_NOT_FOUND: Target path does not exist: {}",
            canonical.display()
        ));
    }
    Ok(canonical)
}

#[tauri::command]
pub fn reveal_in_file_explorer(target_path: String) -> Result<(), String> {
    let canonical = std::fs::canonicalize(&target_path)
        .map_err(|err| format!("Failed to resolve target path '{}': {}", target_path, err))?;
    if !canonical.exists() {
        return Err(format!("Target path does not exist: {}", canonical.display()));
    }

    let clean_target = strip_windows_verbatim_prefix(&canonical);
    validate_safe_arg(&clean_target, "target path")?;

    spawn_file_explorer(&canonical, &clean_target)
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

/// Validates an argument that will ALWAYS be wrapped in double quotes for `cmd.exe /d /v:off /s /c`.
/// Parentheses `(` and `)` are safe literal characters inside double quotes (needed for
/// `C:\Program Files (x86)\...` and Next.js route groups like `app/(auth)/page.tsx`).
fn validate_safe_cmd_arg(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("Empty {}", label));
    }
    if value.chars().any(|c| {
        matches!(
            c,
            '&' | '|' | '<' | '>' | '^' | '%' | '!' | '"' | '\r' | '\n' | '\0'
        )
    }) {
        return Err(format!("Unsafe cmd.exe metacharacter in {}", label));
    }
    Ok(())
}

fn build_editor_args(
    exe_stem: &str,
    clean_target: &str,
    is_file: bool,
    line: Option<u32>,
    column: Option<u32>,
) -> Vec<String> {
    match exe_stem {
        "code" | "cursor" => {
            if is_file {
                if let Some(line_no) = line {
                    let safe_line = line_no.max(1);
                    let safe_col = column.unwrap_or(1).max(1);
                    return vec![
                        "--goto".to_string(),
                        format!("{}:{}:{}", clean_target, safe_line, safe_col),
                    ];
                }
            }
            vec![clean_target.to_string()]
        }
        // "agy" opens the target directly without --goto; fall through cleanly.
        _ => vec![clean_target.to_string()],
    }
}

#[cfg(any(windows, test))]
const WINDOWS_CMD_WRAPPER_FLAGS: [&str; 4] = ["/d", "/v:off", "/s", "/c"];

#[cfg(any(windows, test))]
fn build_windows_cmd_raw_args(cmd_path: &str, args: &[&str]) -> Result<String, String> {
    validate_safe_cmd_arg(cmd_path, "editor launcher path")?;
    if args.is_empty() {
        return Err("Empty editor arguments".to_string());
    }
    let mut quoted_parts = Vec::with_capacity(args.len() + 1);
    quoted_parts.push(format!("\"{}\"", cmd_path));
    for arg in args {
        validate_safe_cmd_arg(arg, "editor argument")?;
        quoted_parts.push(format!("\"{}\"", arg));
    }
    Ok(format!("\"{}\"", quoted_parts.join(" ")))
}

#[cfg(any(windows, test))]
fn build_windows_explorer_select_raw_arg(clean_target: &str) -> Result<String, String> {
    validate_safe_arg(clean_target, "target path")?;
    Ok(format!("/select,\"{}\"", clean_target))
}

#[cfg(windows)]
fn spawn_whitelisted_editor(exe_stem: &str, args: &[&str]) -> Result<(), String> {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let search_dirs: Vec<PathBuf> = std::env::split_paths(&path_var).collect();

    let exe_name = format!("{}.exe", exe_stem);
    for dir in &search_dirs {
        let candidate = dir.join(&exe_name);
        if candidate.is_file() {
            Command::new(&candidate)
                .args(args)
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
            let raw_cmdline = build_windows_cmd_raw_args(&cmd_path, args)?;
            let comspec = std::env::var_os("ComSpec")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("cmd.exe"));
            Command::new(comspec)
                .args(WINDOWS_CMD_WRAPPER_FLAGS)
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
fn spawn_whitelisted_editor(exe_stem: &str, args: &[&str]) -> Result<(), String> {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_stem);
        if candidate.is_file() {
            Command::new(&candidate)
                .args(args)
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

#[cfg(windows)]
fn spawn_file_explorer(canonical: &Path, clean_target: &str) -> Result<(), String> {
    let mut cmd = Command::new("explorer.exe");
    if canonical.is_file() {
        let raw_select = build_windows_explorer_select_raw_arg(clean_target)?;
        cmd.raw_arg(&raw_select);
    } else {
        cmd.arg(clean_target);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("Failed to open File Explorer for '{}': {}", clean_target, err))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn spawn_file_explorer(canonical: &Path, clean_target: &str) -> Result<(), String> {
    let mut cmd = Command::new("open");
    if canonical.is_file() {
        cmd.arg("-R").arg(clean_target);
    } else {
        cmd.arg(clean_target);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("Failed to reveal '{}' in Finder: {}", clean_target, err))?;
    Ok(())
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn spawn_file_explorer(canonical: &Path, clean_target: &str) -> Result<(), String> {
    let dir_target = if canonical.is_file() {
        canonical
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| clean_target.to_string())
    } else {
        clean_target.to_string()
    };
    Command::new("xdg-open")
        .arg(&dir_target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| format!("Failed to open '{}' in file manager: {}", dir_target, err))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        build_editor_args, build_windows_cmd_raw_args, build_windows_explorer_select_raw_arg,
        canonicalize_editor_target, pick_local_folder, strip_windows_verbatim_prefix,
        validate_safe_cmd_arg, WINDOWS_CMD_WRAPPER_FLAGS,
    };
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
    fn validate_safe_cmd_arg_allows_spaces_and_parentheses_and_rejects_cmd_metacharacters() {
        assert!(validate_safe_cmd_arg(r"D:\project\my repo", "target path").is_ok());
        assert!(validate_safe_cmd_arg(
            r"C:\Program Files (x86)\Microsoft VS Code\bin\code.cmd",
            "editor launcher path"
        )
        .is_ok());
        assert!(validate_safe_cmd_arg(
            r"D:\project\app\(auth)\page.tsx:42:1",
            "editor argument"
        )
        .is_ok());

        for unsafe_val in [
            "",
            r"D:\repo&calc",
            r"D:\repo|whoami",
            r"D:\repo<in",
            r"D:\repo>out",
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
    fn build_editor_args_and_windows_cmd_raw_args_support_goto_and_parentheses() {
        let goto_args = build_editor_args(
            "code",
            r"D:\project\app\(auth)\page.tsx",
            true,
            Some(42),
            None,
        );
        assert_eq!(
            goto_args,
            vec!["--goto", r"D:\project\app\(auth)\page.tsx:42:1"]
        );

        let dir_args = build_editor_args("code", r"D:\project\my repo", false, Some(10), Some(5));
        assert_eq!(dir_args, vec![r"D:\project\my repo"]);

        let raw = build_windows_cmd_raw_args(
            r"C:\Program Files (x86)\Microsoft VS Code\bin\code.cmd",
            &["--goto", r"D:\project\app\(auth)\page.tsx:42:1"],
        )
        .expect("safe paths with spaces and parens should format cleanly");
        assert_eq!(
            raw,
            r#"""C:\Program Files (x86)\Microsoft VS Code\bin\code.cmd" "--goto" "D:\project\app\(auth)\page.tsx:42:1"""#
        );

        assert!(build_windows_cmd_raw_args(
            r"C:\Program Files\VS Code\bin\code.cmd",
            &[r"D:\repo&calc"]
        )
        .is_err());
        assert!(build_windows_cmd_raw_args(
            r"C:\bad&path\code.cmd",
            &[r"D:\project\my repo"]
        )
        .is_err());
    }

    #[test]
    fn build_windows_explorer_select_raw_arg_formats_without_escaping_quotes() {
        let raw = build_windows_explorer_select_raw_arg(r"D:\project\my repo\app (1)\README.md")
            .expect("valid path");
        assert_eq!(raw, r#"/select,"D:\project\my repo\app (1)\README.md""#);
        assert!(build_windows_explorer_select_raw_arg("D:\\bad\"quote").is_err());
    }

    #[test]
    fn build_editor_args_dispatches_agy_without_goto_and_preserves_cursor_goto() {
        let agy_file = build_editor_args(
            "agy",
            r"D:\project\app\(auth)\page.tsx",
            true,
            Some(42),
            Some(7),
        );
        assert_eq!(agy_file, vec![r"D:\project\app\(auth)\page.tsx"]);

        let cursor_file = build_editor_args(
            "cursor",
            r"D:\project\app\(auth)\page.tsx",
            true,
            Some(42),
            Some(7),
        );
        assert_eq!(
            cursor_file,
            vec!["--goto", r"D:\project\app\(auth)\page.tsx:42:7"]
        );
    }

    #[test]
    fn windows_cmd_wrapper_flags_disable_delayed_expansion() {
        assert_eq!(WINDOWS_CMD_WRAPPER_FLAGS, ["/d", "/v:off", "/s", "/c"]);
    }

    #[test]
    fn canonicalize_editor_target_prefixes_target_not_found_for_missing_path() {
        let missing = format!(
            "{}/definitely_missing_target_{}",
            std::env::temp_dir().display(),
            std::process::id()
        );
        let err = canonicalize_editor_target(&missing).expect_err("missing path must fail");
        assert!(
            err.starts_with("TARGET_NOT_FOUND:"),
            "expected TARGET_NOT_FOUND prefix, got: {}",
            err
        );
    }

    #[test]
    fn pick_local_folder_requires_calling_webview_window() {
        fn _assert_sig<F, Fut>(_f: F)
        where
            F: Fn(tauri::AppHandle, tauri::WebviewWindow) -> Fut,
            Fut: std::future::Future<Output = Result<Option<String>, String>>,
        {
        }
        _assert_sig(pick_local_folder);
    }
}
