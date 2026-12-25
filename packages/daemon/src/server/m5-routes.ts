import fs from 'node:fs';
import path from 'node:path';
import {
  AbortDriverRunResponseSchema,
  type CanonicalAgentEvent,
  CreateDriverRunResponseSchema,
  type DoctorReport,
  DoctorReportSchema,
  DoctorScanRequestSchema,
  DriverRunDetailResponseSchema,
  ListPermissionsQuerySchema,
  ListPermissionsResponseSchema,
  permissionDecisionToStatus,
  PermissionRequestRecordSchema,
  type QuotaSnapshot,
  ResolvePermissionRequestSchema,
  ResolvePermissionResponseSchema,
  RuntimeStatusResponseSchema,
  ToolCallFullOutputResponseSchema,
  type TurnTimelineItem,
} from '@agent-delegate/contracts';
import { HttpRequestError } from './http-utils.js';
import { DriverRunServiceError, type DriverRunService } from '../application/runs/index.js';
import { redactSecrets } from '../domain/security/log-redaction.js';
import { StateRootSecurityError } from '../config/index.js';
import type { MessagesRepository } from '../db/repositories/channels.js';
import type { EventsLogRepository } from '../db/repositories/events-log.js';
import type { ProcessRunsRepository } from '../db/repositories/process-runs.js';
import type { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import { processLiveSecrets } from '../drivers/_shared/live-secret-registry.js';
import type { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { extractToolTargets } from '../domain/tools/tool-categorizer.js';
import {
  normalizeToolOutputForPreview,
  sliceUtf8HeadFromBuffer,
  sliceUtf8HeadSafe,
  sliceUtf8TailFromBuffer,
  sliceUtf8TailSafe,
  TRUNCATED_OUTPUT_MARKER,
} from '../planner/tool-output-normalizer.js';
import { SandboxError, type SandboxErrorCode } from '../overlay/types.js';
import type { DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

/**
 * Structural surface the M5 route handlers actually use from the real services. Production wiring
 * (`cli/m5-serve-config.ts`) passes the full `DoctorService` / `DriverRunService` / `McpPermissionServer`
 * instances, which satisfy these `Pick`s by construction; tests may pass minimal structural stubs.
 */
export interface M5RouteDeps {
  readonly doctor: Pick<DoctorService, 'getCachedReport' | 'getOrScan' | 'scan'>;
  readonly runs: Pick<DriverRunService, 'abort' | 'create' | 'get' | 'listPermissions' | 'resolvePermission'> & {
    readonly getRuntimeSummary?: DriverRunService['getRuntimeSummary'];
    readonly getEventsForRun?: DriverRunService['getEventsForRun'];
  };
  /** Must be constructed with `daemonToken` so `/mcp` rejects the master token with 403 and unknown tokens with 401. */
  readonly mcpServer: Pick<McpPermissionServer, 'handleNodeRequest'>;
  /** Optional Codex quota client for `GET /api/runtime/status?refreshQuota=1`. */
  readonly quotaClient?: Pick<CodexQuotaClient, 'fetchQuota'>;
  /** Optional latest event sequence ID getter for `GET /api/runtime/status`. */
  readonly getLatestSeqId?: () => number;
  /** Optional active plan subtask run count getter for `GET /api/runtime/status`. */
  readonly getActivePlanRunsCount?: () => number;
  /** Optional repositories & secret source for full tool call output lookup. */
  readonly eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>;
  readonly messagesRepo?: Pick<MessagesRepository, 'findById'>;
  readonly processRunsRepo?: Pick<ProcessRunsRepository, 'findById'>;
  readonly secretSource?: () => readonly (string | undefined)[];
  /** Max bytes for small JSON bodies (doctor scan, permission resolve). Defaults to 4096. */
  readonly smallBodyMaxBytes?: number;
  /** Max bytes for `POST /api/driver-runs` bodies (default 1 MiB). */
  readonly driverRunBodyMaxBytes?: number;
  /** Default probe timeout for `POST /api/doctor/scan` without `timeoutMs` (default 10000). */
  readonly defaultScanTimeoutMs?: number;
  /** Optional hook awaited after a doctor report is ready (e.g. startup preset rebind completion). */
  readonly onDoctorReportReady?: (report: DoctorReport) => Promise<void> | void;
}

const DEFAULT_SMALL_BODY_MAX_BYTES = 4096;
const DEFAULT_DRIVER_RUN_BODY_MAX_BYTES = 1024 * 1024;
const MAX_SCAN_TIMEOUT_MS = 120_000;
const MAX_IN_MEMORY_RUN_EVENTS = 5_000;
const EVENTS_LOG_MAX_PAYLOAD_BYTES = 1_048_576;
const FULL_OUTPUT_MAX_BYTES = 512 * 1024;
const OVERLAP_SAMPLE_BYTES = 4 * 1024;
const HEAD_FINAL_BASE_BYTES = 384 * 1024;
const TAIL_FINAL_BYTES = 128 * 1024;

function invalidBody(message: string, details?: unknown): HttpRequestError {
  return new HttpRequestError(400, 'INVALID_BODY', message, details !== undefined ? { details } : undefined);
}

/**
 * Sandbox rejection codes that describe an invalid client-supplied skill specification
 * (non-existent path, missing SKILL.md, unsafe name, duplicate, escape/symlink/ownership
 * refusal). These are request problems, not daemon faults.
 */
const CLIENT_SKILL_SANDBOX_CODES: ReadonlySet<SandboxErrorCode> = new Set<SandboxErrorCode>([
  'INVALID_SKILL',
  'MISSING_SKILL_MD',
  'INVALID_SKILL_NAME',
  'DUPLICATE_SKILL_NAME',
  'SKILL_PATH_ESCAPE',
]);

/**
 * Typed sandbox rejections of client-supplied mount inputs surface from `mountSession` as
 * `SandboxError` / `StateRootSecurityError` / raw errno exceptions. The SAME codes are thrown
 * for two different subsystems inside one `mountSession` call:
 *
 *   - client-supplied `skillPaths` (`sandbox/skill-mounter.ts`): `SYMLINK_REJECTED`,
 *     `NOT_A_DIRECTORY`, `NOT_A_REGULAR_FILE`, `WRONG_OWNER` with `targetPath: <skill dir>`, and
 *     raw `ENOTDIR` / `ENAMETOOLONG` rethrown from `lstatSync(<skill dir>)` with no `targetPath`;
 *   - server-owned layout (`sandbox/auth-symlinks.ts` for `~/.codex`, state-root / sandbox dir
 *     setup): the identical codes with `targetPath` under HOME or `<stateDir>`.
 *
 * The code alone carries no provenance, so the code is NOT what decides the HTTP status. The
 * request's own `skillPaths` do: an error is a client error (400 INVALID_BODY naming the path)
 * ONLY when the path it names positively matches one of the request's skill paths. Everything
 * else — auth-symlink and state-root faults, `SANDBOX_CORRUPTED`, git/baseline failures, and any
 * raw filesystem error that names no request path — stays a genuine internal error (500) so real
 * server faults are neither masked as 400s nor blamed on the client.
 */
function tryCanonicalize(resolvedPath: string): string {
  try {
    return fs.realpathSync(resolvedPath);
  } catch {
    // The path routinely does not exist (that is the client fault being reported): keep the
    // `path.resolve`d form so spellings still compare equal.
    return resolvedPath;
  }
}

/**
 * Canonical comparison basis for a path: `path.resolve`d, and `realpath`d when it exists.
 * Relative skill paths are resolved against `process.cwd()` because that is exactly what
 * `sandbox/skill-mounter.ts` (`path.resolve(rawPath)`) does — comparing on any other base would
 * make a legitimately-spelled relative skill path mismatch and turn a client fault into a 500.
 */
function canonicalPath(rawPath: string): string {
  return tryCanonicalize(path.resolve(rawPath));
}

/** Both spellings a skillPaths entry may take for the mounter: the dir itself, or the dir named by a `SKILL.md` path. */
function skillPathCandidates(rawSkillPath: string): string[] {
  const resolved = path.resolve(rawSkillPath);
  return path.basename(resolved) === 'SKILL.md' ? [path.dirname(resolved)] : [resolved];
}

function buildRequestSkillPathSet(skillPaths: readonly string[] | undefined): ReadonlySet<string> {
  const set = new Set<string>();
  for (const raw of skillPaths ?? []) {
    for (const candidate of skillPathCandidates(raw)) {
      set.add(canonicalPath(candidate));
    }
  }
  return set;
}

/**
 * True when `targetPath` is one of the request's skill paths on a canonical basis (`path.resolve`
 * + `realpath` when it exists), so `./skills/../skills/foo`, `skills/foo/` and the absolute form
 * all compare equal to what the mounter actually rejected.
 */
function isRequestSkillPath(targetPath: string | undefined, requestSkillPaths: ReadonlySet<string>): boolean {
  if (targetPath === undefined || requestSkillPaths.size === 0) {
    return false;
  }
  return requestSkillPaths.has(canonicalPath(targetPath));
}

function errorTargetPath(err: object): string | undefined {
  if ('targetPath' in err && typeof err.targetPath === 'string') {
    return err.targetPath;
  }
  // Raw `NodeJS.ErrnoException` populates `path` (the syscall's path) — no `targetPath`.
  return 'path' in err && typeof err.path === 'string' ? err.path : undefined;
}

function errorStringCode(err: object): string | undefined {
  return 'code' in err && typeof err.code === 'string' ? err.code : undefined;
}

/**
 * A plain filesystem error from node:fs (`ENOTDIR`, `ENAMETOOLONG`, …) as opposed to a typed
 * domain error, which also carries a string `code`.
 */
function isRawErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return (
    err instanceof Error &&
    !(err instanceof SandboxError) &&
    !(err instanceof StateRootSecurityError) &&
    !(err instanceof DriverRunServiceError)
  );
}

/**
 * Rethrows `err` as 400 INVALID_BODY when — and only when — it is a fault of the client-supplied
 * skill specification, established by the request data: the error names a path that canonically
 * equals one of the request's `skillPaths`. Typed rejections (`INVALID_SKILL`, `MISSING_SKILL_MD`,
 * … always carry a skill target; `SYMLINK_REJECTED` / `NOT_A_DIRECTORY` / `NOT_A_REGULAR_FILE` /
 * `WRONG_OWNER` / `INVALID_PATH` only with a matching `targetPath`) and raw errno
 * `ENOTDIR` / `ENAMETOOLONG` / `ENOENT` (only with a matching `err.path`; a pathless errno is
 * never a client error). `EACCES` is deliberately unmapped (ambiguous). Anything else is left
 * alone so the caller rethrows it as a genuine internal error.
 */
function mapSandboxMountError(err: unknown, requestSkillPaths: ReadonlySet<string>): void {
  if (err instanceof SandboxError && CLIENT_SKILL_SANDBOX_CODES.has(err.code)) {
    throw invalidBody(err.message);
  }
  if (
    !(err instanceof StateRootSecurityError || isRawErrnoException(err)) ||
    !isRequestSkillPath(errorTargetPath(err), requestSkillPaths)
  ) {
    return;
  }
  const code = errorStringCode(err);
  if (
    code === 'INVALID_PATH' ||
    code === 'SYMLINK_REJECTED' ||
    code === 'NOT_A_DIRECTORY' ||
    code === 'NOT_A_REGULAR_FILE' ||
    code === 'WRONG_OWNER' ||
    code === 'ENOTDIR' ||
    code === 'ENAMETOOLONG' ||
    code === 'ENOENT'
  ) {
    throw invalidBody(err.message);
  }
}

function mapRunServiceError(err: unknown, requestSkillPaths: ReadonlySet<string>): never {
  if (err instanceof DriverRunServiceError) {
    switch (err.code) {
      case 'ADAPTER_UNAVAILABLE':
        throw new HttpRequestError(503, 'ADAPTER_UNAVAILABLE', err.message);
      case 'RUN_NOT_FOUND':
        throw new HttpRequestError(404, 'RUN_NOT_FOUND', err.message);
      case 'INVALID_CWD':
        throw new HttpRequestError(400, 'INVALID_CWD', err.message);
      case 'ROSTER_AGENT_NOT_FOUND':
        throw new HttpRequestError(404, 'ROSTER_AGENT_NOT_FOUND', err.message);
      case 'ROSTER_AGENT_DISABLED':
        throw new HttpRequestError(400, 'ROSTER_AGENT_DISABLED', err.message, {
          details: err.details,
        });
      case 'UNKNOWN_SKILL':
        throw new HttpRequestError(400, 'UNKNOWN_SKILL', err.message, {
          details: err.details,
        });
      case 'INVALID_REQUEST':
      default:
        throw invalidBody(err.message, err.details);
    }
  }
  mapSandboxMountError(err, requestSkillPaths);
  throw err;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildDoctorGetHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return async (ctx) => {
    const cached = deps.doctor.getCachedReport();
    // Orchestrator decision: a missing cached report triggers an on-demand scan (single-flight),
    // never a 503, so `GET /api/doctor` always answers 200 with a `DoctorReport`.
    const report = cached ?? (await deps.doctor.getOrScan({ timeoutMs: deps.defaultScanTimeoutMs }));
    await deps.onDoctorReportReady?.(report);
    ctx.sendJson(200, DoctorReportSchema.parse(report));
  };
}

function buildDoctorScanHandler(deps: M5RouteDeps): DaemonRouteHandler {
  const maxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;
  return async (ctx) => {
    const body = await ctx.readJsonBody<unknown>({ allowEmpty: true, maxBytes });
    if (body !== undefined && !isPlainObject(body)) {
      throw invalidBody('Doctor scan request body must be a JSON object if provided.');
    }
    const parsed = DoctorScanRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw invalidBody('Invalid doctor scan request body.', parsed.error.issues);
    }
    const timeoutMs = parsed.data?.timeoutMs ?? deps.defaultScanTimeoutMs;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_SCAN_TIMEOUT_MS)) {
      throw invalidBody(`timeoutMs must be a positive integer <= ${MAX_SCAN_TIMEOUT_MS}.`);
    }
    const report = await deps.doctor.scan({
      includeQuota: parsed.data?.includeQuota === true,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    await deps.onDoctorReportReady?.(report);
    ctx.sendJson(200, DoctorReportSchema.parse(report));
  };
}

function buildCreateDriverRunHandler(deps: M5RouteDeps): DaemonRouteHandler {
  const maxBytes = deps.driverRunBodyMaxBytes ?? DEFAULT_DRIVER_RUN_BODY_MAX_BYTES;
  return async (ctx) => {
    const body = await ctx.readJsonBody<unknown>({ maxBytes });
    // Provenance for sandbox-mount error mapping comes from THIS request's `skillPaths` only
    // (strings only; schema validation stays inside `runs.create`).
    const requestSkillPaths = buildRequestSkillPathSet(
      isPlainObject(body) && Array.isArray(body.skillPaths)
        ? body.skillPaths.filter((p): p is string => typeof p === 'string')
        : undefined,
    );
    let created;
    try {
      created = await deps.runs.create(body);
    } catch (err) {
      mapRunServiceError(err, requestSkillPaths);
    }
    ctx.sendJson(202, CreateDriverRunResponseSchema.parse(created));
  };
}

function buildGetDriverRunHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return (ctx) => {
    const runId = ctx.params['runId'];
    if (runId === undefined || runId.length === 0) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', 'Missing run id.');
    }
    const detail = deps.runs.get(runId);
    if (detail === null) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    ctx.sendJson(200, DriverRunDetailResponseSchema.parse(detail));
  };
}

