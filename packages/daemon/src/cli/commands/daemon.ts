import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DaemonStatusResponseSchema } from '@agent-delegate/contracts';
import { readDaemonInfo, removeDaemonInfoIfMatches } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import {
  assertOwnedByCurrentUid,
  getErrnoCode,
  isPosixPlatform,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
} from '../../config/fs-security.js';
import {
  ensureStateDirectories,
  resolveStatePaths,
  type StatePaths,
} from '../../config/state-paths.js';
import {
  formatHostForUrl,
  resolveListenConfig,
} from '../../security/loopback.js';
import { isDeadProcState, isPidAlive, readProcStat } from '../../supervisor/proc-identity.js';
import { DaemonHttpError, probeDaemonHealth, requestDaemonJson } from '../http-client.js';
import { sanitizeSecretText, writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';

const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_STOP_TIMEOUT_MS = 5000;
const DEFAULT_STOP_FALLBACK_SIGNAL_AFTER_MS = 3000;
const POLL_INTERVAL_MS = 25;
const MAX_CRASH_STDERR_BYTES = 4096;

function sanitizeStartupText(
  text: string,
  token: string | null,
  l2ApiKey?: string | null,
): string {
  const afterToken = sanitizeSecretText(text, token);
  const trimmedL2 = l2ApiKey?.trim();
  return trimmedL2 ? sanitizeSecretText(afterToken, trimmedL2) : afterToken;
}

const DEAD_PORT_ERRNO_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ECONNRESET',
]);

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isLiveNonZombiePid(pid: number): boolean {
  if (process.platform === 'linux') {
    const stat = readProcStat(pid);
    return stat !== null && !isDeadProcState(stat.state);
  }
  return isPidAlive(pid);
}

function isSameProcessAlive(pid: number, verifiedStartTicks: string | null): boolean {
  if (process.platform === 'linux') {
    const stat = readProcStat(pid);
    if (stat === null || isDeadProcState(stat.state)) {
      return false;
    }
    if (verifiedStartTicks !== null && stat.startTicks !== verifiedStartTicks) {
      return false;
    }
    return true;
  }
  return isPidAlive(pid);
}

function resolveStartTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env['AGENT_DELEGATE_START_TIMEOUT_MS'];
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 120_000) {
      return parsed;
    }
  }
  return DEFAULT_START_TIMEOUT_MS;
}

