import {
  type AdapterId,
  type CreateDriverRunRequest,
  CreateDriverRunResponseSchema,
  type DriverRunDetailResponse,
  DriverRunDetailResponseSchema,
  isTerminalDriverRunStatus,
  type TrustMode,
} from '@agent-delegate/contracts';
import { CliUsageError } from '../args.js';
import { DaemonHttpError, requestDaemonJson } from '../../config/daemon-http-client.js';
import { writeErrorLine, writeJsonLine, writeStreamSafe } from '../io.js';
import type { CliCommandSpec, CliExecutionContext } from '../registry.js';
import {
  type DaemonTarget,
  describeDaemonHttpError,
  resolveDaemonTarget,
  sleepMs,
} from './command-helpers.js';

const DEFAULT_POLL_MS = 250;
const HTTP_TIMEOUT_MS = 15_000;
const MAX_POLL_MS = 60_000;

export const ADAPTER_CHOICES: readonly AdapterId[] = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'antigravity',
];
export const TRUST_MODE_CHOICES = ['strict', 'sandbox_smart', 'full_trust'] as const;

/** Exit codes for `run --wait` terminal statuses (PROJECT.md §4). */
export const RUN_WAIT_EXIT_CODES: Readonly<
  Record<'completed' | 'failed' | 'aborted' | 'timed_out', number>
> = {
  completed: 0,
  failed: 2,
  aborted: 3,
  timed_out: 4,
};

function readString(ctx: CliExecutionContext, name: string): string | undefined {
  const v = ctx.options[name];
  return typeof v === 'string' ? v : undefined;
}

function readStringArray(ctx: CliExecutionContext, name: string): string[] | undefined {
  const v = ctx.options[name];
  return Array.isArray(v) ? v : undefined;
}

function isAdapterId(value: string): value is AdapterId {
  return (ADAPTER_CHOICES as readonly string[]).includes(value);
}

function isTrustMode(value: string): value is TrustMode {
  return (TRUST_MODE_CHOICES as readonly string[]).includes(value);
}

