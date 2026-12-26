use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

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
            .truncate(false)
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

#[cfg(test)]
mod tests {
    use super::{DesktopInstanceLock, InstanceLockOutcome};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn make_temp_dir(label: &str) -> PathBuf {
        let id = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "ad-desktop-lock-test-{}-{}-{}",
            label,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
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

        assert_eq!(
            std::fs::read_to_string(&daemon_json).expect("read daemon.json"),
            original_json
        );

        drop(lock_guard);
        let third = DesktopInstanceLock::try_acquire(&dir).expect("third lock acquire after drop");
        assert!(matches!(third, InstanceLockOutcome::Acquired(_)));

        drop(third);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
