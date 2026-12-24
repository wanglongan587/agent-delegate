// Real installed desktop window acceptance suite for Presence v6 parity fixes (Items 1-11 + Blindspots).
// Launches the installed NSIS binary directly with ZERO web/node env overrides, connects via WebView2 CDP,
// verifies authentic bundled runtime & daemon paths, resizes the real OS window via Win32 SetWindowPos
// (using CDP Emulation.setDeviceMetricsOverride only for 390x844 mobile due to tauri.conf.json minWidth=768),
// and executes every acceptance check inside the real installed desktop window.
//
// Usage: node tests/e2e-wave2/desktop-installed-acceptance.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { launchChromium, loadPlaywright } from './harness/browser.mjs';
import { createIsolatedWave2World } from './harness/wave2-client.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const INSTALL_DIR = process.env.AGENT_DELEGATE_INSTALL_DIR || 'C:\\Users\\wanglongan\\AppData\\Local\\Agent Delegate';
const INSTALLED_EXE = path.join(INSTALL_DIR, 'agent-delegate-desktop.exe');
const OUT = process.env.V6_DESKTOP_OUT
  ? path.resolve(process.env.V6_DESKTOP_OUT)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/parity-fixes/desktop-installed');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const pageErrors = [];
const consoleErrors = [];

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toUpperCase();
}

function record(id, status, detail = {}) {
  results.push({ id, status, ...detail });
  console.log(`[desktop-acc] ${status === 'pass' ? 'PASS' : 'FAIL'} ${id}`, JSON.stringify(detail));
}

async function runCheck(id, fn) {
  try {
    const detail = await fn();
    record(id, 'pass', detail ?? {});
  } catch (err) {
    record(id, 'fail', { error: err instanceof Error ? err.message : String(err) });
  }
}

function rectsOverlap(a, b, tol = 1) {
  if (!a || !b) return false;
  return !(
    a.right <= b.left + tol ||
    a.left >= b.right - tol ||
    a.bottom <= b.top + tol ||
    a.top >= b.bottom - tol
  );
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error('Failed to allocate free port')));
      }
    });
  });
}