function apply512KiBOverlapRedaction(
  rawOutput: string,
  secrets: readonly (string | undefined)[],
): string {
  const marker = TRUNCATED_OUTPUT_MARKER;
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const headFinalMax = HEAD_FINAL_BASE_BYTES - markerBytes;
  const headSampleMax = headFinalMax + OVERLAP_SAMPLE_BYTES;
  const tailSampleMax = TAIL_FINAL_BYTES + OVERLAP_SAMPLE_BYTES;
  const redactedTag = '[REDACTED]';

  const rawBuf = Buffer.from(rawOutput, 'utf8');
  const rawHeadBase = sliceUtf8HeadFromBuffer(rawBuf, headFinalMax);
  const headSample = sliceUtf8HeadFromBuffer(rawBuf, headSampleMax);
  const rawTailBase = sliceUtf8TailFromBuffer(rawBuf, TAIL_FINAL_BYTES);
  const tailSample = sliceUtf8TailFromBuffer(rawBuf, tailSampleMax);

  const redactedHeadBase = redactSecrets(rawHeadBase, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });
  const redactedHeadSample = redactSecrets(headSample, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });

  const minHeadLen = Math.min(redactedHeadBase.length, redactedHeadSample.length);
  let lcp = 0;
  while (
    lcp < minHeadLen &&
    redactedHeadBase.charCodeAt(lcp) === redactedHeadSample.charCodeAt(lcp)
  ) {
    lcp += 1;
  }

  let candidateHead: string;
  let headCutTagStart: number | null = null;
  if (lcp === redactedHeadBase.length) {
    candidateHead = redactedHeadBase;
  } else {
    let resolved = false;
    for (let k = 0; k < redactedTag.length; k += 1) {
      if (lcp >= k && redactedHeadSample.startsWith(redactedTag, lcp - k)) {
        headCutTagStart = lcp - k;
        candidateHead = redactedHeadSample.slice(0, headCutTagStart + redactedTag.length);
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      for (let k = 0; k < redactedTag.length; k += 1) {
        if (lcp >= k && redactedHeadBase.startsWith(redactedTag, lcp - k)) {
          headCutTagStart = lcp - k;
          candidateHead = redactedHeadBase.slice(0, headCutTagStart + redactedTag.length);
          resolved = true;
          break;
        }
      }
    }
    if (!resolved) {
      candidateHead = redactedHeadBase.slice(0, lcp);
    }
  }
  if (
    headCutTagStart !== null &&
    Buffer.byteLength(candidateHead!, 'utf8') > headFinalMax
  ) {
    candidateHead = candidateHead!.slice(0, headCutTagStart);
  }
  const finalHead = sliceUtf8HeadSafe(candidateHead!, headFinalMax);

  const redactedTailBase = redactSecrets(rawTailBase, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });
  const redactedTailSample = redactSecrets(tailSample, {
    secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });

  const minTailLen = Math.min(redactedTailBase.length, redactedTailSample.length);
  let lcs = 0;
  while (
    lcs < minTailLen &&
    redactedTailBase.charCodeAt(redactedTailBase.length - 1 - lcs) ===
      redactedTailSample.charCodeAt(redactedTailSample.length - 1 - lcs)
  ) {
    lcs += 1;
  }

  let candidateTail: string;
  let tailAddedCutTag = false;
  if (lcs === redactedTailBase.length) {
    candidateTail = redactedTailBase;
  } else {
    const baseDiffIdx = redactedTailBase.length - lcs;
    const sampleDiffIdx = redactedTailSample.length - lcs;
    let resolved = false;
    for (let k = 0; k < redactedTag.length; k += 1) {
      if (
        sampleDiffIdx + k <= redactedTailSample.length &&
        sampleDiffIdx + k >= redactedTag.length &&
        redactedTailSample.endsWith(redactedTag, sampleDiffIdx + k)
      ) {
        candidateTail = redactedTailSample.slice(sampleDiffIdx + k - redactedTag.length);
        tailAddedCutTag = true;
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      for (let k = 0; k < redactedTag.length; k += 1) {
        if (
          baseDiffIdx + k <= redactedTailBase.length &&
          baseDiffIdx + k >= redactedTag.length &&
          redactedTailBase.endsWith(redactedTag, baseDiffIdx + k)
        ) {
          candidateTail = redactedTailBase.slice(baseDiffIdx + k - redactedTag.length);
          tailAddedCutTag = true;
          resolved = true;
          break;
        }
      }
    }
    if (!resolved) {
      candidateTail = redactedTailBase.slice(baseDiffIdx);
    }
  }
  if (
    tailAddedCutTag &&
    candidateTail!.startsWith(redactedTag) &&
    Buffer.byteLength(candidateTail!, 'utf8') > TAIL_FINAL_BYTES
  ) {
    candidateTail = candidateTail!.slice(redactedTag.length);
  }
  const finalTail = sliceUtf8TailSafe(candidateTail!, TAIL_FINAL_BYTES);

  return `${finalHead}${marker}${finalTail}`;
}

function buildGetToolCallOutputHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return (ctx) => {
    const runId = ctx.params['runId'];
    if (runId === undefined || runId.trim().length === 0) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', 'Missing run id.');
    }
    const toolCallId = ctx.params['toolCallId'];
    if (toolCallId === undefined || toolCallId.trim().length === 0) {
      throw new HttpRequestError(404, 'TOOL_CALL_NOT_FOUND', 'Missing tool call id.');
    }
    if (ctx.searchParams.getAll('messageId').length > 1) {
      throw new HttpRequestError(400, 'INVALID_QUERY', 'Duplicate messageId query parameter.');
    }
    const rawMessageId = ctx.searchParams.get('messageId');
    let messageId: number | undefined;
    if (rawMessageId !== null) {
      if (!/^[1-9]\d*$/.test(rawMessageId)) {
        throw new HttpRequestError(400, 'INVALID_QUERY', 'Invalid messageId query parameter.');
      }
      const parsedId = Number(rawMessageId);
      if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
        throw new HttpRequestError(400, 'INVALID_QUERY', 'Invalid messageId query parameter.');
      }
      messageId = parsedId;
    }

    let found = false;
    let toolName: string | undefined;
    let command: string | undefined;
    let isError: boolean | undefined;
    const outputDeltas: string[] = [];
    let finishedOutput: unknown;
    let truncated = false;
    let memEvents: readonly CanonicalAgentEvent[] | null = null;

    if (typeof deps.runs.getEventsForRun === 'function') {
      memEvents = deps.runs.getEventsForRun(runId);
      if (memEvents !== null) {
        if (memEvents.length > MAX_IN_MEMORY_RUN_EVENTS) {
          truncated = true;
        } else {
          for (const ev of memEvents) {
            if (
              ev.type !== 'tool_call_started' &&
              ev.type !== 'tool_call_updated' &&
              ev.type !== 'tool_call_finished'
            ) {
              continue;
            }
            if (ev.toolCallId !== toolCallId) {
              continue;
            }
            found = true;
            if (typeof ev.toolName === 'string' && ev.toolName.trim().length > 0) {
              toolName = ev.toolName.trim();
            }
            if (ev.type === 'tool_call_started') {
              const extractedCmd = extractToolTargets(ev.toolName, ev.input).command;
              if (extractedCmd !== undefined && extractedCmd.trim().length > 0) {
                command = extractedCmd.trim();
              }
            } else if (ev.type === 'tool_call_updated') {
              if (ev.input !== undefined) {
                const extractedCmd = extractToolTargets(toolName ?? 'tool', ev.input).command;
                if (extractedCmd !== undefined && extractedCmd.trim().length > 0) {
                  command = extractedCmd.trim();
                }
              }
              if (typeof ev.outputDelta === 'string' && ev.outputDelta.length > 0) {
                outputDeltas.push(ev.outputDelta);
              }
            } else if (ev.type === 'tool_call_finished') {
              isError = ev.isError;
              if (ev.output !== undefined) {
                finishedOutput = ev.output;
              }
            }
          }
        }
      }
    }

    if (!found && deps.eventsLogRepo !== undefined) {
      const logged = deps.eventsLogRepo.listByRunId(
        runId,
        ['agent.tool_call_updated', 'agent.tool_call_finished'],
        {
          limit: MAX_IN_MEMORY_RUN_EVENTS,
          maxPayloadBytes: EVENTS_LOG_MAX_PAYLOAD_BYTES,
        },
      );
      if (logged.truncated) {
        truncated = true;
      }
      for (const env of logged.events) {
        const payload = isPlainObject(env.payload) ? env.payload : null;
        if (payload === null || payload['toolCallId'] !== toolCallId) {
          continue;
        }
        found = true;
        if (typeof payload['toolName'] === 'string' && payload['toolName'].trim().length > 0) {
          toolName = payload['toolName'].trim();
        }
        if (env.event_type === 'agent.tool_call_updated') {
          if (payload['input'] !== undefined) {
            const extractedCmd = extractToolTargets(toolName ?? 'tool', payload['input']).command;
            if (extractedCmd !== undefined && extractedCmd.trim().length > 0) {
              command = extractedCmd.trim();
            }
          }
          if (typeof payload['outputDelta'] === 'string' && payload['outputDelta'].length > 0) {
            outputDeltas.push(payload['outputDelta']);
          }
        } else if (env.event_type === 'agent.tool_call_finished') {
          if (typeof payload['isError'] === 'boolean') {
            isError = payload['isError'];
          }
          if (payload['output'] !== undefined) {
            finishedOutput = payload['output'];
          }
        }
      }
    }

    if (!found) {
      const msg =
        messageId !== undefined && deps.messagesRepo !== undefined
          ? deps.messagesRepo.findById(messageId)
          : null;
      const timelineItem = msg?.metadata.timeline?.find(
        (item): item is Extract<TurnTimelineItem, { kind: 'tool_call' }> =>
          item.kind === 'tool_call' && item.toolCallId === toolCallId,
      );
      if (timelineItem !== undefined && timelineItem.outputTruncated !== true) {
        const inlineOutput = timelineItem.outputPreview ?? '';
        ctx.sendJson(
          200,
          ToolCallFullOutputResponseSchema.parse({
            runId,
            toolCallId,
            output: inlineOutput,
            outputBytes: Buffer.byteLength(inlineOutput, 'utf8'),
            truncated: false,
            toolName: timelineItem.toolName,
            ...(timelineItem.command !== undefined ? { command: timelineItem.command } : {}),
            isError: timelineItem.isError,
          }),
        );
        return;
      }

      const hasProcessRun =
        deps.processRunsRepo !== undefined &&
        (deps.processRunsRepo.findById(runId) ??
          deps.processRunsRepo.findById(`${runId}_appsrv`) ??
          deps.processRunsRepo.findById(`${runId}_serve`)) !== null;
      const hasMessageRun = msg?.metadata.runId === runId;
      const hasMemoryRun = memEvents !== null;
      if (hasProcessRun || hasMessageRun || hasMemoryRun) {
        throw new HttpRequestError(
          410,
          'OUTPUT_EVICTED',
          `Tool call output for run "${runId}" and tool call "${toolCallId}" has been evicted.`,
        );
      }
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }

    const deltaCombined = outputDeltas.join('');
    const finishedNormalized = normalizeToolOutputForPreview(finishedOutput);
    const rawOutput =
      Buffer.byteLength(deltaCombined, 'utf8') > Buffer.byteLength(finishedNormalized, 'utf8')
        ? deltaCombined
        : finishedNormalized;

    const secrets = deps.secretSource?.() ?? processLiveSecrets.list();
    let finalOutput: string;
    if (Buffer.byteLength(rawOutput, 'utf8') <= FULL_OUTPUT_MAX_BYTES) {
      finalOutput = redactSecrets(rawOutput, {
        secrets,
        maxLength: Number.MAX_SAFE_INTEGER,
      });
      if (Buffer.byteLength(finalOutput, 'utf8') > FULL_OUTPUT_MAX_BYTES) {
        truncated = true;
        finalOutput = apply512KiBOverlapRedaction(finalOutput, secrets);
      }
    } else {
      truncated = true;
      finalOutput = apply512KiBOverlapRedaction(rawOutput, secrets);
    }

    ctx.sendJson(
      200,
      ToolCallFullOutputResponseSchema.parse({
        runId,
        toolCallId,
        output: finalOutput,
        outputBytes: Buffer.byteLength(finalOutput, 'utf8'),
        truncated,
        ...(toolName !== undefined ? { toolName } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(isError !== undefined ? { isError } : {}),
      }),
    );
  };
}

function buildAbortDriverRunHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return async (ctx) => {
    const runId = ctx.params['runId'];
    if (runId === undefined || runId.length === 0) {
      throw new HttpRequestError(404, 'RUN_NOT_FOUND', 'Missing run id.');
    }
    let result;
    try {
      result = await deps.runs.abort(runId);
    } catch (err) {
      // An abort request carries no skillPaths, so no sandbox error can prove client provenance
      // here: the mapper never turns one into a 400.
      mapRunServiceError(err, new Set<string>());
    }
    ctx.sendJson(200, AbortDriverRunResponseSchema.parse(result));
  };
}

function buildListPermissionsHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return (ctx) => {
    for (const key of ['status', 'runId', 'sessionId'] as const) {
      if (ctx.searchParams.getAll(key).length > 1) {
        throw new HttpRequestError(400, 'INVALID_QUERY', `Duplicate ${key} query parameter.`);
      }
    }
    const rawQuery = {
      status: ctx.searchParams.get('status') ?? undefined,
      runId: ctx.searchParams.get('runId') ?? undefined,
      sessionId: ctx.searchParams.get('sessionId') ?? undefined,
    };
    const parsed = ListPermissionsQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new HttpRequestError(400, 'INVALID_QUERY', 'Invalid permissions query parameters.', {
        details: parsed.error.issues,
      });
    }
    const requests = deps.runs.listPermissions(parsed.data).map((r) => PermissionRequestRecordSchema.parse(r));
    ctx.sendJson(200, ListPermissionsResponseSchema.parse({ requests }));
  };
}

