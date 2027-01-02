use crate::spawn_paths::resolve_daemon_spawn_paths_with_roots;
use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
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

pub(crate) struct ManagedDaemon {
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
    child: Child,
    host: String,
    port: u16,
    pid: u32,
    started_at: Option<String>,
    state_dir: PathBuf,
    pub(crate) connection: DaemonConnectionPayload,
    stdout_thread: Option<JoinHandle<()>>,
    stderr_thread: Option<JoinHandle<()>>,
}

pub(crate) fn spawn_managed_daemon(
    resource_dir: Option<&Path>,
    state_dir: &Path,
) -> Result<ManagedDaemon, String> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|parent| parent.to_path_buf()));
    let paths = resolve_daemon_spawn_paths_with_roots(resource_dir, exe_dir.as_deref())
        .inspect_err(|err| {
            append_desktop_daemon_failure_log(state_dir, err, None);
        })?;

    let mut cmd = Command::new(&paths.node_exe);
    cmd.env_remove("AGENT_DELEGATE_DESKTOP_ORPHAN");
    cmd.env_remove("WEBVIEW2_USER_DATA_FOLDER");
    cmd.arg(&paths.daemon_bin)
        .args(["daemon", "serve", "--host", "127.0.0.1", "--port", "0"])
        .env("AGENT_DELEGATE_STATE_DIR", state_dir)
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
        if let Some(info) = read_daemon_record(state_dir) {
            if paths.node_exe.ends_with("runtime/node.exe")
                && crate::windows_daemon::is_packaged_orphan(info.pid, &paths.node_exe)
            {
                cmd.env(
                    "AGENT_DELEGATE_DESKTOP_ORPHAN",
                    format!("{}:{}:{}", info.pid, info.port, info.started_at),
                );
            }
        }
    }

    let mut child = cmd.spawn().map_err(|err| {
        let msg = format!(
            "Failed to spawn Node daemon ({} {}): {}",
            paths.node_exe.display(),
            paths.daemon_bin.display(),
            err
        );
        append_desktop_daemon_failure_log(state_dir, &msg, None);
        msg
    })?;

    #[cfg(windows)]
    let job = crate::windows_daemon::supervise(&child).map_err(|err| {
        let _ = child.kill();
        let _ = child.wait();
        let msg = format!("无法监管后台进程，Windows Job Object 初始化失败。{err}");
        append_desktop_daemon_failure_log(state_dir, &msg, None);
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

    let state_dir_for_stderr = state_dir.to_path_buf();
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
                            if line.starts_with("[mobile]") {
                                append_desktop_daemon_mobile_log(&state_dir_for_stderr, &line);
                            }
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
            append_desktop_daemon_failure_log(state_dir, &msg, Some(&recent_stderr));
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
                append_desktop_daemon_failure_log(state_dir, &msg, Some(&recent_stderr));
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
                append_desktop_daemon_failure_log(state_dir, &msg, Some(&recent_stderr));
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
                    append_desktop_daemon_failure_log(state_dir, &msg, Some(&recent_stderr));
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
                    let _ = remove_daemon_info_if_match(&banner_state_dir, banner.pid, banner.port, sa);
                }
                let msg = format!("daemon_token file at {} is empty", token_path.display());
                append_desktop_daemon_failure_log(state_dir, &msg, Some(&recent_stderr));
                return Err(msg);
            }
            trimmed
        }
        Err(err) => {
            terminate_child_process(&mut child, banner.pid);
            let _ = stdout_thread.join();
            let _ = stderr_thread.join();
            if let Some(ref sa) = started_at {
                let _ = remove_daemon_info_if_match(&banner_state_dir, banner.pid, banner.port, sa);
            }
            let msg = format!("Failed to read daemon_token at {}: {}", token_path.display(), err);
            append_desktop_daemon_failure_log(state_dir, &msg, Some(&recent_stderr));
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
        #[cfg(windows)]
        _job: job,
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

pub(crate) fn append_desktop_daemon_mobile_log(state_dir: &Path, line: &str) {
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
    let _ = writeln!(file, "[desktop-daemon] {}", line);
    let _ = file.flush();
}

pub(crate) fn append_desktop_daemon_failure_log(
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

fn read_daemon_record(state_dir: &Path) -> Option<DaemonJsonRecord> {
    let path = state_dir.join("daemon.json");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return None;
    }
    let raw = std::fs::read_to_string(&path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn read_daemon_started_at(state_dir: &Path, expected_pid: u32, expected_port: u16) -> Option<String> {
    let parsed = read_daemon_record(state_dir)?;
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

pub(crate) fn shutdown_managed_daemon(mut daemon: ManagedDaemon) {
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
        append_desktop_daemon_failure_log, append_desktop_daemon_mobile_log,
        remove_daemon_info_if_match,
    };
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(label: &str) -> PathBuf {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "ad-desktop-proc-test-{}-{}-{}",
            label,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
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

        assert!(
            !remove_daemon_info_if_match(&dir, 9999, 51234, "2026-12-06T12:00:00.000Z")
                .expect("pid mismatch")
        );
        assert!(daemon_json.exists());

        assert!(
            !remove_daemon_info_if_match(&dir, 4242, 51235, "2026-12-06T12:00:00.000Z")
                .expect("port mismatch")
        );
        assert!(daemon_json.exists());

        assert!(
            !remove_daemon_info_if_match(&dir, 4242, 51234, "2026-12-06T12:00:01.000Z")
                .expect("startedAt mismatch")
        );
        assert!(daemon_json.exists());

        assert!(
            remove_daemon_info_if_match(&dir, 4242, 51234, "2026-12-06T12:00:00.000Z")
                .expect("exact match")
        );
        assert!(!daemon_json.exists());

        assert!(
            !remove_daemon_info_if_match(&dir, 4242, 51234, "2026-12-06T12:00:00.000Z")
                .expect("missing file")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn append_desktop_daemon_failure_log_writes_stderr() {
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

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn append_desktop_daemon_mobile_log_persists_mobile_lines() {
        let dir = make_temp_dir("mobile-log");
        append_desktop_daemon_mobile_log(&dir, "[mobile] https://127.0.0.1:4443/m");
        append_desktop_daemon_mobile_log(&dir, "[mobile] 配对码（一次性，10 分钟内有效）：ABCD1234");

        let log_path = dir.join("logs").join("desktop-daemon.log");
        assert!(log_path.is_file());
        let contents = std::fs::read_to_string(&log_path).expect("read desktop-daemon.log");
        assert!(contents.contains("[mobile] https://127.0.0.1:4443/m"));
        assert!(contents.contains("ABCD1234"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
