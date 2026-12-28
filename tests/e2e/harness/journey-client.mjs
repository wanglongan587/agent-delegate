import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeHunkId, parsePlanDiffToScopedDiff } from '../../../packages/contracts/dist/index.js';
import {
  CLI_BIN,
  FAKE_BINS,
  REPO_ROOT,
  ResourceTracker,
  TEST_HARNESS_DIR,
  assertCleanCliResult,
  collectDescendantPids,
  connectWs,
  isProcessFullyReaped,
  rawHttpRequest,
  runCli,
  sleep,
  startDaemon,
} from './index.mjs';

export {
  CLI_BIN,
  FAKE_BINS,
  REPO_ROOT,
  TEST_HARNESS_DIR,
  assertCleanCliResult,
  isProcessFullyReaped,
  sleep,
};

export const WEB_DIST_INDEX = path.join(REPO_ROOT, 'packages/web/dist/index.js');
export const WEB_CLIENT_DIST_DIR = path.join(REPO_ROOT, 'packages/web/dist/client');
export const WEB_CLIENT_INDEX_HTML = path.join(WEB_CLIENT_DIST_DIR, 'index.html');

const STRIP_HOST_ENV_KEYS = [
  'NODE_OPTIONS',
  'CODEX_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'PI_CODING_AGENT_DIR',
  'CLAUDE_CONFIG_DIR',
  'AGENT_DELEGATE_AGY_BIN',
  'GEMINI_API_KEY',
  'AGY_ADC_AUTH',
  'AGENT_DELEGATE_DAEMON_TOKEN',
  'DAEMON_TOKEN',
  'AGENT_DELEGATE_WEB_DIST_DIR',
  'FAKE_CLI_SCENARIO',
  'FAKE_CLI_SCENARIO_FILE',
];

function writePrivateJson(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // Best-effort on platforms without POSIX chmod semantics.
    }
  }
  return filePath;
}

function resolveExecutableDir(binName) {
  const probeCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(probeCmd, [binName], { encoding: 'utf8' });
  if (res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim().length > 0) {
    const firstLine = res.stdout.trim().split(/\r?\n/, 1)[0]?.trim();
    if (firstLine) {
      return path.dirname(firstLine);
    }
  }
  return null;
}

function buildIsolatedPath(fakeBinDir) {
  const dirs = [fakeBinDir, TEST_HARNESS_DIR, path.dirname(process.execPath)];
  const gitDir = resolveExecutableDir('git');
  if (gitDir) {
    dirs.push(gitDir);
  }
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    for (const winDir of [
      path.join(systemRoot, 'System32'),
      systemRoot,
      path.join(systemRoot, 'System32', 'Wbem'),
    ]) {
      if (fs.existsSync(winDir)) {
        dirs.push(winDir);
      }
    }
  } else {
    for (const sysDir of ['/usr/local/bin', '/usr/bin', '/bin']) {
      if (fs.existsSync(sysDir)) {
        dirs.push(sysDir);
      }
    }
  }
  return [...new Set(dirs)].join(path.delimiter);
}

function createFakeCliBinDir(rootDir) {
  const fakeBinDir = path.join(rootDir, 'fake-bin');
  fs.mkdirSync(fakeBinDir, { recursive: true, mode: 0o700 });
  const mapping = [
    ['claude', FAKE_BINS.claude],
    ['codex', FAKE_BINS.codex],
    ['opencode', FAKE_BINS.opencode],
    ['pi', FAKE_BINS.pi],
    ['agy', FAKE_BINS.agy],
  ];
  for (const [cmd, target] of mapping) {
    if (process.platform === 'win32') {
      const cmdShimPath = path.join(fakeBinDir, `${cmd}.cmd`);
      fs.writeFileSync(
        cmdShimPath,
        `@echo off\r\n"${process.execPath}" "${target}" %*\r\n`,
        'utf8',
      );
      continue;
    }
    const linkPath = path.join(fakeBinDir, cmd);
    try {
      fs.symlinkSync(target, linkPath);
    } catch (err) {
      // Fallback on platforms where symlink requires elevation: copy executable stub.
      if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
        fs.copyFileSync(target, linkPath);
        fs.chmodSync(linkPath, 0o755);
      } else {
        throw err;
      }
    }
  }
  return fakeBinDir;
}

