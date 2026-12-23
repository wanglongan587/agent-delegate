use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_millis(2000);
const HTTP_IO_TIMEOUT: Duration = Duration::from_millis(800);
const MAX_STDERR_LINES: usize = 64;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConnectionPayload {
    pub base_url: String,
    pub ws_url: String,
    pub token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonListeningBanner {
    status: String,
    host: String,
    port: u16,
    pid: u32,
    state_dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonJsonRecord {
    pid: u32,
    port: u16,
    started_at: String,
}

struct ManagedDaemon {
    child: Child,
    host: String,
    port: u16,
    pid: u32,
    started_at: Option<String>,
    state_dir: PathBuf,
    connection: DaemonConnectionPayload,
    stdout_thread: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct DaemonSpawnPaths {
    pub node_exe: PathBuf,
    pub daemon_bin: PathBuf,
    pub web_dist_dir: Option<PathBuf>,
}

pub struct DesktopInstanceLock {
    _lock_file: File,
    pid_file_path: PathBuf,
}

pub enum InstanceLockOutcome {
    Acquired(DesktopInstanceLock),
    AlreadyLocked { primary_pid: Option<u32> },
}

impl DesktopInstanceLock {
    pub fn try_acquire(state_dir: &Path) -> Result<InstanceLockOutcome, String> {
        std::fs::create_dir_all(state_dir).map_err(|err| {
            format!(
                "Failed to create desktop stateDir {}: {}",
                state_dir.display(),
                err
            )
        })?;

        let lock_path = state_dir.join("desktop.lock");
        if let Ok(meta) = std::fs::symlink_metadata(&lock_path) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to use symlinked desktop.lock at {}",
                    lock_path.display()
                ));
            }
        }

        let mut file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&lock_path)
            .map_err(|err| {
                format!(
                    "Failed to open desktop.lock at {}: {}",
                    lock_path.display(),
                    err
                )
            })?;

        let pid_file_path = state_dir.join("desktop.pid");
        match file.try_lock() {
            Ok(()) => {
                let current_pid = std::process::id();
                let _ = file.set_len(0);
                let _ = file.seek(SeekFrom::Start(0));
                let _ = writeln!(file, "{}", current_pid);
                let _ = file.flush();

                if let Ok(meta) = std::fs::symlink_metadata(&pid_file_path) {
                    if meta.file_type().is_symlink() {
                        return Err(format!(
                            "Refusing to use symlinked desktop.pid at {}",
                            pid_file_path.display()
                        ));
                    }
                }
                let _ = std::fs::write(&pid_file_path, format!("{}\n", current_pid));

                Ok(InstanceLockOutcome::Acquired(Self {
                    _lock_file: file,
                    pid_file_path,
                }))
            }
            Err(std::fs::TryLockError::WouldBlock) => {
                let primary_pid = read_primary_desktop_pid(&pid_file_path);
                Ok(InstanceLockOutcome::AlreadyLocked { primary_pid })
            }
            Err(std::fs::TryLockError::Error(err)) => Err(format!(
                "Failed to acquire desktop.lock at {}: {}",
                lock_path.display(),
                err
            )),
        }
    }
}

impl Drop for DesktopInstanceLock {
    fn drop(&mut self) {
        if let Some(pid) = read_primary_desktop_pid(&self.pid_file_path) {
            if pid == std::process::id() {
                let _ = std::fs::remove_file(&self.pid_file_path);
            }
        }
    }
}