function buildResolvePermissionHandler(deps: M5RouteDeps): DaemonRouteHandler {
  const maxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;
  return async (ctx) => {
    const requestId = ctx.params['requestId'];
    const body = await ctx.readJsonBody<unknown>({ maxBytes });
    if (!isPlainObject(body)) {
      throw invalidBody('Resolve permission request body must be a JSON object.');
    }
    const parsed = ResolvePermissionRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw invalidBody('Invalid resolve permission request body.', parsed.error.issues);
    }
    if (requestId === undefined || requestId.trim().length === 0) {
      throw new HttpRequestError(404, 'PERMISSION_NOT_FOUND', 'Missing permission request id.');
    }
    const result = deps.runs.resolvePermission(requestId, parsed.data.decision, parsed.data.reason);
    if (result.status === 'not_found') {
      throw new HttpRequestError(404, 'PERMISSION_NOT_FOUND', `Unknown permission request "${requestId}".`);
    }
    if (result.status === 'already_resolved') {
      throw new HttpRequestError(409, 'ALREADY_RESOLVED', `Permission request "${requestId}" is already resolved.`);
    }
    const record = result.request;
    ctx.sendJson(
      200,
      ResolvePermissionResponseSchema.parse({
        requestId: record.id,
        decision: parsed.data.decision,
        status: permissionDecisionToStatus(parsed.data.decision),
      }),
    );
  };
}

