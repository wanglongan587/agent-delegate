use std::ffi::OsStr;
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub struct DaemonSpawnPaths {
    pub node_exe: PathBuf,
    pub daemon_bin: PathBuf,
    pub web_dist_dir: Option<PathBuf>,
}

pub fn resolve_state_dir() -> Result<PathBuf, String> {
    let env_state_dir = std::env::var_os("AGENT_DELEGATE_STATE_DIR");
    let home_dir = resolve_home_dir_from_env();
    let cwd = std::env::current_dir().ok();
    resolve_state_dir_with_inputs(
        env_state_dir.as_deref(),
        home_dir.as_deref(),
        cwd.as_deref(),
    )
}

fn resolve_home_dir_from_env() -> Option<PathBuf> {
    if cfg!(windows) {
        if let Some(userprofile) = non_empty_env_path("USERPROFILE") {
            return Some(userprofile);
        }
        if let Some(home) = non_empty_env_path("HOME") {
            return Some(home);
        }
        if let (Some(drive), Some(path_part)) = (
            non_empty_env_string("HOMEDRIVE"),
            non_empty_env_string("HOMEPATH"),
        ) {
            return Some(PathBuf::from(format!("{}{}", drive, path_part)));
        }
        return None;
    }

    non_empty_env_path("HOME")
}

pub(crate) fn resolve_state_dir_with_inputs(
    env_state_dir: Option<&OsStr>,
    home_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(raw_os) = env_state_dir {
        let raw = raw_os.to_string_lossy();
        if raw.contains('\0') {
            return Err("AGENT_DELEGATE_STATE_DIR must not contain NUL bytes.".to_string());
        }
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            let abs = if path.is_absolute() {
                path
            } else if let Some(base) = cwd {
                base.join(path)
            } else {
                path
            };
            return Ok(strip_windows_verbatim_path(&abs));
        }
    }

    let home = home_dir.ok_or_else(|| {
        "Unable to resolve home directory for default agent-delegate stateDir".to_string()
    })?;
    Ok(strip_windows_verbatim_path(
        &home.join(".local").join("state").join("agent-delegate-v2"),
    ))
}

pub fn resolve_isolated_webview2_user_data_folder(
    resolved_state_dir: &Path,
) -> Option<PathBuf> {
    let env_state_dir = std::env::var_os("AGENT_DELEGATE_STATE_DIR");
    let env_webview2_dir = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER");
    resolve_isolated_webview2_user_data_folder_with_inputs(
        env_state_dir.as_deref(),
        env_webview2_dir.as_deref(),
        resolved_state_dir,
    )
}

pub(crate) fn resolve_isolated_webview2_user_data_folder_with_inputs(
    env_state_dir: Option<&OsStr>,
    env_webview2_dir: Option<&OsStr>,
    resolved_state_dir: &Path,
) -> Option<PathBuf> {
    let has_custom_state_dir = env_state_dir
        .map(|val| !val.to_string_lossy().trim().is_empty())
        .unwrap_or(false);
    if !has_custom_state_dir {
        return None;
    }
    let has_explicit_webview2_dir = env_webview2_dir
        .map(|val| !val.to_string_lossy().trim().is_empty())
        .unwrap_or(false);
    if has_explicit_webview2_dir {
        return None;
    }
    Some(strip_windows_verbatim_path(
        &resolved_state_dir.join("webview2-user-data"),
    ))
}

pub(crate) fn strip_windows_verbatim_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", rest))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

pub fn resolve_daemon_spawn_paths_with_roots(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Result<DaemonSpawnPaths, String> {
    let mut candidate_runtime_dirs = Vec::<PathBuf>::new();
    for base in [resource_dir, exe_dir].into_iter().flatten() {
        let normalized = strip_windows_verbatim_path(base);
        for candidate in [
            normalized.join("runtime"),
            normalized.join("resources").join("runtime"),
        ] {
            if !candidate_runtime_dirs.contains(&candidate) {
                candidate_runtime_dirs.push(candidate);
            }
        }
    }

    for runtime_dir in candidate_runtime_dirs {
        let packaged_daemon = runtime_dir
            .join("packages")
            .join("daemon")
            .join("bin")
            .join("agent-delegate.js");
        if packaged_daemon.is_file() {
            let node_name = if cfg!(windows) { "node.exe" } else { "node" };
            let packaged_node = runtime_dir.join(node_name);
            let node_exe = if packaged_node.is_file() {
                packaged_node
            } else if let Some(override_node) = non_empty_env_path("AGENT_DELEGATE_NODE_BIN") {
                strip_windows_verbatim_path(&override_node)
            } else {
                return Err(format!(
                    "Packaged runtime node executable missing at {}",
                    packaged_node.display()
                ));
            };
            let packaged_web_dist = runtime_dir
                .join("packages")
                .join("web")
                .join("dist")
                .join("client");
            let web_dist_dir = if packaged_web_dist.is_dir() {
                Some(packaged_web_dist)
            } else {
                None
            };
            return Ok(DaemonSpawnPaths {
                node_exe,
                daemon_bin: packaged_daemon,
                web_dist_dir,
            });
        }
    }

    let node_exe = non_empty_env_path("AGENT_DELEGATE_NODE_BIN")
        .map(|p| strip_windows_verbatim_path(&p))
        .unwrap_or_else(|| PathBuf::from("node"));

    let daemon_bin = find_dev_daemon_bin()
        .map(|p| strip_windows_verbatim_path(&p))
        .ok_or_else(|| {
            "Unable to locate packages/daemon/bin/agent-delegate.js in monorepo ancestors"
                .to_string()
        })?;

    Ok(DaemonSpawnPaths {
        node_exe,
        daemon_bin,
        web_dist_dir: None,
    })
}

fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    let val = std::env::var_os(key)?;
    if val.to_string_lossy().trim().is_empty() {
        return None;
    }
    Some(PathBuf::from(val))
}

