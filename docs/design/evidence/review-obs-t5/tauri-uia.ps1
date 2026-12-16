param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('list-pid-windows', 'uia-invoke-button', 'capture-pid-top', 'uia-inspect-firstrun')]
  [string]$Action,

  [Parameter(Mandatory = $true)]
  [int]$ProcessId,

  [string]$ButtonName = '',
  [string]$OutPath = ''
)

# O3: make PowerShell 5.1 emit UTF-8 regardless of host console code page (gb2312 on this machine).
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$cs = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class TauriWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int cb);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    public class WinInfo {
        public long hwnd;
        public string title;
        public string className;
        public int left, top, right, bottom;
    }

    public static List<WinInfo> ListPidWindows(int targetPid) {
        var list = new List<WinInfo>();
        EnumWindows((h, lp) => {
            if (!IsWindowVisible(h)) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (pid != (uint)targetPid) return true;
            var t = new StringBuilder(512);
            var c = new StringBuilder(256);
            GetWindowText(h, t, t.Capacity);
            GetClassName(h, c, c.Capacity);
            RECT r;
            if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) {
                GetWindowRect(h, out r);
            }
            if ((r.Right - r.Left) > 50 && (r.Bottom - r.Top) > 50) {
                list.Add(new WinInfo {
                    hwnd = h.ToInt64(),
                    title = t.ToString(),
                    className = c.ToString(),
                    left = r.Left, top = r.Top, right = r.Right, bottom = r.Bottom
                });
            }
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@

Add-Type -TypeDefinition $cs -Language CSharp
[TauriWin32]::SetProcessDPIAware() | Out-Null

switch ($Action) {
  'list-pid-windows' {
    $wins = [TauriWin32]::ListPidWindows($ProcessId)
    ConvertTo-Json -InputObject @($wins) -Compress
  }

  'uia-invoke-button' {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $pidCond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
      $ProcessId
    )
    $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $pidCond)
    if ($null -eq $win) {
      @{ ok = $false; error = "UIA window not found for pid=$ProcessId" } | ConvertTo-Json -Compress
      exit 0
    }
    $btnCond = New-Object System.Windows.Automation.AndCondition(
      (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Button
      )),
      (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::NameProperty,
        $ButtonName
      ))
    )
    $btn = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    if ($null -eq $btn) {
      @{ ok = $false; error = "Button '$ButtonName' not found in WebView2 UIA tree" } | ConvertTo-Json -Compress
      exit 0
    }
    $invokePattern = $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $invokePattern.Invoke()
    @{ ok = $true; invoked = $ButtonName } | ConvertTo-Json -Compress
  }

  'uia-inspect-firstrun' {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $pidCond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
      $ProcessId
    )
    $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $pidCond)
    if ($null -eq $win) {
      @{ ok = $false; error = "UIA window not found for pid=$ProcessId" } | ConvertTo-Json -Compress
      exit 0
    }
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $pickButtonPresent = $false
    $pasteButtonPresent = $false
    $fallbackNotePresent = $false
    $pasteInputPresent = $false
    $importButtonPresent = $false
    $matchedFallbackTexts = New-Object System.Collections.ArrayList

    for ($i = 0; $i -lt $all.Count; $i++) {
      $el = $all.Item($i)
      try {
        $name = [string]$el.Current.Name
        $ct = $el.Current.ControlType
        if ($ct -eq [System.Windows.Automation.ControlType]::Button) {
          if ($name -eq '选择项目文件夹') { $pickButtonPresent = $true }
          if ($name -eq '或粘贴路径') { $pasteButtonPresent = $true }
          if ($name -eq '导入') { $importButtonPresent = $true }
        }
        if ($ct -eq [System.Windows.Automation.ControlType]::Edit -and $name -eq '项目路径') {
          $pasteInputPresent = $true
        }
        if ($name -like '*当前环境无法打开系统文件夹选择器*') {
          $fallbackNotePresent = $true
        }
        if ($name -like '*无法打开*' -or $name -like '*选择器*') {
          [void]$matchedFallbackTexts.Add($name)
        }
      } catch {
        # ignore transient UIA elements
      }
    }

    @{
      ok = $true
      descendantCount = $all.Count
      pickButtonPresent = $pickButtonPresent
      pasteButtonPresent = $pasteButtonPresent
      fallbackNotePresent = $fallbackNotePresent
      pasteInputPresent = $pasteInputPresent
      importButtonPresent = $importButtonPresent
      matchedFallbackTexts = @($matchedFallbackTexts)
    } | ConvertTo-Json -Compress
  }

  'capture-pid-top' {
    $wins = [TauriWin32]::ListPidWindows($ProcessId)
    if ($wins.Count -eq 0) { throw "No visible windows for pid=$ProcessId" }
    # Capture the largest window (main Tauri window) bounds so background desktop never leaks,
    # while still capturing the modal #32770 folder dialog floating cleanly inside/over it!
    $main = $wins | Sort-Object { ($_.right - $_.left) * ($_.bottom - $_.top) } -Descending | Select-Object -First 1
    $w = [Math]::Max(1, $main.right - $main.left)
    $h = [Math]::Max(1, $main.bottom - $main.top)
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.CopyFromScreen($main.left, $main.top, 0, 0, $bmp.Size)
    $dir = Split-Path -Parent $OutPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $gfx.Dispose()
    $bmp.Dispose()
    @{ ok = $true; width = $w; height = $h; windowCount = $wins.Count; path = $OutPath } | ConvertTo-Json -Compress
  }
}