fn read_primary_desktop_pid(pid_file_path: &Path) -> Option<u32> {
    let meta = std::fs::symlink_metadata(pid_file_path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(pid_file_path).ok()?;
    raw.trim().parse::<u32>().ok().filter(|&pid| pid > 0)
}

#[cfg(windows)]
pub fn focus_existing_desktop_window(primary_pid: Option<u32>) -> bool {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};

    type HWND = *mut c_void;
    type BOOL = i32;
    type LPARAM = isize;
    type DWORD = u32;
    type UINT = u32;

    const SW_SHOW: i32 = 5;
    const SW_RESTORE: i32 = 9;
    const GA_ROOT: UINT = 2;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            lpEnumFunc: unsafe extern "system" fn(HWND, LPARAM) -> BOOL,
            lParam: LPARAM,
        ) -> BOOL;
        fn GetWindowThreadProcessId(hWnd: HWND, lpdwProcessId: *mut DWORD) -> DWORD;
        fn GetWindowTextLengthW(hWnd: HWND) -> i32;
        fn GetWindowTextW(hWnd: HWND, lpString: *mut u16, nMaxCount: i32) -> i32;
        fn GetAncestor(hWnd: HWND, gaFlags: UINT) -> HWND;
        fn IsIconic(hWnd: HWND) -> BOOL;
        fn ShowWindow(hWnd: HWND, nCmdShow: i32) -> BOOL;
        fn SetForegroundWindow(hWnd: HWND) -> BOOL;
    }

    struct SearchContext {
        target_pid: Option<u32>,
        found: AtomicBool,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &*(lparam as *const SearchContext);
        if GetAncestor(hwnd, GA_ROOT) != hwnd {
            return 1;
        }

        let mut win_pid: DWORD = 0;
        GetWindowThreadProcessId(hwnd, &mut win_pid);
        if let Some(expected_pid) = ctx.target_pid {
            if win_pid != expected_pid {
                return 1;
            }
        }

        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return 1;
        }
        let mut buf = vec![0u16; (len as usize) + 1];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if copied <= 0 {
            return 1;
        }
        let title = String::from_utf16_lossy(&buf[..copied as usize]);
        let matches_title = if ctx.target_pid.is_some() {
            title.contains("Agent Delegate")
        } else {
            title == "Agent Delegate" || title == "Agent Delegate v4"
        };
        if !matches_title {
            return 1;
        }

        ShowWindow(hwnd, SW_SHOW);
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        SetForegroundWindow(hwnd);
        ctx.found.store(true, Ordering::SeqCst);
        0
    }

    let ctx = SearchContext {
        target_pid: primary_pid,
        found: AtomicBool::new(false),
    };
    unsafe {
        EnumWindows(enum_proc, (&ctx as *const SearchContext) as LPARAM);
    }
    ctx.found.load(Ordering::SeqCst)
}

