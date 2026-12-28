import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCli, spawnCli } from './cli-runner.mjs';
import { createDaemonHttpClient } from './http-client.mjs';
import { CLI_BIN, FAKE_BINS, REPO_ROOT } from './paths.mjs';
import { collectDescendantPids, isProcessFullyReaped, sleep } from './proc-inspector.mjs';
import { killProcessTree } from './resource-tracker.mjs';
import { openStateDb } from './sqlite-inspector.mjs';
import { createTestWorld } from './temp-env.mjs';
import { connectWs } from './ws-client.mjs';

function buildDaemonEnv({
  stateDir,
  fakeHome,
  fakeCliStateDir,
  host,
  port,
  supervisorBackend,
  useFakeClis,
  binOverrides,
  omitStateDirEnv,
  env,
}) {
  const cleanBase = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === 'NODE_OPTIONS') continue;
    if (k.startsWith('AGENT_DELEGATE_')) continue;
    if (k.startsWith('FAKE_CLI_')) continue;
    cleanBase[k] = v;
  }

  if (fakeHome) {
    cleanBase.HOME = fakeHome;
    if (process.platform === 'win32') {
      cleanBase.USERPROFILE = fakeHome;
    }
  }
  if (stateDir && !omitStateDirEnv) {
    cleanBase.AGENT_DELEGATE_STATE_DIR = stateDir;
  }
  if (host !== undefined) {
    cleanBase.AGENT_DELEGATE_HOST = String(host);
  }
  if (port !== undefined) {
    cleanBase.AGENT_DELEGATE_PORT = String(port);
  }
  if (supervisorBackend !== undefined) {
    cleanBase.AGENT_DELEGATE_SUPERVISOR_BACKEND = String(supervisorBackend);
  }

  if (useFakeClis !== false) {
    cleanBase.AGENT_DELEGATE_CLAUDE_BIN = binOverrides?.claude ?? FAKE_BINS.claude;
    cleanBase.AGENT_DELEGATE_CODEX_BIN = binOverrides?.codex ?? FAKE_BINS.codex;
    cleanBase.AGENT_DELEGATE_OPENCODE_BIN = binOverrides?.opencode ?? FAKE_BINS.opencode;
    cleanBase.AGENT_DELEGATE_PI_BIN = binOverrides?.pi ?? FAKE_BINS.pi;
    cleanBase.AGENT_DELEGATE_ANTIGRAVITY_BIN =
      binOverrides?.antigravity ?? binOverrides?.agy ?? FAKE_BINS.agy;
    // Wave 1 fake-CLI E2E suites exercise fake-pi in non-strict JSON legacy mode unless overridden via env.
    cleanBase.AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE = '1';
    const resolvedFakeCliStateDir =
      fakeCliStateDir ?? (fakeHome ? path.join(fakeHome, '.fake-cli-state') : null);
    if (resolvedFakeCliStateDir) {
      cleanBase.FAKE_CLI_STATE_DIR = resolvedFakeCliStateDir;
    }
  } else if (binOverrides) {
    if (binOverrides.claude) cleanBase.AGENT_DELEGATE_CLAUDE_BIN = binOverrides.claude;
    if (binOverrides.codex) cleanBase.AGENT_DELEGATE_CODEX_BIN = binOverrides.codex;
    if (binOverrides.opencode) cleanBase.AGENT_DELEGATE_OPENCODE_BIN = binOverrides.opencode;
    if (binOverrides.pi) cleanBase.AGENT_DELEGATE_PI_BIN = binOverrides.pi;
    if (binOverrides.antigravity || binOverrides.agy) {
      cleanBase.AGENT_DELEGATE_ANTIGRAVITY_BIN = binOverrides.antigravity ?? binOverrides.agy;
    }
  }

  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined || v === null) {
      delete cleanBase[k];
    } else {
      cleanBase[k] = String(v);
    }
  }

  return cleanBase;
}