function openPrivateAppendLogFile(logPath: string): { fd: number; startOffset: number } {
  const resolved = path.resolve(logPath);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

  let fd: number;
  try {
    fd = fs.openSync(resolved, flags, PRIVATE_FILE_MODE);
  } catch (err) {
    if (getErrnoCode(err) === 'ELOOP') {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing to open symlinked daemon stderr log at ${resolved}.`,
        { targetPath: resolved, cause: err },
      );
    }
    throw err;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `Refusing to use non-regular daemon stderr log at ${resolved}.`,
        { targetPath: resolved },
      );
    }
    assertOwnedByCurrentUid(st, resolved);
    if (isPosixPlatform()) {
      fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    }
    return { fd, startOffset: st.size };
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    throw err;
  }
}

function readLogSliceFromOffset(logPath: string, startOffset: number): string {
  try {
    const flags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    const fd = fs.openSync(logPath, flags);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= startOffset) {
        return '';
      }
      const bytesToRead = Math.min(st.size - startOffset, MAX_CRASH_STDERR_BYTES);
      const buf = Buffer.alloc(bytesToRead);
      const readCount = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
      return buf.subarray(0, readCount).toString('utf8').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function hostsCompatible(requestedHost: string, runningHost: string): boolean {
  if (requestedHost === runningHost) {
    return true;
  }
  if (requestedHost === 'localhost' && (runningHost === '127.0.0.1' || runningHost === '::1')) {
    return true;
  }
  return false;
}

function safeReadToken(paths: StatePaths): string | null {
  try {
    return readDaemonToken(paths);
  } catch {
    return null;
  }
}

/**
 * Fast-fail port availability probe for `daemon serve` (optimization ONLY — the real
 * `DaemonServer` bind remains the sole authority).
 *
 * Binding a throwaway `net.Server` costs ~1ms, while importing the SQLite runtime + the M5
 * driver graph costs hundreds of ms. Probing FIRST lets a busy port (EADDRINUSE) or a
 * privileged port (EACCES) fail with the SAME Node listen-error message the real bind would
 * produce, WITHOUT paying those imports. TOCTOU-safe by construction: if the port is taken
 * between this probe and the real bind, the real bind still fails with the identical error
 * path; probe success never skips or weakens any validation.
 *
 * Returns the listen `Error` when the probe itself failed with EADDRINUSE/EACCES (caller
 * reports it verbatim and exits 1 before any heavy import). Returns `null` when the port
 * looked bindable, when the port is ephemeral (`0`) or the host is ambiguous (`localhost`),
 * or when the probe hit any OTHER error — in those cases the probe stays silent and the real
 * runtime/bind path decides, so the probe can never be the thing that rejects a config.
 */
async function probeServePortAvailability(host: string, port: number): Promise<Error | null> {
  if (port === 0 || (host !== '127.0.0.1' && host !== '::1')) {
    return null;
  }
  const probe = net.createServer();
  probe.unref();
  return await new Promise<Error | null>((resolve) => {
    const finish = (result: Error | null): void => {
      probe.off('error', onError);
      probe.off('listening', onListening);
      if (probe.listening) {
        probe.close(() => {
          resolve(result);
        });
      } else {
        resolve(result);
      }
    };
    const onError = (err: Error): void => {
      const code = getErrnoCode(err);
      finish(code === 'EADDRINUSE' || code === 'EACCES' ? err : null);
    };
    const onListening = (): void => {
      finish(null);
    };
    probe.once('error', onError);
    probe.once('listening', onListening);
    probe.listen({ host, port, exclusive: true });
  });
}

async function handleDaemonServeCommand(ctx: CliExecutionContext): Promise<number> {
  try {
    const hostOpt = ctx.options['host'] as string | undefined;
    const portOpt = ctx.options['port'] as number | undefined;
    // Validate loopback bind config BEFORE dynamically importing SQLite runtime.
    const listenConfig = resolveListenConfig({
      host: hostOpt,
      port: portOpt,
      env: ctx.env,
    });

    // Fast-fail busy/privileged ports BEFORE any heavy import (optimization only; the real
    // bind below is authoritative — see probeServePortAvailability). `daemon start` spawns
    // this same serve entry, so both paths benefit. Error message is Node's own listen error
    // (e.g. "listen EADDRINUSE: address already in use 127.0.0.1:<port>"), identical to what
    // the real bind would report; nothing is written to the state root on this path.
    const probeError = await probeServePortAvailability(listenConfig.host, listenConfig.port);
    if (probeError !== null) {
      writeErrorLine(ctx.stderr, probeError.message);
      return 1;
    }

    // ONLY `daemon serve` dynamically imports the SQLite + Supervisor + DaemonServer runtime.
    const { runDaemonServe } = await import('../daemon-serve-runtime.js');
    // M5 wiring (drivers, doctor, run service, /mcp) is heavy and driver-adjacent; load lazily so
    // this module stays sqlite-free for the other daemon subcommands.
    const { m5ConfigureServer } = await import('../../composition/create-daemon-runtime.js');
    return await runDaemonServe({
      stateDir: ctx.global.stateDir,
      host: listenConfig.host,
      port: listenConfig.port,
      env: ctx.env,
      stdout: ctx.stdout,
      signal: ctx.signal,
      configureServer: m5ConfigureServer({ env: ctx.env }),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(
      ctx.stderr,
      sanitizeStartupText(msg, null, ctx.env['AGENT_DELEGATE_L2_API_KEY']),
    );
    return 1;
  }
}

async function handleDaemonStartCommand(ctx: CliExecutionContext): Promise<number> {
  let tokenForRedaction: string | null = null;
  try {
    const hostOpt = ctx.options['host'] as string | undefined;
    const portOpt = ctx.options['port'] as number | undefined;
    const listenConfig = resolveListenConfig({
      host: hostOpt,
      port: portOpt,
      env: ctx.env,
    });

    const paths = resolveStatePaths(ctx.global.stateDir, ctx.env);

    // Inspect any existing daemon.json (propagates security errors like symlinks).
    const existingInfo = readDaemonInfo(paths);
    if (existingInfo !== null) {
      let alreadyHealthy = false;
      let existingVersion = existingInfo.version;

      if (isLiveNonZombiePid(existingInfo.pid)) {
        const existingToken = readDaemonToken(paths);
        tokenForRedaction = existingToken;
        if (existingToken !== null) {
          const probe = await probeDaemonHealth(existingInfo, existingToken, 1500);
          if (probe.ok && probe.health.pid === existingInfo.pid) {
            alreadyHealthy = true;
            existingVersion = probe.health.version;
          }
        }
      }

      if (alreadyHealthy) {
        if (portOpt !== undefined && portOpt !== 0 && portOpt !== existingInfo.port) {
          writeErrorLine(
            ctx.stderr,
            `Daemon is already running on port ${existingInfo.port} (pid=${existingInfo.pid}), which conflicts with requested --port ${portOpt}.`,
            tokenForRedaction,
          );
          return 1;
        }
        if (hostOpt !== undefined && !hostsCompatible(listenConfig.host, existingInfo.host)) {
          writeErrorLine(
            ctx.stderr,
            `Daemon is already running on host ${existingInfo.host} (pid=${existingInfo.pid}), which conflicts with requested --host ${listenConfig.host}.`,
            tokenForRedaction,
          );
          return 1;
        }

        const statusBase = DaemonStatusResponseSchema.parse({
          running: true,
          stateDir: paths.stateDir,
          pid: existingInfo.pid,
          host: existingInfo.host,
          port: existingInfo.port,
          startedAt: existingInfo.startedAt,
          version: existingVersion,
        });
        if (ctx.global.json) {
          writeJsonLine(ctx.stdout, { status: 'already_running', ...statusBase });
        } else {
          writeStreamSafe(
            ctx.stdout,
            `Daemon already running (pid=${existingInfo.pid}, url=http://${formatHostForUrl(existingInfo.host)}:${existingInfo.port}, stateDir=${paths.stateDir})\n`,
          );
        }
        return 0;
      }

      // Stale daemon.json (dead process, zombie, or unreachable port) -> clean up with ZERO signals!
      removeDaemonInfoIfMatches(paths, {
        pid: existingInfo.pid,
        port: existingInfo.port,
        startedAt: existingInfo.startedAt,
      });
    }

    ensureStateDirectories(paths);

    const stderrLogPath = path.join(paths.logsDir, 'daemon-stderr.log');
    const { fd: errFd, startOffset } = openPrivateAppendLogFile(stderrLogPath);

    const childEnv: NodeJS.ProcessEnv = {
      ...ctx.env,
      AGENT_DELEGATE_STATE_DIR: paths.stateDir,
    };
    delete childEnv['AGENT_DELEGATE_DAEMON_TOKEN'];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          ctx.binPath,
          'daemon',
          'serve',
          '--state-dir',
          paths.stateDir,
          '--host',
          listenConfig.host,
          '--port',
          String(listenConfig.port),
        ],
        {
          detached: true,
          stdio: ['ignore', 'ignore', errFd],
          env: childEnv,
        },
      );
    } finally {
      fs.closeSync(errFd);
    }

    const childState: {
      exited: boolean;
      exitCode: number | null;
      exitSignal: NodeJS.Signals | null;
      spawnError: Error | null;
    } = {
      exited: false,
      exitCode: null,
      exitSignal: null,
      spawnError: null,
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      childState.exited = true;
      childState.exitCode = code;
      childState.exitSignal = signal;
    };
    const onError = (err: Error) => {
      childState.exited = true;
      childState.spawnError = err;
    };

    child.once('exit', onExit);
    child.once('error', onError);

    const spawnedPid = child.pid;
    const startTimeoutMs = resolveStartTimeoutMs(ctx.env);
    const deadline = Date.now() + startTimeoutMs;

    try {
      while (Date.now() < deadline) {
        if (childState.exited) {
          const redactToken = tokenForRedaction ?? safeReadToken(paths);
          const l2ApiKey = ctx.env['AGENT_DELEGATE_L2_API_KEY'];
          const capturedStderr = sanitizeStartupText(
            readLogSliceFromOffset(stderrLogPath, startOffset),
            redactToken,
            l2ApiKey,
          );
          if (childState.spawnError !== null) {
            writeErrorLine(
              ctx.stderr,
              sanitizeStartupText(
                `Failed to spawn daemon: ${childState.spawnError.message}`,
                redactToken,
                l2ApiKey,
              ),
              redactToken,
            );
          } else {
            const detail = capturedStderr ? `\n${capturedStderr}` : '';
            writeErrorLine(
              ctx.stderr,
              sanitizeStartupText(
                `Daemon exited prematurely during startup (code=${String(childState.exitCode)}, signal=${String(childState.exitSignal)}).${detail}`,
                redactToken,
                l2ApiKey,
              ),
              redactToken,
            );
          }
          return 1;
        }

        if (spawnedPid !== undefined) {
          let info = null;
          let token: string | null = null;
          try {
            info = readDaemonInfo(paths);
            token = readDaemonToken(paths);
            tokenForRedaction = token;
          } catch {
            // Wait for initialization to settle unless it fails permanently.
          }

          if (info !== null && info.pid === spawnedPid && token !== null) {
            const probe = await probeDaemonHealth(info, token, 1000);
            if (probe.ok && probe.health.pid === spawnedPid) {
              child.off('exit', onExit);
              child.off('error', onError);
              child.unref();

              const statusBase = DaemonStatusResponseSchema.parse({
                running: true,
                stateDir: paths.stateDir,
                pid: info.pid,
                host: info.host,
                port: info.port,
                startedAt: info.startedAt,
                version: probe.health.version,
              });

              if (ctx.global.json) {
                writeJsonLine(ctx.stdout, { status: 'started', ...statusBase });
              } else {
                writeStreamSafe(
                  ctx.stdout,
                  `Daemon started (pid=${info.pid}, url=http://${formatHostForUrl(info.host)}:${info.port}, stateDir=${paths.stateDir})\n`,
                );
              }
              return 0;
            }
          }
        }

        await sleepMs(POLL_INTERVAL_MS);
      }

      // Startup timed out: safely tear down the spawned child without risking recycled PID signals.
      const redactToken = tokenForRedaction ?? safeReadToken(paths);
      const l2ApiKey = ctx.env['AGENT_DELEGATE_L2_API_KEY'];
      const capturedStderr = sanitizeStartupText(
        readLogSliceFromOffset(stderrLogPath, startOffset),
        redactToken,
        l2ApiKey,
      );
      if (spawnedPid !== undefined && !childState.exited) {
        const startTicks =
          process.platform === 'linux' ? (readProcStat(spawnedPid)?.startTicks ?? null) : null;
        if (isSameProcessAlive(spawnedPid, startTicks)) {
          try {
            process.kill(spawnedPid, 'SIGTERM');
          } catch {
            // Ignore ESRCH.
          }
          const killDeadline = Date.now() + 500;
          while (Date.now() < killDeadline && isSameProcessAlive(spawnedPid, startTicks)) {
            await sleepMs(25);
          }
          if (isSameProcessAlive(spawnedPid, startTicks)) {
            try {
              process.kill(spawnedPid, 'SIGKILL');
            } catch {
              // Ignore ESRCH.
            }
          }
        }
        try {
          removeDaemonInfoIfMatches(paths, { pid: spawnedPid });
        } catch {
          // Ignore cleanup errors.
        }
      }

      const detail = capturedStderr ? `\n${capturedStderr}` : '';
      writeErrorLine(
        ctx.stderr,
        `Timed out waiting for daemon startup after ${startTimeoutMs}ms.${detail}`,
        redactToken,
      );
      return 1;
    } finally {
      child.off('exit', onExit);
      child.off('error', onError);
      child.unref();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(
      ctx.stderr,
      sanitizeStartupText(msg, tokenForRedaction, ctx.env['AGENT_DELEGATE_L2_API_KEY']),
      tokenForRedaction,
    );
    return 1;
  }
}