#[cfg(not(windows))]
pub fn focus_existing_desktop_window(_primary_pid: Option<u32>) -> bool {
    false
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

fn resolve_state_dir_with_inputs(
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

pub struct DaemonManager {
    resource_dir: Option<PathBuf>,
    state_dir: PathBuf,
    lifecycle_lock: Mutex<()>,
    state: Mutex<Option<ManagedDaemon>>,
    desktop_lock: Mutex<Option<DesktopInstanceLock>>,
}

impl DaemonManager {
    #[allow(dead_code)]
    pub fn new(resource_dir: Option<PathBuf>) -> Self {
        let state_dir = resolve_state_dir().unwrap_or_else(|_| PathBuf::from(".agent-delegate-state"));
        Self::new_with_lock(resource_dir, state_dir, None)
    }

    pub fn new_with_lock(
        resource_dir: Option<PathBuf>,
        state_dir: PathBuf,
        desktop_lock: Option<DesktopInstanceLock>,
    ) -> Self {
        Self {
            resource_dir,
            state_dir,
            lifecycle_lock: Mutex::new(()),
            state: Mutex::new(None),
            desktop_lock: Mutex::new(desktop_lock),
        }
    }

    pub fn get_connection(&self) -> Result<DaemonConnectionPayload, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "Daemon state lock poisoned".to_string())?;
        guard
            .as_ref()
            .map(|d| d.connection.clone())
            .ok_or_else(|| "Daemon is not currently running".to_string())
    }

    pub fn start(&self) -> Result<DaemonConnectionPayload, String> {
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Daemon lifecycle lock poisoned".to_string())?;
        if let Ok(guard) = self.state.lock() {
            if let Some(existing) = guard.as_ref() {
                return Ok(existing.connection.clone());
            }
        }
        self.ensure_instance_lock()?;
        let managed = self.spawn_and_wait()?;
        let conn = managed.connection.clone();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "Daemon state lock poisoned".to_string())?;
        *guard = Some(managed);
        Ok(conn)
    }

    pub fn restart(&self) -> Result<DaemonConnectionPayload, String> {
        let _lifecycle = self
            .lifecycle_lock
            .lock()
            .map_err(|_| "Daemon lifecycle lock poisoned".to_string())?;
        self.ensure_instance_lock()?;
        let previous = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "Daemon state lock poisoned".to_string())?;
            guard.take()
        };
        if let Some(prev) = previous {
            shutdown_managed_daemon(prev);
        }
        let managed = self.spawn_and_wait()?;
        let conn = managed.connection.clone();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "Daemon state lock poisoned".to_string())?;
        *guard = Some(managed);
        Ok(conn)
    }

    pub fn shutdown_blocking(&self) {
        let _lifecycle = self.lifecycle_lock.lock();
        let managed = {
            if let Ok(mut guard) = self.state.lock() {
                guard.take()
            } else {
                None
            }
        };
        if let Some(daemon) = managed {
            shutdown_managed_daemon(daemon);
        }
    }

    fn ensure_instance_lock(&self) -> Result<(), String> {
        let mut lock_guard = self
            .desktop_lock
            .lock()
            .map_err(|_| "Desktop instance lock mutex poisoned".to_string())?;
        if lock_guard.is_some() {
            return Ok(());
        }
        match DesktopInstanceLock::try_acquire(&self.state_dir)? {
            InstanceLockOutcome::Acquired(lock) => {
                *lock_guard = Some(lock);
                Ok(())
            }
            InstanceLockOutcome::AlreadyLocked { .. } => Err(format!(
                "Another Agent Delegate desktop instance already holds {}",
                self.state_dir.display()
            )),
        }
    }

    fn spawn_and_wait(&self) -> Result<ManagedDaemon, String> {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|parent| parent.to_path_buf()));
        let paths =
            resolve_daemon_spawn_paths_with_roots(self.resource_dir.as_deref(), exe_dir.as_deref())
                .map_err(|err| {
                    append_desktop_daemon_failure_log(&self.state_dir, &err, None);
                    err
                })?;

        let mut cmd = Command::new(&paths.node_exe);
        cmd.arg(&paths.daemon_bin)
            .args(["daemon", "serve", "--host", "127.0.0.1", "--port", "0"])
            .env("AGENT_DELEGATE_STATE_DIR", &self.state_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(web_dist_dir) = &paths.web_dist_dir {
            if std::env::var_os("AGENT_DELEGATE_WEB_DIST_DIR").is_none() {
                cmd.env("AGENT_DELEGATE_WEB_DIST_DIR", web_dist_dir);
            }
        }

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|err| {
            let msg = format!(
                "Failed to spawn Node daemon ({} {}): {}",
                paths.node_exe.display(),
                paths.daemon_bin.display(),
                err
            );
            append_desktop_daemon_failure_log(&self.state_dir, &msg, None);
            msg
        })?;

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Daemon stdout pipe missing".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "Daemon stderr pipe missing".to_string())?;

        let (banner_tx, banner_rx) = mpsc::channel::<Result<DaemonListeningBanner, String>>();
        let recent_stderr = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let recent_stderr_reader = std::sync::Arc::clone(&recent_stderr);

        // Full-lifetime stdout drain thread: parses the first valid DaemonListeningBanner JSON
        // and continues draining stdout until EOF so Windows 4 KiB pipe buffers never deadlock.
        let stdout_thread = thread::Builder::new()
            .name("daemon-stdout-drain".to_string())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::with_capacity(1024);
                let mut tx_opt = Some(banner_tx);

                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf) {
                        Ok(0) => {
                            if let Some(tx) = tx_opt.take() {
                                let _ = tx.send(Err(
                                    "Daemon stdout closed before listening banner was emitted"
                                        .to_string(),
                                ));
                            }
                            break;
                        }
                        Ok(_) => {
                            if let Some(tx) = tx_opt.as_ref() {
                                let line = String::from_utf8_lossy(&buf);
                                let trimmed = line.trim();
                                if trimmed.starts_with('{') {
                                    if let Ok(banner) =
                                        serde_json::from_str::<DaemonListeningBanner>(trimmed)
                                    {
                                        if banner.status == "listening"
                                            && banner.port > 0
                                            && banner.pid > 0
                                            && !banner.host.trim().is_empty()
                                            && !banner.state_dir.trim().is_empty()
                                        {
                                            let _ = tx.send(Ok(banner));
                                            tx_opt = None;
                                        }
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            if let Some(tx) = tx_opt.take() {
                                let _ = tx.send(Err(format!("Error reading daemon stdout: {}", err)));
                            }
                            break;
                        }
                    }
                }
            })
            .map_err(|err| format!("Failed to spawn daemon stdout drain thread: {}", err))?;

        // Full-lifetime stderr drain thread: continuously drains stderr until EOF.
        let stderr_thread = thread::Builder::new()
            .name("daemon-stderr-drain".to_string())
            .spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::with_capacity(1024);
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buf).trim().to_string();
                            if !line.is_empty() {
                                if let Ok(mut lines) = recent_stderr_reader.lock() {
                                    if lines.len() >= MAX_STDERR_LINES {
                                        lines.remove(0);
                                    }
                                    lines.push(line);
                                }
                            }
                        }
                    }
                }
            })
            .map_err(|err| format!("Failed to spawn daemon stderr drain thread: {}", err))?;

        let child_pid = child.id();
        let deadline = Instant::now() + STARTUP_TIMEOUT;
        let banner = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                let stderr_tail = format_stderr_tail(&recent_stderr);
                let msg = format!(
                    "Timed out waiting {}s for daemon listening banner{}",
                    STARTUP_TIMEOUT.as_secs(),
                    stderr_tail
                );
                terminate_child_process(&mut child, child_pid);
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                append_desktop_daemon_failure_log(&self.state_dir, &msg, Some(&recent_stderr));
                return Err(msg);
            }

            let step = remaining.min(Duration::from_millis(100));
            match banner_rx.recv_timeout(step) {
                Ok(Ok(banner)) => break banner,
                Ok(Err(reason)) => {
                    terminate_child_process(&mut child, child_pid);
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    let stderr_tail = format_stderr_tail(&recent_stderr);
                    let msg = format!("{}{}", reason, stderr_tail);
                    append_desktop_daemon_failure_log(&self.state_dir, &msg, Some(&recent_stderr));
                    return Err(msg);
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    terminate_child_process(&mut child, child_pid);
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    let stderr_tail = format_stderr_tail(&recent_stderr);
                    let msg = format!(
                        "Daemon stdout channel disconnected before listening banner{}",
                        stderr_tail
                    );
                    append_desktop_daemon_failure_log(&self.state_dir, &msg, Some(&recent_stderr));
                    return Err(msg);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Ok(Some(exit_status)) = child.try_wait() {
                        if let Ok(Ok(banner)) = banner_rx.recv_timeout(Duration::from_millis(250)) {
                            break banner;
                        }
                        let _ = stdout_thread.join();
                        let _ = stderr_thread.join();
                        let stderr_tail = format_stderr_tail(&recent_stderr);
                        let msg = format!(
                            "Daemon process exited prematurely during startup ({}){}",
                            exit_status, stderr_tail
                        );
                        append_desktop_daemon_failure_log(
                            &self.state_dir,
                            &msg,
                            Some(&recent_stderr),
                        );
                        return Err(msg);
                    }
                }
            }
        };

        let banner_state_dir = PathBuf::from(&banner.state_dir);
        let started_at = read_daemon_started_at(&banner_state_dir, banner.pid, banner.port);
        let token_path = banner_state_dir.join("daemon_token");
        let token = match std::fs::read_to_string(&token_path) {
            Ok(raw) => {
                let trimmed = raw.trim().to_string();
                if trimmed.is_empty() {
                    terminate_child_process(&mut child, banner.pid);
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    if let Some(ref sa) = started_at {
                        let _ = remove_daemon_info_if_match(
                            &banner_state_dir,
                            banner.pid,
                            banner.port,
                            sa,
                        );
                    }
                    let msg = format!("daemon_token file at {} is empty", token_path.display());
                    append_desktop_daemon_failure_log(&self.state_dir, &msg, Some(&recent_stderr));
                    return Err(msg);
                }
                trimmed
            }
            Err(err) => {
                terminate_child_process(&mut child, banner.pid);
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                if let Some(ref sa) = started_at {
                    let _ = remove_daemon_info_if_match(
                        &banner_state_dir,
                        banner.pid,
                        banner.port,
                        sa,
                    );
                }
                let msg = format!(
                    "Failed to read daemon_token at {}: {}",
                    token_path.display(),
                    err
                );
                append_desktop_daemon_failure_log(&self.state_dir, &msg, Some(&recent_stderr));
                return Err(msg);
            }
        };

        let authority = format_authority(&banner.host, banner.port);
        let connection = DaemonConnectionPayload {
            base_url: format!("http://{}", authority),
            ws_url: format!("ws://{}/ws", authority),
            token,
        };

        Ok(ManagedDaemon {
            child,
            host: banner.host,
            port: banner.port,
            pid: banner.pid,
            started_at,
            state_dir: banner_state_dir,
            connection,
            stdout_thread: Some(stdout_thread),
            stderr_thread: Some(stderr_thread),
        })
    }
}

