param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('focus', 'ime-zh', 'ime-en', 'type-vk', 'combo', 'capture', 'query-ime', 'click-client')]
  [string]$Action,

  [int]$ProcessId = 0,
  [string]$TitlePattern = '',
  [string]$Keys = '',
  [string]$OutPath = '',
  [int]$DelayMs = 60,
  [int]$X = 0,
  [int]$Y = 0
)

# O3: make PowerShell 5.1 emit UTF-8 regardless of host console code page (gb2312 on this machine).
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$csharp = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class Win32RealEnv {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr LoadKeyboardLayout(string pwszKLID, uint Flags);

    [DllImport("user32.dll")]
    public static extern IntPtr GetKeyboardLayout(uint idThread);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("imm32.dll")]
    public static extern IntPtr ImmGetDefaultIMEWnd(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    public static extern uint MapVirtualKey(uint uCode, uint uMapType);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public MOUSEINPUT mi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    public const uint INPUT_KEYBOARD = 1;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint WM_INPUTLANGCHANGEREQUEST = 0x0050;
    public const uint WM_IME_CONTROL = 0x0283;
    public const int IMC_GETCONVERSIONMODE = 0x0001;
    public const int IMC_SETCONVERSIONMODE = 0x0002;
    public const int IMC_GETOPENSTATUS = 0x0005;
    public const int IMC_SETOPENSTATUS = 0x0006;

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_SHOWWINDOW = 0x0040;

    public static string GetTitle(IntPtr hWnd) {
        var sb = new StringBuilder(512);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static IntPtr FindWindowByPidOrTitle(int targetPid, string titlePattern) {
        IntPtr found = IntPtr.Zero;
        int bestArea = -1;
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string title = GetTitle(hWnd);
            bool pidMatch = targetPid <= 0 || pid == (uint)targetPid;
            bool titleMatch = string.IsNullOrEmpty(titlePattern) || title.IndexOf(titlePattern, StringComparison.OrdinalIgnoreCase) >= 0;
            if (pidMatch && titleMatch) {
                RECT r;
                if (GetWindowRect(hWnd, out r)) {
                    int area = Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
                    if (area > bestArea && (r.Right - r.Left) > 200 && (r.Bottom - r.Top) > 200) {
                        bestArea = area;
                        found = hWnd;
                    }
                }
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static bool ForceForeground(IntPtr target) {
        if (target == IntPtr.Zero) return false;
        IntPtr fg = GetForegroundWindow();
        if (fg == target) return true;

        uint dummy;
        uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
        uint targetTid = GetWindowThreadProcessId(target, out dummy);
        uint curTid = GetCurrentThreadId();

        bool attachedFg = false;
        bool attachedTarget = false;
        try {
            if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
            if (targetTid != 0 && targetTid != curTid) attachedTarget = AttachThreadInput(curTid, targetTid, true);

            // Toggle topmost briefly to bring window above normal windows cleanly
            SetWindowPos(target, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            ShowWindow(target, 9);
            BringWindowToTop(target);
            SetForegroundWindow(target);
            SetWindowPos(target, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            SetForegroundWindow(target);
        } finally {
            if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
            if (attachedFg) AttachThreadInput(curTid, fgTid, false);
        }

        System.Threading.Thread.Sleep(120);
        if (GetForegroundWindow() == target) return true;

        // Fallback: Alt-key release trick allowed by Win32 foreground lock
        SendVk(0x12, false); // ALT down
        SendVk(0x12, true);  // ALT up
        System.Threading.Thread.Sleep(40);
        SetForegroundWindow(target);
        BringWindowToTop(target);
        System.Threading.Thread.Sleep(120);
        return GetForegroundWindow() == target;
    }

    public static void SendVk(ushort vk, bool keyUp) {
        var input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.U.ki.wVk = vk;
        input.U.ki.wScan = (ushort)MapVirtualKey(vk, 0);
        input.U.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
        SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void TapVk(ushort vk, int holdMs) {
        SendVk(vk, false);
        if (holdMs > 0) System.Threading.Thread.Sleep(holdMs);
        SendVk(vk, true);
    }

    public static void SendCombo(ushort[] vks) {
        for (int i = 0; i < vks.Length; i++) {
            SendVk(vks[i], false);
            System.Threading.Thread.Sleep(25);
        }
        System.Threading.Thread.Sleep(40);
        for (int i = vks.Length - 1; i >= 0; i--) {
            SendVk(vks[i], true);
            System.Threading.Thread.Sleep(25);
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -Language CSharp
[Win32RealEnv]::SetProcessDPIAware() | Out-Null

function Resolve-TargetWindow {
  $hwnd = [Win32RealEnv]::FindWindowByPidOrTitle($ProcessId, $TitlePattern)
  if ($hwnd -eq [IntPtr]::Zero -and $ProcessId -gt 0 -and $TitlePattern -ne '') {
    $hwnd = [Win32RealEnv]::FindWindowByPidOrTitle(0, $TitlePattern)
  }
  return $hwnd
}

function Assert-Foreground([IntPtr]$target) {
  if ($target -eq [IntPtr]::Zero) {
    throw "SAFETY_ABORT: Target window not found (pid=$ProcessId title=$TitlePattern)"
  }
  $ok = [Win32RealEnv]::ForceForeground($target)
  $fg = [Win32RealEnv]::GetForegroundWindow()
  if (-not $ok -or $fg -ne $target) {
    $fgTitle = [Win32RealEnv]::GetTitle($fg)
    $tgtTitle = [Win32RealEnv]::GetTitle($target)
    throw "SAFETY_ABORT: Could not acquire foreground for '$tgtTitle'; current foreground is '$fgTitle'"
  }
}

function Resolve-Vk([string]$token) {
  $t = $token.Trim().ToUpperInvariant()
  switch ($t) {
    'CTRL' { return [uint16]0x11 }
    'SHIFT' { return [uint16]0x10 }
    'ALT' { return [uint16]0x12 }
    'LWIN' { return [uint16]0x5B }
    'ENTER' { return [uint16]0x0D }
    'ESC' { return [uint16]0x1B }
    'ESCAPE' { return [uint16]0x1B }
    'SPACE' { return [uint16]0x20 }
    'TAB' { return [uint16]0x09 }
    'BACKSPACE' { return [uint16]0x08 }
    'PLUS' { return [uint16]0xBB }
    'EQUAL' { return [uint16]0xBB }
    'MINUS' { return [uint16]0xBD }
    'BACKSLASH' { return [uint16]0xDC }
    'LEFT' { return [uint16]0x25 }
    'UP' { return [uint16]0x26 }
    'RIGHT' { return [uint16]0x27 }
    'DOWN' { return [uint16]0x28 }
    default {
      if ($t.Length -eq 1) {
        $ch = [int][char]$t[0]
        if (($ch -ge 65 -and $ch -le 90) -or ($ch -ge 48 -and $ch -le 57)) {
          return [uint16]$ch
        }
      }
      throw "Unsupported VK token: $token"
    }
  }
}

$hwnd = Resolve-TargetWindow

switch ($Action) {
  'focus' {
    Assert-Foreground $hwnd
    $rect = New-Object Win32RealEnv+RECT
    [Win32RealEnv]::GetWindowRect($hwnd, [ref]$rect) | Out-Null
    @{
      ok = $true
      isForeground = $true
      hwnd = $hwnd.ToInt64()
      title = [Win32RealEnv]::GetTitle($hwnd)
      rect = @{ left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom }
    } | ConvertTo-Json -Compress
  }

  'ime-zh' {
    Assert-Foreground $hwnd
    $hkl = [Win32RealEnv]::LoadKeyboardLayout("00000804", 1)
    [Win32RealEnv]::PostMessage($hwnd, [Win32RealEnv]::WM_INPUTLANGCHANGEREQUEST, [IntPtr]::Zero, $hkl) | Out-Null
    Start-Sleep -Milliseconds 200
    $imeWnd = [Win32RealEnv]::ImmGetDefaultIMEWnd($hwnd)
    if ($imeWnd -ne [IntPtr]::Zero) {
      [Win32RealEnv]::SendMessage($imeWnd, [Win32RealEnv]::WM_IME_CONTROL, [IntPtr][Win32RealEnv]::IMC_SETOPENSTATUS, [IntPtr]1) | Out-Null
      [Win32RealEnv]::SendMessage($imeWnd, [Win32RealEnv]::WM_IME_CONTROL, [IntPtr][Win32RealEnv]::IMC_SETCONVERSIONMODE, [IntPtr]1025) | Out-Null
    }
    Start-Sleep -Milliseconds 150
    $outPid = [uint32]0
    $tid = [Win32RealEnv]::GetWindowThreadProcessId($hwnd, [ref]$outPid)
    $curHkl = [Win32RealEnv]::GetKeyboardLayout($tid)
    $openStatus = if ($imeWnd -ne [IntPtr]::Zero) { [Win32RealEnv]::SendMessage($imeWnd, [Win32RealEnv]::WM_IME_CONTROL, [IntPtr][Win32RealEnv]::IMC_GETOPENSTATUS, [IntPtr]::Zero).ToInt64() } else { -1 }
    $convMode = if ($imeWnd -ne [IntPtr]::Zero) { [Win32RealEnv]::SendMessage($imeWnd, [Win32RealEnv]::WM_IME_CONTROL, [IntPtr][Win32RealEnv]::IMC_GETCONVERSIONMODE, [IntPtr]::Zero).ToInt64() } else { -1 }
    @{
      ok = $true
      hkl = ('0x{0:X8}' -f ($curHkl.ToInt64() -band 0xFFFFFFFF))
      openStatus = $openStatus
      conversionMode = $convMode
    } | ConvertTo-Json -Compress
  }

  'ime-en' {
    Assert-Foreground $hwnd
    $hkl = [Win32RealEnv]::LoadKeyboardLayout("00000409", 1)
    [Win32RealEnv]::PostMessage($hwnd, [Win32RealEnv]::WM_INPUTLANGCHANGEREQUEST, [IntPtr]::Zero, $hkl) | Out-Null
    Start-Sleep -Milliseconds 150
    @{ ok = $true } | ConvertTo-Json -Compress
  }

  'query-ime' {
    $outPid = [uint32]0
    $tid = [Win32RealEnv]::GetWindowThreadProcessId($hwnd, [ref]$outPid)
    $curHkl = [Win32RealEnv]::GetKeyboardLayout($tid)
    $imeWnd = [Win32RealEnv]::ImmGetDefaultIMEWnd($hwnd)
    $openStatus = if ($imeWnd -ne [IntPtr]::Zero) { [Win32RealEnv]::SendMessage($imeWnd, [Win32RealEnv]::WM_IME_CONTROL, [IntPtr][Win32RealEnv]::IMC_GETOPENSTATUS, [IntPtr]::Zero).ToInt64() } else { -1 }
    $convMode = if ($imeWnd -ne [IntPtr]::Zero) { [Win32RealEnv]::SendMessage($imeWnd, [Win32RealEnv]::WM_IME_CONTROL, [IntPtr][Win32RealEnv]::IMC_GETCONVERSIONMODE, [IntPtr]::Zero).ToInt64() } else { -1 }
    @{
      hwnd = $hwnd.ToInt64()
      hkl = ('0x{0:X8}' -f ($curHkl.ToInt64() -band 0xFFFFFFFF))
      openStatus = $openStatus
      conversionMode = $convMode
    } | ConvertTo-Json -Compress
  }

  'type-vk' {
    Assert-Foreground $hwnd
    $tokens = $Keys.Split(',') | Where-Object { $_.Trim() -ne '' }
    foreach ($tok in $tokens) {
      $vk = Resolve-Vk $tok
      [Win32RealEnv]::TapVk($vk, 25)
      Start-Sleep -Milliseconds $DelayMs
    }
    @{ ok = $true; count = $tokens.Count } | ConvertTo-Json -Compress
  }

  'combo' {
    Assert-Foreground $hwnd
    $tokens = $Keys.Split('+') | Where-Object { $_.Trim() -ne '' }
    $vks = New-Object 'uint16[]' $tokens.Count
    for ($i = 0; $i -lt $tokens.Count; $i++) {
      $vks[$i] = Resolve-Vk $tokens[$i]
    }
    [Win32RealEnv]::SendCombo($vks)
    Start-Sleep -Milliseconds $DelayMs
    @{ ok = $true; combo = $Keys } | ConvertTo-Json -Compress
  }

  'capture' {
    Assert-Foreground $hwnd
    if (-not $OutPath) { throw "OutPath is required for capture" }
    $rect = New-Object Win32RealEnv+RECT
    $hr = [Win32RealEnv]::DwmGetWindowAttribute($hwnd, [Win32RealEnv]::DWMWA_EXTENDED_FRAME_BOUNDS, [ref]$rect, [System.Runtime.InteropServices.Marshal]::SizeOf([type][Win32RealEnv+RECT]))
    if ($hr -ne 0) {
      [Win32RealEnv]::GetWindowRect($hwnd, [ref]$rect) | Out-Null
    }
    $w = [Math]::Max(1, $rect.Right - $rect.Left)
    $h = [Math]::Max(1, $rect.Bottom - $rect.Top)
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
    $dir = Split-Path -Parent $OutPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $gfx.Dispose()
    $bmp.Dispose()
    @{ ok = $true; width = $w; height = $h; path = $OutPath } | ConvertTo-Json -Compress
  }
}