async function handleDaemonStatusCommand(ctx: CliExecutionContext): Promise<number> {
  let tokenForRedaction: string | null = null;
  try {
    const paths = resolveStatePaths(ctx.global.stateDir, ctx.env);

    let info;
    try {
      info = readDaemonInfo(paths);
    } catch (err) {
      if (err instanceof StateRootSecurityError && err.code === 'INVALID_DAEMON_INFO') {
        const stoppedBase = DaemonStatusResponseSchema.parse({
          running: false,
          stateDir: paths.stateDir,
          pid: null,
          host: null,
          port: null,
          startedAt: null,
          version: null,
        });
        if (ctx.global.json) {
          writeJsonLine(ctx.stdout, {
            ...stoppedBase,
            healthy: false,
            stale: true,
            reason: 'corrupt_daemon_info',
          });
        } else {
          writeStreamSafe(
            ctx.stdout,
            `Daemon is stopped (corrupt daemon.json at ${paths.daemonInfoPath})\n`,
          );
        }
        return 0;
      }
      throw err;
    }

    if (info === null) {
      const stoppedBase = DaemonStatusResponseSchema.parse({
        running: false,
        stateDir: paths.stateDir,
        pid: null,
        host: null,
        port: null,
        startedAt: null,
        version: null,
      });
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, { ...stoppedBase, healthy: false, stale: false });
      } else {
        writeStreamSafe(ctx.stdout, `Daemon is stopped (stateDir=${paths.stateDir})\n`);
      }
      return 0;
    }

    if (!isLiveNonZombiePid(info.pid)) {
      const stoppedBase = DaemonStatusResponseSchema.parse({
        running: false,
        stateDir: paths.stateDir,
        pid: null,
        host: null,
        port: null,
        startedAt: null,
        version: null,
      });
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, {
          ...stoppedBase,
          healthy: false,
          stale: true,
          reason: 'process_not_running',
          stalePid: info.pid,
        });
      } else {
        writeStreamSafe(
          ctx.stdout,
          `Daemon is stopped (stale daemon.json for pid=${info.pid}, stateDir=${paths.stateDir})\n`,
        );
      }
      return 0;
    }

    const token = readDaemonToken(paths);
    tokenForRedaction = token;
    if (token === null) {
      const stoppedBase = DaemonStatusResponseSchema.parse({
        running: false,
        stateDir: paths.stateDir,
        pid: null,
        host: null,
        port: null,
        startedAt: null,
        version: null,
      });
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, {
          ...stoppedBase,
          healthy: false,
          stale: true,
          reason: 'missing_daemon_token',
          stalePid: info.pid,
        });
      } else {
        writeStreamSafe(
          ctx.stdout,
          `Daemon is stopped (missing daemon_token for pid=${info.pid}, stateDir=${paths.stateDir})\n`,
        );
      }
      return 0;
    }

    const probe = await probeDaemonHealth(info, token, 2000);
    if (probe.ok && probe.health.pid === info.pid) {
      const runningBase = DaemonStatusResponseSchema.parse({
        running: true,
        stateDir: paths.stateDir,
        pid: info.pid,
        host: info.host,
        port: info.port,
        startedAt: info.startedAt,
        version: probe.health.version,
      });
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, {
          ...runningBase,
          healthy: true,
          stale: false,
          uptimeMs: probe.health.uptimeMs,
          supervisorBackend: probe.health.supervisorBackend,
          latestSeqId: probe.health.latestSeqId,
        });
      } else {
        writeStreamSafe(
          ctx.stdout,
          `Daemon is running (pid=${info.pid}, url=http://${formatHostForUrl(info.host)}:${info.port}, version=${probe.health.version}, backend=${probe.health.supervisorBackend}, latestSeqId=${probe.health.latestSeqId})\n`,
        );
      }
      return 0;
    }

    const stoppedBase = DaemonStatusResponseSchema.parse({
      running: false,
      stateDir: paths.stateDir,
      pid: null,
      host: null,
      port: null,
      startedAt: null,
      version: null,
    });
    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, {
        ...stoppedBase,
        healthy: false,
        stale: true,
        reason: 'health_check_failed',
        stalePid: info.pid,
      });
    } else {
      writeStreamSafe(
        ctx.stdout,
        `Daemon is stopped (unhealthy/stale daemon.json for pid=${info.pid}, stateDir=${paths.stateDir})\n`,
      );
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(
      ctx.stderr,
      sanitizeStartupText(msg, tokenForRedaction, ctx.env['AGENT_DELEGATE_L2_API_KEY']),
      tokenForRedaction,
    );
    return 1;
  }
}

