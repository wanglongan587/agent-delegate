import { AbortDriverRunResponseSchema } from '@agent-delegate/contracts';
import { DaemonHttpError, requestDaemonJson } from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';
import { describeDaemonHttpError, resolveDaemonTarget } from './command-helpers.js';

async function handleAbortCommand(ctx: CliExecutionContext): Promise<number> {
  const runId = ctx.positionals[0];
  if (runId === undefined) {
    return 2;
  }
  const target = resolveDaemonTarget(ctx);
  if (target === null) {
    return 1;
  }
  try {
    const res = await requestDaemonJson<unknown>({
      host: target.host,
      port: target.port,
      method: 'POST',
      path: `/api/driver-runs/${encodeURIComponent(runId)}/abort`,
      daemonToken: target.daemonToken,
      timeoutMs: 30_000,
    });
    const body = AbortDriverRunResponseSchema.parse(res.body);
    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, body);
    } else {
      writeStreamSafe(
        ctx.stdout,
        `run ${body.runId}: ${body.aborted ? 'abort requested' : 'already terminal'} (status=${body.status})\n`,
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof DaemonHttpError) {
      writeErrorLine(ctx.stderr, describeDaemonHttpError(err), target.daemonToken);
      return 1;
    }
    writeErrorLine(
      ctx.stderr,
      err instanceof Error ? err.message : String(err),
      target.daemonToken,
    );
    return 1;
  }
}

export const ABORT_COMMAND_SPEC: CliCommandSpec = {
  path: ['abort'],
  summary: 'Abort a driver run (POST /api/driver-runs/:runId/abort)',
  usage: 'abort <runId> [--json]',
  minPositionals: 1,
  maxPositionals: 1,
  positionalNames: ['runId'],
  handler: handleAbortCommand,
};
