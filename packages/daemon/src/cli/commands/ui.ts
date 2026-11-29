import { readDaemonInfo } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import { resolveStatePaths } from '../../config/state-paths.js';
import { formatHostForUrl, resolveListenConfig } from '../../security/loopback.js';
import { probeDaemonHealth } from '../http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';

function hostsCompatible(requestedHost: string, runningHost: string): boolean {
  if (requestedHost === runningHost) {
    return true;
  }
  if (requestedHost === 'localhost' && (runningHost === '127.0.0.1' || runningHost === '::1')) {
    return true;
  }
  return false;
}

async function handleUiCommand(ctx: CliExecutionContext): Promise<number> {
  let tokenForRedaction: string | null = null;
  try {
    const hostOpt = ctx.options['host'] as string | undefined;
    const portOpt = ctx.options['port'] as number | undefined;
    const listenConfig =
      hostOpt !== undefined || portOpt !== undefined
        ? resolveListenConfig({ host: hostOpt, port: portOpt, env: ctx.env })
        : null;

    const paths = resolveStatePaths(ctx.global.stateDir, ctx.env);
    const info = readDaemonInfo(paths);
    if (info === null) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is not running (missing ${paths.daemonInfoPath}).`,
      );
      return 1;
    }

    const token = readDaemonToken(paths);
    tokenForRedaction = token;
    if (token === null) {
      writeErrorLine(
        ctx.stderr,
        `Missing daemon authentication token at ${paths.tokenPath}.`,
      );
      return 1;
    }

    if (portOpt !== undefined && portOpt !== info.port) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is running on port ${info.port} (pid=${info.pid}), which does not match requested --port ${portOpt}.`,
        token,
      );
      return 1;
    }

    if (
      hostOpt !== undefined &&
      listenConfig !== null &&
      !hostsCompatible(listenConfig.host, info.host)
    ) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is running on host ${info.host} (pid=${info.pid}), which does not match requested --host ${listenConfig.host}.`,
        token,
      );
      return 1;
    }

    const probe = await probeDaemonHealth(info, token, 5000);
    if (!probe.ok) {
      writeErrorLine(
        ctx.stderr,
        `Daemon is not reachable at http://${formatHostForUrl(info.host)}:${info.port}: ${probe.message}`,
        token,
      );
      return 1;
    }
    if (probe.health.pid !== info.pid) {
      writeErrorLine(
        ctx.stderr,
        `Daemon PID mismatch (daemon.json pid=${info.pid}, /api/health pid=${probe.health.pid}).`,
        token,
      );
      return 1;
    }

    const url = `http://${formatHostForUrl(info.host)}:${info.port}/#token=${token}`;
    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, {
        url,
        host: info.host,
        port: info.port,
        pid: info.pid,
      });
    } else {
      writeStreamSafe(ctx.stdout, `${url}\n`);
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(ctx.stderr, msg, tokenForRedaction);
    return 1;
  }
}

export const UI_COMMAND_SPEC: CliCommandSpec = {
  path: ['ui'],
  summary: 'Print the authenticated Web UI URL (#token= fragment) for the running daemon',
  usage: 'ui [--port <n>] [--host <addr>] [--json]',
  options: [
    {
      name: 'port',
      type: 'integer',
      min: 1,
      max: 65535,
      description: 'Verify that the running daemon is bound to this TCP port',
    },
    {
      name: 'host',
      type: 'string',
      description: 'Verify that the running daemon is bound to this loopback host (127.0.0.1, ::1, or localhost)',
    },
  ],
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleUiCommand,
};