fn non_empty_env_string(key: &str) -> Option<String> {
    let val = std::env::var(key).ok()?;
    if val.trim().is_empty() {
        return None;
    }
    Some(val)
}

pub(crate) fn find_dev_daemon_bin_with_roots(
    exe_dir: Option<&Path>,
    manifest_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    let rel = Path::new("packages")
        .join("daemon")
        .join("bin")
        .join("agent-delegate.js");

    let mut roots = Vec::<PathBuf>::new();
    if let Some(dir) = exe_dir {
        roots.push(dir.to_path_buf());
    }
    if let Some(dir) = manifest_dir {
        roots.push(dir.to_path_buf());
    }
    if let Some(dir) = cwd {
        roots.push(dir.to_path_buf());
    }

    for start in roots {
        for ancestor in start.ancestors() {
            let candidate = ancestor.join(&rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_dev_daemon_bin() -> Option<PathBuf> {
    let exe_parent = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let manifest_dir = option_env!("CARGO_MANIFEST_DIR").map(PathBuf::from);
    let cwd = std::env::current_dir().ok();
    find_dev_daemon_bin_with_roots(
        exe_parent.as_deref(),
        manifest_dir.as_deref(),
        cwd.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::{
        find_dev_daemon_bin_with_roots, resolve_daemon_spawn_paths_with_roots,
        resolve_isolated_webview2_user_data_folder_with_inputs, resolve_state_dir_with_inputs,
        strip_windows_verbatim_path,
    };
    use std::ffi::OsStr;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(label: &str) -> PathBuf {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "ad-desktop-paths-test-{}-{}-{}",
            label,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn strip_windows_verbatim_path_strips_extended_prefixes() {
        assert_eq!(
            strip_windows_verbatim_path(Path::new(r"\\?\D:\project\agent-delegate\target\release")),
            PathBuf::from(r"D:\project\agent-delegate\target\release")
        );
        assert_eq!(
            strip_windows_verbatim_path(Path::new(r"\\?\UNC\server\share\runtime")),
            PathBuf::from(r"\\server\share\runtime")
        );
        assert_eq!(
            strip_windows_verbatim_path(Path::new(r"D:\project\agent-delegate")),
            PathBuf::from(r"D:\project\agent-delegate")
        );
    }

    #[test]
    fn resolve_daemon_spawn_paths_supports_adjacent_exe_and_resources_runtime_layouts() {
        let root = make_temp_dir("portable-runtime");
        let exe_dir = root.join("portable-app");
        let runtime_dir = exe_dir.join("resources").join("runtime");
        let daemon_bin = runtime_dir
            .join("packages")
            .join("daemon")
            .join("bin")
            .join("agent-delegate.js");
        let web_dist = runtime_dir
            .join("packages")
            .join("web")
            .join("dist")
            .join("client");
        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        let node_bin = runtime_dir.join(node_name);

        std::fs::create_dir_all(daemon_bin.parent().unwrap()).expect("create daemon bin dir");
        std::fs::create_dir_all(&web_dist).expect("create web dist dir");
        std::fs::write(&daemon_bin, "// cli").expect("write cli");
        std::fs::write(&node_bin, "").expect("write node");

        let resolved = resolve_daemon_spawn_paths_with_roots(None, Some(&exe_dir))
            .expect("resolve adjacent portable runtime");
        assert_eq!(resolved.node_exe, node_bin);
        assert_eq!(resolved.daemon_bin, daemon_bin);
        assert_eq!(resolved.web_dist_dir, Some(web_dist));

        let res_dir = root.join("tauri-resources");
        let res_runtime = res_dir.join("runtime");
        let res_daemon_bin = res_runtime
            .join("packages")
            .join("daemon")
            .join("bin")
            .join("agent-delegate.js");
        let res_node_bin = res_runtime.join(node_name);
        std::fs::create_dir_all(res_daemon_bin.parent().unwrap()).expect("create res daemon dir");
        std::fs::write(&res_daemon_bin, "// res cli").expect("write res cli");
        std::fs::write(&res_node_bin, "").expect("write res node");

        let resolved_res =
            resolve_daemon_spawn_paths_with_roots(Some(&res_dir), Some(&exe_dir))
                .expect("resolve resource_dir runtime");
        assert_eq!(resolved_res.node_exe, res_node_bin);
        assert_eq!(resolved_res.daemon_bin, res_daemon_bin);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_state_dir_matches_node_precedence() {
        let home = PathBuf::from(r"C:\Users\qa-user");
        let cwd = PathBuf::from(r"D:\work");

        let from_env = resolve_state_dir_with_inputs(
            Some(OsStr::new(r"D:\tmp\isolated-state")),
            Some(&home),
            Some(&cwd),
        )
        .expect("env state dir");
        assert_eq!(from_env, PathBuf::from(r"D:\tmp\isolated-state"));

        let from_blank_env = resolve_state_dir_with_inputs(
            Some(OsStr::new("   ")),
            Some(&home),
            Some(&cwd),
        )
        .expect("blank env falls back to home");
        assert_eq!(
            from_blank_env,
            home.join(".local").join("state").join("agent-delegate-v2")
        );

        let nul_err = resolve_state_dir_with_inputs(
            Some(OsStr::new("bad\0dir")),
            Some(&home),
            Some(&cwd),
        );
        assert!(nul_err.is_err());
    }

    #[test]
    fn find_dev_daemon_bin_prefers_exe_tree_over_cwd() {
        let root = make_temp_dir("dev-daemon-precedence");
        let worktree = root.join("wt-a");
        let main_clone = root.join("main-clone");
        let wt_daemon = worktree
            .join("packages")
            .join("daemon")
            .join("bin")
            .join("agent-delegate.js");
        let main_daemon = main_clone
            .join("packages")
            .join("daemon")
            .join("bin")
            .join("agent-delegate.js");
        let wt_exe_dir = worktree
            .join("packages")
            .join("desktop")
            .join("src-tauri")
            .join("target")
            .join("debug");

        std::fs::create_dir_all(wt_daemon.parent().unwrap()).expect("create wt daemon dir");
        std::fs::create_dir_all(main_daemon.parent().unwrap()).expect("create main daemon dir");
        std::fs::create_dir_all(&wt_exe_dir).expect("create wt exe dir");
        std::fs::write(&wt_daemon, "// wt").expect("write wt daemon");
        std::fs::write(&main_daemon, "// main").expect("write main daemon");

        let resolved = find_dev_daemon_bin_with_roots(
            Some(&wt_exe_dir),
            Some(&worktree.join("packages").join("desktop").join("src-tauri")),
            Some(&main_clone),
        )
        .expect("resolve dev daemon bin");
        assert_eq!(resolved, wt_daemon);

        let isolated = root.join("unrelated");
        std::fs::create_dir_all(&isolated).expect("create isolated dir");
        let fallback = find_dev_daemon_bin_with_roots(Some(&isolated), None, Some(&main_clone))
            .expect("fallback to cwd");
        assert_eq!(fallback, main_daemon);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_isolated_webview2_user_data_folder_isolates_custom_state_dir() {
        let state_dir = PathBuf::from(r"D:\tmp\isolated-state");

        assert_eq!(
            resolve_isolated_webview2_user_data_folder_with_inputs(None, None, &state_dir),
            None
        );
        assert_eq!(
            resolve_isolated_webview2_user_data_folder_with_inputs(
                Some(OsStr::new("   ")),
                None,
                &state_dir
            ),
            None
        );
        assert_eq!(
            resolve_isolated_webview2_user_data_folder_with_inputs(
                Some(OsStr::new(r"D:\tmp\isolated-state")),
                None,
                &state_dir
            ),
            Some(PathBuf::from(r"D:\tmp\isolated-state\webview2-user-data"))
        );
        assert_eq!(
            resolve_isolated_webview2_user_data_folder_with_inputs(
                Some(OsStr::new(r"D:\tmp\isolated-state")),
                Some(OsStr::new("   ")),
                &state_dir
            ),
            Some(PathBuf::from(r"D:\tmp\isolated-state\webview2-user-data"))
        );
        assert_eq!(
            resolve_isolated_webview2_user_data_folder_with_inputs(
                Some(OsStr::new(r"D:\tmp\isolated-state")),
                Some(OsStr::new(r"D:\custom\wv2")),
                &state_dir
            ),
            None
        );
    }
}