async function handleDaemonStopCommand(ctx: CliExecutionContext): Promise<number> {
  let tokenForRedaction: string | null = null;
  try {
    const paths = resolveStatePaths(ctx.global.stateDir, ctx.env);
    const info = readDaemonInfo(paths);

    if (info === null) {
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, {
          stopped: true,
          wasRunning: false,
          pid: null,
          stateDir: paths.stateDir,
          staleRemoved: false,
        });
      } else {
        writeStreamSafe(ctx.stdout, `Daemon is already stopped (stateDir=${paths.stateDir})\n`);
      }
      return 0;
    }

    const initialStat = process.platform === 'linux' ? readProcStat(info.pid) : null;
    if (!isLiveNonZombiePid(info.pid)) {
      const removed = removeDaemonInfoIfMatches(paths, {
        pid: info.pid,
        port: info.port,
        startedAt: info.startedAt,
      });
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, {
          stopped: true,
          wasRunning: false,
          pid: info.pid,
          stateDir: paths.stateDir,
          staleRemoved: removed,
        });
      } else {
        writeStreamSafe(
          ctx.stdout,
          `Daemon is not running; cleaned up stale daemon.json (pid=${info.pid})\n`,
        );
      }
      return 0;
    }

    // Process is alive — MUST verify daemon identity via /api/health BEFORE ever signaling!
    const token = readDaemonToken(paths);
    tokenForRedaction = token;
    if (token === null) {
      writeErrorLine(
        ctx.stderr,
        `Cannot verify running daemon pid=${info.pid}: missing ${paths.tokenPath}. Refusing to send OS signals to an unverified PID.`,
      );
      return 1;
    }

    const probe = await probeDaemonHealth(info, token, 2000);
    if (!probe.ok) {
      if (
        probe.kind === 'network' &&
        probe.errnoCode !== undefined &&
        DEAD_PORT_ERRNO_CODES.has(probe.errnoCode)
      ) {
        // Port is dead -> PID belongs to an unrelated/recycled process! Remove stale daemon.json with ZERO signals.
        const removed = removeDaemonInfoIfMatches(paths, {
          pid: info.pid,
          port: info.port,
          startedAt: info.startedAt,
        });
        if (ctx.global.json) {
          writeJsonLine(ctx.stdout, {
            stopped: true,
            wasRunning: false,
            pid: info.pid,
            stateDir: paths.stateDir,
            staleRemoved: removed,
          });
        } else {
          writeStreamSafe(
            ctx.stdout,
            `Daemon endpoint unreachable; removed stale daemon.json without signaling pid=${info.pid}\n`,
          );
        }
        return 0;
      }

      writeErrorLine(
        ctx.stderr,
        `Refusing to signal unverified pid=${info.pid}: ${probe.message}`,
        token,
      );
      return 1;
    }

    if (probe.health.pid !== info.pid) {
      // Another daemon owns the port -> daemon.json is stale. Remove with ZERO signals.
      const removed = removeDaemonInfoIfMatches(paths, {
        pid: info.pid,
        port: info.port,
        startedAt: info.startedAt,
      });
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, {
          stopped: true,
          wasRunning: false,
          pid: info.pid,
          stateDir: paths.stateDir,
          staleRemoved: removed,
        });
      } else {
        writeStreamSafe(
          ctx.stdout,
          `Removed stale daemon.json (pid=${info.pid}; port is served by pid=${probe.health.pid})\n`,
        );
      }
      return 0;
    }

    // Identity proven (`health.pid === info.pid`). Record startTicks before shutdown.
    const verifiedStartTicks =
      process.platform === 'linux'
        ? (readProcStat(info.pid)?.startTicks ?? initialStat?.startTicks ?? null)
        : null;

    try {
      await requestDaemonJson({
        host: info.host,
        port: info.port,
        method: 'POST',
        path: '/api/daemon/shutdown',
        daemonToken: token,
        body: {},
        timeoutMs: 3000,
      });
    } catch (err) {
      // Tolerate connection reset if daemon closed immediately after accepting shutdown.
      if (
        !(err instanceof DaemonHttpError) ||
        (err.kind !== 'network' && err.kind !== 'timeout')
      ) {
        throw err;
      }
    }

    const startWait = Date.now();
    const deadline = startWait + DEFAULT_STOP_TIMEOUT_MS;
    let fallbackSignalSent = false;

    while (Date.now() < deadline) {
      const alive = isSameProcessAlive(info.pid, verifiedStartTicks);
      if (!alive) {
        break;
      }

      if (
        !fallbackSignalSent &&
        Date.now() - startWait >= DEFAULT_STOP_FALLBACK_SIGNAL_AFTER_MS &&
        info.pid !== process.pid
      ) {
        fallbackSignalSent = true;
        if (process.platform === 'linux') {
          const currentStat = readProcStat(info.pid);
          if (
            currentStat !== null &&
            !isDeadProcState(currentStat.state) &&
            (verifiedStartTicks === null || currentStat.startTicks === verifiedStartTicks)
          ) {
            try {
              process.kill(info.pid, 'SIGTERM');
            } catch {
              // Ignore ESRCH.
            }
          }
        } else {
          try {
            process.kill(info.pid, 'SIGTERM');
          } catch {
            // Ignore ESRCH.
          }
        }
      }

      await sleepMs(POLL_INTERVAL_MS);
    }

    if (isSameProcessAlive(info.pid, verifiedStartTicks)) {
      writeErrorLine(
        ctx.stderr,
        `Timed out waiting for daemon pid=${info.pid} to exit after ${DEFAULT_STOP_TIMEOUT_MS}ms.`,
        token,
      );
      return 1;
    }

    // Ensure daemon.json matching this stopped instance is cleared.
    try {
      removeDaemonInfoIfMatches(paths, {
        pid: info.pid,
        port: info.port,
        startedAt: info.startedAt,
      });
    } catch {
      // Ignore ENOENT / concurrent removal.
    }

    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, {
        stopped: true,
        wasRunning: true,
        pid: info.pid,
        stateDir: paths.stateDir,
        staleRemoved: false,
      });
    } else {
      writeStreamSafe(ctx.stdout, `Daemon stopped (pid=${info.pid}, stateDir=${paths.stateDir})\n`);
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(
      ctx.stderr,
      sanitizeStartupText(msg, tokenForRedaction, ctx.env['AGENT_DELEGATE_L2_API_KEY']),
      tokenForRedaction,
    );
    return 1;
  }
}

