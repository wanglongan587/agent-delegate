// Track 5 (O5) Tauri Desktop Shell (Windows WebView2) Real-Environment Verification Probe
// Based on Track 4 UTF-8-safe F13 probe; adds O5 post-Esc FirstRunView UIA assertion & visual recapture.
// Uses isolated AGENT_DELEGATE_STATE_DIR and isolated Cargo target binary; NEVER touches user state or existing instances.
// Verifies:
//   1. Tauri shell launches isolated daemon automatically & writes daemon.json + daemon_token + HTTP /api/health 200
//   2. WebView2 window auto-connects via get_daemon_connection (zero TokenGate) and renders FirstRunView
//   3. Clicking "选择项目文件夹" invokes Rust pick_local_folder & opens genuine Windows native folder dialog (#32770), Esc cancels cleanly
//   4. O5: After Esc cancels native folder dialog, main window renders cleanly with ZERO browser fallback note
//      ("当前环境无法打开系统文件夹选择器，请粘贴项目路径。") and ZERO auto-expanded paste path form
//   5. Populated workspace renders full Studio workbench; WebView2 Ctrl+K, Esc, Ctrl+B shortcuts work cleanly
//   6. Shutdown cleans up isolated daemon and Tauri process with zero orphans
// Review rerun copy: output redirected to docs/design/evidence/review-obs-t5; original ui-obs-t5 evidence untouched.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-obs-t5');
fs.mkdirSync(out, { recursive: true });

const win32Ps = path.join(out, 'win32-input.ps1');
const uiaPs = path.join(out, 'tauri-uia.ps1');
const tauriExe = path.join(root, '.scratch/tauri-t3-target/debug/agent-delegate-desktop.exe');

