#!/usr/bin/env node
/**
 * One-shot real-Tauri Settings E2E runner.
 *
 *   1. stops any desktop instance previously started from THIS worktree (never touches other installs)
 *   2. rebuilds the web client and the Tauri debug binary (skippable with --skip-build)
 *   3. launches the real desktop app against an ISOLATED state dir + dedicated WebView2 user data dir
 *      with WebView2 remote debugging enabled
 *   4. runs scripts/desktop-e2e/settings-e2e.mjs against the live window
 *   5. tears the app down again
 *
 * Usage:
 *   node scripts/desktop-e2e/run-desktop-e2e.mjs [--out <dir>] [--theme light|dark|both]
 *        [--plan scripts/desktop-e2e/settings-plan.json] [--skip-build] [--state-dir <dir>] [--port 9333]
 *        [--keep-open]
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..', '..');
const isWindows = process.platform === 'win32';

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
const outDir = path.resolve(arg('--out', path.join(repoRoot, '..', 'e2e-evidence', 'run')));
const themeArg = arg('--theme', 'both');
const themes = themeArg === 'both' ? ['light', 'dark'] : [themeArg];
const planPath = arg('--plan', path.join(scriptDir, 'settings-plan.json'));
const skipBuild = argv.includes('--skip-build');
const keepOpen = argv.includes('--keep-open');
const port = Number(arg('--port', '9333'));
const stateDir = path.resolve(arg('--state-dir', path.join(repoRoot, '..', 'e2e-state')));
const webviewDir = path.resolve(arg('--webview-dir', path.join(repoRoot, '..', 'e2e-webview2')));
const exePath = path.join(repoRoot, 'packages/desktop/src-tauri/target/debug/agent-delegate-desktop.exe');

mkdirSync(outDir, { recursive: true });
mkdirSync(webviewDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', shell: isWindows, cwd: repoRoot, ...opts });
  if (res.status !== 0) {
    throw new Error(`command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function stopDesktopFromThisWorktree() {
  if (!isWindows) {
    spawnSync('pkill', ['-f', exePath], { stdio: 'ignore' });
    return;
  }
  const ps = `Get-CimInstance Win32_Process -Filter "Name='agent-delegate-desktop.exe'" | Where-Object { $_.ExecutablePath -like '${repoRoot.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
  spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore' });
}

function stopDaemonOfStateDir() {
  const file = path.join(stateDir, 'daemon.json');
  if (!existsSync(file)) return;
  try {
    const info = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof info.pid === 'number') process.kill(info.pid);
  } catch { /* already gone */ }
}

async function waitForCdp(p, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${p}/json/list`);
      const list = await res.json();
      if (list.some((t) => t.type === 'page')) return true;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('WebView2 CDP endpoint did not come up');
    await sleep(500);
  }
}

let child = null;
let exitCode = 0;
try {
  stopDesktopFromThisWorktree();
  const staleDaemon = path.join(stateDir, 'daemon.json');
  if (existsSync(staleDaemon)) {
    stopDaemonOfStateDir();
    rmSync(staleDaemon, { force: true });
  }
  await sleep(1000);

  if (!skipBuild) {
    console.log('[e2e] building web client...');
    run('pnpm', ['--filter', '@agent-delegate/web', 'build']);
    console.log('[e2e] building desktop debug binary...');
    run('cargo', ['build', '--manifest-path', path.join(repoRoot, 'packages/desktop/src-tauri/Cargo.toml')]);
  }
  if (!existsSync(exePath)) throw new Error(`desktop binary missing: ${exePath}`);

  console.log('[e2e] launching real Tauri app...');
  child = spawn(exePath, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_DELEGATE_STATE_DIR: stateDir,
      WEBVIEW2_USER_DATA_FOLDER: webviewDir,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`,
    },
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  await waitForCdp(port);
  await sleep(2500);

  for (const theme of themes) {
    const themeOut = path.join(outDir, theme);
    const args = [path.join(scriptDir, 'settings-e2e.mjs'), '--port', String(port), '--out', themeOut, '--theme', theme];
    if (existsSync(planPath)) args.push('--plan', planPath);
    const res = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: repoRoot });
    if (res.status !== 0) exitCode = 1;
  }
} catch (err) {
  console.error('[e2e] runner error:', err);
  exitCode = 1;
} finally {
  if (!keepOpen) {
    stopDesktopFromThisWorktree();
    stopDaemonOfStateDir();
  }
}
process.exit(exitCode);
