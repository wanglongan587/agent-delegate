use std::ffi::OsString;
use std::io;
use std::mem::size_of;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::process::Child;
use std::ptr::null;
use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE,
};

// The desktop holds the only handle. Windows closes it even on forced termination.
pub fn supervise(child: &Child) -> io::Result<OwnedHandle> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

fn parent_pid(pid: u32) -> Option<u32> {
    unsafe {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if raw == INVALID_HANDLE_VALUE {
            return None;
        }
        let snapshot = OwnedHandle::from_raw_handle(raw);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
        while found != 0 {
            if entry.th32ProcessID == pid {
                return Some(entry.th32ParentProcessID);
            }
            found = Process32NextW(snapshot.as_raw_handle(), &mut entry);
        }
        None
    }
}

fn open_process(pid: u32) -> io::Result<OwnedHandle> {
    unsafe {
        let raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid);
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(raw))
    }
}

// The old desktop predates job supervision. Never infer ownership just from a PID
// or a failed permission check. Only consider this installation's private Node.
pub fn is_packaged_orphan(pid: u32, node: &Path) -> bool {
    let Ok(process) = open_process(pid) else {
        return false;
    };
    let mut image = vec![0u16; 32768];
    let mut len = image.len() as u32;
    if unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, image.as_mut_ptr(), &mut len)
    } == 0
    {
        return false;
    }
    let path = PathBuf::from(OsString::from_wide(&image[..len as usize]));
    if path != node {
        return false;
    }
    let Some(parent) = parent_pid(pid) else {
        return false;
    };
    parent_has_exited(parent)
}

fn parent_has_exited(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    match open_process(pid) {
        // Windows may retain a terminated process object while other handles are open.
        Ok(parent) => unsafe { WaitForSingleObject(parent.as_raw_handle(), 0) == WAIT_OBJECT_0 },
        Err(err) => err.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    #[test]
    fn closing_job_reaps_child_and_live_parent_prevents_takeover() {
        let mut child = Command::new("node")
            .args(["-e", "setTimeout(() => {}, 15000)"])
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let job = supervise(&child).unwrap();
        assert!(!parent_has_exited(child.id()));
        let current = std::env::current_exe().unwrap();
        assert!(!is_packaged_orphan(std::process::id(), &current));
        assert!(!is_packaged_orphan(child.id(), &current));
        assert!(child.try_wait().unwrap().is_none());
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(5);
        while child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "child outlived its job");
            std::thread::sleep(Duration::from_millis(20));
        }
        // Keep Child alive so the test also covers an exited, still-open process.
        assert!(open_process(child.id()).is_ok());
        assert!(parent_has_exited(child.id()));
    }
}