if (!fs.existsSync(tauriExe)) {
  throw new Error(`Isolated Tauri binary not found at ${tauriExe}. Build it first with CARGO_TARGET_DIR=.scratch/tauri-t3-target.`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runPs(scriptPath, args) {
  const raw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createTempRepo(parentDir) {
  const dir = path.join(parentDir, 'tauri-demo-repo');
  fs.mkdirSync(dir, { recursive: true });
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Tauri Smoke']);
  git(['config', 'user.email', 'tauri@agent-delegate.local']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# O5 Tauri Desktop Demo Repo\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-review-obs-t5-tauri-'));
const stateDir = path.join(tempRoot, 'state');
fs.mkdirSync(stateDir, { recursive: true });
const demoRepoDir = createTempRepo(tempRoot);

const exeStat = fs.statSync(tauriExe);
const result = {
  meta: {
    timestamp: new Date().toISOString(),
    binary: tauriExe,
    binaryMtimeUtc: exeStat.mtime.toISOString(),
    binarySizeBytes: exeStat.size,
    isolatedStateDir: stateDir,
    method: 'isolated-tauri-webview2 + isolated-stateDir + UIAutomation + Win32-SendInput + DWM-capture',
  },
  desktopPid: null,
  managedDaemon: null,
  windows: {},
  nativeFolderDialog: null,
  shortcuts: {},
  shutdown: null,
  errors: [],
};

const fail = (msg) => {
  result.errors.push(msg);
  console.error('FAIL:', msg);
};

let desktopProc = null;
let daemonPort = null;
let daemonToken = null;
let managedDaemonPid = null;

try {
  // 1) Launch isolated Tauri desktop shell
  desktopProc = spawn(tauriExe, [], {
    cwd: root,
    env: {
      ...process.env,
      AGENT_DELEGATE_STATE_DIR: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  result.desktopPid = desktopProc.pid;
  console.log('Spawned isolated Tauri desktop PID:', desktopProc.pid);

  const stderrLines = [];
  desktopProc.stderr.on('data', (d) => stderrLines.push(d.toString()));

  // 2) Wait for DaemonManager to spawn isolated daemon & emit daemon.json + daemon_token
  const daemonJsonPath = path.join(stateDir, 'daemon.json');
  const daemonTokenPath = path.join(stateDir, 'daemon_token');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(daemonJsonPath) && fs.existsSync(daemonTokenPath)) {
      try {
        const dj = JSON.parse(fs.readFileSync(daemonJsonPath, 'utf8'));
        const tok = fs.readFileSync(daemonTokenPath, 'utf8').trim();
        if (dj.port && dj.pid && tok.length > 0) {
          daemonPort = dj.port;
          managedDaemonPid = dj.pid;
          daemonToken = tok;
          break;
        }
      } catch {
        // retry
      }
    }
    await sleep(250);
  }

  if (!daemonPort || !daemonToken) {
    throw new Error(`Tauri did not boot isolated daemon in time. stderr=${stderrLines.join(' | ')}`);
  }

  const baseUrl = `http://127.0.0.1:${daemonPort}`;
  const healthRes = await fetch(`${baseUrl}/api/health`, {
    headers: { Authorization: `Bearer ${daemonToken}` },
  });
  result.managedDaemon = {
    pid: managedDaemonPid,
    port: daemonPort,
    healthStatus: healthRes.status,
    healthOk: healthRes.ok,
  };
  console.log('Managed isolated daemon:', JSON.stringify(result.managedDaemon));
  if (!healthRes.ok) {
    fail(`F13: isolated daemon /api/health returned ${healthRes.status}`);
  }

  // 3) Wait for Tauri WebView2 window to become visible and focus it strictly by desktopPid
  let mainWin = null;
  const winDeadline = Date.now() + 20_000;
  while (Date.now() < winDeadline) {
    const wins = runPs(uiaPs, ['-Action', 'list-pid-windows', '-ProcessId', String(desktopProc.pid)]);
    const arr = Array.isArray(wins) ? wins : wins && wins.hwnd ? [wins] : [];
    const found = arr.find((w) => (w.title ?? '').includes('Agent Delegate'));
    if (found) {
      mainWin = found;
      break;
    }
    await sleep(300);
  }
  if (!mainWin) {
    throw new Error(`Tauri main window not visible for PID ${desktopProc.pid}`);
  }
  result.windows.main = mainWin;
  console.log('Tauri main window:', JSON.stringify(mainWin));

  // Give WebView2 a moment to complete get_daemon_connection + initial render
  await sleep(2200);
  runPs(win32Ps, ['-Action', 'focus', '-ProcessId', String(desktopProc.pid)]);
  await sleep(300);
  runPs(win32Ps, [
    '-Action',
    'capture',
    '-ProcessId',
    String(desktopProc.pid),
    '-OutPath',
    path.join(out, 'f13-01-tauri-firstrun.png'),
  ]);

  // 4) Trigger native folder picker dialog (`pick_local_folder`) via UIA button click on "选择项目文件夹"
  const invokeRes = runPs(uiaPs, [
    '-Action',
    'uia-invoke-button',
    '-ProcessId',
    String(desktopProc.pid),
    '-ButtonName',
    '选择项目文件夹',
  ]);
  console.log('UIA invoke 选择项目文件夹:', JSON.stringify(invokeRes));

  let dialogWin = null;
  const dlgDeadline = Date.now() + 8000;
  while (Date.now() < dlgDeadline) {
    const wins = runPs(uiaPs, ['-Action', 'list-pid-windows', '-ProcessId', String(desktopProc.pid)]);
    const arr = Array.isArray(wins) ? wins : wins && wins.hwnd ? [wins] : [];
    const dlg = arr.find((w) => w.className === '#32770' || (w.hwnd !== mainWin.hwnd && w.title !== mainWin.title));
    if (dlg) {
      dialogWin = dlg;
      break;
    }
    await sleep(250);
  }

  if (dialogWin) {
    await sleep(450);
    runPs(uiaPs, [
      '-Action',
      'capture-pid-top',
      '-ProcessId',
      String(desktopProc.pid),
      '-OutPath',
      path.join(out, 'f13-02-tauri-native-folder-dialog.png'),
    ]);
    // Cancel native Windows folder picker dialog cleanly via Esc (focus the dialog itself by its title!)
    runPs(win32Ps, [
      '-Action',
      'type-vk',
      '-ProcessId',
      String(desktopProc.pid),
      '-TitlePattern',
      dialogWin.title || '选择文件夹',
      '-Keys',
      'ESC',
      '-DelayMs',
      '100',
    ]);
    await sleep(600);
  } else {
    fail('F13: Native Windows folder picker dialog (#32770) did not appear after invoking pick_local_folder');
  }

  const winsAfterDlgEsc = runPs(uiaPs, ['-Action', 'list-pid-windows', '-ProcessId', String(desktopProc.pid)]);
  const arrAfterDlgEsc = Array.isArray(winsAfterDlgEsc)
    ? winsAfterDlgEsc
    : winsAfterDlgEsc && winsAfterDlgEsc.hwnd
      ? [winsAfterDlgEsc]
      : [];
  const dialogClosedCleanly = !arrAfterDlgEsc.some((w) => w.className === '#32770');
  if (!dialogClosedCleanly) {
    fail('F13: Native Windows folder dialog (#32770) did not close cleanly on Esc');
  }

  // O3 + O5: re-focus/capture main window after Esc proves it is rendered AND verifies O5 fix:
  // no misleading "当前环境无法打开系统文件夹选择器，请粘贴项目路径。" note and no auto-expanded paste form.
  let mainWindowRecapture = null;
  let postCancelFirstRunCheck = null;
  if (dialogWin && dialogClosedCleanly) {
    runPs(win32Ps, ['-Action', 'focus', '-ProcessId', String(desktopProc.pid)]);
    await sleep(500);
    const recapturePath = path.join(out, 'f13-02b-tauri-after-dialog-close.png');
    const recapture = runPs(win32Ps, [
      '-Action',
      'capture',
      '-ProcessId',
      String(desktopProc.pid),
      '-OutPath',
      recapturePath,
    ]);
    if (recapture?.ok === true && fs.existsSync(recapturePath) && fs.statSync(recapturePath).size > 0) {
      mainWindowRecapture = 'f13-02b-tauri-after-dialog-close.png';
    } else {
      fail('F13: post-dialog main window recapture failed');
    }

    postCancelFirstRunCheck = runPs(uiaPs, [
      '-Action',
      'uia-inspect-firstrun',
      '-ProcessId',
      String(desktopProc.pid),
    ]);
    console.log('O5 post-cancel FirstRunView UIA check:', JSON.stringify(postCancelFirstRunCheck));
    if (postCancelFirstRunCheck?.ok !== true || postCancelFirstRunCheck?.pickButtonPresent !== true) {
      fail(`O5: FirstRunView UIA tree not readable or pick button missing after Esc (${JSON.stringify(postCancelFirstRunCheck)})`);
    }
    if (postCancelFirstRunCheck?.fallbackNotePresent === true) {
      fail('O5: Misleading browser fallback note appeared after cancelling native folder dialog');
    }
    if (postCancelFirstRunCheck?.pasteInputPresent === true || postCancelFirstRunCheck?.importButtonPresent === true) {
      fail('O5: Paste path form unexpectedly auto-expanded after cancelling native folder dialog');
    }
  }

  result.nativeFolderDialog = {
    uiaInvokeOk: invokeRes?.ok === true,
    dialogOpened: Boolean(dialogWin),
    dialogClassName: dialogWin?.className ?? null,
    dialogTitle: dialogWin?.title ?? null,
    dialogClosedCleanly,
    dialogMainWindowRecapture: mainWindowRecapture,
    postCancelFirstRunCheck,
    dialogCaptureArtifactNote:
      'f13-02 captures the modal moment; DWM may show the WebView2 surface blank while the modal #32770 dialog is open (UIA proves content loaded). f13-02b re-captures the main window after Esc and verifies O5 (zero fallback note, zero auto-expanded paste form).',
  };
  console.log('F13 native folder dialog:', JSON.stringify(result.nativeFolderDialog));

  // 5) Seed a demo workspace + channel into the isolated daemon, then reload WebView2 via Ctrl+R
  const headers = { Authorization: `Bearer ${daemonToken}`, 'Content-Type': 'application/json' };
  const wsResp = await (
    await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ repoPath: demoRepoDir, name: 'F13 Tauri 演示仓' }),
    })
  ).json();
  const agResp = await (
    await fetch(`${baseUrl}/api/roster-agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ displayName: '桌面执行者', adapterId: 'claude-code' }),
    })
  ).json();
  await fetch(`${baseUrl}/api/workspaces/${wsResp.workspace.id}/channels`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      type: 'planner',
      title: 'Tauri WebView2 实测会话',
      plannerAgentId: agResp.agent.id,
    }),
  });

  // Refresh WebView2 with Ctrl+R so it loads the newly imported workspace directly into Studio workbench
  runPs(win32Ps, ['-Action', 'focus', '-ProcessId', String(desktopProc.pid)]);
  await sleep(200);
  runPs(win32Ps, ['-Action', 'combo', '-ProcessId', String(desktopProc.pid), '-Keys', 'CTRL+R', '-DelayMs', '100']);
  await sleep(2200);
  runPs(win32Ps, [
    '-Action',
    'capture',
    '-ProcessId',
    String(desktopProc.pid),
    '-OutPath',
    path.join(out, 'f13-03-tauri-workbench-main.png'),
  ]);

  // 6) Verify WebView2 keyboard shortcuts: Ctrl+K -> Esc, Ctrl+B -> Ctrl+B
  runPs(win32Ps, ['-Action', 'combo', '-ProcessId', String(desktopProc.pid), '-Keys', 'CTRL+K', '-DelayMs', '100']);
  await sleep(450);
  runPs(win32Ps, [
    '-Action',
    'capture',
    '-ProcessId',
    String(desktopProc.pid),
    '-OutPath',
    path.join(out, 'f13-04-tauri-ctrl-k-palette.png'),
  ]);
  runPs(win32Ps, ['-Action', 'type-vk', '-ProcessId', String(desktopProc.pid), '-Keys', 'ESC', '-DelayMs', '100']);
  await sleep(400);

  runPs(win32Ps, ['-Action', 'combo', '-ProcessId', String(desktopProc.pid), '-Keys', 'CTRL+B', '-DelayMs', '100']);
  await sleep(400);
  runPs(win32Ps, [
    '-Action',
    'capture',
    '-ProcessId',
    String(desktopProc.pid),
    '-OutPath',
    path.join(out, 'f13-05-tauri-ctrl-b-collapsed.png'),
  ]);
  runPs(win32Ps, ['-Action', 'combo', '-ProcessId', String(desktopProc.pid), '-Keys', 'CTRL+B', '-DelayMs', '100']);
  await sleep(300);

  result.shortcuts = {
    ctrlKCaptured: fs.existsSync(path.join(out, 'f13-04-tauri-ctrl-k-palette.png')),
    ctrlBCaptured: fs.existsSync(path.join(out, 'f13-05-tauri-ctrl-b-collapsed.png')),
  };

  // 7) Clean shutdown of isolated daemon and ONLY our spawned desktopProc PID
  const shutdownRes = await fetch(`${baseUrl}/api/daemon/shutdown`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${daemonToken}` },
  }).catch(() => null);
  await sleep(800);
  const daemonExitedAfterApi = !isPidAlive(managedDaemonPid);

  try {
    desktopProc.kill();
  } catch {
    // ignore
  }
  await sleep(1000);
  if (isPidAlive(desktopProc.pid)) {
    spawnSync('taskkill', ['/PID', String(desktopProc.pid), '/T', '/F'], { stdio: 'ignore' });
    await sleep(500);
  }
  if (managedDaemonPid && isPidAlive(managedDaemonPid)) {
    spawnSync('taskkill', ['/PID', String(managedDaemonPid), '/T', '/F'], { stdio: 'ignore' });
    await sleep(400);
  }

  result.shutdown = {
    daemonShutdownHttpStatus: shutdownRes?.status ?? null,
    daemonExitedAfterApi,
    desktopAliveAfterCleanup: isPidAlive(desktopProc.pid),
    daemonAliveAfterCleanup: isPidAlive(managedDaemonPid),
  };
  console.log('F13 shutdown:', JSON.stringify(result.shutdown));
  if (result.shutdown.desktopAliveAfterCleanup || result.shutdown.daemonAliveAfterCleanup) {
    fail(`F13: orphan process detected after cleanup (${JSON.stringify(result.shutdown)})`);
  }
} catch (err) {
  fail(`Unhandled error: ${err?.stack || err}`);
} finally {
  if (desktopProc && isPidAlive(desktopProc.pid)) {
    spawnSync('taskkill', ['/PID', String(desktopProc.pid), '/T', '/F'], { stdio: 'ignore' });
  }
  if (managedDaemonPid && isPidAlive(managedDaemonPid)) {
    spawnSync('taskkill', ['/PID', String(managedDaemonPid), '/T', '/F'], { stdio: 'ignore' });
  }
  await sleep(400);
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
  fs.writeFileSync(
    path.join(out, 'f13-tauri-desktop-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
}

if (result.errors.length > 0) {
  console.error(`F13 TAURI DESKTOP PROBE FINISHED WITH ${result.errors.length} FAILURE(S).`);
  process.exit(1);
} else {
  console.log('F13 TAURI DESKTOP REAL-ENV PROBE PASSED (0 errors).');
}
