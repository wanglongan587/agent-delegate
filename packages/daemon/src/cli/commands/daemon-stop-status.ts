import { DaemonStatusResponseSchema } from '@agent-delegate/contracts';
import { readDaemonInfo, removeDaemonInfoIfMatches } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import { StateRootSecurityError } from '../../config/fs-security.js';
import { resolveStatePaths } from '../../config/state-paths.js';
import { formatHostForUrl } from '../../security/loopback.js';
import { isDeadProcState, readProcStat } from '../../config/proc-identity.js';
import {
  DaemonHttpError,
  probeDaemonHealth,
  requestDaemonJson,
} from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliExecutionContext } from '../registry.js';
import {
  DEAD_PORT_ERRNO_CODES,
  isLiveNonZombiePid,
  isSameProcessAlive,
  POLL_INTERVAL_MS,
  sanitizeStartupText,
  sleepMs,
} from './daemon-process-probe.js';

const DEFAULT_STOP_TIMEOUT_MS = 5000;
const DEFAULT_STOP_FALLBACK_SIGNAL_AFTER_MS = 3000;

export async function handleDaemonStatusCommand(ctx: CliExecutionContext): Promise<number> {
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

export async function handleDaemonStopCommand(ctx: CliExecutionContext): Promise<number> {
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
      if (!(err instanceof DaemonHttpError) || (err.kind !== 'network' && err.kind !== 'timeout')) {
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
