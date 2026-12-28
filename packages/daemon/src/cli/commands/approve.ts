import {
  type PermissionDecision,
  PERMISSION_DECISIONS,
  ResolvePermissionResponseSchema,
} from '@agent-delegate/contracts';
import { DaemonHttpError, requestDaemonJson } from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';
import { describeDaemonHttpError, resolveDaemonTarget } from './command-helpers.js';

function isDecision(value: string): value is PermissionDecision {
  return (PERMISSION_DECISIONS as readonly string[]).includes(value);
}

async function handleApproveCommand(ctx: CliExecutionContext): Promise<number> {
  const requestId = ctx.positionals[0];
  const decisionRaw = ctx.options['decision'];
  if (requestId === undefined) {
    return 2;
  }
  if (typeof decisionRaw !== 'string' || !isDecision(decisionRaw)) {
    writeErrorLine(ctx.stderr, `--decision must be one of: ${PERMISSION_DECISIONS.join(', ')}.`);
    return 2;
  }
  const reason = typeof ctx.options['reason'] === 'string' ? ctx.options['reason'] : undefined;

  const target = resolveDaemonTarget(ctx);
  if (target === null) {
    return 1;
  }
  try {
    const res = await requestDaemonJson<unknown>({
      host: target.host,
      port: target.port,
      method: 'POST',
      path: `/api/permissions/${encodeURIComponent(requestId)}/resolve`,
      daemonToken: target.daemonToken,
      body: { decision: decisionRaw, ...(reason !== undefined ? { reason } : {}) },
      timeoutMs: 10_000,
    });
    const body = ResolvePermissionResponseSchema.parse(res.body);
    if (ctx.global.json) {
      writeJsonLine(ctx.stdout, body);
    } else {
      writeStreamSafe(
        ctx.stdout,
        `permission ${body.requestId}: ${body.decision} (status=${body.status})\n`,
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof DaemonHttpError) {
      if (err.kind === 'http_status' && err.statusCode === 409) {
        writeErrorLine(
          ctx.stderr,
          `Permission request ${requestId} is already resolved.`,
          target.daemonToken,
        );
        return 1;
      }
      if (err.kind === 'http_status' && err.statusCode === 404) {
        writeErrorLine(
          ctx.stderr,
          `Permission request ${requestId} not found.`,
          target.daemonToken,
        );
        return 1;
      }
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

export const APPROVE_COMMAND_SPEC: CliCommandSpec = {
  path: ['approve'],
  summary: 'Resolve a pending permission request (POST /api/permissions/:requestId/resolve)',
  usage:
    'approve <requestId> --decision <allow_once|allow_session|deny> [--reason <text>] [--json]',
  options: [
    {
      name: 'decision',
      type: 'string',
      required: true,
      choices: PERMISSION_DECISIONS,
      description: 'Permission decision',
    },
    { name: 'reason', type: 'string', description: 'Optional resolution reason' },
  ],
  minPositionals: 1,
  maxPositionals: 1,
  positionalNames: ['requestId'],
  handler: handleApproveCommand,
};
