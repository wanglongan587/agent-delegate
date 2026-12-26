#[cfg(windows)]
pub fn focus_existing_desktop_window(primary_pid: Option<u32>) -> bool {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[allow(clippy::upper_case_acronyms)]
    type HWND = *mut c_void;
    #[allow(clippy::upper_case_acronyms)]
    type BOOL = i32;
    #[allow(clippy::upper_case_acronyms)]
    type LPARAM = isize;
    #[allow(clippy::upper_case_acronyms)]
    type DWORD = u32;
    #[allow(clippy::upper_case_acronyms)]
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