function buildRequestBody(ctx: CliExecutionContext): CreateDriverRunRequest {
  const adapter = readString(ctx, 'adapter');
  const prompt = readString(ctx, 'prompt');
  if (adapter === undefined || !isAdapterId(adapter)) {
    throw new CliUsageError(`Invalid value for --adapter: ${JSON.stringify(adapter)}.`);
  }
  if (prompt === undefined) {
    throw new CliUsageError('Missing required option: --prompt.');
  }
  const trustMode = readString(ctx, 'trust-mode');
  if (trustMode !== undefined && !isTrustMode(trustMode)) {
    throw new CliUsageError(`Invalid value for --trust-mode: ${JSON.stringify(trustMode)}.`);
  }
  const allowPaths = readStringArray(ctx, 'allow-path');
  const cwd = readString(ctx, 'cwd');
  const sessionId = readString(ctx, 'session-id');
  const resume = readString(ctx, 'resume');
  const model = readString(ctx, 'model');
  return {
    adapterId: adapter,
    prompt,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(resume !== undefined ? { resumeNativeSessionId: resume } : {}),
    ...(trustMode !== undefined ? { trustMode } : {}),
    ...(ctx.options['read-only'] === true ? { readOnly: true } : {}),
    ...(ctx.options['no-workspace'] === true ? { workspaceBound: false } : {}),
    ...(allowPaths !== undefined && allowPaths.length > 0 ? { allowPaths } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

async function fetchRun(target: DaemonTarget, runId: string): Promise<DriverRunDetailResponse> {
  const res = await requestDaemonJson<unknown>({
    host: target.host,
    port: target.port,
    method: 'GET',
    path: `/api/driver-runs/${encodeURIComponent(runId)}`,
    daemonToken: target.daemonToken,
    timeoutMs: HTTP_TIMEOUT_MS,
  });
  return DriverRunDetailResponseSchema.parse(res.body);
}

async function handleRunCommand(ctx: CliExecutionContext): Promise<number> {
  const target = resolveDaemonTarget(ctx);
  if (target === null) {
    return 1;
  }
  try {
    const body = buildRequestBody(ctx);
    const created = await requestDaemonJson<unknown>({
      host: target.host,
      port: target.port,
      method: 'POST',
      path: '/api/driver-runs',
      daemonToken: target.daemonToken,
      body,
      timeoutMs: HTTP_TIMEOUT_MS,
    });
    const accepted = CreateDriverRunResponseSchema.parse(created.body);

    if (ctx.options['wait'] !== true) {
      if (ctx.global.json) {
        writeJsonLine(ctx.stdout, accepted);
      } else {
        writeStreamSafe(
          ctx.stdout,
          `run accepted: runId=${accepted.runId} sessionId=${accepted.sessionId} adapter=${accepted.adapterId} status=${accepted.status}\n`,
        );
      }
      return 0;
    }

    const pollMsRaw = ctx.options['poll-ms'];
    const pollMs =
      typeof pollMsRaw === 'number' && pollMsRaw >= 10
        ? Math.min(pollMsRaw, MAX_POLL_MS)
        : DEFAULT_POLL_MS;
    let lastStatus = accepted.status;
    if (!ctx.global.json) {
      writeStreamSafe(ctx.stderr, `run ${accepted.runId}: ${lastStatus}\n`);
    }
    const deadline = Date.now() + 24 * 60 * 60 * 1000;
    while (Date.now() < deadline) {
      if (ctx.signal?.aborted) {
        writeErrorLine(ctx.stderr, 'run --wait aborted by signal.', target.daemonToken);
        return 1;
      }
      const detail = await fetchRun(target, accepted.runId);
      if (detail.status !== lastStatus) {
        lastStatus = detail.status;
        if (!ctx.global.json) {
          writeStreamSafe(ctx.stderr, `run ${accepted.runId}: ${lastStatus}\n`);
        }
      }
      if (isTerminalDriverRunStatus(detail.status)) {
        if (ctx.global.json) {
          writeJsonLine(ctx.stdout, detail);
        } else if (detail.error !== null) {
          writeStreamSafe(
            ctx.stderr,
            `run ${accepted.runId}: ${detail.status} - ${detail.error}\n`,
          );
        }
        if (detail.status === 'completed') {
          return 0;
        }
        if (
          detail.status === 'failed' ||
          detail.status === 'aborted' ||
          detail.status === 'timed_out'
        ) {
          return RUN_WAIT_EXIT_CODES[detail.status];
        }
        // 'stopped' has no dedicated exit code in PROJECT.md; treat as aborted (3).
        return 3;
      }
      await sleepMs(pollMs);
    }
    writeErrorLine(
      ctx.stderr,
      `run --wait timed out waiting for run ${accepted.runId}.`,
      target.daemonToken,
    );
    return 1;
  } catch (err) {
    if (err instanceof DaemonHttpError) {
      writeErrorLine(ctx.stderr, describeDaemonHttpError(err), target.daemonToken);
      return 1;
    }
    const msg = err instanceof Error ? err.message : String(err);
    writeErrorLine(ctx.stderr, msg, target.daemonToken);
    return 1;
  }
}

export const RUN_COMMAND_SPEC: CliCommandSpec = {
  path: ['run'],
  summary: 'Start a driver run (POST /api/driver-runs) and optionally wait for completion',
  usage:
    'run --adapter <claude-code|codex|opencode|pi|antigravity> --prompt <text> [--cwd <dir>] [--session-id <id>] [--resume <nativeSessionId>] [--trust-mode <strict|sandbox_smart|full_trust>] [--read-only] [--no-workspace] [--allow-path <relPath>...] [--model <m>] [--wait] [--poll-ms <n>] [--json]',
  options: [
    {
      name: 'adapter',
      type: 'string',
      required: true,
      choices: ADAPTER_CHOICES,
      description: 'CLI adapter to run',
    },
    { name: 'prompt', type: 'string', required: true, description: 'Prompt text' },
    { name: 'cwd', type: 'string', description: 'Workspace directory to bind' },
    {
      name: 'session-id',
      type: 'string',
      description: 'Daemon session id (generated when omitted)',
    },
    { name: 'resume', type: 'string', description: 'Native CLI session/thread id to resume' },
    {
      name: 'trust-mode',
      type: 'string',
      choices: TRUST_MODE_CHOICES,
      description: 'Trust policy tier',
    },
    { name: 'read-only', type: 'boolean', description: 'Enforce read-only tool access' },
    { name: 'no-workspace', type: 'boolean', description: 'Repo-less run (workspaceBound=false)' },
    {
      name: 'allow-path',
      type: 'string[]',
      description: 'Repo-relative write-allowed path (repeatable)',
    },
    { name: 'model', type: 'string', description: 'Model identifier' },
    {
      name: 'wait',
      alias: 'w',
      type: 'boolean',
      description:
        'Poll until the run reaches a terminal status (exit 0 completed / 2 failed / 3 aborted / 4 timed_out)',
    },
    {
      name: 'poll-ms',
      type: 'integer',
      min: 10,
      max: MAX_POLL_MS,
      description: `Poll interval ms (default ${DEFAULT_POLL_MS})`,
    },
  ],
  minPositionals: 0,
  maxPositionals: 0,
  handler: handleRunCommand,
};