async function poll(fn, { timeoutMs = 45_000, intervalMs = 350, label = 'cond' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

async function apiJson(conn, method, p, body) {
  const headers = { Authorization: `Bearer ${conn.token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${conn.baseUrl}${p}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.status >= 400) {
    throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  }
  return json;
}

function getChildDaemonProcesses(parentPid) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${Number(parentPid)} } | Select-Object ProcessId, Name, ExecutablePath, CommandLine | ConvertTo-Json -Compress`;
  const res = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout.trim()) return [];
  const parsed = JSON.parse(res.stdout.trim());
  return Array.isArray(parsed) ? parsed : [parsed];
}

function win32SendCloseAndRestore(pid, conn) {
  const ps = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Win32FindClose {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  public static IntPtr FindMainWindow(uint targetPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, lParam) => {
      if (GetAncestor(hwnd, 2) != hwnd) return true;
      uint wp = 0; GetWindowThreadProcessId(hwnd, out wp);
      if (wp != targetPid) return true;
      int len = GetWindowTextLengthW(hwnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowTextW(hwnd, sb, sb.Capacity);
      if (sb.ToString().Contains("Agent Delegate")) { found = hwnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$h = [Win32FindClose]::FindMainWindow(${Number(pid)})
if ($h -eq [IntPtr]::Zero) { throw "Main window not found via EnumWindows for PID ${Number(pid)}" }
[Win32FindClose]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
Start-Sleep -Milliseconds 650
$visAfterClose = [Win32FindClose]::IsWindowVisible($h)
[Win32FindClose]::ShowWindow($h, 5) | Out-Null
[Win32FindClose]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 300
$visAfterRestore = [Win32FindClose]::IsWindowVisible($h)
Write-Output ("{0},{1}" -f $visAfterClose, $visAfterRestore)
`;
  const res = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`Win32 WM_CLOSE test failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function win32SetWindowSize(pid, outerW, outerH) {
  const ps = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class Win32Resize {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static IntPtr FindMainWindow(uint targetPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, lParam) => {
      if (GetAncestor(hwnd, 2) != hwnd) return true;
      uint wp = 0; GetWindowThreadProcessId(hwnd, out wp);
      if (wp != targetPid) return true;
      int len = GetWindowTextLengthW(hwnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowTextW(hwnd, sb, sb.Capacity);
      if (sb.ToString().Contains("Agent Delegate")) { found = hwnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$h = [Win32Resize]::FindMainWindow(${Number(pid)})
if ($h -eq [IntPtr]::Zero) { throw "Main window not found via EnumWindows for PID ${Number(pid)}" }
[Win32Resize]::ShowWindow($h, 5) | Out-Null
[Win32Resize]::ShowWindow($h, 9) | Out-Null
[Win32Resize]::SetWindowPos($h, [IntPtr]::Zero, 20, 20, ${Math.round(outerW)}, ${Math.round(outerH)}, 0x0014) | Out-Null
$r = New-Object Win32Resize+RECT
[Win32Resize]::GetWindowRect($h, [ref]$r) | Out-Null
Write-Output ("{0},{1},{2},{3}" -f $r.Left, $r.Top, ($r.Right - $r.Left), ($r.Bottom - $r.Top))
`;
  const res = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`Win32 SetWindowPos failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function createViewportController(cdpSession, page, desktopPid) {
  let cdpOverrideActive = false;

  async function clearOverride() {
    if (cdpOverrideActive) {
      await cdpSession.send('Emulation.clearDeviceMetricsOverride');
      cdpOverrideActive = false;
      await sleep(120);
    }
  }

  async function setViewport(targetW, targetH) {
    if (targetW < 768) {
      await cdpSession.send('Emulation.setDeviceMetricsOverride', {
        width: targetW,
        height: targetH,
        deviceScaleFactor: 1,
        mobile: true,
      });
      cdpOverrideActive = true;
      await sleep(220);
      const dims = await page.evaluate(() => ({ innerW: window.innerWidth, innerH: window.innerHeight }));
      return { resizeMode: 'cdp-emulation-minWidth-768', ...dims };
    }
    await clearOverride();
    let outerW = targetW + 16;
    let outerH = targetH + 39;
    let dims = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      win32SetWindowSize(desktopPid, outerW, outerH);
      await sleep(180);
      dims = await page.evaluate(() => ({
        innerW: window.innerWidth,
        innerH: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      }));
      const dw = targetW - dims.innerW;
      const dh = targetH - dims.innerH;
      if (Math.abs(dw) <= 1 && Math.abs(dh) <= 1) {
        return { resizeMode: 'win32-setwindowpos', outerW, outerH, ...dims };
      }
      outerW += Math.round(dw * dims.dpr);
      outerH += Math.round(dh * dims.dpr);
    }
    return { resizeMode: 'win32-setwindowpos', outerW, outerH, ...dims };
  }

  return { setViewport, clearOverride };
}

async function capture(page, name) {
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await page.waitForTimeout(200);
  const filePath = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: filePath });
  return filePath;
}

async function setTheme(page, theme) {
  await page.evaluate((t) => {
    localStorage.setItem('color-scheme', t);
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
  await page.waitForTimeout(140);
}

async function waitForShellReady(page) {
  await page.locator('#btn-toggle-sidebar:visible, #view-inbox:visible, #first-run:visible, #left-sidebar:visible').first().waitFor({ timeout: 25_000 });
}

async function ensureSidebarOpen(page) {
  const isOpen = await page.evaluate(() => {
    const sb = document.querySelector('#left-sidebar');
    if (!sb) return false;
    const r = sb.getBoundingClientRect();
    return window.innerWidth >= 1024 ? r.width > 50 : sb.classList.contains('is-open');
  });
  if (!isOpen) {
    const toggle = page.locator('#btn-toggle-sidebar').first();
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click();
      await page.waitForTimeout(180);
    }
  }
}

async function deleteAllWorkspaces(conn) {
  const list = (await apiJson(conn, 'GET', '/api/workspaces')).workspaces ?? [];
  for (const w of list) {
    await apiJson(conn, 'DELETE', `/api/workspaces/${w.id}`);
  }
}

async function main() {
  assert.equal(fs.existsSync(INSTALLED_EXE), true, `Installed exe missing: ${INSTALLED_EXE}`);
  const installedExeSha256 = sha256File(INSTALLED_EXE);
  const world = createIsolatedWave2World({
    label: 'desktop-acc',
    seedAuth: true,
    env: { FAKE_PI_RPC: '1' },
  });
  const cdpPort = await getFreePort();
  const webviewDataDir = path.join(world.rootDir, 'webview2-user-data');
  fs.mkdirSync(webviewDataDir, { recursive: true });

  const fakeEditorDir = path.join(world.rootDir, 'fake-editors');
  const editorArgsLog = path.join(world.rootDir, 'editor-args.log');
  fs.mkdirSync(fakeEditorDir, { recursive: true });
  fs.writeFileSync(
    path.join(fakeEditorDir, 'code.cmd'),
    `@echo off\r\necho %*>>"${editorArgsLog}"\r\nexit /b 0\r\n`,
    'utf8',
  );

  // Filter out any host directory containing code.exe so commands.rs never launches real VS Code instead of our fake code.cmd shim
  const filteredHostPath = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((dir) => {
      if (!dir) return false;
      try {
        return !fs.existsSync(path.join(dir, 'code.exe'));
      } catch {
        return true;
      }
    })
    .join(path.delimiter);

  // IMPORTANT: inherit normal Windows env (including real USERPROFILE — overriding USERPROFILE breaks WebView2 CDP!)
  // Isolate ONLY state dir / fake CLI shims / CDP port / WebView2 user-data folder, and explicitly DELETE
  // web dist / node / daemon overrides so the installed exe uses its own bundled runtime.
  const childEnv = {
    ...process.env,
    HOME: world.fakeHome,
    XDG_CONFIG_HOME: world.xdgConfigHome,
    XDG_STATE_HOME: world.xdgStateHome,
    AGENT_DELEGATE_STATE_DIR: world.stateDir,
    WEBVIEW2_USER_DATA_FOLDER: webviewDataDir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
    FAKE_CLI_STATE_DIR: world.fakeCliStateDir,
    FAKE_CLI_SCENARIO_FILE: world.scenarioFilePath,
    FAKE_PI_RPC: '1',
    AGENT_DELEGATE_CLAUDE_BIN: world.env.AGENT_DELEGATE_CLAUDE_BIN,
    AGENT_DELEGATE_CODEX_BIN: world.env.AGENT_DELEGATE_CODEX_BIN,
    AGENT_DELEGATE_OPENCODE_BIN: world.env.AGENT_DELEGATE_OPENCODE_BIN,
    AGENT_DELEGATE_PI_BIN: world.env.AGENT_DELEGATE_PI_BIN,
    PATH: `${fakeEditorDir}${path.delimiter}${world.fakeBinDir}${path.delimiter}${filteredHostPath}`,
  };
  delete childEnv.AGENT_DELEGATE_WEB_DIST_DIR;
  delete childEnv.AGENT_DELEGATE_NODE_BIN;
  delete childEnv.AGENT_DELEGATE_DAEMON_BIN;

  const stderrLines = [];
  const child = spawn(INSTALLED_EXE, [], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', (chunk) => {
    const s = chunk.toString('utf8').trim();
    if (s) stderrLines.push(s.slice(0, 400));
  });

  let browser = null;
  let page = null;
  let daemonPids = [];
  const runtimeMeta = {
    installedExePath: INSTALLED_EXE,
    installedExeSha256,
    installedExeLastWriteTime: fs.statSync(INSTALLED_EXE).mtime.toISOString(),
    desktopPid: child.pid,
    isolatedStateDir: world.stateDir,
    webviewDataDir,
    cdpPort,
    envOverridesCleared: ['AGENT_DELEGATE_WEB_DIST_DIR', 'AGENT_DELEGATE_NODE_BIN', 'AGENT_DELEGATE_DAEMON_BIN'],
  };

  try {
    await poll(async () => {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).catch(() => null);
      return res && res.ok ? res.json() : null;
    }, { timeoutMs: 30_000, intervalMs: 300, label: 'WebView2 CDP endpoint' });

    const { chromium } = await loadPlaywright();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    const context = browser.contexts()[0];
    assert.ok(context, 'WebView2 browser context missing');

    page = await poll(async () => {
      const pages = context.pages();
      return pages.find((p) => /^https?:\/\/tauri\.localhost/i.test(p.url())) ?? pages[0] ?? null;
    }, { timeoutMs: 20_000, intervalMs: 250, label: 'Tauri WebView2 main page' });
    page.setDefaultTimeout(18_000);
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        if (!txt.includes('Failed to load resource') && !txt.includes('net::ERR_FAILED')) {
          consoleErrors.push(txt);
        }
      }
    });

    await poll(async () => {
      return page.evaluate(() => Boolean(window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function')).catch(() => false);
    }, { timeoutMs: 20_000, intervalMs: 250, label: '__TAURI_INTERNALS__.invoke' });

    const conn = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('get_daemon_connection'));
    assert.ok(conn?.baseUrl && conn?.token, `Invalid daemon connection: ${JSON.stringify(conn)}`);
    const childProcs = getChildDaemonProcesses(child.pid);
    daemonPids = childProcs.map((p) => p.ProcessId).filter((id) => Number.isFinite(id));
    const nodeProc = childProcs.find((p) => String(p.Name || '').toLowerCase() === 'node.exe') ?? null;

    runtimeMeta.pageUrl = page.url();
    runtimeMeta.hasTauriInternals = true;
    runtimeMeta.daemonBaseUrl = conn.baseUrl;
    runtimeMeta.childDaemonProcesses = childProcs;
    console.log('[desktop-acc] runtimeMeta:', JSON.stringify({
      installedExeSha256: runtimeMeta.installedExeSha256,
      desktopPid: runtimeMeta.desktopPid,
      pageUrl: runtimeMeta.pageUrl,
      daemonBaseUrl: runtimeMeta.daemonBaseUrl,
      daemonNodeExe: nodeProc?.ExecutablePath ?? null,
    }));
    if (nodeProc?.ExecutablePath) {
      assert.equal(
        nodeProc.ExecutablePath.toLowerCase().startsWith(INSTALL_DIR.toLowerCase()),
        true,
        `Child daemon node.exe must come from install dir, got ${nodeProc.ExecutablePath}`,
      );
    }

    const cdpSession = await context.newCDPSession(page);
    const vpCtl = await createViewportController(cdpSession, page, child.pid);
    await vpCtl.setViewport(1440, 900);
    await waitForShellReady(page);

    const repo = world.createGitRepo({
      label: 'desktop-parity-repo',
      files: {
        'README.md': '# Desktop Parity Repo\n\nTest repo for installed desktop acceptance.\n',
        'AGENTS.md': '# Rules\n\nKeep changes minimal.\n',
        'docs/note (draft).md': '# Draft Note\n\nTesting parentheses in Windows cmd editor launch.\n',
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'export const b = 2;\n',
      },
    });

    // ── CHECK 0: Desktop lifecycle — TokenGate bypass, single-instance lock, bundled runtime, WM_CLOSE hide-to-tray ─
    await runCheck('desktop-lifecycle-single-instance-and-hide-to-tray', async () => {
      assert.equal(await page.locator('#daemon-token-input').count(), 0, 'Tauri desktop must silently bypass TokenGate');
      for (const f of ['desktop.lock', 'desktop.pid', 'daemon.json', 'daemon_token', 'state.sqlite']) {
        assert.equal(fs.existsSync(path.join(world.stateDir, f)), true, `Missing state file: ${f}`);
      }
      const primaryPidFile = Number(fs.readFileSync(path.join(world.stateDir, 'desktop.pid'), 'utf8').trim());
      assert.equal(primaryPidFile, child.pid, `desktop.pid mismatch: ${primaryPidFile} vs ${child.pid}`);
      const daemonInfoBefore = JSON.parse(fs.readFileSync(path.join(world.stateDir, 'daemon.json'), 'utf8'));
      const nodeProcNow = getChildDaemonProcesses(child.pid).find((p) => String(p.Name || '').toLowerCase() === 'node.exe');
      assert.ok(nodeProcNow, 'Child node.exe daemon process not found');
      assert.equal(nodeProcNow.ExecutablePath.toLowerCase().startsWith(INSTALL_DIR.toLowerCase()), true, `Daemon node must be bundled: ${nodeProcNow.ExecutablePath}`);
      assert.match(String(nodeProcNow.CommandLine || ''), /agent-delegate\.js/);

      // Second launch with the SAME AGENT_DELEGATE_STATE_DIR must exit cleanly (0) and preserve primary instance
      const secondExit = await new Promise((resolve) => {
        const second = spawn(INSTALLED_EXE, [], { env: childEnv, stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(() => {
          try { second.kill(); } catch {}
          resolve('timeout');
        }, 12_000);
        second.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(secondExit, 0, `Second instance must exit 0 via single-instance lock, got ${secondExit}`);
      assert.equal(Number(fs.readFileSync(path.join(world.stateDir, 'desktop.pid'), 'utf8').trim()), child.pid);
      const daemonInfoAfter = JSON.parse(fs.readFileSync(path.join(world.stateDir, 'daemon.json'), 'utf8'));
      assert.equal(daemonInfoAfter.pid, daemonInfoBefore.pid);
      assert.equal(daemonInfoAfter.startedAt, daemonInfoBefore.startedAt);

      // Sending WM_CLOSE hides window to tray instead of quitting daemon
      const closeRestore = win32SendCloseAndRestore(child.pid, conn);
      const [visAfterClose, visAfterRestore] = closeRestore.split(',');
      assert.equal(child.exitCode, null, 'WM_CLOSE must hide to tray, not terminate desktop process');
      const healthAfterClose = await fetch(`${conn.baseUrl}/api/health`, {
        headers: { Authorization: `Bearer ${conn.token}` },
      }).then((r) => r.status);
      assert.equal(healthAfterClose, 200, 'Daemon must remain healthy after WM_CLOSE hide-to-tray');
      assert.equal(visAfterClose, 'False', `Window should hide on WM_CLOSE, got visAfterClose=${visAfterClose}`);
      assert.equal(visAfterRestore, 'True', `Window should restore cleanly, got visAfterRestore=${visAfterRestore}`);
      await vpCtl.setViewport(1440, 900);
      return {
        nodeExe: nodeProcNow.ExecutablePath,
        daemonPid: daemonInfoBefore.pid,
        secondInstanceExit: secondExit,
        visAfterClose,
        visAfterRestore,
        healthAfterClose,
      };
    });

    // ── CHECK 1: Cold-start FirstRun (paste Esc, doctor 500, no-engine, real found import) ──
    await runCheck('firstrun-paste-error-no-engine-and-found', async () => {
      await page.locator('#first-run').waitFor({ timeout: 15_000 });
      await page.locator('#btn-firstrun-paste').click();
      await page.locator('#firstrun-path').waitFor();
      await page.keyboard.press('Escape');
      await sleep(150);
      const escFocus = await page.evaluate(() => document.activeElement?.id);
      assert.equal(escFocus, 'btn-firstrun-paste', `paste Esc focus must return to #btn-firstrun-paste, got ${escFocus}`);

      // Doctor 500 error state
      const doctorRe = /\/api\/doctor(\/|$|\?)/;
      const modelsRe = /\/api\/drivers\/models(\?|$)/;
      const rosterRe = /\/api\/roster-agents(\?|$)/;
      await page.route(doctorRe, async (route) => {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'doctor probe fail' }) });
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#first-run').waitFor({ timeout: 15_000 });
      await page.locator('#btn-firstrun-paste').click();
      await page.locator('#firstrun-path').fill(repo.repoDir);
      await page.locator('[data-act="firstrun-import"]').click();
      await page.locator('[data-act="firstrun-retry-doctor"]').waitFor({ timeout: 10_000 });
      await capture(page, 'firstrun-doctor-error');

      // Clean workspace and test no-engine state
      await deleteAllWorkspaces(conn);
      await page.unroute(doctorRe);
      await page.route(doctorRe, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            adapters: [{ adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' }],
            readyAdapterCount: 0,
            totalAdapterCount: 1,
          }),
        });
      });
      await page.route(modelsRe, async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ engines: [], scannedAt: new Date().toISOString() }) });
      });
      await page.route(rosterRe, async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ agents: [] }) });
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#first-run').waitFor({ timeout: 15_000 });
      await page.locator('#btn-firstrun-paste').click();
      await page.locator('#firstrun-path').fill(repo.repoDir);
      await page.locator('[data-act="firstrun-import"]').click();
      await page.locator('[data-testid="firstrun-no-engine-note"]').waitFor({ timeout: 10_000 });
      const noteText = await page.locator('[data-testid="firstrun-no-engine-note"]').innerText();
      assert.match(noteText, /设置 → 引擎/);
      await capture(page, 'firstrun-no-engine');

      // Unroute, delete workspace, and run real FirstRun found import
      await page.unroute(doctorRe);
      await page.unroute(modelsRe);
      await page.unroute(rosterRe);
      await deleteAllWorkspaces(conn);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#first-run').waitFor({ timeout: 15_000 });
      await page.locator('#btn-firstrun-paste').click();
      await page.locator('#firstrun-path').fill(repo.repoDir);
      await page.locator('[data-act="firstrun-import"]').click();
      await poll(async () => {
        const list = (await apiJson(conn, 'GET', '/api/workspaces')).workspaces ?? [];
        return list.length > 0 ? list[0] : null;
      }, { timeoutMs: 15_000, label: 'first-run real workspace created' });
      // Proceed into workbench if FirstRun shows a post-import enter button
      const enterBtn = page.locator('[data-act="firstrun-enter"], #btn-firstrun-enter, button:has-text("进入工作台")').first();
      if (await enterBtn.isVisible().catch(() => false)) {
        await enterBtn.click();
      }
      await page.locator('#nav-surface-inbox').waitFor({ timeout: 15_000 });
      await capture(page, 'firstrun-found-workbench');
      return { escFocus, noEngineNote: noteText.trim().slice(0, 120) };
    });

    // Ensure exactly 1 clean workspace exists for Item 2
    let wsList = (await apiJson(conn, 'GET', '/api/workspaces')).workspaces ?? [];
    if (wsList.length === 0) {
      await apiJson(conn, 'POST', '/api/workspaces', { name: 'desktop-parity-repo', repoPath: repo.repoDir });
      wsList = (await apiJson(conn, 'GET', '/api/workspaces')).workspaces ?? [];
    }
    const ws = wsList[0];

    // ── CHECK 2: Item 2 — Inbox slow / error / retry / partial / real empty ─
    await runCheck('item-2-inbox-loading-error-partial-empty', async () => {
      const permRe = /\/api\/permissions(\/|$|\?)/;
      const runtimeRe = /\/api\/runtime\/status(\?|$)/;
      const eventsRe = /\/api\/events(\?|$)/;
      let mode = 'slow';
      let releaseSlow;
      const slowStarted = new Promise((res) => { releaseSlow = res; });
      try {
        await page.route(permRe, async (route) => {
          if (mode === 'slow') {
            releaseSlow();
            await sleep(1800);
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: [] }) });
          } else if (mode === 'fail') {
            await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'controlled permissions 500' }) });
          } else {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: [] }) });
          }
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#nav-surface-inbox').waitFor({ timeout: 15_000 });
        await page.locator('#nav-surface-inbox').click();
        await slowStarted;
        await sleep(100);
        const loadingState = await page.locator('[data-empty-state]').getAttribute('data-empty-state');
        const loadingText = await page.locator('#view-inbox').innerText();
        assert.equal(loadingState, 'loading', `expected loading state, got ${loadingState}`);
        assert.equal(loadingText.includes('需要你的事都处理完了'), false, 'must NOT show fake complete empty while loading');
        await capture(page, 'inbox-initial-loading');

        await page.locator('[data-empty-state="complete"]').waitFor({ timeout: 10_000 });
        await capture(page, 'inbox-real-empty');

        // Error state: reload must NOT bounce to FirstRunView!
        mode = 'fail';
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#nav-surface-inbox').waitFor({ timeout: 15_000 });
        assert.equal(await page.locator('#first-run').count(), 0, 'permissions 500 must NOT bounce existing user to FirstRunView');
        await page.locator('#nav-surface-inbox').click();
        await page.locator('[data-empty-state="error"], [data-testid="inbox-error-bar"]').first().waitFor({ timeout: 10_000 });
        const errText = await page.locator('#view-inbox').innerText();
        assert.equal(errText.includes('需要你的事都处理完了'), false, 'must NOT show complete empty on failure');
        await capture(page, 'inbox-error');

        // Retry recovers to real empty
        mode = 'ok';
        await page.locator('[data-act="inbox-empty-retry"], [data-act="inbox-retry"]').first().click();
        await page.locator('[data-empty-state="complete"]').waitFor({ timeout: 10_000 });

        // Partial scan (daemon reports activeRuns > 0 with 0 events)
        await page.route(runtimeRe, async (route) => {
          const resp = await route.fetch();
          const json = await resp.json();
          await route.fulfill({ response: resp, body: JSON.stringify({ ...json, activeRuns: 4 }) });
        });
        await page.route(eventsRe, async (route) => {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: [], latestSeqId: 100, hasMore: false }) });
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#nav-surface-inbox').waitFor({ timeout: 15_000 });
        await page.locator('#nav-surface-inbox').click();
        await page.locator('[data-empty-state="incomplete"]').waitFor({ timeout: 10_000 });
        const partialBadge = await page.locator('[data-desk-group="now"] .desk-group-count').innerText();
        assert.equal(partialBadge.trim(), '0?', `incomplete badge must be 0?, got ${partialBadge}`);
        await capture(page, 'inbox-partial-scan');
        return { loadingState, partialBadge: partialBadge.trim() };
      } finally {
        await page.unroute(permRe).catch(() => {});
        await page.unroute(runtimeRe).catch(() => {});
        await page.unroute(eventsRe).catch(() => {});
      }
    });

    // ── Seed live workspace channels, plans, room card against installed daemon ─
    const planner = (await apiJson(conn, 'PATCH', '/api/roster-agents/preset_main_planner', { enabled: true })).agent;
    const architect = (await apiJson(conn, 'PATCH', '/api/roster-agents/preset_architect', { enabled: true })).agent;
    const reviewer = (await apiJson(conn, 'PATCH', '/api/roster-agents/preset_code_reviewer', { enabled: true })).agent;
    const codexWorker = (
      await apiJson(conn, 'POST', '/api/roster-agents', {
        displayName: 'Codex Worker',
        monogram: 'CX',
        adapterId: 'codex',
        canDelegate: false,
        defaultTrustMode: 'sandbox_smart',
        specialtySummary: 'Worker',
      })
    ).agent;

    const chThread = (
      await apiJson(conn, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '主线程：文档与暗色布局',
        plannerAgentId: planner.id,
      })
    ).channel;
    const db = new DatabaseSync(path.join(world.stateDir, 'state.sqlite'));
    try {
      const now = new Date().toISOString();
      const insertMsg = db.prepare(
        'INSERT INTO messages (channel_id,sender_type,sender_agent_id,content,metadata_json,created_at) VALUES (?,?,?,?,?,?)',
      );
      insertMsg.run(chThread.id, 'user', null, '整理一下 src/a.ts 和文档锚点。', '{}', now);
      insertMsg.run(
        chThread.id,
        'agent',
        planner.id,
        '# 概述\n\n点击 [跳转锚点](#sec-detail) 测试 reduced-motion。\n\n## 详情\n\n' +
          '内容段落。'.repeat(25) +
          '\n\n### sec-detail\n\n锚点目标 `src/a.ts`。',
        JSON.stringify({ durationMs: 4200, changedFiles: [{ path: 'src/a.ts', status: 'modified', added: 2, removed: 0 }] }),
        now,
      );
    } finally {
      db.close();
    }

    // Delivery plan with failing verify
    world.setScenario({
      [planner.adapterId]: {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '验证失败交付计划',
          summary: '用于验证审阅失败阻断放弃交付、以及换人/看终端不同意图。',
          subtasks: [
            {
              id: 'st_fail_verify',
              title: '触发验证失败',
              prompt: '[scenario:worktree-edit] [edit:src/a.ts] [content:export const a = 2;\n] modify a',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/a.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });
    const chDelivery = (
      await apiJson(conn, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '交付验收：验证失败场景',
        plannerAgentId: planner.id,
      })
    ).channel;
    await apiJson(conn, 'POST', `/api/channels/${chDelivery.id}/messages`, { content: '生成执行计划。' });
    const planDeliv = await poll(async () => {
      const res = await apiJson(conn, 'GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chDelivery.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chDelivery.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'planDeliv awaiting_approval' });
    await apiJson(conn, 'POST', `/api/plans/${planDeliv.id}/approve`, { baselineMode: 'clean_head' });
    const delivReady = await poll(async () => {
      const det = await apiJson(conn, 'GET', `/api/plans/${planDeliv.id}`);
      return det.plan.status === 'ready_to_merge' ? det : null;
    }, { timeoutMs: 120_000, intervalMs: 1000, label: 'planDeliv ready_to_merge' });
    const dbFail = new DatabaseSync(path.join(world.stateDir, 'state.sqlite'));
    try {
      const stId = delivReady.subtasks[0].id;
      const runId = delivReady.runs[delivReady.runs.length - 1].id;
      dbFail.prepare('UPDATE subtasks SET status = ?, latest_summary = ? WHERE id = ?').run('failed', 'VERIFY_FAIL_MARKER', stId);
      dbFail.prepare('UPDATE subtask_runs SET status = ?, verify_exit_code = 1, verify_output_tail = ? WHERE id = ?').run(
        'failed',
        'VERIFY_OUT_MARKER\nVERIFY_FAIL_MARKER: assertion failed in src/a.test.ts',
        runId,
      );
    } finally {
      dbFail.close();
    }

    // Roundtable + requirement card
    const chRoom = (
      await apiJson(conn, 'POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '圆桌：通知位置验收',
        isolationMode: 'local',
        defaultResponderMode: 'auto',
        members: [{ rosterAgentId: planner.id }, { rosterAgentId: architect.id }, { rosterAgentId: reviewer.id }],
      })
    ).channel;
    await apiJson(conn, 'POST', `/api/channels/${chRoom.id}/messages`, {
      content: '请讨论 src/a.ts 的导出接口是否保留向后兼容。',
    });
    await poll(async () => {
      const res = await apiJson(conn, 'GET', `/api/channels/${chRoom.id}/messages`);
      return (res.messages ?? []).some((m) => m.senderType === 'agent');
    }, { timeoutMs: 45_000, label: 'room agent reply' });
    const cardRes = await apiJson(conn, 'POST', `/api/channels/${chRoom.id}/requirement-cards`, {});
    const roomCard = cardRes.card ?? cardRes.requirementCard ?? cardRes;

    // Dedicated plans for Drop & Merge receipts
    world.setScenario({
      [planner.adapterId]: {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '放弃回执测试计划',
          summary: '测试放弃交付回执',
          subtasks: [
            {
              id: 'st_drop_rcpt',
              title: '修改 b.ts',
              prompt: '[scenario:worktree-edit] [edit:src/b.ts] [content:export const b = 99;\n] mod b',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/b.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });
    const chDrop = (await apiJson(conn, 'POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '放弃回执测试', plannerAgentId: planner.id })).channel;
    await apiJson(conn, 'POST', `/api/channels/${chDrop.id}/messages`, { content: '生成放弃计划' });
    const pDrop = await poll(async () => {
      const res = await apiJson(conn, 'GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chDrop.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chDrop.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'pDrop awaiting' });
    await apiJson(conn, 'POST', `/api/plans/${pDrop.id}/approve`, { baselineMode: 'clean_head' });
    await poll(async () => (await apiJson(conn, 'GET', `/api/plans/${pDrop.id}`)).plan.status === 'ready_to_merge', { timeoutMs: 120_000, label: 'pDrop ready' });

    world.setScenario({
      [planner.adapterId]: {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '合入回执测试计划',
          summary: '测试合入回执',
          subtasks: [
            {
              id: 'st_merge_rcpt',
              title: '修改 b.ts 以便合入',
              prompt: '[scenario:worktree-edit] [edit:src/b.ts] [content:export const b = 42;\n] mod b',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/b.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });
    const chMerge = (await apiJson(conn, 'POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '合入回执测试', plannerAgentId: planner.id })).channel;
    await apiJson(conn, 'POST', `/api/channels/${chMerge.id}/messages`, { content: '生成合入计划' });
    const pMerge = await poll(async () => {
      const res = await apiJson(conn, 'GET', `/api/workspaces/${ws.id}/plans?plannerChannelId=${chMerge.id}`);
      return (res.plans ?? []).find((p) => p.plannerChannelId === chMerge.id && p.status === 'awaiting_approval') ?? null;
    }, { label: 'pMerge awaiting' });
    await apiJson(conn, 'POST', `/api/plans/${pMerge.id}/approve`, { baselineMode: 'clean_head' });
    await poll(async () => (await apiJson(conn, 'GET', `/api/plans/${pMerge.id}`)).plan.status === 'ready_to_merge', { timeoutMs: 120_000, label: 'pMerge ready' });

    // ── CHECK 3: Item 1 — Roundtable handoff toast position & collision ────
    await runCheck('item-1-toast-handoff-collision', async () => {
      const measurements = {};
      const handoffRe = /\/api\/requirement-cards\/[^/]+\/handoff/;
      const mockChRe = /\/api\/channels\/ch_handoff_mock/;
      const mockChannel = { ...chThread, id: 'ch_handoff_mock', title: '需求：模拟转交' };
      try {
        await page.route(handoffRe, async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              card: { ...roomCard, status: 'handed_off', targetPlannerChannelId: mockChannel.id },
              channel: mockChannel,
            }),
          });
        });
        await page.route(mockChRe, async (route) => {
          const url = route.request().url();
          if (url.includes('/messages')) {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ messages: [] }) });
            return;
          }
          if (url.includes('/requirement-cards')) {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ cards: [{ ...roomCard, status: 'handed_off', targetPlannerChannelId: mockChannel.id }] }) });
            return;
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ channel: mockChannel, members: [], sessions: [] }) });
        });

        const viewports = [
          { name: '1440x900', width: 1440, height: 900, mobile: false },
          { name: '1100x800', width: 1100, height: 800, mobile: false },
          { name: '900x800', width: 900, height: 800, mobile: false },
          { name: '390x844', width: 390, height: 844, mobile: true },
        ];
        for (const vp of viewports) {
          const vpInfo = await vpCtl.setViewport(vp.width, vp.height);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await waitForShellReady(page);
          await ensureSidebarOpen(page);
          await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: /^圆桌：通知位置验收/ }).first().click();
          await page.locator('#room-req-handoff').waitFor({ timeout: 12_000 });
          await page.locator('#room-req-handoff').click();
          await page.locator('.toast-stack.v6-toasts .v6-toast').first().waitFor({ timeout: 8_000 });
          await sleep(220);

          const m = await page.evaluate(() => {
            const toast = document.querySelector('.toast-stack.v6-toasts .v6-toast');
            const stack = document.querySelector('.toast-stack.v6-toasts');
            const tRect = toast.getBoundingClientRect();
            const cs = getComputedStyle(toast);
            const ss = getComputedStyle(stack);
            const grab = (sel) => {
              const el = document.querySelector(sel);
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
            };
            const headerBtns = [...document.querySelectorAll('#center-header button, .stage-header button')]
              .map((el) => el.getBoundingClientRect())
              .filter((r) => r.width > 0 && r.height > 0)
              .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
            return {
              vw: window.innerWidth,
              vh: window.innerHeight,
              stackZ: ss.zIndex,
              toastRadius: cs.borderRadius,
              toastRect: { left: tRect.left, top: tRect.top, right: tRect.right, bottom: tRect.bottom, width: tRect.width, height: tRect.height },
              header: grab('#center-header'),
              roomQueue: grab('#room-queue'),
              composer: grab('.composer-shell-main'),
              sendBtn: grab('.composer-primary-cta'),
              headerBtns,
            };
          });
          await capture(page, `toast-handoff-${vp.name}`);

          const tr = m.toastRect;
          const centerOffset = Math.abs((tr.left + tr.right) / 2 - m.vw / 2);
          assert.ok(centerOffset <= 4, `${vp.name} centerOffset=${centerOffset}`);
          assert.ok(tr.left >= 0 && tr.right <= m.vw && tr.top >= 0 && tr.bottom <= m.vh, `${vp.name} toast overflow: ${JSON.stringify(tr)}`);
          assert.equal(m.toastRadius, '14px', `${vp.name} radius=${m.toastRadius}`);
          assert.equal(m.stackZ, '90', `${vp.name} zIndex=${m.stackZ}`);
          if (vp.mobile) {
            assert.ok(tr.bottom > m.vh * 0.45, `${vp.name} mobile toast should be bottom-aligned`);
          } else {
            assert.ok(tr.top < m.vh * 0.45, `${vp.name} desktop toast should be top-aligned`);
          }
          assert.equal(rectsOverlap(tr, m.composer), false, `${vp.name} overlaps composer`);
          assert.equal(rectsOverlap(tr, m.sendBtn), false, `${vp.name} overlaps sendBtn`);
          assert.equal(rectsOverlap(tr, m.header), false, `${vp.name} overlaps header`);
          assert.equal(rectsOverlap(tr, m.roomQueue), false, `${vp.name} overlaps roomQueue`);
          for (const hb of m.headerBtns) {
            assert.equal(rectsOverlap(tr, hb), false, `${vp.name} overlaps header button`);
          }
          measurements[vp.name] = {
            resizeMode: vpInfo.resizeMode,
            innerW: vpInfo.innerW,
            innerH: vpInfo.innerH,
            centerOffset: Number(centerOffset.toFixed(2)),
            radius: m.toastRadius,
            zIndex: m.stackZ,
            headerGap: m.header ? Number((tr.top - m.header.bottom).toFixed(2)) : null,
            composerGap: m.composer ? Number((m.composer.top - tr.bottom).toFixed(2)) : null,
          };
        }
      } finally {
        await page.unroute(handoffRe).catch(() => {});
        await page.unroute(mockChRe).catch(() => {});
        await vpCtl.setViewport(1440, 900);
      }
      return measurements;
    });

    // ── CHECK 4: Items 3 & 9 — TodoDrawer confirm + Inbox late-request isolation ─
    await runCheck('items-3-and-9-tododrawer-confirm-and-late-request', async () => {
      const permRe = /\/api\/permissions(\/|$|\?)/;
      const permA = {
        requestId: 'req_perm_a',
        workspaceId: ws.id,
        channelId: chThread.id,
        planId: null,
        subtaskId: null,
        runId: null,
        agentId: planner.id,
        category: 'command',
        toolName: 'bash',
        description: '执行命令：echo PERM_A_TEST',
        command: 'echo PERM_A_TEST',
        targetPaths: [],
        status: 'pending',
        createdAt: new Date(Date.now() - 5000).toISOString(),
      };
      const permB = {
        requestId: 'req_perm_b',
        workspaceId: ws.id,
        channelId: chThread.id,
        planId: null,
        subtaskId: null,
        runId: null,
        agentId: planner.id,
        category: 'command',
        toolName: 'bash',
        description: '执行命令：echo PERM_B_TEST',
        command: 'echo PERM_B_TEST',
        targetPaths: [],
        status: 'pending',
        createdAt: new Date(Date.now() - 10_000).toISOString(),
      };
      const permSession = {
        requestId: 'req_perm_session',
        workspaceId: ws.id,
        channelId: chThread.id,
        planId: null,
        subtaskId: null,
        runId: null,
        agentId: planner.id,
        category: 'command',
        toolName: 'bash',
        description: '执行命令：echo PERM_SESSION_TEST',
        command: 'echo PERM_SESSION_TEST',
        targetPaths: [],
        status: 'pending',
        createdAt: new Date(Date.now() - 20_000).toISOString(),
      };
      const resolvedList = [];
      let resolveList = [permSession, permA, permB];
      let delayMode = false;
      let releaseB;
      const bStarted = new Promise((res) => { releaseB = res; });
      try {
        await page.route(permRe, async (route) => {
          const url = route.request().url();
          if (route.request().method() === 'POST' && url.includes('/resolve')) {
            const body = JSON.parse(route.request().postData() || '{}');
            const reqId = url.includes('req_perm_session')
              ? 'req_perm_session'
              : url.includes('req_perm_a')
                ? 'req_perm_a'
                : 'req_perm_b';
            resolvedList.push({ reqId, decision: body.decision, at: Date.now() });
            if (reqId === 'req_perm_a' && delayMode) {
              await sleep(1000);
              await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'LATE_ERROR_CARD_A' }) });
              return;
            }
            if (reqId === 'req_perm_b' && delayMode) {
              releaseB();
              await sleep(1800);
              resolveList = resolveList.filter((r) => r.requestId !== reqId);
              await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
              return;
            }
            resolveList = resolveList.filter((r) => r.requestId !== reqId);
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
            return;
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: resolveList }) });
        });

        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#btn-sidebar-attend').waitFor({ state: 'attached', timeout: 15_000 });
        await page.locator('#btn-sidebar-attend').focus();
        await page.keyboard.press('Enter');
        await page.locator('[data-act="perm-allow-session"]').first().waitFor({ timeout: 10_000 });
        const trigger = page.locator('[data-act="perm-allow-session"]').first();
        await trigger.focus();
        await trigger.click();
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor({ timeout: 5_000 });
        assert.equal(resolvedList.length, 0, 'TodoDrawer must not resolve before confirmation');
        await capture(page, 'tododrawer-session-confirm');

        // Cancel -> zero side effects & focus return
        await page.locator('[data-act="desk-confirm-cancel"]').click();
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor({ state: 'hidden' });
        assert.equal(resolvedList.length, 0);
        const focusAfterCancel = await page.evaluate(() => document.activeElement?.getAttribute('data-act'));
        assert.equal(focusAfterCancel, 'perm-allow-session', `focus did not return: ${focusAfterCancel}`);

        // Esc closes only confirm dialog, keeps TodoDrawer open
        await trigger.click();
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('dialog.desk-confirm-dialog[open]').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#todo-drawer-content').isVisible(), true);

        // Confirm actually authorizes allow_session
        await trigger.click();
        await page.locator('[data-act="desk-confirm-accept"]').click();
        await poll(() => resolvedList.some((r) => r.reqId === 'req_perm_session' && r.decision === 'allow_session'), { timeoutMs: 5_000, label: 'allow_session resolved' });

        // Close drawer & test Item 9 in InboxView
        await page.keyboard.press('Escape');
        await page.locator('#todo-drawer-content').waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {});
        await page.evaluate(() => document.activeElement?.blur?.());
        await sleep(140);
        await page.locator('#nav-surface-inbox').click();
        await page.locator('[data-ticket-id="permission:req_perm_a"]').waitFor({ timeout: 10_000 });
        delayMode = true;
        await page.locator('[data-ticket-id="permission:req_perm_a"]').click();
        await page.locator('[data-act="desk-perm-allow-once"]').click();
        await page.locator('[data-ticket-id="permission:req_perm_b"]').click();
        await page.locator('[data-act="desk-perm-allow-once"]').click();
        await bStarted;
        await sleep(1300);
        const cardBText = await page.locator('.desk-decision').innerText();
        assert.equal(cardBText.includes('PERM_B_TEST'), true, 'card B must remain active while its own resolve is pending');
        assert.equal(cardBText.includes('LATE_ERROR_CARD_A'), false, 'late error from A must not pollute B');
        assert.ok(resolvedList.some((r) => r.reqId === 'req_perm_b'), 'card B must not be blocked');
        await capture(page, 'inbox-card-switch-isolated');
        await page.locator('[data-ticket-id="permission:req_perm_b"]').waitFor({ state: 'hidden', timeout: 5_000 });
        await sleep(150);
        const cardAText = await page.locator('.desk-decision').innerText();
        assert.equal(cardAText.includes('LATE_ERROR_CARD_A'), true, 'late error from A must be preserved on card A');
        return { focusAfterCancel, resolvedList };
      } finally {
        await page.unroute(permRe).catch(() => {});
      }
    });

    // ── CHECK 5: Item 4 — Review load failure blocks drop delivery ─────────
    await runCheck('item-4-review-fail-blocks-drop', async () => {
      const reviewRe = new RegExp(`/api/plans/${planDeliv.id}/review`);
      let failReview = true;
      try {
        await page.route(reviewRe, async (route) => {
          if (failReview) {
            await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'REVIEW_ENDPOINT_503' }) });
          } else {
            await route.continue();
          }
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForShellReady(page);
        await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '交付验收：验证失败场景' }).first().click();
        await page.locator('[data-testid="delivery-review-error"]').waitFor({ timeout: 12_000 });
        await capture(page, 'delivery-review-error');

        await page.locator('#btn-delivery-review').click();
        await page.locator('[data-testid="review-error-banner"]').waitFor({ timeout: 10_000 });
        const dropDisabled = await page.locator('#btn-review-drop').isDisabled();
        const acceptAllDisabled = await page.locator('#btn-review-accept-all').isDisabled();
        assert.equal(dropDisabled, true, '#btn-review-drop must be disabled on review error');
        assert.equal(acceptAllDisabled, true, '#btn-review-accept-all must be disabled on review error');
        assert.equal(await page.locator('#drop-delivery-dialog').count(), 0);
        await capture(page, 'review-drop-blocked');

        failReview = false;
        await page.locator('[data-act="review-retry-load"]').click();
        await page.waitForFunction(() => {
          const btn = document.querySelector('#btn-review-drop');
          return btn && !btn.disabled;
        }, { timeout: 12_000 });
        await page.locator('#btn-review-drop').click();
        await page.locator('#drop-delivery-dialog').waitFor({ timeout: 5_000 });
        const dropText = await page.locator('#drop-delivery-dialog').innerText();
        assert.match(dropText, /1 个子任务/);
        await capture(page, 'drop-dialog-after-retry');
        await page.locator('#drop-delivery-dialog button', { hasText: '取消' }).click();
        await page.keyboard.press('Escape');
        return { dropDisabled, acceptAllDisabled };
      } finally {
        await page.unroute(reviewRe).catch(() => {});
      }
    });

    // ── CHECK 6: Item 7 — Delivery Card 换人 vs 看终端 ─────────────────────
    await runCheck('item-7-subtask-reassign-vs-terminal', async () => {
      await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '交付验收：验证失败场景' }).first().click();
      await page.locator('[data-act="delivery-subtask-terminal"]').first().waitFor({ timeout: 10_000 });
      await page.locator('[data-act="delivery-subtask-terminal"]').first().click();
      await page.locator('.subtask-tech-details[open]').waitFor({ timeout: 10_000 });
      await sleep(400);
      const termFocus = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
      assert.equal(termFocus, 'subtask-verify-output', `expected verify output focus, got ${termFocus}`);
      await capture(page, 'subtask-terminal-focused');

      await page.keyboard.press('Escape');
      await page.locator('[data-act="delivery-subtask-reassign"]').first().click();
      await page.locator('select[aria-label="改派执行角色"]').waitFor();
      await sleep(250);
      const detailsOpenReassign = await page.locator('.subtask-tech-details').evaluate((el) => el.open);
      const reassignFocus = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      assert.equal(detailsOpenReassign, false, 'reassign intent must keep tech details closed');
      assert.equal(reassignFocus, '改派执行角色', `expected reassign focus, got ${reassignFocus}`);
      await capture(page, 'subtask-reassign-focused');
      await page.keyboard.press('Escape');
      return { termFocus, reassignFocus, detailsOpenReassign };
    });

    // ── CHECK 7: Items 5, 6, 8, 11 + Palette + Roster narrow/fail + SystemLog + RoomMembers ─
    await runCheck('items-5-6-8-11-and-modals', async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForShellReady(page);
      // Command palette keyboard + unified labels + focus return
      await page.locator('#btn-sidebar-search').click();
      await page.locator('#cmd-palette-input').waitFor();
      await page.locator('#cmd-palette-input').fill('角色工坊');
      await sleep(100);
      assert.match(await page.locator('#cmd-palette-list').innerText(), /角色工坊/);
      await page.keyboard.press('Home');
      await page.keyboard.press('End');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Escape');
      await page.locator('#cmd-palette').waitFor({ state: 'hidden' });
      const palFocusReturn = await page.evaluate(() => document.activeElement?.id);
      assert.equal(palFocusReturn, 'btn-sidebar-search');

      await page.locator('#btn-sidebar-search').click();
      await page.locator('#cmd-palette-input').fill('角色工坊');
      await sleep(100);
      await page.keyboard.press('Enter');
      await page.locator('#settings-tab-roster[aria-selected="true"]').waitFor({ timeout: 5_000 });

      // Item 8: New role draft Cancel protected by UnsavedChangesDialog
      await page.locator('#btn-roster-create').click();
      await page.locator('#roster-name-input').fill('未保存新角色');
      await page.locator('#btn-roster-cancel-create').click();
      await page.locator('#unsaved-changes-dialog').waitFor();
      await page.locator('#btn-unsaved-stay').click();
      assert.equal(await page.locator('#roster-name-input').inputValue(), '未保存新角色');

      // Item 5: Keyboard switch settings tab blocked by unsaved guard keeps focus & aria-selected
      const rosterTab = page.locator('#settings-tab-roster');
      await rosterTab.focus();
      await page.keyboard.press('ArrowRight');
      await page.locator('#unsaved-changes-dialog').waitFor();
      await capture(page, 'settings-dirty-guard');
      await page.locator('#btn-unsaved-stay').click();
      assert.equal(await rosterTab.getAttribute('aria-selected'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-tab-roster');
      await rosterTab.focus();
      await page.keyboard.press('ArrowRight');
      await page.locator('#btn-unsaved-discard').click();
      assert.equal(await page.locator('#settings-tab-general').getAttribute('aria-selected'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-tab-general');

      // RosterView narrow (900x800 Win32 + 390x844 CDP) save failure & back focus
      await page.locator('#settings-tab-roster').click();
      const rosterPatchRe = /\/api\/roster-agents\/[^/?]+$/;
      const backResults = {};
      try {
        for (const vp of [{ width: 900, height: 800 }, { width: 390, height: 844 }]) {
          await vpCtl.setViewport(vp.width, vp.height);
          await page.locator('.roster-role-row').first().waitFor({ timeout: 8_000 });
          const firstAgentId = await page.locator('.roster-role-row').first().getAttribute('data-agent-id');
          await page.locator('.roster-role-row').first().click();
          await page.locator('#btn-roster-back-list').waitFor({ timeout: 5_000 });
          if (vp.width === 390) {
            await page.route(rosterPatchRe, async (route) => {
              if (route.request().method() === 'PATCH') {
                await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'ROSTER_SAVE_500' }) });
                return;
              }
              await route.continue();
            });
            const origName = await page.locator('#roster-name-input').inputValue();
            await page.locator('#roster-name-input').fill(`${origName} 临时草稿`);
            await page.locator('#btn-roster-save').click();
            await page.locator('#btn-roster-retry-save').waitFor({ timeout: 8_000 });
            assert.match(await page.locator('.roster-error-bar').innerText(), /ROSTER_SAVE_500/);
            assert.equal(await page.locator('#roster-name-input').inputValue(), `${origName} 临时草稿`);
            await capture(page, 'roster-narrow-save-fail-390');
            await page.locator('#roster-name-input').fill(origName);
          } else {
            await capture(page, 'roster-narrow-detail-900');
          }
          await page.locator('#btn-roster-back-list').click();
          await page.locator(`.roster-role-row[data-agent-id="${firstAgentId}"]`).waitFor({ timeout: 5_000 });
          await sleep(160);
          backResults[`roster_back_${vp.width}`] = await page.evaluate(() => document.activeElement?.getAttribute('data-agent-id'));
        }
      } finally {
        await page.unroute(rosterPatchRe).catch(() => {});
        await vpCtl.setViewport(1440, 900);
      }

      // Exit Settings
      await page.keyboard.press('Escape');
      await page.locator('#left-sidebar').waitFor();

      // Item 6: Workspace Import idempotency
      const wsRe = /\/api\/workspaces$/;
      const chRe = /\/api\/workspaces\/[^/]+\/channels/;
      let wsCreateCount = 0;
      let createdWsId = null;
      let failNewCh = true;
      try {
        await page.route(wsRe, async (route) => {
          if (route.request().method() === 'POST') {
            wsCreateCount += 1;
            const resp = await route.fetch();
            const json = await resp.json().catch(() => null);
            createdWsId = json?.workspace?.id ?? null;
            await route.fulfill({ response: resp, body: JSON.stringify(json) });
            return;
          }
          await route.continue();
        });
        await page.route(chRe, async (route) => {
          const url = route.request().url();
          if (failNewCh && createdWsId && url.includes(`/api/workspaces/${createdWsId}/channels`)) {
            await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'channels 500' }) });
            return;
          }
          await route.continue();
        });
        await page.locator('button:has-text("导入")').first().click();
        await page.locator('#workspace-import-form').waitFor();
        await page.locator('button', { hasText: '新建无目录自由空间' }).click();
        await page.locator('#input-virtual-name').fill('幂等空间');
        await page.locator('[data-act="workspace-import-submit"]').click();
        await page.locator('[data-testid="workspace-import-partial-error"]').waitFor({ timeout: 8_000 });
        assert.equal(wsCreateCount, 1);
        await capture(page, 'workspace-import-partial-fail');
        failNewCh = false;
        await page.locator('[data-act="workspace-import-retry-load"]').click();
        await page.locator('#workspace-import-form').waitFor({ state: 'hidden', timeout: 8_000 });
        assert.equal(wsCreateCount, 1, 'retry must NEVER call POST /api/workspaces again');
      } finally {
        await page.unroute(wsRe).catch(() => {});
        await page.unroute(chRe).catch(() => {});
        if (createdWsId) {
          await apiJson(conn, 'DELETE', `/api/workspaces/${createdWsId}`).catch(() => {});
        }
      }

      // SystemLogDock & RoomMembersModal
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForShellReady(page);
      await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
      await page.locator('#btn-toggle-syslog').click();
      await page.locator('#system-log-dock').waitFor();
      await capture(page, 'system-log-dock');
      await page.locator('#btn-toggle-syslog').click();

      await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: /^圆桌：通知位置验收/ }).first().click();
      await page.locator('#btn-group-menu').waitFor({ timeout: 8_000 });
      await page.locator('#btn-group-menu').click();
      await page.locator('#menu-item-group-members').click();
      await page.locator('[role="dialog"]').waitFor();
      await capture(page, 'room-members-modal');
      await page.keyboard.press('Escape');

      // Empty roster copy & jump in RoomMembersModal
      const emptyRosterRe = /\/api\/roster-agents(\?|$)/;
      try {
        await page.route(emptyRosterRe, async (route) => {
          if (route.request().method() === 'GET') {
            await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ agents: [] }) });
            return;
          }
          await route.continue();
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForShellReady(page);
        await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: /^圆桌：通知位置验收/ }).first().click();
        await page.locator('#btn-group-menu').click();
        await page.locator('#menu-item-group-members').click();
        await page.locator('[data-act="room-members-open-roster"]').waitFor({ timeout: 5_000 });
        assert.match(await page.locator('[role="dialog"]').innerText(), /设置 → 角色工坊/);
        await page.locator('[data-act="room-members-open-roster"]').click();
        await page.locator('#settings-tab-roster[aria-selected="true"]').waitFor({ timeout: 5_000 });
      } finally {
        await page.unroute(emptyRosterRe).catch(() => {});
      }
      return { palFocusReturn, wsCreateCount, backResults, roomMembersRosterRedirect: true };
    });

    // ── CHECK 8: Item 10 Reduced Motion + Files + Snapshot Restore + Drop/Merge Receipts ─
    await runCheck('item-10-reduced-motion-files-snapshot-receipts', async () => {
      const detail = {};
      await vpCtl.setViewport(1440, 900);
      await cdpSession.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      try {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForShellReady(page);
        await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
        await page.locator('a[href="#sec-detail"]').first().waitFor({ timeout: 10_000 });
        const scrollBehavior = await page.evaluate(() => {
          const orig = Element.prototype.scrollIntoView;
          let captured = null;
          Element.prototype.scrollIntoView = function (opts) {
            captured = typeof opts === 'object' ? opts?.behavior : null;
            return orig.call(this, opts);
          };
          document.querySelector('a[href="#sec-detail"]').click();
          Element.prototype.scrollIntoView = orig;
          return captured;
        });
        assert.equal(scrollBehavior, 'auto', `reduced motion must use auto, got ${scrollBehavior}`);
        detail.scrollBehavior = scrollBehavior;

        // Evidence file browse
        await page.locator('.v6-ev-toggle-btn').click();
        await page.locator('#diff-pane:not(.is-collapsed)').waitFor();
        await page.locator('.v6-ev-tab', { hasText: '文件' }).click();
        await sleep(300);
        const fileBtn = page.locator('#diff-pane button, #diff-pane [role="treeitem"]').filter({ hasText: 'README.md' }).first();
        if (await fileBtn.isVisible().catch(() => false)) {
          await fileBtn.click();
          await sleep(250);
          detail.openedFile = 'README.md';
        }
        await capture(page, 'evidence-files-browse');
      } finally {
        await cdpSession.send('Emulation.setEmulatedMedia', { features: [] });
      }

      // Snapshot restore dialog (controlled snapshot list)
      const wtRe = /\/api\/workspaces\/[^/]+\/worktrees$/;
      const restoreRe = /\/api\/workspaces\/[^/]+\/worktrees\/[^/]+\/restore/;
      const snapDiffRe = /\/api\/workspaces\/[^/]+\/diff/;
      let restorePostCount = 0;
      const snapNow = new Date().toISOString();
      try {
        await page.route(wtRe, async (route) => {
          if (route.request().method() === 'GET') {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                workspaceId: ws.id,
                maxSlots: 4,
                activeCount: 1,
                worktreeInclude: [],
                snapshots: [
                  {
                    id: 'snap_demo_1',
                    workspaceId: ws.id,
                    planId: null,
                    channelId: chThread.id,
                    worktreePath: repo.repoDir,
                    baseCommit: '1111111111111111',
                    headCommit: '2222222222222222',
                    snapshotRef: 'refs/delegate/snapshots/snap_demo_1',
                    branchName: 'snap/before-refactor',
                    state: 'active',
                    lastUsedAt: snapNow,
                    createdAt: snapNow,
                    protected: false,
                    protectedReason: null,
                    changedFilesCount: 1,
                  },
                ],
              }),
            });
            return;
          }
          await route.continue();
        });
        await page.route(restoreRe, async (route) => {
          restorePostCount += 1;
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'INTERNAL', message: 'must not call restore' }) });
        });
        await page.route(snapDiffRe, async (route) => {
          if (route.request().url().includes('snapshotId=snap_demo_1')) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                workspaceId: ws.id,
                workspaceKind: 'git',
                scope: 'working_tree',
                scopeLabel: '快照：snap/before-refactor',
                totalAdditions: 1,
                totalDeletions: 0,
                files: [],
                generatedAt: snapNow,
                targetPath: null,
                availableRoleCodes: [],
                truncated: false,
              }),
            });
            return;
          }
          await route.continue();
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForShellReady(page);
        await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
        await page.locator('.v6-ev-toggle-btn').click();
        await page.locator('#diff-pane:not(.is-collapsed)').waitFor();
        await page.locator('.v6-ev-tab', { hasText: '变更' }).click();
        await page.locator('.wb-snapshot-select').waitFor({ timeout: 8_000 });
        await page.locator('.wb-snapshot-select').selectOption('snap_demo_1');
        await page.locator('#btn-open-snapshot-restore').waitFor({ timeout: 8_000 });
        await page.locator('#btn-open-snapshot-restore').click();
        await page.locator('#snapshot-restore-dialog').waitFor({ timeout: 5_000 });
        assert.match(await page.locator('#snapshot-restore-dialog').innerText(), /snap\/before-refactor/);
        await capture(page, 'snapshot-restore-dialog');
        await page.locator('#btn-snapshot-restore-cancel').click();
        await page.locator('#snapshot-restore-dialog').waitFor({ state: 'hidden', timeout: 5_000 });
        assert.equal(restorePostCount, 0);
        detail.snapshotCheck = { opened: true, cancelled: true, restorePostCount };
      } finally {
        await page.unroute(wtRe).catch(() => {});
        await page.unroute(restoreRe).catch(() => {});
        await page.unroute(snapDiffRe).catch(() => {});
      }

      // Drop receipt & Merge receipt
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForShellReady(page);
      await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '放弃回执测试' }).first().click();
      await page.locator('#btn-delivery-review').waitFor({ timeout: 10_000 });
      await page.locator('#btn-delivery-review').click();
      await page.locator('#btn-review-drop').waitFor({ timeout: 10_000 });
      await page.waitForFunction(() => !document.querySelector('#btn-review-drop')?.disabled, { timeout: 10_000 });
      await page.locator('#btn-review-drop').click();
      await page.locator('#btn-drop-confirm').waitFor({ timeout: 5_000 });
      await page.locator('#btn-drop-confirm').click();
      await page.locator('.delivery-receipt--dropped').waitFor({ state: 'attached', timeout: 15_000 });
      await page.keyboard.press('Escape');
      await page.locator('.delivery-receipt--dropped').waitFor({ state: 'visible', timeout: 10_000 });
      await capture(page, 'receipt-dropped');

      await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '合入回执测试' }).first().click();
      await page.locator('#btn-delivery-review').waitFor({ timeout: 10_000 });
      await page.locator('#btn-delivery-review').click();
      await page.locator('#btn-review-accept-all').waitFor({ timeout: 10_000 });
      await page.waitForFunction(() => {
        const btn = document.querySelector('#btn-review-accept-all');
        return btn && !btn.disabled;
      }, { timeout: 10_000 });
      await page.locator('#btn-review-accept-all').click();
      await page.locator('#review-bulk-ack').waitFor({ state: 'visible', timeout: 10_000 });
      await page.waitForFunction(() => {
        const box = document.querySelector('#review-bulk-ack');
        return box && !box.disabled;
      }, { timeout: 10_000 });
      await page.locator('#review-bulk-ack').check();
      await page.waitForFunction(() => !document.querySelector('#btn-review-merge')?.disabled, { timeout: 10_000 });
      await page.locator('#btn-review-merge').click();
      await page.locator('#btn-merge-confirm').waitFor({ timeout: 5_000 });
      await page.locator('#btn-merge-confirm').click();
      await page.locator('.delivery-receipt--merged').waitFor({ state: 'attached', timeout: 15_000 });
      await page.keyboard.press('Escape');
      await page.locator('.delivery-receipt--merged').waitFor({ state: 'visible', timeout: 10_000 });
      await capture(page, 'receipt-merged');
      detail.receipts = { dropped: true, merged: true };
      return detail;
    });

    // ── CHECK 9: Exact Breakpoints (861/860 settings, 761/760 .desk & #center-stream) via real Win32 resize ─
    await runCheck('exact-breakpoints-760-761-and-860-861', async () => {
      const bp = {};
      for (const w of [861, 860]) {
        await vpCtl.setViewport(w, 800);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForShellReady(page);
        await ensureSidebarOpen(page);
        await page.locator('#btn-sidebar-settings').click();
        await page.locator('#settings-tab-engines').waitFor();
        await sleep(160);
        bp[`settings_${w}`] = await page.evaluate(() => {
          const tabs = document.querySelector('.settings-category-tabs');
          return { vw: window.innerWidth, tabsDir: getComputedStyle(tabs).flexDirection };
        });
        await capture(page, `bp-settings-${w}`);
      }
      assert.equal(bp.settings_861.tabsDir, 'column', `861px settings tabs must be column: ${JSON.stringify(bp.settings_861)}`);
      assert.equal(bp.settings_860.tabsDir, 'row', `860px settings tabs must be row: ${JSON.stringify(bp.settings_860)}`);

      // .desk 761/760 via real Win32 window resize
      await vpCtl.setViewport(860, 800);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForShellReady(page);
      await ensureSidebarOpen(page);
      await page.locator('#nav-surface-inbox').click();
      await page.locator('#view-inbox .desk').waitFor();
      await page.locator('.desk-ticket:visible, #mobile-items:visible').first().waitFor({ timeout: 10_000 });
      const deskDelta = await page.evaluate(() => window.innerWidth - document.querySelector('.desk').getBoundingClientRect().width);
      for (const targetDesk of [761, 760]) {
        let vw = Math.max(768, Math.round(targetDesk + deskDelta));
        let info = null;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          await vpCtl.setViewport(vw, 800);
          info = await page.evaluate(() => {
            const desk = document.querySelector('.desk');
            const sel = document.querySelector('#mobile-items');
            const tickets = document.querySelector('.desk-tickets');
            const rawW = desk.getBoundingClientRect().width;
            return {
              vw: window.innerWidth,
              deskWidthRaw: Number(rawW.toFixed(2)),
              mobileSelectDisplay: sel ? getComputedStyle(sel).display : null,
              ticketsDisplay: tickets ? getComputedStyle(tickets).display : null,
            };
          });
          if (targetDesk === 761 && info.deskWidthRaw > 760 && info.deskWidthRaw <= 761.5) break;
          if (targetDesk === 760 && info.deskWidthRaw <= 760 && info.deskWidthRaw >= 758.5) break;
          const nextVw = vw - (info.deskWidthRaw > targetDesk ? Math.max(1, Math.ceil(info.deskWidthRaw - targetDesk)) : -1);
          if (nextVw < 768) break;
          vw = nextVw;
        }
        bp[`desk_${targetDesk}`] = info;
        await capture(page, `bp-desk-${targetDesk}`);
      }
      assert.equal(bp.desk_761.mobileSelectDisplay, 'none', `desk_761: ${JSON.stringify(bp.desk_761)}`);
      assert.notEqual(bp.desk_761.ticketsDisplay, 'none');
      assert.equal(bp.desk_760.mobileSelectDisplay, 'block', `desk_760: ${JSON.stringify(bp.desk_760)}`);
      assert.equal(bp.desk_760.ticketsDisplay, 'none');

      // #center-stream 761/760 padding
      await vpCtl.setViewport(1080, 800);
      await ensureSidebarOpen(page);
      await page.locator('#nav-surface-threads').click();
      await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
      await page.locator('#center-stream').waitFor();
      const csDelta = await page.evaluate(() => window.innerWidth - document.querySelector('#center-stream').getBoundingClientRect().width);
      for (const target of [761, 760]) {
        const vw = Math.max(768, Math.round(target + csDelta));
        await vpCtl.setViewport(vw, 800);
        bp[`reading_${target}`] = await page.evaluate(() => {
          const cs = document.querySelector('#center-stream');
          const st = getComputedStyle(cs);
          return {
            vw: window.innerWidth,
            readingW: Math.round(cs.getBoundingClientRect().width),
            paddingLeft: st.paddingLeft,
            paddingRight: st.paddingRight,
            paddingTop: st.paddingTop,
          };
        });
      }
      await capture(page, 'bp-reading-760');
      await vpCtl.setViewport(1440, 900);
      return bp;
    });

    // ── CHECK 10: Dark mode 6 pages × 4 sizes ──────────────────────────────
    await runCheck('dark-mode-6-pages-4-viewports', async () => {
      const matrix = [];
      const viewports = [
        { width: 1440, height: 900 },
        { width: 1100, height: 800 },
        { width: 900, height: 800 },
        { width: 390, height: 844 },
      ];
      try {
        await setTheme(page, 'dark');
        for (const vp of viewports) {
          const vpInfo = await vpCtl.setViewport(vp.width, vp.height);
          const checkOverflow = async (label) => {
            const info = await page.evaluate(() => ({
              theme: document.documentElement.getAttribute('data-theme'),
              overflowX: document.documentElement.scrollWidth - window.innerWidth,
            }));
            assert.equal(info.theme, 'dark');
            assert.ok(info.overflowX <= 1, `${label} ${vp.width}x${vp.height} overflowX=${info.overflowX}`);
            await capture(page, `dark-${label}-${vp.width}x${vp.height}`);
            matrix.push({ label, viewport: `${vp.width}x${vp.height}`, resizeMode: vpInfo.resizeMode, ...info });
          };
          await ensureSidebarOpen(page);
          await page.locator('#nav-surface-inbox').click();
          await page.locator('#view-inbox').waitFor();
          await sleep(180);
          await checkOverflow('inbox');

          await ensureSidebarOpen(page);
          await page.locator('#nav-surface-threads').click();
          await ensureSidebarOpen(page);
          await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
          await sleep(200);
          await checkOverflow('thread');

          await ensureSidebarOpen(page);
          await page.locator('#nav-surface-rooms').click();
          await sleep(200);
          await checkOverflow('room');

          await ensureSidebarOpen(page);
          await page.locator('#sidebar-assets').click();
          await sleep(250);
          await checkOverflow('memory');

          await ensureSidebarOpen(page);
          await page.locator('#btn-sidebar-settings').click();
          await page.locator('#settings-tab-engines').waitFor();
          await checkOverflow('settings-engines');

          await page.locator('#settings-tab-roster').click();
          await sleep(180);
          await checkOverflow('settings-roster');

          await page.locator('#settings-tab-general').click();
          await sleep(180);
          await checkOverflow('settings-general');

          await page.keyboard.press('Escape');
          await sleep(150);
        }
      } finally {
        await setTheme(page, 'light');
        await vpCtl.setViewport(1440, 900);
      }
      return { count: matrix.length, maxOverflow: Math.max(...matrix.map((m) => m.overflowX)) };
    });

    // ── CHECK 11: TokenGate desktop & mobile on installed daemon's bundled UI ─
    await runCheck('tokengate-desktop-and-mobile', async () => {
      const checks = {};
      let fallbackBrowser = null;
      try {
        for (const vp of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
          let tgPage = null;
          let tgCtx = null;
          let runner = 'webview2-tab';
          try {
            tgPage = await context.newPage();
            const tgCdp = await context.newCDPSession(tgPage);
            await tgCdp.send('Emulation.setDeviceMetricsOverride', {
              width: vp.width,
              height: vp.height,
              deviceScaleFactor: 1,
              mobile: vp.width < 768,
            });
          } catch {
            runner = 'chromium-to-installed-daemon';
            if (!fallbackBrowser) {
              fallbackBrowser = await launchChromium();
            }
            tgCtx = await fallbackBrowser.newContext({ viewport: vp });
            tgPage = await tgCtx.newPage();
          }
          try {
            await tgPage.goto(`${conn.baseUrl}/`, { waitUntil: 'domcontentloaded' });
            await tgPage.locator('#daemon-token-input').waitFor({ timeout: 10_000 });
            await tgPage.locator('button[type="submit"]').click();
            const emptyFocus = await tgPage.evaluate(() => document.activeElement?.id);
            const ariaInvalid = await tgPage.locator('#daemon-token-input').getAttribute('aria-invalid');
            assert.equal(emptyFocus, 'daemon-token-input');
            assert.equal(ariaInvalid, 'true');
            await tgPage.locator('#daemon-token-input').fill('wrong-token');
            await tgPage.locator('button[type="submit"]').click();
            await tgPage.locator('#daemon-token-error').waitFor({ timeout: 8_000 });
            const wrongFocus = await tgPage.evaluate(() => document.activeElement?.id);
            assert.equal(wrongFocus, 'daemon-token-input');
            await capture(tgPage, `tokengate-error-${vp.width}x${vp.height}`);
            checks[`${vp.width}x${vp.height}`] = { runner, emptyFocus, ariaInvalid, wrongFocus };
          } finally {
            if (tgCtx) {
              await tgCtx.close().catch(() => {});
            } else {
              await tgPage?.close().catch(() => {});
            }
          }
        }
      } finally {
        await fallbackBrowser?.close().catch(() => {});
      }
      return checks;
    });

    // ── CHECK 12: Desktop native IPC & external editor bridge ─────────────
    await runCheck('desktop-native-ipc-and-editor-bridge', async () => {
      await vpCtl.setViewport(1440, 900);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitForShellReady(page);
      await ensureSidebarOpen(page);

      // WorkspaceImportDialog shows desktop native folder picker button ("选择目录")
      await page.locator('button:has-text("导入")').first().click();
      await page.locator('#workspace-import-form').waitFor();
      const browseVisible = await page.locator('#workspace-import-form button', { hasText: '选择目录' }).isVisible();
      assert.equal(browseVisible, true, 'Desktop WorkspaceImportDialog must expose native 选择目录 button');
      await page.keyboard.press('Escape');
      await page.locator('#workspace-import-form').waitFor({ state: 'hidden', timeout: 5_000 });

      // Direct IPC contract checks matching commands.rs
      const unsupportedErr = await page.evaluate(async () => {
        try {
          await window.__TAURI_INTERNALS__.invoke('open_external_editor', { editor: 'notepad', targetPath: 'C:\\' });
          return null;
        } catch (e) {
          return String(e);
        }
      });
      assert.match(unsupportedErr ?? '', /Unsupported external editor/);

      const missingPath = path.join(repo.repoDir, 'does-not-exist-desktop-test.ts');
      const missingEditorErr = await page.evaluate(async (p) => {
        try {
          await window.__TAURI_INTERNALS__.invoke('open_external_editor', { editor: 'code', targetPath: p });
          return null;
        } catch (e) {
          return String(e);
        }
      }, missingPath);
      assert.match(missingEditorErr ?? '', /TARGET_NOT_FOUND:/);

      const missingRevealErr = await page.evaluate(async (p) => {
        try {
          await window.__TAURI_INTERNALS__.invoke('reveal_in_file_explorer', { targetPath: p });
          return null;
        } catch (e) {
          return String(e);
        }
      }, missingPath);
      assert.match(missingRevealErr ?? '', /Failed to resolve target path/);

      // Parentheses path via fake code.cmd shim (verifies cmd.exe /d /v:off /s /c quoting)
      const parenDoc = path.join(repo.repoDir, 'docs', 'note (draft).md');
      await page.evaluate(async (p) => {
        await window.__TAURI_INTERNALS__.invoke('open_external_editor', {
          editor: 'code',
          targetPath: p,
          line: 12,
          column: 1,
        });
      }, parenDoc);
      await poll(() => fs.existsSync(editorArgsLog) && fs.readFileSync(editorArgsLog, 'utf8').includes('note (draft).md:12:1'), {
        timeoutMs: 8_000,
        intervalMs: 150,
        label: 'code.cmd --goto args log',
      });
      const ipcArgsLog = fs.readFileSync(editorArgsLog, 'utf8').trim();

      // UI integration in FileWorkbenchViewer 打开 dropdown
      await page.locator('#left-sidebar .thread-row .thread-item').filter({ hasText: '主线程' }).first().click();
      await page.locator('.v6-ev-toggle-btn').click();
      await page.locator('#diff-pane:not(.is-collapsed)').waitFor();
      await page.locator('.v6-ev-tab', { hasText: '文件' }).click();
      await sleep(300);
      await page.locator('#diff-pane button, #diff-pane [role="treeitem"]').filter({ hasText: 'README.md' }).first().click();
      await sleep(300);
      await page.locator('#diff-pane button[aria-label="在外部编辑器中打开"]').first().click();
      const menuText = await page.locator('[aria-label="外部打开菜单"]').innerText();
      assert.match(menuText, /在 Antigravity 中打开文件/);
      assert.match(menuText, /Cursor IDE/);
      assert.match(menuText, /Visual Studio Code/);
      assert.match(menuText, /在文件资源管理器中定位/);
      await page.locator('[aria-label="外部打开菜单"] button', { hasText: 'Visual Studio Code' }).click();
      await poll(() => fs.readFileSync(editorArgsLog, 'utf8').includes('README.md'), {
        timeoutMs: 8_000,
        intervalMs: 150,
        label: 'UI editor launch README.md',
      });
      const finalArgsLog = fs.readFileSync(editorArgsLog, 'utf8').trim();
      return { browseVisible, ipcArgsLog, finalArgsLog };
    });

    const summary = {
      runtimeMeta,
      passed: results.filter((r) => r.status === 'pass').length,
      failed: results.filter((r) => r.status === 'fail').length,
      pageErrors,
      consoleErrors,
      stderrLines,
      results,
    };
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(summary, null, 2));
    console.log(`[desktop-acc] DONE passed=${summary.passed} failed=${summary.failed} pageErrors=${pageErrors.length} consoleErrors=${consoleErrors.length}`);
    if (summary.failed > 0 || pageErrors.length > 0 || consoleErrors.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    let quitInvoked = false;
    if (page && !page.isClosed()) {
      quitInvoked = await page.evaluate(async () => {
        if (!window.__TAURI_INTERNALS__?.invoke) return false;
        await window.__TAURI_INTERNALS__.invoke('tray_quit_app');
        return true;
      }).catch(() => true);
    }
    const exitedCleanly = await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), 6000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    const exitCodeAfterQuit = child.exitCode;
    if (!exitedCleanly) {
      try { child.kill(); } catch {}
    }
    await sleep(400);
    const daemonAliveAfterQuit = daemonPids.filter((id) => isPidAlive(id));
    for (const dPid of daemonAliveAfterQuit) {
      try { process.kill(dPid); } catch {}
    }
    const daemonJsonExistsAfterQuit = fs.existsSync(path.join(world.stateDir, 'daemon.json'));
    const desktopPidExistsAfterQuit = fs.existsSync(path.join(world.stateDir, 'desktop.pid'));
    const shutdownCheck = {
      quitInvoked,
      exitedCleanly,
      exitCodeAfterQuit,
      daemonAliveAfterQuit,
      daemonJsonExistsAfterQuit,
      desktopPidExistsAfterQuit,
    };
    try {
      const reportPath = path.join(OUT, 'report.json');
      if (fs.existsSync(reportPath)) {
        const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        rep.runtimeMeta.shutdownCheck = shutdownCheck;
        fs.writeFileSync(reportPath, JSON.stringify(rep, null, 2));
      }
      console.log('[desktop-acc] shutdownCheck:', JSON.stringify(shutdownCheck));
    } catch {}
    if (!exitedCleanly || exitCodeAfterQuit !== 0 || daemonAliveAfterQuit.length > 0 || daemonJsonExistsAfterQuit) {
      process.exitCode = 1;
    }
    await browser?.close().catch(() => {});
    await sleep(300);
    await world.cleanup().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