export const DAEMON_SERVE_COMMAND_SPEC: CliCommandSpec = {
  path: ['daemon', 'serve'],
  summary: 'Run the loopback daemon server in the foreground',
  usage: 'daemon serve [--port <n>] [--host 127.0.0.1]',
  options: [
    {
      name: 'port',
      type: 'integer',
      min: 0,
      max: 65535,
      description: 'Loopback TCP port (0 selects an ephemeral port)',
    },
    {
      name: 'host',
      type: 'string',
      description: 'Loopback bind host (127.0.0.1, ::1, or localhost)',
    },
  ],
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleDaemonServeCommand,
};

export const DAEMON_START_COMMAND_SPEC: CliCommandSpec = {
  path: ['daemon', 'start'],
  summary: 'Start the loopback daemon in the background',
  usage: 'daemon start [--port <n>] [--host 127.0.0.1] [--json]',
  options: [
    {
      name: 'port',
      type: 'integer',
      min: 0,
      max: 65535,
      description: 'Loopback TCP port (0 selects an ephemeral port)',
    },
    {
      name: 'host',
      type: 'string',
      description: 'Loopback bind host (127.0.0.1, ::1, or localhost)',
    },
  ],
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleDaemonStartCommand,
};

export const DAEMON_STATUS_COMMAND_SPEC: CliCommandSpec = {
  path: ['daemon', 'status'],
  summary: 'Check whether the daemon is running and healthy',
  usage: 'daemon status [--json]',
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleDaemonStatusCommand,
};

export const DAEMON_STOP_COMMAND_SPEC: CliCommandSpec = {
  path: ['daemon', 'stop'],
  summary: 'Gracefully stop the running daemon',
  usage: 'daemon stop [--json]',
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleDaemonStopCommand,
};
