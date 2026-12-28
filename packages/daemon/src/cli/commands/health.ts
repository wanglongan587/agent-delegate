import { readDaemonInfo } from '../../config/daemon-info.js';
import { readDaemonToken } from '../../config/daemon-token.js';
import { resolveStatePaths } from '../../config/state-paths.js';
import { probeDaemonHealth } from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';

async function handleHealthCommand(ctx: CliExecutionContext): Promise<number> {
  let tokenForRedaction: string | null = null;
  try {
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

    const probe = await probeDaemonHealth(info, token, 5000);
    if (!probe.ok) {
      writeErrorLine(ctx.stderr, probe.message, token);
      return 1;
    }

    const h = probe.health;
    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, h);
    } else {
      writeStreamSafe(
        ctx.stdout,
        `ok pid=${h.pid} version=${h.version} uptimeMs=${Math.round(h.uptimeMs)} sqliteWal=${h.sqliteWal} backend=${h.supervisorBackend} latestSeqId=${h.latestSeqId}\n`,
      );
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(ctx.stderr, msg, tokenForRedaction);
    return 1;
  }
}

export const HEALTH_COMMAND_SPEC: CliCommandSpec = {
  path: ['health'],
  summary: 'Query daemon /api/health endpoint',
  usage: 'health [--json]',
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleHealthCommand,
};