function buildMcpHandler(deps: M5RouteDeps): DaemonRouteHandler {
  return (ctx) => deps.mcpServer.handleNodeRequest(ctx.req, ctx.res);
}

function pickNewerQuota(a: QuotaSnapshot | null, b: QuotaSnapshot | null): QuotaSnapshot | null {
  if (a === null) return b;
  if (b === null) return a;
  const aTime = Date.parse(a.fetchedAt);
  const bTime = Date.parse(b.fetchedAt);
  if (Number.isFinite(bTime) && (!Number.isFinite(aTime) || bTime > aTime)) {
    return b;
  }
  return a;
}

function buildRuntimeStatusHandler(deps: M5RouteDeps): DaemonRouteHandler {
  let cachedQuotaSnapshot: QuotaSnapshot | null = null;
  let inflightQuotaFetch: Promise<QuotaSnapshot | null> | null = null;

  const getDoctorCachedQuota = (): QuotaSnapshot | null =>
    deps.doctor.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')?.quota ?? null;

  return async (ctx) => {
    const refreshValues = ctx.searchParams.getAll('refreshQuota');
    if (refreshValues.length > 1) {
      throw new HttpRequestError(400, 'INVALID_QUERY', 'Duplicate refreshQuota query parameter.');
    }
    const rawRefresh = refreshValues[0];
    if (
      rawRefresh !== undefined &&
      rawRefresh !== '1' &&
      rawRefresh !== 'true' &&
      rawRefresh !== '0' &&
      rawRefresh !== 'false'
    ) {
      throw new HttpRequestError(
        400,
        'INVALID_QUERY',
        'Invalid refreshQuota query parameter: expected 1, 0, true, or false.',
      );
    }
    const refreshQuota = rawRefresh === '1' || rawRefresh === 'true';

    let codexQuota: QuotaSnapshot | null;
    if (refreshQuota && deps.quotaClient !== undefined) {
      if (inflightQuotaFetch === null) {
        const client = deps.quotaClient;
        const timeoutMs = deps.defaultScanTimeoutMs;
        inflightQuotaFetch = client
          .fetchQuota(timeoutMs !== undefined ? { timeoutMs } : {})
          .then((snapshot) => {
            cachedQuotaSnapshot = snapshot;
            return snapshot;
          })
          .catch(() => null)
          .finally(() => {
            inflightQuotaFetch = null;
          });
      }
      codexQuota = await inflightQuotaFetch;
    } else {
      codexQuota = pickNewerQuota(cachedQuotaSnapshot, getDoctorCachedQuota());
    }

    const summary = deps.runs.getRuntimeSummary?.() ?? {
      activeRuns: 0,
      globalMaxParallel: 4,
      perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    };
    const latestSeqId = deps.getLatestSeqId ? deps.getLatestSeqId() : 0;
    const activePlanRuns = deps.getActivePlanRunsCount ? deps.getActivePlanRunsCount() : undefined;

    ctx.sendJson(
      200,
      RuntimeStatusResponseSchema.parse({
        activeRuns: summary.activeRuns,
        globalMaxParallel: summary.globalMaxParallel,
        perAdapterActive: summary.perAdapterActive,
        codexQuota,
        usage: summary.usage,
        latestSeqId,
        ...(activePlanRuns !== undefined ? { activePlanRuns } : {}),
      }),
    );
  };
}

