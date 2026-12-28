import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DaemonStatusResponseSchema } from '@agent-delegate/contracts';
import { readDaemonInfo, removeDaemonInfoIfMatches } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import { ensureStateDirectories, resolveStatePaths } from '../../config/state-paths.js';
import { formatHostForUrl, resolveListenConfig } from '../../security/loopback.js';
import { readProcStat } from '../../config/proc-identity.js';
import { probeDaemonHealth } from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';
import {
  hostsCompatible,
  isLiveNonZombiePid,
  isSameProcessAlive,
  openPrivateAppendLogFile,
  POLL_INTERVAL_MS,
  probeServePortAvailability,
  readLogSliceFromOffset,
  resolveStartTimeoutMs,
  safeReadToken,
  sanitizeStartupText,
  sleepMs,
} from './daemon-process-probe.js';
import { handleDaemonStatusCommand, handleDaemonStopCommand } from './daemon-stop-status.js';

async function handleDaemonServeCommand(ctx: CliExecutionContext): Promise<number> {
  try {
    const hostOpt = ctx.options['host'] as string | undefined;
    const portOpt = ctx.options['port'] as number | undefined;
    const listenConfig = resolveListenConfig({
      host: hostOpt,
      port: portOpt,
      env: ctx.env,
    });

    const probeError = await probeServePortAvailability(listenConfig.host, listenConfig.port);
    if (probeError !== null) {
      writeErrorLine(ctx.stderr, probeError.message);
      return 1;
    }

    // ONLY `daemon serve` dynamically imports the SQLite + Supervisor + DaemonServer runtime.
    const { runDaemonServe } = await import('../../composition/daemon-serve-runtime.js');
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

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      childState.exited = true;
      childState.exitCode = code;
      childState.exitSignal = signal;
    };
    const onError = (err: Error): void => {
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