impl Drop for DaemonManager {
    fn drop(&mut self) {
        self.shutdown_blocking();
    }
}

fn append_desktop_daemon_failure_log(
    state_dir: &Path,
    message: &str,
    recent_stderr: Option<&Mutex<Vec<String>>>,
) {
    let logs_dir = state_dir.join("logs");
    if std::fs::create_dir_all(&logs_dir).is_err() {
        return;
    }
    let log_path = logs_dir.join("desktop-daemon.log");
    if let Ok(meta) = std::fs::symlink_metadata(&log_path) {
        if meta.file_type().is_symlink() {
            return;
        }
    }
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) else {
        return;
    };
    let _ = writeln!(file, "[desktop-daemon] startup error: {}", message);
    if let Some(stderr_arc) = recent_stderr {
        if let Ok(lines) = stderr_arc.lock() {
            for line in lines.iter() {
                let _ = writeln!(file, "[desktop-daemon] stderr: {}", line);
            }
        }
    }
    let _ = file.flush();
}

fn format_stderr_tail(recent_stderr: &Mutex<Vec<String>>) -> String {
    if let Ok(lines) = recent_stderr.lock() {
        if !lines.is_empty() {
            return format!(": {}", lines.join(" | "));
        }
    }
    String::new()
}

fn format_authority(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{}]:{}", host, port)
    } else {
        format!("{}:{}", host, port)
    }
}