/**
 * Builds the M5 route table (authenticated via master bearer unless `auth: 'custom'`):
 *
 * | Method | Path | Status codes |
 * |---|---|---|
 * | GET | `/api/doctor` | 200 |
 * | POST | `/api/doctor/scan` | 200, 400 INVALID_BODY / INVALID_JSON |
 * | GET | `/api/runtime/status` | 200, 400 INVALID_QUERY |
 * | POST | `/api/driver-runs` | 202, 400 INVALID_BODY / INVALID_CWD, 503 ADAPTER_UNAVAILABLE |
 * | GET | `/api/driver-runs/:runId` | 200, 404 RUN_NOT_FOUND |
 * | POST | `/api/driver-runs/:runId/abort` | 200, 404 RUN_NOT_FOUND |
 * | GET | `/api/permissions` | 200, 400 INVALID_QUERY |
 * | POST | `/api/permissions/:requestId/resolve` | 200, 400, 404 PERMISSION_NOT_FOUND, 409 ALREADY_RESOLVED |
 * | POST/GET/DELETE | `/mcp` (custom auth) | 401, 403 (inside `McpPermissionServer`), 200, 405 |
 */
export function createM5Routes(deps: M5RouteDeps): DaemonRouteDefinition[] {
  return [
    { method: 'GET', path: '/api/doctor', auth: 'daemon_bearer', handler: buildDoctorGetHandler(deps) },
    { method: 'POST', path: '/api/doctor/scan', auth: 'daemon_bearer', handler: buildDoctorScanHandler(deps) },
    { method: 'GET', path: '/api/runtime/status', auth: 'daemon_bearer', handler: buildRuntimeStatusHandler(deps) },
    { method: 'POST', path: '/api/driver-runs', auth: 'daemon_bearer', handler: buildCreateDriverRunHandler(deps) },
    { method: 'GET', path: '/api/driver-runs/:runId', auth: 'daemon_bearer', handler: buildGetDriverRunHandler(deps) },
    {
      method: 'GET',
      path: '/api/driver-runs/:runId/tool-calls/:toolCallId/output',
      auth: 'daemon_bearer',
      handler: buildGetToolCallOutputHandler(deps),
    },
    {
      method: 'POST',
      path: '/api/driver-runs/:runId/abort',
      auth: 'daemon_bearer',
      handler: buildAbortDriverRunHandler(deps),
    },
    { method: 'GET', path: '/api/permissions', auth: 'daemon_bearer', handler: buildListPermissionsHandler(deps) },
    {
      method: 'POST',
      path: '/api/permissions/:requestId/resolve',
      auth: 'daemon_bearer',
      handler: buildResolvePermissionHandler(deps),
    },
    { method: ['POST', 'GET', 'DELETE'], path: '/mcp', auth: 'custom', handler: buildMcpHandler(deps) },
  ];
}