function execGitChecked(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH || (process.platform === 'win32' ? '' : '/usr/bin:/bin'),
      ...(process.platform === 'win32'
        ? {
            SystemRoot: process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
            ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
            PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
            ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
            ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
          }
        : {}),
      GIT_AUTHOR_NAME: 'Wave2 E2E',
      GIT_AUTHOR_EMAIL: 'wave2-e2e@agent-delegate.local',
      GIT_COMMITTER_NAME: 'Wave2 E2E',
      GIT_COMMITTER_EMAIL: 'wave2-e2e@agent-delegate.local',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

export function createWave2GitRepo(
  tracker,
  {
    label = 'repo',
    branch = 'main',
    files = {
      'README.md': '# Wave2 E2E Repository\n',
      'src/index.ts': 'export const wave2 = true;\n',
    },
  } = {},
) {
  const rootParent = fs.mkdtempSync(path.join(os.tmpdir(), `ad-w2-${label}-`));
  tracker.trackTempDir(rootParent);
  const repoDir = path.join(rootParent, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const initRes = spawnSync('git', ['init', '-b', branch], { cwd: repoDir, encoding: 'utf8' });
  if (initRes.status !== 0) {
    execGitChecked(repoDir, ['init']);
    execGitChecked(repoDir, ['checkout', '-b', branch]);
  }
  execGitChecked(repoDir, ['config', 'user.name', 'Wave2 E2E']);
  execGitChecked(repoDir, ['config', 'user.email', 'wave2-e2e@agent-delegate.local']);

  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execGitChecked(repoDir, ['add', '-A']);
  execGitChecked(repoDir, ['commit', '-m', 'chore: initial wave2 baseline']);
  const headCommit = execGitChecked(repoDir, ['rev-parse', 'HEAD']).trim();

  return {
    repoDir,
    headCommit,
    git(args) {
      return execGitChecked(repoDir, args);
    },
    writeFile(relPath, content) {
      const abs = path.join(repoDir, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      return abs;
    },
    readFile(relPath) {
      return fs.readFileSync(path.join(repoDir, relPath), 'utf8');
    },
    exists(relPath) {
      return fs.existsSync(path.join(repoDir, relPath));
    },
    statusPorcelain() {
      return execGitChecked(repoDir, ['status', '--porcelain']);
    },
  };
}

export async function waitUntil(
  predicate,
  { timeoutMs = 20_000, intervalMs = 40, message = 'Condition timed out' } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) {
        return val;
      }
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const detail = lastErr instanceof Error ? ` (last error: ${lastErr.message})` : '';
  throw new Error(`${message} within ${timeoutMs}ms${detail}`);
}

export function createIsolatedWave2World({
  label = 'world',
  seedAuth = true,
  initialScenario = null,
  env = {},
} = {}) {
  const tracker = new ResourceTracker(`w2-${label}`);
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `ad-w2-${label}-`));
  tracker.trackTempDir(rootDir);

  const fakeHome = path.join(rootDir, 'home');
  const xdgConfigHome = path.join(fakeHome, '.config');
  const xdgStateHome = path.join(fakeHome, '.local', 'state');
  const isolatedTmp = path.join(rootDir, 'tmp');
  const stateDir = path.join(rootDir, 'state');
  const fakeCliStateDir = path.join(rootDir, 'fake-cli-state');
  const scenarioFilePath = path.join(rootDir, 'scenario.json');

  fs.mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(xdgConfigHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(xdgStateHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(isolatedTmp, { recursive: true, mode: 0o700 });
  fs.mkdirSync(fakeCliStateDir, { recursive: true, mode: 0o700 });

  const fakeBinDir = createFakeCliBinDir(rootDir);

  if (seedAuth) {
    writePrivateJson(path.join(fakeHome, '.codex/auth.json'), { token: 'fake-codex-token' });
    writePrivateJson(path.join(fakeHome, '.claude/.credentials.json'), {
      claudeAiOauth: { accessToken: 'fake-claude-token' },
    });
    writePrivateJson(path.join(fakeHome, '.pi/agent/auth.json'), {
      anthropic: { type: 'api_key', key: 'fake-pi-key' },
    });
    writePrivateJson(path.join(fakeHome, '.pi/agent/models.json'), {
      providers: {
        anthropic: { models: [{ id: 'claude-sonnet-4-5' }] },
        openai: { models: [{ id: 'gpt-5-codex' }] },
      },
    });
    writePrivateJson(path.join(fakeHome, '.local/share/opencode/auth.json'), {
      anthropic: { type: 'api', key: 'fake-opencode-key' },
    });
    writePrivateJson(path.join(fakeHome, '.gemini/antigravity-cli/auth.json'), {
      token: 'fake-agy-token',
    });
  }

  if (initialScenario !== null) {
    writePrivateJson(scenarioFilePath, initialScenario);
  }

  const baseEnv = {
    PATH: buildIsolatedPath(fakeBinDir),
    HOME: fakeHome,
    ...(process.platform === 'win32'
      ? {
          USERPROFILE: fakeHome,
          SystemRoot: process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
          ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
          PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
        }
      : {}),
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_STATE_HOME: xdgStateHome,
    TMPDIR: isolatedTmp,
    TMP: isolatedTmp,
    TEMP: isolatedTmp,
    AGENT_DELEGATE_STATE_DIR: stateDir,
    FAKE_CLI_STATE_DIR: fakeCliStateDir,
    AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS.claude,
    AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
    AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
    AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
    AGENT_DELEGATE_ANTIGRAVITY_BIN: FAKE_BINS.agy,
    AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group',
    FAKE_CLI_SCENARIO_FILE: scenarioFilePath,
    ...env,
  };

  for (const key of STRIP_HOST_ENV_KEYS) {
    if (!(key in env) && key !== 'FAKE_CLI_SCENARIO_FILE') {
      delete baseEnv[key];
    }
  }

  return {
    tracker,
    rootDir,
    fakeHome,
    xdgConfigHome,
    xdgStateHome,
    isolatedTmp,
    stateDir,
    fakeCliStateDir,
    fakeBinDir,
    scenarioFilePath,
    env: baseEnv,
    setScenario(scenarioObj) {
      writePrivateJson(scenarioFilePath, scenarioObj);
    },
    createGitRepo(opts = {}) {
      return createWave2GitRepo(tracker, opts);
    },
    async cleanup() {
      await tracker.cleanup();
    },
  };
}

export async function startWave2Daemon({
  label = 'daemon',
  seedAuth = true,
  initialScenario = null,
  webDistDir,
  env = {},
  startupTimeoutMs = 20_000,
} = {}) {
  const world = createIsolatedWave2World({
    label,
    seedAuth,
    initialScenario,
    env: {
      ...(webDistDir !== undefined ? { AGENT_DELEGATE_WEB_DIST_DIR: webDistDir } : {}),
      ...env,
    },
  });

  const wsCollectors = new Set();
  let daemon = null;
  let disposed = false;

  try {
    daemon = await startDaemon({
      stateDir: world.stateDir,
      fakeHome: world.fakeHome,
      host: '127.0.0.1',
      port: 0,
      supervisorBackend: 'process_group',
      useFakeClis: true,
      env: world.env,
      tracker: world.tracker,
      startupTimeoutMs,
    });
  } catch (err) {
    await world.cleanup();
    throw err;
  }

  const token = daemon.readToken();
  const baseUrl = `http://${daemon.host}:${daemon.port}`;

  const api = async (
    method,
    urlPath,
    body,
    { headers = {}, omitAuth = false, hostHeader, originHeader, timeoutMs = 15_000 } = {},
  ) => {
    const reqHeaders = { ...headers };
    if (!omitAuth && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'authorization')) {
      reqHeaders.Authorization = `Bearer ${token}`;
    }
    return rawHttpRequest({
      connectHost: daemon.host,
      connectPort: daemon.port,
      method,
      path: urlPath,
      headers: reqHeaders,
      hostHeader,
      originHeader,
      body,
      timeoutMs,
      tracker: world.tracker,
    });
  };

  const rawHttp = (opts = {}) =>
    rawHttpRequest({
      connectHost: daemon.host,
      connectPort: daemon.port,
      tracker: world.tracker,
      ...opts,
    });

  const connectWsFirstFrame = async ({
    afterSeq,
    authToken = token,
    omitAuth = false,
    wsPath = '/ws',
    hostHeader,
    originHeader,
    headers = {},
    timeoutMs = 8_000,
  } = {}) => {
    const ws = await connectWs({
      host: daemon.host,
      port: daemon.port,
      path: wsPath,
      omitAuth: true,
      hostHeader,
      originHeader,
      headers,
      timeoutMs,
      tracker: world.tracker,
    });
    if (ws.upgraded && !omitAuth) {
      ws.sendJson({
        type: 'auth',
        token: authToken,
        ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
      });
    }
    return ws;
  };

  const openWsReplayCollector = async ({ afterSeq = 0, waitMs = 10_000 } = {}) => {
    const ws = await connectWsFirstFrame({ afterSeq });
    assert.equal(ws.upgraded, true, `Expected WS upgrade 101, got ${ws.status}`);
    const replay = await ws.collectUntilReplayComplete(waitMs);
    const events = [...replay.events];
    const waiters = [];
    let closed = false;

    const notifyWaiters = (ev) => {
      for (let i = 0; i < waiters.length; i += 1) {
        const w = waiters[i];
        let matched;
        try {
          matched = Boolean(w.predicate(ev));
        } catch (err) {
          waiters.splice(i, 1);
          i -= 1;
          w.reject(err);
          continue;
        }
        if (matched) {
          waiters.splice(i, 1);
          i -= 1;
          w.resolve(ev);
        }
      }
    };

    const pumpPromise = (async () => {
      while (!closed && !ws.isClosed()) {
        try {
          const frame = await ws.nextFrame(2_000);
          const msg = frame.json;
          if (msg && msg.type === 'event' && msg.event) {
            events.push(msg.event);
            notifyWaiters(msg.event);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!closed && !ws.isClosed() && message.includes('timed out')) {
            continue;
          }
          break;
        }
      }
      while (waiters.length > 0) {
        const w = waiters.shift();
        w.reject(new Error('WS replay collector closed before matching event arrived'));
      }
    })();

    const collector = {
      ws,
      authenticatedFrame: replay.authenticatedFrame,
      truncatedFrame: replay.truncatedFrame,
      replayCompleteFrame: replay.replayCompleteFrame,
      replayedEvents: [...replay.events],
      events,
      waitForEvent(predicate, eventTimeoutMs = 15_000) {
        for (const ev of events) {
          if (predicate(ev)) {
            return Promise.resolve(ev);
          }
        }
        if (closed || ws.isClosed()) {
          return Promise.reject(new Error('WS collector already closed'));
        }
        return new Promise((resolve, reject) => {
          const entry = {
            predicate,
            resolve: (ev) => {
              clearTimeout(timer);
              resolve(ev);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          };
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) {
              waiters.splice(idx, 1);
            }
            reject(new Error(`Timed out after ${eventTimeoutMs}ms waiting for WS event`));
          }, eventTimeoutMs);
          waiters.push(entry);
        });
      },
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        wsCollectors.delete(collector);
        await ws.close(1000, 'collector_close');
        await pumpPromise;
      },
    };

    wsCollectors.add(collector);
    return collector;
  };

  const runUiCli = (extraArgs = [], cliOpts = {}) =>
    runCli(['ui', '--state-dir', world.stateDir, ...extraArgs], {
      stateDir: world.stateDir,
      omitStateDirFlag: true,
      env: world.env,
      tracker: world.tracker,
      ...cliOpts,
    });

  const dispose = async () => {
    if (disposed) {
      return;
    }
    disposed = true;
    const daemonPid = daemon.pid;
    const descendants = daemonPid ? collectDescendantPids(daemonPid) : [];

    for (const collector of [...wsCollectors]) {
      try {
        await collector.close();
      } catch (err) {
        process.stderr.write(`[journey-client] Warning closing WS collector: ${String(err)}\n`);
      }
    }

    try {
      await daemon.stop({ signal: 'SIGTERM', graceMs: 4_000 });
    } catch (err) {
      process.stderr.write(
        `[journey-client] Warning stopping daemon ${daemonPid}: ${String(err)}\n`,
      );
    }

    await world.cleanup();

    if (daemonPid && !isProcessFullyReaped(daemonPid)) {
      throw new Error(`Daemon PID ${daemonPid} was not reaped during dispose()`);
    }
    for (const descPid of descendants) {
      if (!isProcessFullyReaped(descPid)) {
        throw new Error(`Descendant PID ${descPid} was not reaped during dispose()`);
      }
    }
  };

  const preparePlanMergeGate = async (planId, opts = {}) => {
    const diffRes = await api('GET', `/api/plans/${planId}/diff`);
    assert.equal(diffRes.status, 200, `GET /api/plans/${planId}/diff failed: ${diffRes.text}`);
    const scoped = parsePlanDiffToScopedDiff('e2e', 'git', 'all_plan', diffRes.json);
    for (const file of scoped.files) {
      for (const hunk of file.hunks) {
        const decRes = await api(
          'POST',
          `/api/plans/${planId}/hunks/${encodeHunkId(hunk.hunkKey)}/decision`,
          {
            decision: 'accepted',
          },
        );
        assert.equal(decRes.status, 200, `Accept hunk failed: ${decRes.text}`);
      }
    }
    const reviewRes = await api('GET', `/api/plans/${planId}/review`);
    assert.equal(
      reviewRes.status,
      200,
      `GET /api/plans/${planId}/review failed: ${reviewRes.text}`,
    );
    return {
      expectedIntegrationHeadSha: reviewRes.json.mergeReadiness?.integrationHeadSha,
      expectedTargetHeadSha: reviewRes.json.mergeReadiness?.targetHeadSha,
      ...opts,
    };
  };

  return {
    pid: daemon.pid,
    host: daemon.host,
    port: daemon.port,
    baseUrl,
    token,
    stateDir: world.stateDir,
    fakeHome: world.fakeHome,
    isolatedTmp: world.isolatedTmp,
    scenarioFilePath: world.scenarioFilePath,
    env: world.env,
    world,
    daemon,
    setScenario: world.setScenario,
    createGitRepo: world.createGitRepo,
    api,
    preparePlanMergeGate,
    rawHttp,
    connectWsFirstFrame,
    openWsReplayCollector,
    runUiCli,
    waitUntil,
    dispose,
  };
}
