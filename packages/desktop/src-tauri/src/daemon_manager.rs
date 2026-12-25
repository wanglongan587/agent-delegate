use crate::instance_lock::{DesktopInstanceLock, InstanceLockOutcome};
use crate::process_lifecycle::{
    shutdown_managed_daemon, spawn_managed_daemon, DaemonConnectionPayload, ManagedDaemon,
};
use crate::spawn_paths::resolve_state_dir;
use std::path::PathBuf;
use std::sync::Mutex;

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
        let state_dir =
            resolve_state_dir().unwrap_or_else(|_| PathBuf::from(".agent-delegate-state"));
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
        let managed = spawn_managed_daemon(self.resource_dir.as_deref(), &self.state_dir)?;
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
        let managed = spawn_managed_daemon(self.resource_dir.as_deref(), &self.state_dir)?;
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
}

impl Drop for DaemonManager {
    fn drop(&mut self) {
        self.shutdown_blocking();
    }
}

#[cfg(test)]
mod tests {
    use super::DaemonManager;

    #[test]
    fn daemon_manager_new_constructs_disconnected() {
        let mgr = DaemonManager::new(None);
        assert!(mgr.get_connection().is_err());
    }
}