fn strip_windows_verbatim_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", rest))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn read_daemon_started_at(state_dir: &Path, expected_pid: u32, expected_port: u16) -> Option<String> {
    let path = state_dir.join("daemon.json");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(&path).ok()?;
    let parsed: DaemonJsonRecord = serde_json::from_str(&raw).ok()?;
    if parsed.pid == expected_pid
        && parsed.port == expected_port
        && !parsed.started_at.trim().is_empty()
    {
        Some(parsed.started_at)
    } else {
        None
    }
}

pub fn remove_daemon_info_if_match(
    state_dir: &Path,
    expected_pid: u32,
    expected_port: u16,
    expected_started_at: &str,
) -> Result<bool, String> {
    let path = state_dir.join("daemon.json");
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(format!("Failed to stat {}: {}", path.display(), err)),
    };
    if meta.file_type().is_symlink() {
        return Err(format!(
            "Refusing to remove symlinked daemon.json at {}",
            path.display()
        ));
    }
    if !meta.file_type().is_file() {
        return Err(format!(
            "Refusing to remove non-regular daemon.json at {}",
            path.display()
        ));
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|err| format!("Failed to read {}: {}", path.display(), err))?;
    let parsed: DaemonJsonRecord = match serde_json::from_str(&raw) {
        Ok(record) => record,
        Err(_) => return Ok(false),
    };
    if parsed.pid != expected_pid
        || parsed.port != expected_port
        || parsed.started_at != expected_started_at
    {
        return Ok(false);
    }
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!("Failed to remove {}: {}", path.display(), err)),
    }
}