export async function startDaemon(options = {}) {
  const {
    stateDir,
    fakeHome,
    fakeCliStateDir,
    host = '127.0.0.1',
    port = 0,
    supervisorBackend,
    useFakeClis = true,
    binOverrides = {},
    env = {},
    omitStateDirEnv = false,
    omitStateDirFlag = false,
    umask,
    extraArgs = [],
    startupTimeoutMs = 15_000,
    entrypointBin = CLI_BIN,
    cwd = REPO_ROOT,
    tracker,
  } = options;

  if (!entrypointBin || !fs.existsSync(entrypointBin)) {
    const err = new Error(`Daemon entrypoint binary does not exist: ${entrypointBin}`);
    err.isMissingEntrypoint = true;
    err.code = 'ENOENT';
    err.stdout = '';
    err.stderr = err.message;
    throw err;
  }

  const effectiveStateDir =
    stateDir || (fakeHome ? path.join(fakeHome, '.local/state/agent-delegate-v2') : null);

  const daemonEnv = buildDaemonEnv({
    stateDir,
    fakeHome,
    fakeCliStateDir,
    host,
    port,
    supervisorBackend,
    useFakeClis,
    binOverrides,
    omitStateDirEnv,
    env,
  });

  const cliArgs = ['daemon', 'serve', '--port', String(port), '--host', String(host)];
  if (stateDir && !omitStateDirFlag) {
    cliArgs.push('--state-dir', stateDir);
  }
  cliArgs.push(...extraArgs);

  let spawnCmd = process.execPath;
  let spawnArgs = ['--disable-warning=ExperimentalWarning', entrypointBin, ...cliArgs];

  if (umask !== undefined && umask !== null && process.platform !== 'win32') {
    const octalStr = typeof umask === 'number' ? umask.toString(8).padStart(4, '0') : String(umask);
    spawnCmd = '/bin/sh';
    spawnArgs = [
      '-c',
      `umask ${octalStr} && exec "$@"`,
      'sh',
      process.execPath,
      '--disable-warning=ExperimentalWarning',
      entrypointBin,
      ...cliArgs,
    ];
  }

  const child = spawn(spawnCmd, spawnArgs, {
    cwd,
    env: daemonEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (tracker) {
    tracker.trackProcess(child, { label: 'daemon-serve' });
  }

  let stdout = '';
  let stderr = '';
  let lineCarry = '';
  let readinessInfo = null;
  let exitInfo = null;
  let childExitInfo = null;
  let resolveExit;
  const exitPromise = new Promise((r) => {
    resolveExit = r;
  });
  let resolveChildExit;
  const childExitPromise = new Promise((r) => {
    resolveChildExit = r;
  });

  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    lineCarry += chunk;
    let nlIdx;
    while ((nlIdx = lineCarry.indexOf('\n')) >= 0) {
      const line = lineCarry.slice(0, nlIdx).trim();
      lineCarry = lineCarry.slice(nlIdx + 1);
      if (!line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.status === 'listening' && Number(parsed.port) > 0) {
          readinessInfo = parsed;
        }
      } catch {}
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  child.on('error', (spawnErr) => {
    if (!exitInfo) {
      exitInfo = {
        exitCode: null,
        signal: null,
        spawnError: spawnErr,
        stdout,
        stderr: stderr || spawnErr.message,
      };
      if (!childExitInfo) {
        childExitInfo = exitInfo;
        resolveChildExit(childExitInfo);
      }
      resolveExit(exitInfo);
    }
  });

  child.on('exit', (code, signal) => {
    childExitInfo = { exitCode: code, signal, stdout, stderr };
    resolveChildExit(childExitInfo);
  });

  child.on('close', (code, signal) => {
    exitInfo = { exitCode: code, signal, stdout, stderr };
    if (!childExitInfo) {
      childExitInfo = exitInfo;
      resolveChildExit(childExitInfo);
    }
    if (tracker && child.pid) {
      tracker.processes.delete(child.pid);
    }
    resolveExit(exitInfo);
  });

  const startedAt = Date.now();
  const deadline = startedAt + startupTimeoutMs;
  let pollTick = 0;
  while (Date.now() < deadline) {
    if (exitInfo || childExitInfo) {
      if (!exitInfo) {
        await Promise.race([exitPromise, sleep(100)]);
      }
      const info = exitInfo || childExitInfo;
      if (!exitInfo) {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
      }
      const err = new Error(
        `Daemon exited before listening (code=${info.exitCode}, signal=${info.signal}).\nstdout: ${stdout}\nstderr: ${stderr}`,
      );
      err.exitCode = info.exitCode;
      err.signal = info.signal;
      err.stdout = stdout;
      err.stderr = stderr;
      throw err;
    }

    if (readinessInfo) {
      break;
    }

    pollTick += 1;
    // Defer polling daemon.json until stdout readiness has had ample time,
    // avoiding Windows read-lock EPERM contention during writePrivateFileAtomic rename.
    if (effectiveStateDir && Date.now() - startedAt >= 2_500 && pollTick % 8 === 0) {
      const daemonJsonPath = path.join(effectiveStateDir, 'daemon.json');
      if (fs.existsSync(daemonJsonPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(daemonJsonPath, 'utf8'));
          if (parsed && parsed.pid === child.pid && Number(parsed.port) > 0) {
            readinessInfo = {
              status: 'listening',
              host: parsed.host || host,
              port: Number(parsed.port),
              pid: Number(parsed.pid),
              stateDir: effectiveStateDir,
            };
            break;
          }
        } catch {}
      }
    }

    await sleep(25);
  }

  if (!readinessInfo) {
    const preTimeoutDescendants = child.pid ? collectDescendantPids(child.pid) : [];
    const reapTree = (targetPid, opts) =>
      tracker ? tracker.killProcessTree(targetPid, opts) : killProcessTree(targetPid, opts);
    if (child.pid) {
      await reapTree(child.pid, { graceMs: 200 });
    } else {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
    for (const descPid of preTimeoutDescendants) {
      if (!isProcessFullyReaped(descPid)) {
        await reapTree(descPid, { graceMs: 150 });
      }
    }
    try {
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {}
    await Promise.race([exitPromise, childExitPromise, sleep(300)]);
    if (tracker && child.pid) {
      tracker.processes.delete(child.pid);
    }
    const err = new Error(
      `Daemon did not emit listening readiness within ${startupTimeoutMs}ms.\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
    err.timedOut = true;
    err.stdout = stdout;
    err.stderr = stderr;
    throw err;
  }

  const boundHost = readinessInfo.host || host;
  const boundPort = Number(readinessInfo.port);
  const resolvedStateDir = readinessInfo.stateDir || effectiveStateDir;

  const readToken = () => {
    const tokenPath = path.join(resolvedStateDir, 'daemon_token');
    return fs.readFileSync(tokenPath, 'utf8').trim();
  };

  const readDaemonJson = () => {
    const jsonPath = path.join(resolvedStateDir, 'daemon.json');
    return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  };

  const httpClient = createDaemonHttpClient({
    host: boundHost,
    port: boundPort,
    getToken: readToken,
    tracker,
  });

  const handle = {
    pid: Number(readinessInfo.pid || child.pid),
    host: boundHost,
    port: boundPort,
    stateDir: resolvedStateDir,
    fakeHome,
    readinessInfo,
    child,
    http: httpClient,
    getStdout: () => stdout,
    getStderr: () => stderr,
    readToken,
    readDaemonJson,
    connectWs(wsOpts = {}) {
      const hasExplicitToken = wsOpts.token !== undefined;
      const hasExplicitAuthHeader = Object.entries(wsOpts.headers || {}).some(
        ([k, v]) => k.toLowerCase() === 'authorization' && v !== undefined,
      );
      const shouldDefaultToken =
        !wsOpts.omitAuth &&
        !hasExplicitToken &&
        wsOpts.authorizationHeader === undefined &&
        !hasExplicitAuthHeader;
      return connectWs({
        host: boundHost,
        port: boundPort,
        tracker,
        ...wsOpts,
        ...(shouldDefaultToken ? { token: readToken() } : {}),
      });
    },
    runCli(args, cliOpts = {}) {
      return runCli(args, {
        stateDir: resolvedStateDir,
        cliBin: entrypointBin,
        tracker,
        ...cliOpts,
        env: {
          ...(fakeHome
            ? { HOME: fakeHome, ...(process.platform === 'win32' ? { USERPROFILE: fakeHome } : {}) }
            : {}),
          ...(cliOpts.env || {}),
        },
      });
    },
    spawnCli(args, cliOpts = {}) {
      return spawnCli(args, {
        stateDir: resolvedStateDir,
        cliBin: entrypointBin,
        tracker,
        ...cliOpts,
        env: {
          ...(fakeHome
            ? { HOME: fakeHome, ...(process.platform === 'win32' ? { USERPROFILE: fakeHome } : {}) }
            : {}),
          ...(cliOpts.env || {}),
        },
      });
    },
    openDb(dbOpts = {}) {
      return openStateDb(resolvedStateDir, { tracker, ...dbOpts });
    },
    async latestSeqId() {
      const res = await httpClient.getHealth();
      assert.equal(
        res.status,
        200,
        `Expected 200 from /api/health, got ${res.status}: ${res.text}`,
      );
      return Number(res.json?.latestSeqId ?? 0);
    },
    async stop({ signal = 'SIGTERM', graceMs = 4_000 } = {}) {
      if (exitInfo) return exitInfo;
      if (childExitInfo && isProcessFullyReaped(child.pid)) {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
        return {
          exitCode: childExitInfo.exitCode,
          signal: childExitInfo.signal,
          stdout,
          stderr,
        };
      }
      const preStopDescendants = child.pid ? collectDescendantPids(child.pid) : [];
      try {
        child.kill(signal);
      } catch {}
      const raced = await Promise.race([
        exitPromise,
        childExitPromise.then(() =>
          Promise.race([exitPromise, sleep(Math.min(graceMs, 250)).then(() => null)]),
        ),
        sleep(graceMs).then(() => null),
      ]);
      const reapTree = (targetPid, opts) =>
        tracker ? tracker.killProcessTree(targetPid, opts) : killProcessTree(targetPid, opts);
      if (raced) {
        for (const descPid of preStopDescendants) {
          if (!isProcessFullyReaped(descPid)) {
            await reapTree(descPid, { graceMs: 150 });
          }
        }
        return raced;
      }
      if (child.pid) {
        await reapTree(child.pid, { graceMs: 300 });
      } else {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
      for (const descPid of preStopDescendants) {
        if (!isProcessFullyReaped(descPid)) {
          await reapTree(descPid, { graceMs: 150 });
        }
      }
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {}
      const settled = await Promise.race([
        exitPromise,
        childExitPromise,
        sleep(300).then(() => null),
      ]);
      if (tracker && child.pid) {
        tracker.processes.delete(child.pid);
      }
      return {
        exitCode: settled?.exitCode ?? exitInfo?.exitCode ?? childExitInfo?.exitCode ?? null,
        signal: settled?.signal ?? exitInfo?.signal ?? childExitInfo?.signal ?? null,
        stdout,
        stderr,
      };
    },
    async kill9() {
      if (exitInfo) return exitInfo;
      if (childExitInfo && isProcessFullyReaped(child.pid)) {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
        return {
          exitCode: childExitInfo.exitCode,
          signal: childExitInfo.signal,
          stdout,
          stderr,
        };
      }
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {}
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {}
      const info = await Promise.race([
        childExitPromise,
        exitPromise,
        sleep(1500).then(() => ({ exitCode: null, signal: 'SIGKILL', stdout, stderr })),
      ]);
      const waitDeadline = Date.now() + 2000;
      while (Date.now() < waitDeadline && !isProcessFullyReaped(child.pid)) {
        await sleep(20);
      }
      if (tracker && child.pid) {
        tracker.processes.delete(child.pid);
      }
      return {
        exitCode: info?.exitCode ?? childExitInfo?.exitCode ?? exitInfo?.exitCode ?? null,
        signal: info?.signal ?? childExitInfo?.signal ?? exitInfo?.signal ?? 'SIGKILL',
        stdout,
        stderr,
      };
    },
    async restart(overrides = {}) {
      await handle.stop();
      return startDaemon({
        ...options,
        stateDir: resolvedStateDir,
        ...overrides,
      });
    },
  };

  return handle;
}

const FATAL_LOAD_ERROR_RE = /Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError/;

export async function expectDaemonStartupFailure(options = {}) {
  try {
    const daemon = await startDaemon({ startupTimeoutMs: 6_000, ...options });
    await daemon.stop();
    assert.fail(`Expected daemon startup to fail, but it started listening on port ${daemon.port}`);
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    if (err?.isMissingEntrypoint) {
      throw err;
    }
    if (err?.timedOut) {
      throw new Error(
        `Expected daemon startup to fail fast with non-zero exit, but it timed out:\n${err.message}`,
        { cause: err },
      );
    }
    if (!Number.isInteger(err?.exitCode) || err.exitCode === 0) {
      throw new Error(
        `Expected daemon startup failure with non-zero integer exitCode, got exitCode=${String(err?.exitCode)}, signal=${String(err?.signal)}: ${err?.message || err}`,
        { cause: err },
      );
    }
    if (FATAL_LOAD_ERROR_RE.test(err.stderr || '') || FATAL_LOAD_ERROR_RE.test(err.message || '')) {
      throw new Error(
        `Daemon failed due to module/syntax load error instead of startup validation (exitCode=${err.exitCode}):\n${err.stderr || err.message}`,
        { cause: err },
      );
    }
    return {
      exitCode: err.exitCode,
      signal: err.signal ?? null,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? '',
    };
  }
}

export async function withFreshDaemon(optionsOrFn, maybeFn) {
  const options = typeof optionsOrFn === 'function' ? {} : optionsOrFn || {};
  const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;

  const world = createTestWorld({
    label: options.label || 'fresh-daemon',
    preCreateStateDir: Boolean(options.preCreateStateDir),
  });

  let daemon = null;
  try {
    daemon = await startDaemon({
      stateDir: options.stateDir !== undefined ? options.stateDir : world.stateDir,
      fakeHome: options.fakeHome !== undefined ? options.fakeHome : world.fakeHome,
      fakeCliStateDir: path.join(world.rootDir, 'fake-cli-state'),
      tracker: world.tracker,
      ...options,
    });
    return await fn(daemon, world);
  } finally {
    if (daemon) {
      try {
        await daemon.stop();
      } catch {}
    }
    await world.cleanup();
  }
}

export function createSuiteDaemon(options = {}) {
  let world = null;
  let daemon = null;

  return {
    get world() {
      return world;
    },
    get daemon() {
      return daemon;
    },
    async start() {
      world = createTestWorld({
        label: options.label || 'suite-daemon',
        preCreateStateDir: Boolean(options.preCreateStateDir),
      });
      try {
        daemon = await startDaemon({
          stateDir: world.stateDir,
          fakeHome: world.fakeHome,
          fakeCliStateDir: path.join(world.rootDir, 'fake-cli-state'),
          tracker: world.tracker,
          ...options,
        });
        return daemon;
      } catch (err) {
        try {
          await world.cleanup();
        } catch {}
        world = null;
        daemon = null;
        throw err;
      }
    },
    async stop() {
      if (daemon) {
        try {
          await daemon.stop();
        } catch {}
        daemon = null;
      }
      if (world) {
        await world.cleanup();
        world = null;
      }
    },
  };
}