pub fn resolve_daemon_spawn_paths_with_roots(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Result<DaemonSpawnPaths, String> {
    let mut candidate_runtime_dirs = Vec::<PathBuf>::new();
    for base_opt in [resource_dir, exe_dir] {
        if let Some(base) = base_opt {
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

fn find_dev_daemon_bin_with_roots(
    exe_dir: Option<&Path>,
    manifest_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    let rel = Path::new("packages")
        .join("daemon")
        .join("bin")
        .join("agent-delegate.js");

    // Prefer the binary's own worktree/build tree (`current_exe` -> `CARGO_MANIFEST_DIR`) before
    // `current_dir()`, so launching a dev binary from another directory/worktree never silently
    // attaches to a different checkout's daemon.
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

fn send_http_shutdown_request(host: &str, port: u16, token: &str) {
    let authority = format_authority(host, port);
    let Ok(mut addrs) = authority.as_str().to_socket_addrs() else {
        return;
    };
    let Some(addr) = addrs.next() else {
        return;
    };

    let Ok(mut stream) = TcpStream::connect_timeout(&addr, HTTP_IO_TIMEOUT) else {
        return;
    };
    let _ = stream.set_read_timeout(Some(HTTP_IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HTTP_IO_TIMEOUT));

    let request = format!(
        "POST /api/daemon/shutdown HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        authority, token
    );

    if stream.write_all(request.as_bytes()).is_err() {
        return;
    }
    let _ = stream.flush();

    let mut drain = [0u8; 512];
    while let Ok(n) = stream.read(&mut drain) {
        if n == 0 {
            break;
        }
    }
}

fn shutdown_managed_daemon(mut daemon: ManagedDaemon) {
    send_http_shutdown_request(&daemon.host, daemon.port, &daemon.connection.token);

    let deadline = Instant::now() + SHUTDOWN_WAIT_TIMEOUT;
    let mut exited = false;
    while Instant::now() < deadline {
        match daemon.child.try_wait() {
            Ok(Some(_)) => {
                exited = true;
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(_) => break,
        }
    }

    if !exited {
        terminate_child_process(&mut daemon.child, daemon.pid);
    } else {
        let _ = daemon.child.wait();
    }

    if let Some(ref started_at) = daemon.started_at {
        let _ = remove_daemon_info_if_match(&daemon.state_dir, daemon.pid, daemon.port, started_at);
    }

    if let Some(handle) = daemon.stdout_thread.take() {
        let _ = handle.join();
    }
    if let Some(handle) = daemon.stderr_thread.take() {
        let _ = handle.join();
    }
}

fn terminate_child_process(child: &mut Child, pid: u32) {
    #[cfg(windows)]
    {
        if pid > 0 {
            let pid_str = pid.to_string();
            let _ = Command::new("taskkill")
                .args(["/PID", &pid_str, "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }

    #[cfg(not(windows))]
    {
        let _ = pid;
    }

    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::{
        append_desktop_daemon_failure_log, find_dev_daemon_bin_with_roots,
        remove_daemon_info_if_match, resolve_daemon_spawn_paths_with_roots,
        resolve_state_dir_with_inputs, strip_windows_verbatim_path, DaemonManager,
        DesktopInstanceLock, InstanceLockOutcome,
    };
    use std::ffi::OsStr;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(label: &str) -> PathBuf {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "ad-desktop-test-{}-{}-{}",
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
    fn desktop_lock_prevents_duplicate_launch_and_preserves_daemon_json() {
        let dir = make_temp_dir("lock");
        let daemon_json = dir.join("daemon.json");
        let original_json = r#"{"pid":1111,"host":"127.0.0.1","port":40001,"startedAt":"2026-12-06T00:00:00.000Z","version":"0.1.0"}"#;
        std::fs::write(&daemon_json, original_json).expect("write daemon.json");

        let first = DesktopInstanceLock::try_acquire(&dir).expect("first lock acquire");
        let lock_guard = match first {
            InstanceLockOutcome::Acquired(guard) => guard,
            InstanceLockOutcome::AlreadyLocked { .. } => {
                panic!("expected first acquire to succeed");
            }
        };

        let second = DesktopInstanceLock::try_acquire(&dir).expect("second lock probe");
        match second {
            InstanceLockOutcome::AlreadyLocked { primary_pid } => {
                assert_eq!(primary_pid, Some(std::process::id()));
            }
            InstanceLockOutcome::Acquired(_) => {
                panic!("expected second acquire on same stateDir to report AlreadyLocked");
            }
        }

        // daemon.json must remain untouched by the duplicate probe
        assert_eq!(
            std::fs::read_to_string(&daemon_json).expect("read daemon.json"),
            original_json
        );

        // Dropping primary lock allows a new primary launch to acquire
        drop(lock_guard);
        let third = DesktopInstanceLock::try_acquire(&dir).expect("third lock acquire after drop");
        assert!(matches!(third, InstanceLockOutcome::Acquired(_)));

        drop(third);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_daemon_info_if_match_enforces_pid_port_and_started_at_ownership() {
        let dir = make_temp_dir("daemon-json-guard");
        let daemon_json = dir.join("daemon.json");
        let payload = serde_json::json!({
            "pid": 4242,
            "host": "127.0.0.1",
            "port": 51234,
            "startedAt": "2026-12-06T12:00:00.000Z",
            "version": "0.1.0"
        });
        std::fs::write(&daemon_json, payload.to_string()).expect("write daemon.json");

        // Mismatched pid, port, or startedAt must NOT delete daemon.json
        assert_eq!(
            remove_daemon_info_if_match(&dir, 9999, 51234, "2026-12-06T12:00:00.000Z")
                .expect("pid mismatch"),
            false
        );
        assert!(daemon_json.exists());

        assert_eq!(
            remove_daemon_info_if_match(&dir, 4242, 51235, "2026-12-06T12:00:00.000Z")
                .expect("port mismatch"),
            false
        );
        assert!(daemon_json.exists());

        assert_eq!(
            remove_daemon_info_if_match(&dir, 4242, 51234, "2026-12-06T12:00:01.000Z")
                .expect("startedAt mismatch"),
            false
        );
        assert!(daemon_json.exists());

        // Exact { pid, port, startedAt } match removes daemon.json cleanly
        assert_eq!(
            remove_daemon_info_if_match(&dir, 4242, 51234, "2026-12-06T12:00:00.000Z")
                .expect("exact match"),
            true
        );
        assert!(!daemon_json.exists());

        // Idempotent when already missing
        assert_eq!(
            remove_daemon_info_if_match(&dir, 4242, 51234, "2026-12-06T12:00:00.000Z")
                .expect("missing file"),
            false
        );

        let _ = std::fs::remove_dir_all(&dir);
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

        // When resource_dir is None or empty, adjacent exe_dir/resources/runtime/ is still found
        let resolved = resolve_daemon_spawn_paths_with_roots(None, Some(&exe_dir))
            .expect("resolve adjacent portable runtime");
        assert_eq!(resolved.node_exe, node_bin);
        assert_eq!(resolved.daemon_bin, daemon_bin);
        assert_eq!(resolved.web_dist_dir, Some(web_dist));

        // Direct resource_dir/runtime/ takes precedence over exe_dir when present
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
    fn append_desktop_daemon_failure_log_writes_stderr_and_daemon_manager_new_constructs() {
        let dir = make_temp_dir("daemon-log");
        let stderr = Mutex::new(vec![
            "Error: boom line 1".to_string(),
            "Error: boom line 2".to_string(),
        ]);
        append_desktop_daemon_failure_log(&dir, "Timed out waiting 30s", Some(&stderr));

        let log_path = dir.join("logs").join("desktop-daemon.log");
        assert!(log_path.is_file());
        let contents = std::fs::read_to_string(&log_path).expect("read desktop-daemon.log");
        assert!(contents.contains("Timed out waiting 30s"));
        assert!(contents.contains("Error: boom line 1"));
        assert!(contents.contains("Error: boom line 2"));

        let mgr = DaemonManager::new(None);
        assert!(mgr.get_connection().is_err());

        let _ = std::fs::remove_dir_all(&dir);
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

        // Fallback to cwd when exe_dir and manifest_dir have no repo ancestors
        let isolated = root.join("unrelated");
        std::fs::create_dir_all(&isolated).expect("create isolated dir");
        let fallback = find_dev_daemon_bin_with_roots(Some(&isolated), None, Some(&main_clone))
            .expect("fallback to cwd");
        assert_eq!(fallback, main_daemon);

        let _ = std::fs::remove_dir_all(&root);
    }
}
