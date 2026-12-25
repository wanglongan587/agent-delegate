import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AbortDriverRunResponse,
  ADAPTER_IDS,
  AdapterIdSchema,
  CanonicalAgentEventSchema,
  type CanonicalAgentEvent,
  CreateDriverRunRequestSchema,
  type CreateDriverRunRequest,
  type CreateDriverRunResponse,
  DEFAULT_TRUST_MODE,
  type DriverRunDetailResponse,
  type DriverRunStatus,
  DriverRunDetailResponseSchema,
  EntityIdSchema,
  type IsolationMode,
  type McpServerRef,
  type McpSessionRole,
  PERMISSION_MCP_TOOL_NAME,
  type PermissionDecision,
  type PermissionRequestRecord,
  PLANNER_MCP_TOOL_NAMES,
  type ProcessRunRecord,
  type ReasoningEffort,
  type RosterAgent,
  SafeSessionIdSchema,
  toPermissionRequestRecord,
  type AdapterId,
  type TurnFailureReason,
  type Workspace,
  type WorkspaceKind,
  isTerminalDriverRunStatus,
} from '@agent-delegate/contracts';
import {
  assertPathContained,
  resolveAgentMemoryPath,
  resolveWorkspaceMemoryPath,
  type StatePaths,
  StateRootSecurityError,
} from '../config/index.js';
import type { PermissionBroker, BrokerResolveResult } from '../drivers/core/permission-broker.js';
import type { DriverRegistry } from '../drivers/core/driver-registry.js';
import type { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import {
  type DriverImageAttachment,
  type DriverTurnHandle,
  type DriverTurnResult,
  SteerFallbackError,
} from '../drivers/core/types.js';
import { projectToolInputForEvent } from '../domain/tools/tool-input-projector.js';
import type { DriverProcessSpawnInfo } from '../drivers/_shared/driver-process-info.js';
import type { ListPermissionRequestsFilter } from '../db/repositories/permission-requests.js';
import type {
  EventsLogRepository,
  ListEventsByRunIdResult,
} from '../db/repositories/events-log.js';
import type { ProcessRunsRepository } from '../db/repositories/process-runs.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { SessionOverlay } from '../overlay/session-overlay.js';
import { SandboxError } from '../overlay/types.js';
import type { EventBus } from '../bus/event-bus.js';
import { DaemonServiceError } from '../services/service-errors.js';

export type DriverRunServiceErrorCode =
  | 'ADAPTER_UNAVAILABLE'
  | 'RUN_NOT_FOUND'
  | 'INVALID_CWD'
  | 'INVALID_REQUEST'
  | 'ROSTER_AGENT_NOT_FOUND'
  | 'ROSTER_AGENT_DISABLED'
  | 'UNKNOWN_SKILL';

/** Error carried by the terminal events/state synthesized for a run interrupted by a daemon restart. */
export const INTERRUPTED_RUN_ERROR_MESSAGE = 'Daemon restarted while run was in progress.';
/** `run.<status>` bus events emitted by `publishStatus` (and the startup reconciler) for a driver run. */
const RUN_STATUS_EVENT_TYPES = [
  'run.starting',
  'run.running',
  'run.awaiting_permission',
  'run.completed',
  'run.failed',
  'run.aborted',
  'run.timed_out',
  'run.stopped',
] as const;
const RUN_STATUS_EVENT_TYPE_SET: ReadonlySet<string> = new Set<string>(RUN_STATUS_EVENT_TYPES);
/** Maps a persisted terminal `run.*` event type back to the `DriverRunStatus` it records. */
const TERMINAL_RUN_EVENT_STATUS: Readonly<Record<string, DriverRunStatus>> = {
  'run.completed': 'completed',
  'run.failed': 'failed',
  'run.aborted': 'aborted',
  'run.timed_out': 'timed_out',
  'run.stopped': 'stopped',
};

/** Max time abort() waits for the driver's result promise to settle before force-finalizing. */
export const ABORT_GRACE_MS = 5000;
/** Bounded wait when a new run spawns on a sessionId with a still-settling prior run teardown. */
export const DEFAULT_SESSION_TEARDOWN_GRACE_MS = 1000;
/** Max time the result path waits for trailing events to drain after `result` settles. */
export const EVENT_DRAIN_GRACE_MS = 1000;
/** Debounce window (ms) per workspace for emitting `workspace.files_changed` after file-editing tool calls. */
export const WORKSPACE_FILES_CHANGED_DEBOUNCE_MS = 250;
const FILE_CITATION_RULE =
  'When referencing files or specific code lines from the workspace in your response, format them as Markdown links using workspace-relative forward-slash paths and #L<line> anchors (for example: [请求构造](internal/gateway/idaas.go#L118) or [App.tsx](packages/web/src/client/App.tsx#L46-L60)); keep non-file identifiers, CLI commands, and HTTP route paths (such as /api/health) as regular inline code.';

const FILE_WRITING_TOOL_NAMES = new Set<string>([
  'edit',
  'write',
  'write_file',
  'write_to_file',
  'edit_file',
  'multi_edit',
  'multiedit',
  'replace_file_content',
  'multi_replace_file_content',
  'notebook_edit',
  'notebookedit',
  'apply_patch',
  'create_file',
  'delete_file',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'patch_file',
]);

function isFileWritingTool(category: string, toolName: string | undefined): boolean {
  if (category === 'edit') {
    return true;
  }
  if (typeof toolName !== 'string' || toolName.trim().length === 0) {
    return false;
  }
  return FILE_WRITING_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

function extractPathsFromToolInput(input: unknown): string[] {
  if (input === null || input === undefined || typeof input !== 'object') {
    return [];
  }
  const obj = input as Record<string, unknown>;
  const found = new Set<string>();
  const addIfNonEmpty = (val: unknown): void => {
    if (typeof val === 'string' && val.trim().length > 0) {
      found.add(val.trim());
    }
  };
  for (const key of [
    'file_path',
    'filePath',
    'FilePath',
    'path',
    'Path',
    'target_file',
    'targetFile',
    'TargetFile',
    'targetPath',
    'absolute_path',
    'absolutePath',
    'AbsolutePath',
    'filename',
    'notebook_path',
  ]) {
    addIfNonEmpty(obj[key]);
  }
  if (Array.isArray(obj['paths'])) {
    for (const p of obj['paths']) {
      addIfNonEmpty(p);
    }
  }
  if (Array.isArray(obj['changes'])) {
    for (const item of obj['changes']) {
      if (item !== null && typeof item === 'object') {
        addIfNonEmpty((item as Record<string, unknown>)['path']);
        addIfNonEmpty((item as Record<string, unknown>)['filePath']);
      }
    }
  }
  return [...found];
}

/**
 * Operator-level CLI binary overrides. These select WHICH executable a driver spawns (never a
 * secret), so they must reach the driver even when the service was configured with a reduced
 * `env` snapshot: the mounter sanitizes only the env it is given, and the daemon process itself
 * may carry the overrides (e.g. `AGENT_DELEGATE_*_BIN` exported for the whole test/measurement
 * run). They are merged UNDER the mounted, sanitized sandbox env — the sandbox env always wins,
 * and token-bearing values are still scrubbed, so isolation is never weakened.
 */
const OPERATOR_BINARY_OVERRIDE_ENV_KEYS = [
  'AGENT_DELEGATE_CLAUDE_BIN',
  'AGENT_DELEGATE_CODEX_BIN',
  'AGENT_DELEGATE_OPENCODE_BIN',
  'AGENT_DELEGATE_PI_BIN',
  'AGENT_DELEGATE_ANTIGRAVITY_BIN',
  'AGENT_DELEGATE_AGY_BIN',
] as const;

/**
 * Merges operator binary overrides from the daemon process env underneath the sanitized sandbox
 * env. Only the four documented `AGENT_DELEGATE_*_BIN` keys pass; values containing the daemon
 * token or the session MCP token are dropped (defense in depth on top of the frozen sanitizer).
 */
export function mergeOperatorBinaryOverrides(
  sandboxEnv: NodeJS.ProcessEnv,
  processEnv: NodeJS.ProcessEnv,
  secrets: readonly string[],
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...sandboxEnv };
  for (const key of OPERATOR_BINARY_OVERRIDE_ENV_KEYS) {
    if (merged[key] !== undefined) {
      continue;
    }
    const value = processEnv[key];
    if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
      continue;
    }
    if (secrets.some((secret) => secret.length > 0 && value.includes(secret))) {
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Bounded wait: resolves when `promise` settles OR after `ms`, whichever comes first. The timer
 * is cleared as soon as the promise settles and deliberately KEEPS the event loop referenced
 * while the wait is pending: an unref'd grace timer would let an otherwise-idle process drain
 * its event loop before force-finalize could run (the abort caller would never observe a
 * terminal status).
 */
function raceWithDeadline(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

export class DriverRunServiceError extends Error {
  readonly code: DriverRunServiceErrorCode;
  readonly details?: unknown;

  constructor(code: DriverRunServiceErrorCode, message: string, options?: { readonly details?: unknown }) {
    super(message);
    this.name = 'DriverRunServiceError';
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export interface DriverRunInternalOptions {
  readonly mcpRefs?: readonly McpServerRef[];
  readonly mcpSessionRole?: McpSessionRole;
  readonly subtaskId?: string | null;
  readonly extraInstructions?: readonly string[];
  readonly allowDisabledRosterAgent?: boolean;
  readonly workspaceMemoryOverride?: string;
  readonly agentMemoOverride?: string;
  readonly personaPromptOverride?: string;
  readonly allowedMcpTools?: readonly string[];
  readonly allowWholeWorkspace?: boolean;
  readonly suppressBusEvents?: boolean;
  readonly isolationMode?: IsolationMode;
  readonly effort?: ReasoningEffort | null;
  readonly worktreePath?: string | null;
  readonly snapshotId?: string | null;
  readonly worktreeSnapshotId?: string | null;
  readonly planId?: string | null;
  readonly roleCode?: string | null;
  readonly forkSession?: boolean;
  /** Optional validated local image attachments to deliver to the driver turn. */
  readonly images?: readonly DriverImageAttachment[];
  /** Optional per-run live process observer fired as soon as this run owns a spawned/reused CLI process. */
  readonly onProcessSpawned?: (info: DriverProcessSpawnInfo) => void;
}

const PLANNER_RESTRICTED_MCP_TOOL_SET: ReadonlySet<string> = new Set<string>(
  PLANNER_MCP_TOOL_NAMES.flatMap((name) => [
    name.toLowerCase(),
    `mcp__agent-delegate__${name}`.toLowerCase(),
    `mcp__agent_delegate__${name}`.toLowerCase(),
    `mcp_agent-delegate_${name}`.toLowerCase(),
    `mcp_agent_delegate_${name}`.toLowerCase(),
  ]),
);

function resolveAllowedMcpToolsForRole(
  role: McpSessionRole,
  requestedAllowedMcpTools?: readonly string[],
): readonly string[] | undefined {
  if (role === 'planner') {
    const tools = new Set<string>();
    for (const name of PLANNER_MCP_TOOL_NAMES) {
      tools.add(name);
      tools.add(`mcp__agent-delegate__${name}`);
      tools.add(`mcp__agent_delegate__${name}`);
      tools.add(`mcp_agent-delegate_${name}`);
      tools.add(`mcp_agent_delegate_${name}`);
    }
    tools.add(PERMISSION_MCP_TOOL_NAME);
    tools.add(`mcp__agent-delegate__${PERMISSION_MCP_TOOL_NAME}`);
    tools.add(`mcp__agent_delegate__${PERMISSION_MCP_TOOL_NAME}`);
    tools.add(`mcp_agent-delegate_${PERMISSION_MCP_TOOL_NAME}`);
    tools.add(`mcp_agent_delegate_${PERMISSION_MCP_TOOL_NAME}`);
    for (const extra of requestedAllowedMcpTools ?? []) {
      const trimmed = extra.trim();
      if (trimmed.length > 0) {
        tools.add(trimmed);
      }
    }
    return [...tools];
  }

  if (requestedAllowedMcpTools === undefined) {
    return undefined;
  }
  const filtered = requestedAllowedMcpTools
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !PLANNER_RESTRICTED_MCP_TOOL_SET.has(t.toLowerCase()));
  return filtered.length > 0 ? [...new Set(filtered)] : undefined;
}

export type DriverRunPolicyFailureKind = 'allow_paths_violation' | 'permission_denied' | 'ungated_tool_execution';

export interface DriverRunCompletion {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly status: DriverRunStatus;
  readonly nativeSessionId: string | null;
  readonly processRunId: string | null;
  readonly logPath: string | null;
  readonly stderrPath: string | null;
  readonly text: string;
  readonly failureReason: TurnFailureReason | null;
  readonly policyFailureKind?: DriverRunPolicyFailureKind | null;
  readonly error: string | null;
  readonly events: readonly CanonicalAgentEvent[];
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly claudeConfigDir?: string | null;
}

export interface DriverRunRuntimeSummary {
  readonly activeRuns: number;
  readonly globalMaxParallel: number;
  readonly perAdapterActive: Record<AdapterId, number>;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly turns: number;
  };
}

export interface BeforeWritableTurnContext {
  readonly workspaceId: string;
  readonly workspaceKind: WorkspaceKind;
  readonly channelId: string | null;
  readonly runId: string;
  readonly roleCode: string | null;
  readonly targetDir: string;
  readonly worktreeSnapshotId: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
}

export interface AfterWritableTurnContext extends BeforeWritableTurnContext {
  readonly changedPaths: readonly string[];
  readonly status: DriverRunStatus;
}

export interface DriverRunServiceOptions {
  readonly registry: DriverRegistry;
  readonly mounter: SessionOverlay;
  readonly permissionBroker: PermissionBroker;
  readonly mcpServer: McpPermissionServer;
  readonly eventBus: EventBus;
  /** Used to resolve the bound loopback base URL lazily (after `server.start()`). */
  readonly getBaseUrl: () => string;
  readonly daemonToken: string;
  readonly workspacesRepo?: WorkspacesRepository;
  readonly rosterAgentsRepo?: RosterAgentsRepository;
  readonly skillsIndexRepo?: SkillsIndexRepository;
  readonly processRunsRepo?: ProcessRunsRepository;
  /**
   * Persisted event log used to rebuild `GET /api/driver-runs/:runId` for runs that are no longer
   * held in memory (e.g. after a daemon restart). Without it only live/in-process runs resolve.
   */
  readonly eventsLogRepo?: Pick<EventsLogRepository, 'listByRunId'>;
  readonly statePaths?: StatePaths;
  readonly defaultCwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
  /**
   * Keep the MCP session (and the broker's `allow_session` grants) alive after a run reaches
   * `completed`, so a follow-up turn with the SAME `sessionId` reuses the session token and hits
   * the session grant cache. Default `false` (revoke on every terminal status). Non-completed
   * terminals (`failed` / `aborted` / `timed_out`) ALWAYS revoke regardless of this flag.
   * Explicit disposal: `disposeSession(sessionId)` or `disposeAll()`.
   */
  readonly keepCompletedSessions?: boolean;
  /** Optional global max parallel concurrency cap reported in runtime status summaries (defaults to 4). */
  readonly globalMaxParallel?: number;
  /**
   * Optional observation hook fired whenever a live process identity is attributed to an ACTIVE
   * run (see `handleProcessSpawned`). Diagnostic only — the run detail is updated regardless.
   */
  readonly onDriverProcessSpawned?: (runId: string, info: DriverProcessSpawnInfo) => void;
  /**
   * Optional pre-turn snapshot hook invoked right before starting a writable run on a bound
   * `git` or `folder` workspace (so `TurnSnapshotService` / `FolderSnapshotService` captures the
   * pre-turn baseline).
   */
  readonly onBeforeWritableTurn?: (context: BeforeWritableTurnContext) => Promise<void> | void;
  /**
   * Optional post-turn snapshot hook invoked right after a writable turn settles and before
   * terminal run status events are published (so `TurnSnapshotService` / `FolderSnapshotService`
   * captures `afterTreeOid` / post-turn folder snapshot & `changedFilesJson`).
   */
  readonly onAfterWritableTurn?: (context: AfterWritableTurnContext) => Promise<void> | void;
  /** Optional override for `ABORT_GRACE_MS` (defaults to `ABORT_GRACE_MS`). */
  readonly abortGraceMs?: number;
  /**
   * Optional bounded wait (ms) before spawning a new run on a `sessionId` whose prior aborted
   * run teardown is still settling (defaults to `min(DEFAULT_SESSION_TEARDOWN_GRACE_MS, abortGraceMs)`).
   */
  readonly sessionTeardownGraceMs?: number;
}

export interface ActiveChannelRunSummary {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly status: DriverRunStatus;
  readonly channelId: string;
  readonly workspaceId: string | null;
  readonly subtaskId: string | null;
  readonly agentId: string | null;
  readonly model: string | null;
  readonly reasoningEffort: ReasoningEffort | null;
  readonly startedAt: string;
}

export interface SteerRunResult {
  readonly mode: 'native' | 'unsupported';
}

interface RunRecord {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  status: DriverRunStatus;
  nativeSessionId: string | null;
  processRunId: string | null;
  logPath: string | null;
  stderrPath: string | null;
  readonly events: CanonicalAgentEvent[];
  readonly startedAt: string;
  finishedAt: string | null;
  error: string | null;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly subtaskId: string | null;
  readonly agentId: string | null;
  readonly model: string | null;
  readonly reasoningEffort: ReasoningEffort | null;
  readonly claudeConfigDir: string | null;
  readonly overlaySkillsDir: string;
  handle: DriverTurnHandle | null;
  /** Resolves when the driver's event stream has fully drained (closed) or errored. */
  eventsDrained: Promise<void>;
  /** Resolves when `awaitResult()` (including `finalizeWithCleanup`) has settled. */
  cleanupPromise: Promise<void>;
  abortRequested: boolean;
  /** Set when the daemon-side `timeoutMs` timer fired (terminal status is forced to `timed_out`). */
  timedOut: boolean;
  /**
   * Set when any permission of this run was resolved `deny`. Drivers may still report `completed`
   * (the CLI turn ends gracefully with a denied tool_result — F16 contract), but at the RUN level
   * a denied permission means the requested work was not authorized: the run finalizes `failed`.
   */
  permissionDenied: boolean;
  abortPromise: Promise<void> | null;
  timeoutTimer: NodeJS.Timeout | null;
  text: string;
  failureReason: TurnFailureReason | null;
  policyFailureKind: DriverRunPolicyFailureKind | null;
  usageInputTokens: number;
  usageOutputTokens: number;
  turnCounted: boolean;
  readonly isWritable: boolean;
  /** How the driver actually ran the turn (Pi): `json-legacy` or `rpc-hook`. */
  executionMode: 'json-legacy' | 'rpc-hook' | null;
  executionDiagnostic: string | null;
  /** Releases the driver's per-session slot (Pi) once the post-turn audit is finished. Idempotent. */
  releaseSessionGate: () => void;
  /** True once `onBeforeWritableTurn` (or deferred slot acquisition) has completed for this run. */
  beforeWritableTurnCompleted: boolean;
  readonly effectiveCwd: string | null;
  readonly writableTurnContext: BeforeWritableTurnContext | null;
  readonly toolInputsByCallId: Map<string, { readonly toolName: string; readonly paths: string[] }>;
  readonly referencedPaths: Set<string>;
  referencedPathsGcTimer: NodeJS.Timeout | null;
  hasEditTools: boolean;
  hasUnflushedEditTools: boolean;
  readonly suppressBusEvents: boolean;
  readonly onProcessSpawned?: (info: DriverProcessSpawnInfo) => void;
  readonly completionPromise: Promise<DriverRunCompletion>;
  readonly resolveCompletion: (completion: DriverRunCompletion) => void;
}

interface WorkspaceFilesChangedPending {
  timer: NodeJS.Timeout | null;
  readonly paths: Set<string>;
  lastChannelId: string | null;
  lastRunId: string | null;
  lastSourceTool: string | null;
}

function collectDeltaText(events: readonly CanonicalAgentEvent[]): string {
  let buf = '';
  for (const ev of events) {
    if (ev.type === 'text_delta') {
      buf += ev.delta;
    }
  }
  return buf;
}

function toCompletion(record: RunRecord): DriverRunCompletion {
  return {
    runId: record.runId,
    sessionId: record.sessionId,
    adapterId: record.adapterId,
    status: record.status,
    nativeSessionId: record.nativeSessionId,
    processRunId: record.processRunId,
    logPath: record.logPath,
    stderrPath: record.stderrPath,
    text: record.text,
    failureReason: record.failureReason,
    policyFailureKind: record.policyFailureKind,
    error: record.error,
    events: [...record.events],
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    ...(record.claudeConfigDir !== null ? { claudeConfigDir: record.claudeConfigDir } : {}),
  };
}

export type RunStatusEventListener = (payload: {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly status: DriverRunStatus;
  readonly error?: string;
}) => void;

function toDetail(record: RunRecord): DriverRunDetailResponse {
  return DriverRunDetailResponseSchema.parse({
    runId: record.runId,
    sessionId: record.sessionId,
    adapterId: record.adapterId,
    status: record.status,
    nativeSessionId: record.nativeSessionId,
    processRunId: record.processRunId,
    logPath: record.logPath,
    stderrPath: record.stderrPath,
    events: record.events,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    error: record.error,
    ...(record.executionMode !== null ? { executionMode: record.executionMode } : {}),
    ...(record.executionDiagnostic !== null ? { executionDiagnostic: record.executionDiagnostic } : {}),
  });
}

/**
 * Orchestrates one driver turn per run: mounts the sandbox, registers the session MCP token,
 * starts the turn, streams canonical events onto the bus, tracks status transitions, enforces
 * `timeoutMs`, and supports idempotent abort.
 *
 * Status machine: `starting → running → awaiting_permission → running → completed|failed|aborted|timed_out`.
 */
function canonicalizeSkillDirPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  const dir = path.basename(resolved) === 'SKILL.md' ? path.dirname(resolved) : resolved;
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function getErrorTargetOrPath(err: object): string | undefined {
  if ('targetPath' in err && typeof err.targetPath === 'string') {
    return err.targetPath;
  }
  if ('path' in err && typeof err.path === 'string') {
    return err.path;
  }
  return undefined;
}

function getErrorCode(err: object): string | undefined {
  return 'code' in err && typeof err.code === 'string' ? err.code : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSkillIdMountFault(err: unknown, resolvedSkillIdDirs: ReadonlySet<string>): err is Error {
  if (resolvedSkillIdDirs.size === 0 || !(err instanceof Error)) {
    return false;
  }
  if (err instanceof SandboxError) {
    return false; // Let SandboxError reach m5-routes mapSandboxMountError directly.
  }
  const target = getErrorTargetOrPath(err);
  if (target === undefined || !resolvedSkillIdDirs.has(canonicalizeSkillDirPath(target))) {
    return false;
  }
  const code = getErrorCode(err);
  if (err instanceof StateRootSecurityError) {
    return (
      code === 'INVALID_PATH' ||
      code === 'SYMLINK_REJECTED' ||
      code === 'NOT_A_DIRECTORY' ||
      code === 'NOT_A_REGULAR_FILE' ||
      code === 'WRONG_OWNER'
    );
  }
  return code === 'ENOTDIR' || code === 'ENAMETOOLONG' || code === 'ENOENT';
}

/**
 * Validates that the effective workspace cwd is an existing, accessible directory. `cwd` is
 * client input (explicit `req.cwd` or the bound workspace's repoPath), so path faults are reported
 * as `INVALID_CWD` (400) instead of surfacing later as an unhandled `StateRootSecurityError`
 * from the workspace baseline scan (which became a generic 500 INTERNAL_ERROR).
 *
 * Windows and POSIX share the same errno classification. `fs.accessSync(R_OK | X_OK)` is the
 * POSIX read/traverse probe; on Windows it is best-effort (`X_OK` is a no-op, ACL/syntax faults
 * usually surface in `statSync` as EACCES/EPERM/EINVAL).
 */
function assertRunCwdUsable(cwd: string): void {
  if (cwd.includes('\0')) {
    throw new DriverRunServiceError('INVALID_CWD', 'Workspace cwd is not a valid path.');
  }
  const resolved = path.resolve(cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    const code = err instanceof Error ? getErrorCode(err) : undefined;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd is not accessible: ${resolved}`);
    }
    if (code === 'ENOENT') {
      throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd does not exist: ${resolved}`);
    }
    if (code === 'ENOTDIR') {
      throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd is not a directory: ${resolved}`);
    }
    if (code === 'ELOOP' || code === 'ENAMETOOLONG' || code === 'EINVAL') {
      throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd is not a valid directory: ${resolved}`);
    }
    throw err;
  }
  if (!stat.isDirectory()) {
    throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd is not a directory: ${resolved}`);
  }
  try {
    fs.accessSync(resolved, fs.constants.R_OK | fs.constants.X_OK);
  } catch (err) {
    const code = err instanceof Error ? getErrorCode(err) : undefined;
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT' || code === 'ENOTDIR') {
      throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd is not accessible: ${resolved}`);
    }
    throw err;
  }
}

export class DriverRunService {
  private readonly registry: DriverRegistry;
  private readonly mounter: SessionOverlay;
  private readonly permissionBroker: PermissionBroker;
  private readonly mcpServer: McpPermissionServer;
  private readonly eventBus: EventBus;
  private readonly getBaseUrl: () => string;
  private readonly daemonToken: string;
  private readonly workspacesRepo: WorkspacesRepository | undefined;
  private readonly rosterAgentsRepo: RosterAgentsRepository | undefined;
  private readonly skillsIndexRepo: SkillsIndexRepository | undefined;
  private readonly processRunsRepo: ProcessRunsRepository | undefined;
  private readonly eventsLogRepo: Pick<EventsLogRepository, 'listByRunId'> | undefined;
  private readonly statePaths: StatePaths | undefined;
  private readonly defaultCwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly userHomeDir: string | undefined;
  private readonly now: () => string;
  private readonly idGenerator: () => string;
  private readonly keepCompletedSessions: boolean;
  private readonly globalMaxParallel: number;
  private readonly abortGraceMs: number;
  private readonly sessionTeardownGraceMs: number;
  private readonly onDriverProcessSpawned: ((runId: string, info: DriverProcessSpawnInfo) => void) | undefined;
  private readonly onBeforeWritableTurn:
    | ((context: BeforeWritableTurnContext) => Promise<void> | void)
    | undefined;
  private readonly onAfterWritableTurn:
    | ((context: AfterWritableTurnContext) => Promise<void> | void)
    | undefined;

  private readonly runs = new Map<string, RunRecord>();
  /**
   * Terminal run details lazily reconstructed from persisted `events_log` + `process_runs` history
   * for runs that are not live in this process (e.g. interrupted by a daemon crash/restart). Only
   * ids that actually have recorded driver-run history get an entry — unknown ids stay `null`.
   */
  private readonly recoveredRunDetails = new Map<string, DriverRunDetailResponse>();
  private readonly filesChangedPendingByWorkspace = new Map<string, WorkspaceFilesChangedPending>();
  private cumulativeInputTokens = 0;
  private cumulativeOutputTokens = 0;
  private cumulativeTurns = 0;
  /**
   * Exact process-run ids an ACTIVE run may report, mapped to that run's record. Keys are
   * registered verbatim from the drivers' documented public id contract at `create()` time
   * (claude/pi: `runId`; codex: `runId` + `runId_appsrv`; opencode: `runId` + `runId_serve`) and
   * looked up VERBATIM in `handleProcessSpawned` — suffixes are never parsed off reported ids,
   * and an unregistered id (e.g. a doctor quota probe) is ignored. Entries are removed in
   * `finalize`, `disposeSession` and `disposeAll`, so the map only ever holds active runs.
   */
  private readonly liveProcessRuns = new Map<string, RunRecord>();
  /** Session MCP tokens kept alive across completed turns (only populated when `keepCompletedSessions`). */
  private readonly sessionTokens = new Map<string, string>();
  /** Working directories bound to active or retained persistent sessions. */
  private readonly sessionCwds = new Map<string, string>();
  /** Latest runId registered for each sessionId so superseded runs never dispose a newer run's session. */
  private readonly sessionLatestRunId = new Map<string, string>();
  /** In-flight `awaitResult` cleanup promises indexed by sessionId for bounded teardown waits. */
  private readonly pendingSessionCleanups = new Map<
    string,
    Set<{ readonly record: RunRecord; readonly promise: Promise<void> }>
  >();
  /** Cleanup promises whose bounded teardown grace wait has already been exhausted. */
  private readonly exhaustedCleanupPromises = new WeakSet<Promise<void>>();
  /** Per-sessionId serialization chains for `create()` so overlapping spawns cannot race. */
  private readonly sessionSpawnQueues = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(options: DriverRunServiceOptions) {
    this.registry = options.registry;
    this.mounter = options.mounter;
    this.permissionBroker = options.permissionBroker;
    this.mcpServer = options.mcpServer;
    this.eventBus = options.eventBus;
    this.getBaseUrl = options.getBaseUrl;
    this.daemonToken = options.daemonToken;
    this.workspacesRepo = options.workspacesRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.skillsIndexRepo = options.skillsIndexRepo;
    this.processRunsRepo = options.processRunsRepo;
    this.eventsLogRepo = options.eventsLogRepo;
    this.statePaths = options.statePaths;
    this.defaultCwd = options.defaultCwd;
    this.env = options.env;
    this.userHomeDir = options.userHomeDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? randomUUID;
    this.keepCompletedSessions = options.keepCompletedSessions === true;
    this.globalMaxParallel =
      typeof options.globalMaxParallel === 'number' &&
      Number.isSafeInteger(options.globalMaxParallel) &&
      options.globalMaxParallel >= 1
        ? options.globalMaxParallel
        : 4;
    this.abortGraceMs =
      typeof options.abortGraceMs === 'number' &&
      Number.isFinite(options.abortGraceMs) &&
      options.abortGraceMs >= 0
        ? options.abortGraceMs
        : ABORT_GRACE_MS;
    this.sessionTeardownGraceMs =
      typeof options.sessionTeardownGraceMs === 'number' &&
      Number.isFinite(options.sessionTeardownGraceMs) &&
      options.sessionTeardownGraceMs >= 0
        ? options.sessionTeardownGraceMs
        : Math.min(DEFAULT_SESSION_TEARDOWN_GRACE_MS, this.abortGraceMs);
    this.onDriverProcessSpawned = options.onDriverProcessSpawned;
    this.onBeforeWritableTurn = options.onBeforeWritableTurn;
    this.onAfterWritableTurn = options.onAfterWritableTurn;
  }

  /** Creates and starts a driver run. Throws `DriverRunServiceError('ADAPTER_UNAVAILABLE')` (503) for unknown adapters and `('INVALID_CWD')` (400) when the effective workspace cwd is not an existing, accessible directory. */
  async create(rawRequest: unknown, internalOpts?: DriverRunInternalOptions): Promise<CreateDriverRunResponse> {
    if (this.disposed) {
      throw new DriverRunServiceError('INVALID_REQUEST', 'DriverRunService is disposed.');
    }
    const parsed = CreateDriverRunRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new DriverRunServiceError('INVALID_REQUEST', 'Invalid driver run request.', {
        details: parsed.error.issues,
      });
    }
    const req: CreateDriverRunRequest = parsed.data;

    // 1. Optional Workspace lookup (permissive fallback when workspaceId is a synthetic Wave 1 tag).
    const workspaceId = req.workspaceId ?? null;
    const workspaceIdValidEntity =
      workspaceId !== null && EntityIdSchema.safeParse(workspaceId).success;
    let workspace: Workspace | null = null;
    if (workspaceIdValidEntity && this.workspacesRepo !== undefined) {
      workspace = this.workspacesRepo.findById(workspaceId);
    }

    // 2. Optional RosterAgent lookup.
    let agent: RosterAgent | null = null;
    if (req.rosterAgentId !== undefined) {
      if (this.rosterAgentsRepo === undefined) {
        throw new DriverRunServiceError(
          'ROSTER_AGENT_NOT_FOUND',
          `RosterAgent "${req.rosterAgentId}" not found (rosterAgentsRepo is not configured).`,
        );
      }
      agent = this.rosterAgentsRepo.findById(req.rosterAgentId);
      if (agent === null) {
        throw new DriverRunServiceError(
          'ROSTER_AGENT_NOT_FOUND',
          `RosterAgent "${req.rosterAgentId}" not found.`,
        );
      }
      if (!agent.enabled && !internalOpts?.allowDisabledRosterAgent) {
        throw new DriverRunServiceError(
          'ROSTER_AGENT_DISABLED',
          `RosterAgent "${agent.id}" is disabled.`,
        );
      }
    }

    const adapterId = req.adapterId ?? agent?.adapterId;
    if (adapterId === undefined) {
      throw new DriverRunServiceError(
        'INVALID_REQUEST',
        'Either adapterId or rosterAgentId must be provided.',
      );
    }

    const driver = this.registry.get(adapterId);
    if (driver === undefined) {
      throw new DriverRunServiceError(
        'ADAPTER_UNAVAILABLE',
        `No AgentDriver registered for adapter "${adapterId}".`,
      );
    }

    // 3. Resolve runtime metadata and mount the overlay / sandbox. Validate the effective
    //    workspace cwd BEFORE consuming any run id or writing sandbox state so client path faults
    //    are a 400 INVALID_CWD instead of an internal error during baseline capture / spawn.
    const effectiveCwd = req.cwd ?? workspace?.repoPath ?? this.defaultCwd;
    const workspaceBound = req.workspaceBound ?? (workspace !== null ? workspace.repoPath !== null : true);
    if (workspaceBound && effectiveCwd !== undefined) {
      assertRunCwdUsable(effectiveCwd);
    }
    const runId = this.idGenerator();
    const hasExplicitSession = req.sessionId !== undefined && req.sessionId.trim().length > 0;
    const sessionId = req.sessionId ?? `sess_${this.idGenerator()}`;
    const channelId = req.channelId ?? null;
    const effectiveTrustMode =
      req.trustMode ?? agent?.defaultTrustMode ?? workspace?.defaultTrustMode ?? DEFAULT_TRUST_MODE;
    const agentAdapterMatches =
      agent === null || req.adapterId === undefined || req.adapterId === agent.adapterId;
    let effectiveModel = req.model ?? (agentAdapterMatches ? agent?.model : null) ?? undefined;
    let effectiveEffort =
      req.effort ??
      internalOpts?.effort ??
      (agentAdapterMatches ? agent?.reasoningEffort : null) ??
      undefined;
    const personaPrompt =
      internalOpts?.personaPromptOverride !== undefined
        ? internalOpts.personaPromptOverride.trim().length > 0
          ? internalOpts.personaPromptOverride
          : undefined
        : agent !== null && agent.personaPrompt.trim().length > 0
          ? agent.personaPrompt
          : undefined;
    const workspaceMemoryPath =
      workspace !== null
        ? (workspace.memoryPath ??
          (this.statePaths !== undefined
            ? resolveWorkspaceMemoryPath(this.statePaths, workspace.id)
            : undefined))
        : undefined;
    const agentMemoPath =
      agent !== null
        ? (agent.memoPath ??
          (this.statePaths !== undefined
            ? resolveAgentMemoryPath(this.statePaths, agent.id)
            : undefined))
        : undefined;
    const mcpRefs = [...(agent?.mcpRefs ?? []), ...(internalOpts?.mcpRefs ?? [])];
    const effectiveSubtaskId = internalOpts?.subtaskId ?? null;
    const effectiveAgentId = agent?.id ?? null;

    return this.withSessionSpawnLock(sessionId, async () => {
      if (this.disposed) {
        throw new DriverRunServiceError('INVALID_REQUEST', 'DriverRunService is disposed.');
      }
      await this.waitForSessionTeardown(sessionId);
      if (this.disposed) {
        throw new DriverRunServiceError('INVALID_REQUEST', 'DriverRunService is disposed.');
      }

      // A session that survived a previous COMPLETED turn (keepCompletedSessions) keeps its MCP
      // token and broker allow_session grants — but only for the SAME adapter (the MCP registration
      // pins adapterId). Reuse the token so the remounted sandbox config and the still-registered
      // MCP session stay consistent. A different adapter must revoke first: the old token would
      // otherwise collide in registerSession (DUPLICATE_SESSION_TOKEN).
      const existingSession = this.mcpServer.getSession(sessionId);
      if (existingSession !== undefined && existingSession.adapterId !== adapterId) {
        this.mcpServer.revokeSession(sessionId, 'Session adapter changed; MCP token reissued.');
        this.sessionTokens.delete(sessionId);
      }
      const retainedToken =
        this.keepCompletedSessions && this.mcpServer.hasSession(sessionId)
          ? this.sessionTokens.get(sessionId)
          : undefined;

    // 4. Mount the sandbox (ALWAYS, even for --no-workspace / disableAllTools; the mounter handles disableAllTools).
    const baseUrl = this.getBaseUrl();
    let sb: Awaited<ReturnType<SessionOverlay['mountOverlay']>>;
    const effectiveMcpSessionRole: McpSessionRole =
      internalOpts?.mcpSessionRole ??
      (retainedToken !== undefined ? this.mcpServer.getSession(sessionId)?.mcpSessionRole : undefined) ??
      'executor';
    const plannerReadOnlyExtraDirs =
      effectiveMcpSessionRole === 'planner' &&
      req.readOnly === true &&
      this.statePaths !== undefined
        ? [this.statePaths.worktreesDir]
        : undefined;

    let resolvedSkillIdCanonicalSet = new Set<string>();
    let combinedSkillPaths: string[] = [];

    const mergedSkillIds = Array.from(
      new Set([...(agent?.skillIds ?? []), ...(req.skillIds ?? [])]),
    );
    const resolvedSkillIdDirs: string[] = [];
    if (mergedSkillIds.length > 0) {
      if (this.skillsIndexRepo === undefined) {
        throw new DriverRunServiceError(
          'UNKNOWN_SKILL',
          'SkillsIndexRepository is not configured to resolve skillIds.',
        );
      }
      for (const skillId of mergedSkillIds) {
        const skill = this.skillsIndexRepo.findById(skillId);
        if (skill === null) {
          throw new DriverRunServiceError('UNKNOWN_SKILL', `Unknown skill id "${skillId}".`, {
            details: { skillId },
          });
        }
        if (skill.enabled === false) {
          continue;
        }
        const skillDir = path.dirname(skill.skillMdPath);
        if (this.statePaths !== undefined) {
          const resolvedSkillsRoot = path.resolve(this.statePaths.skillsDir);
          const resolvedSkillDir = path.resolve(skillDir);
          const rel = path.relative(resolvedSkillsRoot, resolvedSkillDir);
          if (
            rel !== '' &&
            rel !== '.' &&
            rel !== '..' &&
            !rel.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(rel)
          ) {
            assertPathContained(this.statePaths.skillsDir, skillDir);
          }
        }
        resolvedSkillIdDirs.push(skillDir);
      }
    }

    const explicitSkillPaths = req.skillPaths ?? [];
    const canonicalExplicitSkillPaths = new Set(explicitSkillPaths.map(canonicalizeSkillDirPath));
    const dedupedSkillIdDirs = resolvedSkillIdDirs.filter(
      (dir) => !canonicalExplicitSkillPaths.has(canonicalizeSkillDirPath(dir)),
    );
    resolvedSkillIdCanonicalSet = new Set(dedupedSkillIdDirs.map(canonicalizeSkillDirPath));
    combinedSkillPaths = [...dedupedSkillIdDirs, ...explicitSkillPaths];

    const shouldInjectFileCitation = workspace !== null && workspace.kind !== 'virtual';
    const mergedExtraInstructions = [
      ...(internalOpts?.extraInstructions ?? []),
      ...(shouldInjectFileCitation ? [FILE_CITATION_RULE] : []),
    ];

    try {
      sb = await this.mounter.mountOverlay({
        sessionId,
        adapterId,
        // Repo-less / toolless runs have no business cwd.
        ...(workspaceBound && effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
        ...(personaPrompt !== undefined ? { personaPrompt } : {}),
        ...(workspaceIdValidEntity ? { workspaceId } : {}),
        ...(workspaceMemoryPath !== undefined ? { workspaceMemoryPath } : {}),
        ...(internalOpts?.workspaceMemoryOverride !== undefined
          ? { workspaceMemory: internalOpts.workspaceMemoryOverride }
          : {}),
        ...(agent !== null ? { rosterAgentId: agent.id } : {}),
        ...(agentMemoPath !== undefined ? { agentMemoPath } : {}),
        ...(internalOpts?.agentMemoOverride !== undefined
          ? { agentMemo: internalOpts.agentMemoOverride }
          : {}),
        ...(mergedExtraInstructions.length > 0
          ? { extraInstructions: mergedExtraInstructions }
          : {}),
        ...(combinedSkillPaths.length > 0 ? { skillPaths: combinedSkillPaths } : {}),
        ...(mcpRefs.length > 0 ? { mcpRefs } : {}),
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(req.disableAllTools !== undefined ? { disableAllTools: req.disableAllTools } : {}),
        ...(req.readOnly !== undefined ? { readOnly: req.readOnly } : {}),
        ...(plannerReadOnlyExtraDirs !== undefined ? { readOnlyExtraDirs: plannerReadOnlyExtraDirs } : {}),
        trustMode: effectiveTrustMode,
        workspaceBound,
        ...(baseUrl.length > 0 ? { mcpUrl: `${baseUrl}/mcp` } : {}),
        ...(retainedToken !== undefined ? { sessionMcpToken: retainedToken } : {}),
        mcpServerName: 'agent-delegate',
        mcpSessionRole: effectiveMcpSessionRole,
        daemonToken: this.daemonToken,
        ...(this.env !== undefined ? { baseEnv: this.env } : {}),
        ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
      });
    } catch (err) {
      if (isSkillIdMountFault(err, resolvedSkillIdCanonicalSet)) {
        throw new DriverRunServiceError('INVALID_REQUEST', err.message);
      }
      throw err;
    }

    const effectiveAllowedMcpTools = resolveAllowedMcpToolsForRole(
      effectiveMcpSessionRole,
      internalOpts?.allowedMcpTools,
    );

    const trustContext = {
      ...(workspaceBound && effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      trustMode: effectiveTrustMode,
      readOnly: req.readOnly === true,
      workspaceBound,
      disableAllTools: req.disableAllTools === true,
      interactiveApproval: true,
      ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
      ...(effectiveAllowedMcpTools !== undefined
        ? { allowedMcpTools: effectiveAllowedMcpTools }
        : {}),
    };

    // 5. Register (or retarget) the session with the mounter-provided token (never mint a second
    //    one). A retained session is updated in place so its allow_session grants stay alive.
    if (retainedToken !== undefined && this.mcpServer.hasSession(sessionId)) {
      this.mcpServer.updateSessionRun(sessionId, {
        runId,
        processRunId: runId,
        workspaceId,
        channelId,
        subtaskId: effectiveSubtaskId,
        agentId: effectiveAgentId,
        ...(internalOpts?.mcpSessionRole !== undefined
          ? { mcpSessionRole: internalOpts.mcpSessionRole }
          : {}),
        trustContext,
      });
    } else {
      this.mcpServer.registerSession({
        sessionId,
        runId,
        adapterId,
        token: sb.sessionMcpToken,
        processRunId: runId,
        workspaceId,
        channelId,
        subtaskId: effectiveSubtaskId,
        agentId: effectiveAgentId,
        mcpSessionRole: effectiveMcpSessionRole,
        trustContext,
      });
    }
    this.sessionTokens.set(sessionId, sb.sessionMcpToken);

    // 6. Capture the workspace baseline before the turn so post-turn allow_paths verification works.
    //    Runs without an explicit `cwd` have no user workspace: the driver falls back to the
    //    session sandbox directory, which the daemon itself writes (mcp-config.json, system
    //    prompt, adapter session state). Verifying that directory against an allow-list would
    //    flag the sandbox's OWN infrastructure as out-of-scope edits, so it is deliberately
    //    skipped — driver-reported `outOfScopePaths` still always fails the run.
    const skipNestedGitScan =
      req.allowPaths === undefined ||
      req.allowPaths.length === 0 ||
      internalOpts?.allowWholeWorkspace === true;

    const baseline =
      workspaceBound && effectiveCwd !== undefined
        ? await this.mounter.captureWorkspaceBaseline(effectiveCwd, { skipNestedGitScan })
        : null;
    // A queued Pi turn re-captures this AFTER it obtained the exclusive session slot (R4), so a
    // predecessor's writes are never attributed to it.
    const baselineRef: { current: typeof baseline } = { current: baseline };
    let releaseSessionGate!: () => void;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSessionGate = resolve;
    });

    const isWritable =
      req.readOnly !== true &&
      req.disableAllTools !== true &&
      internalOpts?.suppressBusEvents !== true &&
      workspace !== null &&
      workspace.kind !== 'virtual' &&
      workspaceBound &&
      effectiveCwd !== undefined;

    const writableTurnContext: BeforeWritableTurnContext | null =
      isWritable && workspace !== null && workspace.kind !== 'virtual'
        ? {
            workspaceId: workspace.id,
            workspaceKind: workspace.kind,
            channelId:
              channelId !== null && EntityIdSchema.safeParse(channelId).success ? channelId : null,
            runId,
            roleCode: internalOpts?.roleCode ?? agent?.monogram ?? null,
            targetDir: effectiveCwd,
            worktreeSnapshotId: internalOpts?.worktreeSnapshotId ?? internalOpts?.snapshotId ?? null,
            planId: internalOpts?.planId ?? null,
            subtaskId: effectiveSubtaskId,
          }
        : null;

    const deferBeforeWritableTurn = driver.supportsSessionSlotAcquired === true;
    if (!deferBeforeWritableTurn && writableTurnContext !== null && this.onBeforeWritableTurn !== undefined) {
      try {
        await this.onBeforeWritableTurn(writableTurnContext);
      } catch (err) {
        if (retainedToken === undefined) {
          try {
            this.mcpServer.revokeSession(sessionId, 'Pre-turn snapshot failed.');
          } catch {
            // Best-effort MCP cleanup on pre-turn failure.
          }
          this.sessionTokens.delete(sessionId);
        }
        throw err;
      }
    }

    let resolveCompletion!: (completion: DriverRunCompletion) => void;
    const completionPromise = new Promise<DriverRunCompletion>((resolve) => {
      resolveCompletion = resolve;
    });

    const record: RunRecord = {
      runId,
      sessionId,
      adapterId,
      status: 'starting',
      nativeSessionId: null,
      processRunId: null,
      logPath: null,
      stderrPath: null,
      events: [],
      startedAt: this.now(),
      finishedAt: null,
      error: null,
      workspaceId,
      channelId,
      subtaskId: effectiveSubtaskId,
      agentId: effectiveAgentId,
      model: effectiveModel ?? null,
      reasoningEffort: effectiveEffort ?? null,
      claudeConfigDir: sb.claudeConfigDir,
      overlaySkillsDir: sb.skillsDir,
      handle: null,
      eventsDrained: Promise.resolve(),
      cleanupPromise: Promise.resolve(),
      abortRequested: false,
      timedOut: false,
      permissionDenied: false,
      abortPromise: null,
      timeoutTimer: null,
      text: '',
      failureReason: null,
      policyFailureKind: null,
      usageInputTokens: 0,
      usageOutputTokens: 0,
      turnCounted: false,
      isWritable,
      executionMode: null,
      executionDiagnostic: null,
      releaseSessionGate,
      beforeWritableTurnCompleted: !deferBeforeWritableTurn,
      effectiveCwd: effectiveCwd ?? null,
      writableTurnContext,
      toolInputsByCallId: new Map(),
      referencedPaths: new Set(),
      referencedPathsGcTimer: null,
      hasEditTools: false,
      hasUnflushedEditTools: false,
      suppressBusEvents: internalOpts?.suppressBusEvents === true,
      ...(internalOpts?.onProcessSpawned !== undefined
        ? { onProcessSpawned: internalOpts.onProcessSpawned }
        : {}),
      completionPromise,
      resolveCompletion,
    };
    this.sessionLatestRunId.set(sessionId, runId);
    this.runs.set(runId, record);
    if (workspaceBound && effectiveCwd !== undefined) {
      this.sessionCwds.set(sessionId, effectiveCwd);
    }
    // Register the exact process ids this run's adapter may spawn (documented driver contract):
    // claude/pi spawn `runId`; codex spawns `runId_appsrv` (app-server) or `runId` (exec fallback);
    // opencode spawns `runId_serve` (serve) or `runId` (run fallback); antigravity spawns `runId_acp`.
    // Lookup is verbatim — the reported id is never suffix-parsed, so concurrent runs of one adapter
    // cannot cross-attribute.
    this.liveProcessRuns.set(runId, record);
    if (adapterId === 'codex') {
      this.liveProcessRuns.set(`${runId}_appsrv`, record);
    } else if (adapterId === 'opencode') {
      this.liveProcessRuns.set(`${runId}_serve`, record);
    } else if (adapterId === 'antigravity') {
      this.liveProcessRuns.set(`${runId}_acp`, record);
    }
    this.publishStatus(record, 'starting');

    // 7. Start the turn.
    const effectiveSystemPrompt =
      sb.systemPromptContent.length > 0 ? sb.systemPromptContent : req.systemPrompt;
    const abortController = new AbortController();
    let handle: DriverTurnHandle;
    try {
      handle = driver.startTurn({
        runId,
        sessionId,
        prompt: req.prompt,
        ...(internalOpts?.images !== undefined && internalOpts.images.length > 0
          ? { images: internalOpts.images }
          : {}),
        ...(workspaceBound && effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(req.resumeNativeSessionId !== undefined
          ? { resumeNativeSessionId: req.resumeNativeSessionId }
          : {}),
        ...((internalOpts?.forkSession ?? req.forkSession) !== undefined
          ? { forkSession: internalOpts?.forkSession ?? req.forkSession }
          : {}),
        trustMode: effectiveTrustMode,
        ...(req.readOnly !== undefined ? { readOnly: req.readOnly } : {}),
        workspaceBound,
        ...(req.disableAllTools !== undefined ? { disableAllTools: req.disableAllTools } : {}),
        ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
        ...(internalOpts?.allowWholeWorkspace !== undefined
          ? { allowWholeWorkspace: internalOpts.allowWholeWorkspace }
          : {}),
        skipNestedGitScan,
        ...(effectiveAllowedMcpTools !== undefined
          ? { allowedMcpTools: effectiveAllowedMcpTools }
          : {}),
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveEffort !== undefined ? { reasoningEffort: effectiveEffort } : {}),
        ...(effectiveSystemPrompt !== undefined ? { systemPrompt: effectiveSystemPrompt } : {}),
        ...(combinedSkillPaths.length > 0 ? { skillPaths: combinedSkillPaths } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        workspaceId,
        channelId,
        subtaskId: effectiveSubtaskId,
        agentId: effectiveAgentId,
        mcpSessionRole: effectiveMcpSessionRole,
        sandboxDir: sb.sandboxDir,
        mcpConfigPath: sb.mcpConfigPath,
        ...(sb.mcpUrl !== undefined ? { mcpEndpointUrl: sb.mcpUrl } : {}),
        sessionMcpToken: sb.sessionMcpToken,
        env: mergeOperatorBinaryOverrides(sb.env, process.env, [this.daemonToken, sb.sessionMcpToken]),
        persistentSession: hasExplicitSession && this.keepCompletedSessions,
        signal: abortController.signal,
        sessionSlotReleaseGate: sessionGate,
        onSessionSlotAcquired: async () => {
          if (deferBeforeWritableTurn && !record.beforeWritableTurnCompleted) {
            if (writableTurnContext !== null && this.onBeforeWritableTurn !== undefined) {
              await this.onBeforeWritableTurn(writableTurnContext);
            }
            record.beforeWritableTurnCompleted = true;
          }
          if (workspaceBound && effectiveCwd !== undefined) {
            baselineRef.current = await this.mounter.captureWorkspaceBaseline(effectiveCwd, { skipNestedGitScan });
          }
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.finalize(record, 'failed', message);
      this.permissionBroker.expirePendingForRun(runId);
      return { runId, sessionId, adapterId, status: record.status };
    }
    record.handle = handle;
    this.recordTurnStarted(record);

    if (req.timeoutMs !== undefined) {
      const timer = setTimeout(() => {
        record.timedOut = true;
        abortController.abort(new Error(`Driver run timed out after ${String(req.timeoutMs)}ms.`));
        void this.abort(runId).catch(() => {
          // Abort failures during timeout fallback are recorded on the run by abort() itself.
        });
      }, req.timeoutMs);
      timer.unref?.();
      record.timeoutTimer = timer;
    }

    // 8. Consume events; 9. await the result strictly AFTER the event stream is drained so
    //    status transitions derived from events (running/awaiting_permission) are never skipped
    //    by a result promise that settles in the same tick as the final events.
    const eventsDrained = this.consumeEvents(record, handle, abortController).then(() => undefined, () => undefined);
    record.eventsDrained = eventsDrained;
    const cleanupPromise = this.awaitResult(
      record,
      handle,
      baselineRef,
      effectiveCwd,
      req,
      eventsDrained,
      internalOpts?.allowWholeWorkspace === true,
      skipNestedGitScan,
    ).catch(() => undefined);
    record.cleanupPromise = cleanupPromise;
    let cleanupSet = this.pendingSessionCleanups.get(sessionId);
    if (cleanupSet === undefined) {
      cleanupSet = new Set();
      this.pendingSessionCleanups.set(sessionId, cleanupSet);
    }
    const cleanupEntry = { record, promise: cleanupPromise };
    cleanupSet.add(cleanupEntry);
    void cleanupPromise.finally(() => {
      cleanupSet.delete(cleanupEntry);
      if (cleanupSet.size === 0 && this.pendingSessionCleanups.get(sessionId) === cleanupSet) {
        this.pendingSessionCleanups.delete(sessionId);
      }
    });

    return { runId, sessionId, adapterId, status: record.status };
    });
  }

  /**
   * Entry point for the drivers' constructor-level `onProcessSpawned` listeners (wired in
   * `cli/m5-serve-config.ts`): records the live process identity on the ACTIVE run that owns the
   * reported id, so `GET /api/driver-runs/:runId` exposes `processRunId`/`logPath`/`stderrPath`
   * from the moment the process exists instead of only after the turn terminates.
   *
   * Attribution is an exact, verbatim Map lookup — an id that was never registered (doctor quota
   * probes, disposed runs, foreign ids) is ignored; there is no suffix parsing and no "latest
   * run" heuristic, so simultaneous runs of one adapter can never swap identities. The MCP
   * session retarget uses the SAME Map entry's sessionId, never "the current session".
   *
   * The terminal `awaitResult`/`finalize` paths still overwrite these fields from the driver's
   * result (terminal precedence unchanged); a spawn failure fires no listener, so the fields
   * stay null. On codex/opencode fallback the last observation is the durable process.
   */
  handleProcessSpawned(info: DriverProcessSpawnInfo): void {
    if (this.disposed) {
      return;
    }
    const record =
      (info.driverRunId !== undefined ? this.runs.get(info.driverRunId) : undefined) ??
      this.liveProcessRuns.get(info.processRunId);
    if (record === undefined || isTerminalDriverRunStatus(record.status)) {
      return;
    }
    record.processRunId = info.processRunId;
    record.logPath = info.logPath;
    record.stderrPath = info.stderrPath;
    try {
      this.mcpServer.updateSessionRun(record.sessionId, { processRunId: info.processRunId });
    } catch {
      // Best-effort: the session may already be revoked (concurrent terminal/disposal). The run
      // detail still reports the live identity; permission behaviour is unchanged.
    }
    try {
      record.onProcessSpawned?.(info);
    } catch {
      // Isolate per-run spawn observer failures.
    }
    this.onDriverProcessSpawned?.(record.runId, info);
  }

  /** Number of registered live-process id entries. Must be 0 once every run is terminal. */
  liveProcessRegistrationCount(): number {
    return this.liveProcessRuns.size;
  }

  private unregisterLiveProcess(record: RunRecord): void {
    this.liveProcessRuns.delete(record.runId);
    if (record.adapterId === 'codex') {
      this.liveProcessRuns.delete(`${record.runId}_appsrv`);
    } else if (record.adapterId === 'opencode') {
      this.liveProcessRuns.delete(`${record.runId}_serve`);
    }
  }

  private async consumeEvents(record: RunRecord, handle: DriverTurnHandle, abortController: AbortController) {
    try {
      for await (const rawEv of handle.events) {
        if (this.disposed) {
          break;
        }
        let ev: CanonicalAgentEvent = rawEv;
        if (
          (rawEv.type === 'tool_call_started' || rawEv.type === 'tool_call_updated') &&
          rawEv.input !== undefined
        ) {
          const projected = projectToolInputForEvent(rawEv.toolName ?? 'tool', rawEv.input);
          ev = {
            ...rawEv,
            input: projected.input,
            ...(projected.inputTruncated === true || rawEv.inputTruncated === true
              ? { inputTruncated: true }
              : {}),
          };
        }
        record.events.push(ev);
        if (!record.suppressBusEvents) {
          this.eventBus.publishCanonicalAgentEvent(ev, {
            workspace_id: record.workspaceId ?? undefined,
            channel_id: record.channelId ?? undefined,
          });
        }
        switch (ev.type) {
          case 'turn_started':
            if (
              ev.nativeSessionId !== undefined &&
              ev.nativeSessionId.length > 0 &&
              record.nativeSessionId === null
            ) {
              record.nativeSessionId = ev.nativeSessionId;
            }
            this.recordTurnStarted(record);
            if (record.status === 'starting') {
              this.transition(record, 'running');
            }
            break;
          case 'usage_updated':
            this.recordUsageSnapshot(record, ev.inputTokens, ev.outputTokens);
            break;
          case 'tool_call_started': {
            const extractedPaths = extractPathsFromToolInput(ev.input);
            record.toolInputsByCallId.set(ev.toolCallId, {
              toolName: ev.toolName,
              paths: extractedPaths,
            });
            if (
              ev.category === 'read' ||
              ev.category === 'search' ||
              ev.category === 'edit' ||
              isFileWritingTool(ev.category, ev.toolName)
            ) {
              this.recordReferencedPaths(record, extractedPaths);
            }
            break;
          }
          case 'tool_call_updated': {
            if (ev.input !== undefined) {
              const extractedPaths = extractPathsFromToolInput(ev.input);
              const prev = record.toolInputsByCallId.get(ev.toolCallId);
              const toolName = ev.toolName ?? prev?.toolName ?? 'tool';
              const mergedPaths = Array.from(new Set([...(prev?.paths ?? []), ...extractedPaths]));
              record.toolInputsByCallId.set(ev.toolCallId, {
                toolName,
                paths: mergedPaths,
              });
              if (
                ev.category === 'read' ||
                ev.category === 'search' ||
                ev.category === 'edit' ||
                isFileWritingTool(ev.category, toolName)
              ) {
                this.recordReferencedPaths(record, extractedPaths);
              }
            }
            break;
          }
          case 'tool_call_finished': {
            const tracked = record.toolInputsByCallId.get(ev.toolCallId);
            record.toolInputsByCallId.delete(ev.toolCallId);
            const effectiveToolName = ev.toolName ?? tracked?.toolName ?? null;
            if (
              tracked &&
              (ev.category === 'read' ||
                ev.category === 'search' ||
                ev.category === 'edit' ||
                isFileWritingTool(ev.category, effectiveToolName ?? undefined))
            ) {
              this.recordReferencedPaths(record, tracked.paths);
            }
            if (!ev.isError && isFileWritingTool(ev.category, effectiveToolName ?? undefined)) {
              record.hasEditTools = true;
              record.hasUnflushedEditTools = true;
              this.scheduleWorkspaceFilesChanged(record, effectiveToolName, tracked?.paths ?? []);
            }
            break;
          }
          case 'turn_completed':
          case 'turn_failed':
            this.recordTurnStarted(record);
            break;
          case 'permission_requested':
            if (record.status === 'running' || record.status === 'starting') {
              this.transition(record, 'awaiting_permission');
            }
            break;
          case 'permission_resolved':
            if (ev.decision === 'deny') {
              record.permissionDenied = true;
            }
            if (record.status === 'awaiting_permission') {
              this.transition(record, 'running');
            }
            break;
          default:
            break;
        }
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        // Event stream failures surface through the result promise in drivers; record defensively.
        record.error = record.error ?? (err instanceof Error ? err.message : String(err));
      }
    }
  }

  private hasOtherActiveRunForSession(sessionId: string, excludeRunId: string): boolean {
    for (const r of this.runs.values()) {
      if (
        r.sessionId === sessionId &&
        r.runId !== excludeRunId &&
        !isTerminalDriverRunStatus(r.status)
      ) {
        return true;
      }
    }
    return false;
  }

  private isSessionOwnedByAnotherRun(record: RunRecord): boolean {
    if (this.hasOtherActiveRunForSession(record.sessionId, record.runId)) {
      return true;
    }
    const latestRunId = this.sessionLatestRunId.get(record.sessionId);
    return latestRunId !== undefined && latestRunId !== record.runId;
  }

  private async withSessionSpawnLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionSpawnQueues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this.sessionSpawnQueues.set(sessionId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionSpawnQueues.get(sessionId) === tail) {
        this.sessionSpawnQueues.delete(sessionId);
      }
    }
  }

  /**
   * Waits boundedly for any aborted/terminating prior run on `sessionId` to finish its
   * `awaitResult()` + `finalizeWithCleanup()` teardown (so exiting CLI children release their
   * native session store before a resumed turn spawns). Never blocks indefinitely on hung children.
   */
  async waitForSessionTeardown(
    sessionId: string,
    timeoutMs = this.sessionTeardownGraceMs,
  ): Promise<void> {
    const entries = this.pendingSessionCleanups.get(sessionId);
    if (entries === undefined || entries.size === 0) {
      return;
    }
    const pending: Promise<void>[] = [];
    for (const entry of entries) {
      if (
        !this.exhaustedCleanupPromises.has(entry.promise) &&
        (entry.record.abortRequested ||
          entry.record.timedOut ||
          isTerminalDriverRunStatus(entry.record.status))
      ) {
        pending.push(entry.promise);
      }
    }
    if (pending.length === 0) {
      return;
    }
    const combined = Promise.allSettled(pending).then(() => undefined);
    if (timeoutMs > 0) {
      await raceWithDeadline(combined, timeoutMs);
    }
    for (const entry of entries) {
      if (pending.includes(entry.promise)) {
        this.exhaustedCleanupPromises.add(entry.promise);
      }
    }
  }

  private async finalizeWithCleanup(
    record: RunRecord,
    status: DriverRunStatus,
    error: string | null,
    result?: DriverTurnResult,
  ): Promise<void> {
    const keepSession = this.keepCompletedSessions && status === 'completed';
    if (!keepSession && !this.disposed && !this.isSessionOwnedByAnotherRun(record)) {
      try {
        await this.registry.get(record.adapterId)?.disposeSession(record.sessionId);
      } catch {
        // Best-effort pool cleanup when MCP session is revoked.
      }
    }
    this.finalize(record, status, error, result);
  }

  private async capturePostTurnSnapshotIfNeeded(
    record: RunRecord,
    baseline: Awaited<ReturnType<SessionOverlay['captureWorkspaceBaseline']>> | null,
    effectiveCwd: string | undefined,
    status: DriverRunStatus,
    verifiedChangedPaths: readonly string[] | null,
  ): Promise<void> {
    if (
      record.writableTurnContext === null ||
      this.onAfterWritableTurn === undefined ||
      !record.beforeWritableTurnCompleted
    ) {
      return;
    }
    let changedPaths = verifiedChangedPaths;
    if (changedPaths === null && baseline !== null && effectiveCwd !== undefined) {
      try {
        const verification = await this.mounter.verifyAllowPaths(effectiveCwd, baseline, [], {
          allowWholeWorkspace: true,
          skipNestedGitScan: true,
        });
        changedPaths = verification.changedPaths;
      } catch {
        changedPaths = [];
      }
    }
    try {
      await this.onAfterWritableTurn({
        ...record.writableTurnContext,
        changedPaths: changedPaths ?? [],
        status,
      });
    } catch {
      // Best-effort post-turn snapshot capture; never block run finalization.
    }
  }

  private async awaitResult(
    record: RunRecord,
    handle: DriverTurnHandle,
    baselineRef: { current: Awaited<ReturnType<SessionOverlay['captureWorkspaceBaseline']>> | null },
    effectiveCwd: string | undefined,
    req: CreateDriverRunRequest,
    eventsDrained: Promise<void>,
    allowWholeWorkspace = false,
    skipNestedGitScan = true,
  ) {
    let verifiedChangedPaths: readonly string[] | null = null;
    const finish = async (
      status: DriverRunStatus,
      error: string | null,
      res?: DriverTurnResult,
      changedPaths: readonly string[] | null = verifiedChangedPaths,
    ): Promise<void> => {
      await this.capturePostTurnSnapshotIfNeeded(record, baselineRef.current, effectiveCwd, status, changedPaths);
      await this.finalizeWithCleanup(record, status, error, res);
    };

    try {
      let result: DriverTurnResult;
      try {
        result = await handle.result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await finish('failed', message);
        return;
      }

      // Give the event consumer a bounded chance to drain trailing events (e.g. turn_completed /
      // permission_resolved emitted right before `result` settles) so status transitions are not skipped.
      await raceWithDeadline(eventsDrained, EVENT_DRAIN_GRACE_MS);

      // Driver-reported execution facts (Pi RPC): how the turn ran + any driver-detected policy failure.
      record.executionMode = result.executionMode ?? null;
      record.executionDiagnostic = result.executionDiagnostic ?? null;
      if (result.policyFailureKind !== undefined) {
        record.policyFailureKind = result.policyFailureKind;
      }
      // A queued Pi turn re-captured the baseline after obtaining the session slot.
      const baseline = baselineRef.current;

      // Driver-reported out-of-scope edits always force a failure (blueprint step 8).
      const driverReportedOutOfScope = result.outOfScopePaths ?? [];
      if (driverReportedOutOfScope.length > 0) {
        record.policyFailureKind = 'allow_paths_violation';
        await finish(
          'failed',
          `Out-of-scope edits detected: ${driverReportedOutOfScope.join(', ')}`,
          result,
        );
        return;
      }

      // Independent post-turn allow_paths verification when workspace-bound with a captured baseline.
      if (
        baseline !== null &&
        effectiveCwd !== undefined &&
        result.status === 'completed' &&
        record.status !== 'aborted' &&
        record.status !== 'timed_out'
      ) {
        try {
          const verification = await this.mounter.verifyAllowPaths(
            effectiveCwd,
            baseline,
            req.allowPaths ?? [],
            {
              readOnly: req.readOnly === true || req.disableAllTools === true,
              allowWholeWorkspace:
                allowWholeWorkspace && req.readOnly !== true && req.disableAllTools !== true,
              skipNestedGitScan,
            },
          );
          verifiedChangedPaths = verification.changedPaths;
          if (!verification.ok && verification.outOfScopePaths.length > 0) {
            record.policyFailureKind = 'allow_paths_violation';
            await finish(
              'failed',
              `Out-of-scope edits detected: ${verification.outOfScopePaths.join(', ')}`,
              result,
            );
            return;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          record.policyFailureKind = 'allow_paths_violation';
          await finish('failed', `allow_paths verification failed: ${message}`, result);
          return;
        }
      }

      record.nativeSessionId = result.nativeSessionId;
      record.processRunId = result.processRunId;
      record.logPath = result.logPath;
      record.stderrPath = result.stderrPath;

      // Daemon-side timeout is authoritative over whatever the driver reports after being aborted.
      if (record.timedOut) {
        await finish(
          'timed_out',
          `Driver run timed out after ${String(req.timeoutMs)}ms.`,
          result,
        );
        return;
      }

      // If abort was requested, the terminal status is always 'aborted' regardless of what the driver reported.
      if (record.abortRequested) {
        await finish('aborted', result.errorMessage ?? 'Run aborted.', result);
        return;
      }

      // Run-level deny semantics: the driver may end its turn gracefully (`completed`) after a
      // denied tool permission (F16 keeps the CLI-level result), but the RUN did not get the
      // authorization it asked for, so it finalizes `failed` with the denial as the error.
      if (record.permissionDenied && result.status === 'completed') {
        record.policyFailureKind = 'permission_denied';
        await finish('failed', 'Permission denied for this run.', result);
        return;
      }

      let status: DriverRunStatus;
      let error: string | null = result.errorMessage ?? null;
      switch (result.status) {
        case 'completed':
          status = 'completed';
          error = null;
          break;
        case 'failed':
          status = 'failed';
          error = result.errorMessage ?? 'Driver reported a failed turn.';
          break;
        case 'aborted':
          status = 'aborted';
          error = result.errorMessage ?? null;
          break;
        case 'timed_out':
          status = 'timed_out';
          error = result.errorMessage ?? 'Run timed out.';
          break;
        default:
          status = 'failed';
          error = result.errorMessage ?? 'Driver returned an unknown terminal status.';
          break;
      }

      await finish(status, error, result);
    } finally {
      // Defensive guarantee: even on an unexpected exception, never leave the driver's per-session
      // release gate dangling. (Idempotent — `finalize` already releases it on normal paths.)
      record.releaseSessionGate();
    }
  }

  private transition(record: RunRecord, next: DriverRunStatus): void {
    if (isTerminalDriverRunStatus(record.status)) {
      return;
    }
    record.status = next;
    this.publishStatus(record, next);
  }

  private finalize(
    record: RunRecord,
    status: DriverRunStatus,
    error: string | null,
    result?: DriverTurnResult,
  ): void {
    // The driver's per-session slot is held until here: the post-turn audit (awaitResult) is done.
    record.releaseSessionGate();
    if (isTerminalDriverRunStatus(record.status)) {
      return;
    }
    this.unregisterLiveProcess(record);
    if (record.timeoutTimer !== null) {
      clearTimeout(record.timeoutTimer);
      record.timeoutTimer = null;
    }
    if (result !== undefined) {
      record.nativeSessionId = result.nativeSessionId ?? record.nativeSessionId;
      record.processRunId = result.processRunId;
      record.logPath = result.logPath;
      record.stderrPath = result.stderrPath;
      if (result.usage !== undefined) {
        this.recordUsageSnapshot(record, result.usage.inputTokens, result.usage.outputTokens);
      }
    }
    const deltaText = collectDeltaText(record.events);
    record.text = result !== undefined && result.text.length > 0 ? result.text : deltaText;
    if (status === 'completed') {
      record.failureReason = null;
    } else if (status === 'aborted') {
      record.failureReason = 'aborted';
    } else {
      const failedEv = [...record.events].reverse().find((ev) => ev.type === 'turn_failed');
      record.failureReason =
        result?.failureReason ??
        (failedEv?.type === 'turn_failed' ? failedEv.reason : 'error');
      if (record.permissionDenied && status === 'failed' && record.policyFailureKind === null) {
        record.policyFailureKind = 'permission_denied';
      }
    }
    record.status = status;
    record.error = error;
    record.finishedAt = this.now();
    record.handle = null;
    if (record.hasUnflushedEditTools && record.workspaceId !== null) {
      this.flushWorkspaceFilesChanged(record.workspaceId, record);
    }
    if (record.referencedPaths.size > 0 && record.referencedPathsGcTimer === null) {
      const gcTimer = setTimeout(() => {
        record.referencedPathsGcTimer = null;
        record.referencedPaths.clear();
      }, 15_000);
      gcTimer.unref?.();
      record.referencedPathsGcTimer = gcTimer;
    }
    this.publishStatus(record, status);

    // Terminal: expire any pending permissions for this run. Revoke the MCP session UNLESS the
    // run completed and keepCompletedSessions is on — then a follow-up turn with the same
    // sessionId reuses the token and the broker's allow_session grants. Every non-completed
    // terminal (failed/aborted/timed_out) always revokes — unless another run already owns sessionId.
    const keepSession = this.keepCompletedSessions && status === 'completed';
    if (!keepSession && !this.isSessionOwnedByAnotherRun(record)) {
      try {
        this.mcpServer.revokeSession(record.sessionId);
      } catch {
        // Session may already be revoked by the driver.
      }
      this.sessionTokens.delete(record.sessionId);
    }
    try {
      this.permissionBroker.expirePendingForRun(record.runId);
    } catch {
      // Closed-DB safe in broker; ignore defensive failures.
    }
    record.resolveCompletion(toCompletion(record));
  }

  private scheduleWorkspaceFilesChanged(
    record: RunRecord,
    sourceTool: string | null,
    paths: readonly string[],
  ): void {
    if (
      !record.isWritable ||
      record.suppressBusEvents ||
      record.workspaceId === null ||
      !EntityIdSchema.safeParse(record.workspaceId).success
    ) {
      return;
    }
    const workspaceId = record.workspaceId;
    let pending = this.filesChangedPendingByWorkspace.get(workspaceId);
    if (pending === undefined) {
      pending = {
        timer: null,
        paths: new Set<string>(),
        lastChannelId: null,
        lastRunId: null,
        lastSourceTool: null,
      };
      this.filesChangedPendingByWorkspace.set(workspaceId, pending);
    }
    for (const p of paths) {
      pending.paths.add(p);
    }
    const validChannelId =
      record.channelId !== null && EntityIdSchema.safeParse(record.channelId).success
        ? record.channelId
        : null;
    const validRunId = EntityIdSchema.safeParse(record.runId).success ? record.runId : null;
    pending.lastChannelId = validChannelId;
    pending.lastRunId = validRunId;
    if (sourceTool !== null && sourceTool.trim().length > 0) {
      pending.lastSourceTool = sourceTool.trim();
    }

    if (pending.timer !== null) {
      clearTimeout(pending.timer);
    }
    pending.timer = setTimeout(() => {
      this.flushWorkspaceFilesChanged(workspaceId);
    }, WORKSPACE_FILES_CHANGED_DEBOUNCE_MS);
    pending.timer.unref?.();
  }

  private flushWorkspaceFilesChanged(workspaceId: string, sourceRecord?: RunRecord): void {
    const pending = this.filesChangedPendingByWorkspace.get(workspaceId);
    if (pending !== undefined) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      this.filesChangedPendingByWorkspace.delete(workspaceId);
    }

    if (sourceRecord !== undefined) {
      sourceRecord.hasUnflushedEditTools = false;
    } else {
      for (const r of this.runs.values()) {
        if (r.workspaceId === workspaceId && r.hasUnflushedEditTools) {
          r.hasUnflushedEditTools = false;
        }
      }
    }

    if (this.disposed || !EntityIdSchema.safeParse(workspaceId).success) {
      return;
    }

    const validChannelId =
      pending?.lastChannelId ??
      (sourceRecord?.channelId !== undefined &&
      sourceRecord.channelId !== null &&
      EntityIdSchema.safeParse(sourceRecord.channelId).success
        ? sourceRecord.channelId
        : null);
    const validRunId =
      pending?.lastRunId ??
      (sourceRecord !== undefined && EntityIdSchema.safeParse(sourceRecord.runId).success
        ? sourceRecord.runId
        : null);
    const paths = pending !== undefined ? [...pending.paths] : [];
    const sourceTool = pending?.lastSourceTool ?? null;

    if (pending === undefined && !sourceRecord?.hasEditTools) {
      return;
    }

    try {
      this.eventBus.publish({
        event_type: 'workspace.files_changed',
        workspace_id: workspaceId,
        channel_id: validChannelId,
        run_id: validRunId,
        payload: {
          workspaceId,
          channelId: validChannelId,
          runId: validRunId,
          paths,
          sourceTool,
        },
      });
    } catch {
      // Bus closed during shutdown; ignore best-effort file change notification.
    }
  }

  isRunActiveForWorkspace(workspaceId: string): boolean {
    for (const record of this.runs.values()) {
      if (
        record.workspaceId === workspaceId &&
        record.isWritable &&
        !record.suppressBusEvents &&
        !isTerminalDriverRunStatus(record.status)
      ) {
        return true;
      }
    }
    return false;
  }

  private publishStatus(record: RunRecord, status: DriverRunStatus): void {
    if (record.suppressBusEvents) {
      return;
    }
    const payload: Record<string, unknown> = {
      runId: record.runId,
      sessionId: record.sessionId,
      adapterId: record.adapterId,
      status,
    };
    if (record.error !== null) {
      payload['error'] = record.error;
    }
    try {
      this.eventBus.publish({
        event_type: `run.${status}`,
        run_id: record.runId,
        workspace_id: record.workspaceId ?? undefined,
        channel_id: record.channelId ?? undefined,
        payload,
      });
    } catch {
      // Bus closed during shutdown; status is still tracked in-memory.
    }
  }

  private recordTurnStarted(record: RunRecord): void {
    if (!record.turnCounted) {
      record.turnCounted = true;
      this.cumulativeTurns += 1;
    }
  }

  private recordUsageSnapshot(record: RunRecord, inputTokens: number, outputTokens: number): void {
    const safeIn = Number.isFinite(inputTokens) && inputTokens >= 0 ? Math.trunc(inputTokens) : 0;
    const safeOut = Number.isFinite(outputTokens) && outputTokens >= 0 ? Math.trunc(outputTokens) : 0;
    if (safeIn > record.usageInputTokens) {
      this.cumulativeInputTokens += safeIn - record.usageInputTokens;
      record.usageInputTokens = safeIn;
    }
    if (safeOut > record.usageOutputTokens) {
      this.cumulativeOutputTokens += safeOut - record.usageOutputTokens;
      record.usageOutputTokens = safeOut;
    }
  }

  getRuntimeSummary(): DriverRunRuntimeSummary {
    const perAdapterActive = Object.fromEntries(
      ADAPTER_IDS.map((id) => [id, 0]),
    ) as Record<AdapterId, number>;
    let activeRuns = 0;
    for (const record of this.runs.values()) {
      if (!isTerminalDriverRunStatus(record.status)) {
        activeRuns += 1;
        perAdapterActive[record.adapterId] += 1;
      }
    }
    return {
      activeRuns,
      globalMaxParallel: this.globalMaxParallel,
      perAdapterActive,
      usage: {
        inputTokens: this.cumulativeInputTokens,
        outputTokens: this.cumulativeOutputTokens,
        totalTokens: this.cumulativeInputTokens + this.cumulativeOutputTokens,
        turns: this.cumulativeTurns,
      },
    };
  }

  /**
   * Returns the run detail for a live in-process run, or lazily reconstructs it from persisted
   * `events_log` + `process_runs` history for a run that is no longer in memory (e.g. a run that
   * was in progress when the daemon died and the startup reconciler then closed with
   * `run.failed`/`run.aborted`). Ids without recorded driver-run history stay `null` → 404.
   */
  get(runId: string): DriverRunDetailResponse | null {
    const record = this.runs.get(runId);
    if (record !== undefined) {
      return toDetail(record);
    }
    const cached = this.recoveredRunDetails.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const recovered = this.reconstructRecoveredRunDetail(runId);
    if (recovered !== null) {
      this.recoveredRunDetails.set(runId, recovered);
    }
    return recovered;
  }

  /**
   * Rebuilds a `DriverRunDetailResponse` from the run's persisted `events_log` rows (`run.*` status
   * events + canonical `agent.*` events) and its linked `process_runs` row (which owns
   * `processRunId`/`logPath`/`stderrPath`). A history that ends without a terminal `run.*` event
   * is normalized to an explicit terminal state (`failed`, or `aborted` when the linked process run
   * was stop-requested), never returned as an active run. Pure read: history is never modified and
   * no record is fabricated for ids without driver-run events.
   */
  private reconstructRecoveredRunDetail(runId: string): DriverRunDetailResponse | null {
    if (this.eventsLogRepo === undefined) {
      return null;
    }
    let logged: ListEventsByRunIdResult;
    try {
      logged = this.eventsLogRepo.listByRunId(runId);
    } catch {
      return null; // Ids that cannot exist in events_log (empty/whitespace/etc.) are simply unknown.
    }

    let sessionId: string | null = null;
    let adapterId: AdapterId | null = null;
    let startedAt: string | null = null;
    let terminalStatus: DriverRunStatus | null = null;
    let terminalError: string | null = null;
    let terminalAt: string | null = null;
    let nativeSessionId: string | null = null;
    let earliestAgentEventAt: string | null = null;
    const events: CanonicalAgentEvent[] = [];

    for (const envelope of logged.events) {
      const payload = isPlainRecord(envelope.payload) ? envelope.payload : null;
      if (RUN_STATUS_EVENT_TYPE_SET.has(envelope.event_type)) {
        if (sessionId === null && payload !== null) {
          const parsedSession = SafeSessionIdSchema.safeParse(payload['sessionId']);
          if (parsedSession.success) {
            sessionId = parsedSession.data;
          }
        }
        if (adapterId === null && payload !== null) {
          const parsedAdapter = AdapterIdSchema.safeParse(payload['adapterId']);
          if (parsedAdapter.success) {
            adapterId = parsedAdapter.data;
          }
        }
        startedAt = startedAt ?? envelope.created_at;
        const terminal = TERMINAL_RUN_EVENT_STATUS[envelope.event_type];
        if (terminal !== undefined) {
          terminalStatus = terminal;
          terminalAt = envelope.created_at;
          terminalError =
            payload !== null && typeof payload['error'] === 'string' ? payload['error'] : null;
        }
        continue;
      }
      if (!envelope.event_type.startsWith('agent.')) {
        continue;
      }
      const parsedEvent = CanonicalAgentEventSchema.safeParse(envelope.payload);
      if (!parsedEvent.success || parsedEvent.data.runId !== runId) {
        continue;
      }
      const event = parsedEvent.data;
      events.push(event);
      earliestAgentEventAt = earliestAgentEventAt ?? envelope.created_at;
      if (sessionId === null) {
        sessionId = event.sessionId;
      }
      if (adapterId === null && event.type === 'turn_started') {
        adapterId = event.adapterId;
      }
      if (
        nativeSessionId === null &&
        'nativeSessionId' in event &&
        typeof event.nativeSessionId === 'string' &&
        event.nativeSessionId.length > 0
      ) {
        nativeSessionId = event.nativeSessionId;
      }
    }

    const resolvedSessionId = sessionId;
    const resolvedAdapterId = adapterId;
    if (resolvedSessionId === null || resolvedAdapterId === null) {
      return null;
    }

    const linkedProcess = this.findLinkedProcessRun(runId);
    const recoveredAt = this.now();
    let status: DriverRunStatus;
    let error: string | null;
    let finishedAt: string;
    if (terminalStatus !== null) {
      status = terminalStatus;
      error = terminalError;
      finishedAt = terminalAt ?? startedAt ?? recoveredAt;
    } else {
      // The persisted history ends while the run was still active: the daemon died mid-run.
      // Normalize to an explicit terminal state, matching `reconcileInterruptedChannelRunsOnStartup`.
      status = linkedProcess?.status === 'stopped' ? 'aborted' : 'failed';
      error = INTERRUPTED_RUN_ERROR_MESSAGE;
      finishedAt = recoveredAt;
    }

    const candidate = {
      runId,
      sessionId: resolvedSessionId,
      adapterId: resolvedAdapterId,
      status,
      nativeSessionId,
      processRunId: linkedProcess?.id ?? null,
      logPath: linkedProcess?.logPath ?? null,
      stderrPath: linkedProcess?.stderrPath ?? null,
      events,
      startedAt: startedAt ?? earliestAgentEventAt ?? linkedProcess?.startedAt ?? finishedAt,
      finishedAt,
      error,
    };
    const parsedDetail = DriverRunDetailResponseSchema.safeParse(candidate);
    return parsedDetail.success ? parsedDetail.data : null;
  }

  /**
   * Finds the `process_runs` row owned by `runId` using the documented adapter id contract
   * (claude/pi: `runId`; codex: `runId_appsrv` or `runId`; opencode: `runId_serve` or `runId`).
   * When more than one exists, the most recently started row is authoritative.
   */
  private findLinkedProcessRun(runId: string): ProcessRunRecord | null {
    if (this.processRunsRepo === undefined) {
      return null;
    }
    let best: ProcessRunRecord | null = null;
    for (const candidateId of [runId, `${runId}_appsrv`, `${runId}_serve`]) {
      if (!EntityIdSchema.safeParse(candidateId).success) {
        continue;
      }
      let row: ProcessRunRecord | null;
      try {
        row = this.processRunsRepo.findById(candidateId);
      } catch {
        continue;
      }
      if (row !== null && (best === null || row.startedAt > best.startedAt)) {
        best = row;
      }
    }
    return best;
  }

  getEventsForRun(runId: string): readonly CanonicalAgentEvent[] | null {
    const record = this.runs.get(runId);
    if (record === undefined) {
      return null;
    }
    return record.events;
  }

  getActiveRunsForChannel(
    channelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): readonly ActiveChannelRunSummary[] {
    const includeSubtasks = opts?.includeSubtasks === true;
    const active: ActiveChannelRunSummary[] = [];
    for (const record of this.runs.values()) {
      if (record.channelId !== channelId) {
        continue;
      }
      if (record.suppressBusEvents) {
        continue;
      }
      if (isTerminalDriverRunStatus(record.status)) {
        continue;
      }
      if (!includeSubtasks && record.subtaskId !== null) {
        continue;
      }
      active.push({
        runId: record.runId,
        sessionId: record.sessionId,
        adapterId: record.adapterId,
        status: record.status,
        channelId: record.channelId,
        workspaceId: record.workspaceId,
        subtaskId: record.subtaskId,
        agentId: record.agentId,
        model: record.model,
        reasoningEffort: record.reasoningEffort,
        startedAt: record.startedAt,
      });
    }
    return active;
  }

  private recordReferencedPaths(record: RunRecord, rawPaths: readonly string[]): void {
    for (const raw of rawPaths) {
      const trimmed = raw.trim();
      if (trimmed.length === 0 || trimmed.includes('\0')) {
        continue;
      }
      const candidate = path.isAbsolute(trimmed)
        ? path.resolve(trimmed)
        : record.effectiveCwd !== null
          ? path.resolve(record.effectiveCwd, trimmed)
          : trimmed;
      record.referencedPaths.add(candidate);
      try {
        record.referencedPaths.add(fs.realpathSync.native(candidate));
      } catch {
        // File might not exist yet or be deleted; keep resolved path.
      }
    }
  }

  /**
   * Returns canonicalized paths actively referenced by Agent tool calls (`read`/`search`/`edit`/`write`)
   * in the given workspace & channel. Used as live runtime provenance for external read-only previews.
   */
  getActiveReferencedPaths(input: {
    readonly workspaceId: string;
    readonly channelId: string;
  }): ReadonlySet<string> {
    const result = new Set<string>();
    for (const record of this.runs.values()) {
      if (
        record.workspaceId !== input.workspaceId ||
        record.channelId !== input.channelId ||
        record.referencedPaths.size === 0
      ) {
        continue;
      }
      // Include active runs and recently finished runs still in the short persistence grace window.
      if (!isTerminalDriverRunStatus(record.status) || record.referencedPathsGcTimer !== null) {
        for (const p of record.referencedPaths) {
          result.add(p);
        }
      }
    }
    return result;
  }

  async steerRun(runId: string, prompt: string): Promise<SteerRunResult> {
    const record = this.runs.get(runId);
    if (record === undefined) {
      // A reconstructed historical run is terminal by construction (never steerable).
      const recovered = this.get(runId);
      if (recovered !== null) {
        throw new DriverRunServiceError(
          'INVALID_REQUEST',
          `Driver run "${runId}" is already in terminal status "${recovered.status}".`,
        );
      }
      throw new DriverRunServiceError('RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    if (isTerminalDriverRunStatus(record.status)) {
      throw new DriverRunServiceError(
        'INVALID_REQUEST',
        `Driver run "${runId}" is already in terminal status "${record.status}".`,
      );
    }
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new DriverRunServiceError('INVALID_REQUEST', 'Steer prompt must not be empty.');
    }
    const handle = record.handle;
    if (handle === null || typeof handle.steer !== 'function') {
      return { mode: 'unsupported' };
    }
    try {
      await handle.steer(prompt);
      return { mode: 'native' };
    } catch (err) {
      if (
        err instanceof SteerFallbackError ||
        (typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { readonly code?: unknown }).code === 'STEER_UNSUPPORTED_FALLBACK')
      ) {
        return { mode: 'unsupported' };
      }
      throw err;
    }
  }

  async abortChannelRuns(
    channelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): Promise<readonly string[]> {
    const active = this.getActiveRunsForChannel(channelId, opts);
    if (active.length === 0) {
      return [];
    }
    const abortedIds: string[] = [];
    const results = await Promise.allSettled(
      active.map(async (item) => {
        const res = await this.abort(item.runId);
        if (res.aborted) {
          abortedIds.push(item.runId);
        }
      }),
    );
    for (const r of results) {
      if (r.status === 'rejected') {
        if (!(r.reason instanceof DriverRunServiceError && r.reason.code === 'RUN_NOT_FOUND')) {
          throw r.reason;
        }
      }
    }
    return abortedIds;
  }

  async waitForRun(runId: string): Promise<DriverRunCompletion> {
    const record = this.runs.get(runId);
    if (record === undefined) {
      throw new DriverRunServiceError('RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    return record.completionPromise;
  }

  /**
   * Aborts a run. Unknown → throws `RUN_NOT_FOUND`. Terminal → `{ aborted: false, status }`.
   * Active → awaits `handle.abort()` then returns `{ aborted: true, status: 'aborted' }`.
   */
  async abort(runId: string): Promise<AbortDriverRunResponse> {
    const record = this.runs.get(runId);
    if (record === undefined) {
      // A run recovered from persisted history is already terminal: idempotent no-op (not 404).
      const recovered = this.get(runId);
      if (recovered !== null) {
        return { runId, aborted: false, status: recovered.status };
      }
      throw new DriverRunServiceError('RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    if (isTerminalDriverRunStatus(record.status)) {
      return { runId, aborted: false, status: record.status };
    }
    if (record.abortPromise !== null) {
      await record.abortPromise;
      return { runId, aborted: false, status: record.status };
    }
    record.abortRequested = true;

    const handle = record.handle;
    const abortPromise = (async () => {
      if (handle !== null) {
        await handle.abort();
      }
      // Normally the driver's `result` promise settles ('aborted') right after abort() resolves
      // and awaitResult() runs `finalizeWithCleanup()` -> `finalize()` (after draining trailing
      // events and running driver.disposeSession). Wait (bounded by `abortGraceMs`) for the full
      // `cleanupPromise` so we never race `finalize()` ahead of `finalizeWithCleanup()`, then
      // force-finalize only if the record is still non-terminal (driver never settled) so abort()
      // callers always observe a terminal status. The deadline timer stays ref'd while pending.
      await raceWithDeadline(record.cleanupPromise, this.abortGraceMs);
      if (!isTerminalDriverRunStatus(record.status)) {
        this.finalize(record, record.timedOut ? 'timed_out' : 'aborted', record.timedOut ? 'Run timed out.' : 'Run aborted.');
      }
    })();
    record.abortPromise = abortPromise;
    try {
      await abortPromise;
    } finally {
      record.abortPromise = null;
    }
    return { runId, aborted: true, status: record.status };
  }

  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): BrokerResolveResult {
    // Late `allow_session` guard (layer 1 of 2): for drivers with live dialogs (Pi RPC) a decision is
    // only accepted while the dialog is still answerable; otherwise the request is expired and no
    // session grant is created. Other drivers keep the waiter-less resolve contract untouched.
    if (decision === 'allow_session') {
      try {
        const row = this.permissionBroker.get(requestId);
        const driver = row !== null ? this.registry.get(row.adapterId) : undefined;
        if (
          row !== null &&
          driver?.isPermissionRequestLive !== undefined &&
          !(this.permissionBroker.hasPending(requestId) && driver.isPermissionRequestLive(requestId))
        ) {
          const expired = this.permissionBroker.expire(requestId, 'Permission request is no longer live.');
          if (expired.request !== null) {
            return { status: 'already_resolved', outcome: 'already_resolved', request: expired.request };
          }
          return { status: 'not_found', outcome: 'not_found', request: null };
        }
      } catch {
        // Closed-DB safe: never throw synchronously when the store is already closed.
        try {
          this.permissionBroker.expire(requestId, 'Permission request is no longer live.');
        } catch {
          // Ignore closed-DB secondary failure.
        }
        return { status: 'not_found', outcome: 'not_found', request: null };
      }
    }
    let result: BrokerResolveResult;
    try {
      result = this.permissionBroker.resolve(requestId, decision, reason);
    } catch {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }
    // Track denies resolved through the service API as well: a driver that does not emit a
    // `permission_resolved` canonical event must still fail its run at the RUN level.
    if (result.status === 'resolved' && decision === 'deny') {
      const record = this.runs.get(result.request.runId);
      if (record !== undefined) {
        record.permissionDenied = true;
      }
    }
    return result;
  }

  listPermissions(filter?: ListPermissionRequestsFilter): PermissionRequestRecord[] {
    return this.permissionBroker.list(filter).map(toPermissionRequestRecord);
  }

  /**
   * Explicitly disposes one driver session: aborts every non-terminal run of the session, revokes
   * the MCP session token (which also clears the broker's `allow_session` grants), and forgets
   * the session's run records. Idempotent; unknown sessions are a no-op. This is the sanctioned
   * revoke path for sessions retained across completed turns (`keepCompletedSessions`).
   */
  async disposeSession(sessionId: string): Promise<void> {
    const records = [...this.runs.values()].filter((r) => r.sessionId === sessionId);
    for (const record of records) {
      if (!isTerminalDriverRunStatus(record.status)) {
        await this.abort(record.runId);
      }
      this.unregisterLiveProcess(record);
      this.runs.delete(record.runId);
    }
    try {
      this.mcpServer.revokeSession(sessionId, 'Session disposed.');
    } catch {
      // Session may already be revoked by the driver.
    }
    this.sessionTokens.delete(sessionId);
    this.sessionCwds.delete(sessionId);
    this.sessionLatestRunId.delete(sessionId);
    // Give every driver its documented disposal hook (aborts stray in-flight turns, releases
    // driver-side session state). Drivers must treat unknown sessions as a no-op.
    await this.registry.disposeSession(sessionId);
  }

  /**
   * Disposes every tracked session whose `cwd` equals or is contained inside `targetPath`.
   * Used on Windows before archiving or deleting worktree directories so idle persistent CLI
   * child processes (`claude-code`, `codex`, `opencode`) release their directory `cwd` lock.
   */
  async disposeSessionsUnderPath(targetPath: string): Promise<number> {
    const canonicalize = (p: string): string => {
      const resolved = path.resolve(p);
      let real = resolved;
      try {
        real = fs.realpathSync.native(resolved);
      } catch {
        // Path may already be deleted or unmounted; compare resolved path.
      }
      return process.platform === 'win32' ? real.toLowerCase() : real;
    };
    const normTarget = canonicalize(targetPath);
    const matchingSessionIds: string[] = [];
    for (const [sessionId, cwd] of this.sessionCwds.entries()) {
      const normCwd = canonicalize(cwd);
      if (normCwd === normTarget || normCwd.startsWith(`${normTarget}${path.sep}`)) {
        matchingSessionIds.push(sessionId);
      }
    }
    let disposedCount = 0;
    for (const sessionId of matchingSessionIds) {
      const hasActiveRun = [...this.runs.values()].some(
        (r) => r.sessionId === sessionId && !isTerminalDriverRunStatus(r.status),
      );
      if (hasActiveRun) {
        continue;
      }
      await this.disposeSession(sessionId);
      disposedCount += 1;
    }
    return disposedCount;
  }

  /** Actively aborts every non-terminal run and clears all records. */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    for (const pending of this.filesChangedPendingByWorkspace.values()) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
    }
    this.filesChangedPendingByWorkspace.clear();
    for (const r of this.runs.values()) {
      if (r.referencedPathsGcTimer !== null) {
        clearTimeout(r.referencedPathsGcTimer);
        r.referencedPathsGcTimer = null;
      }
      r.referencedPaths.clear();
    }
    const active = [...this.runs.values()].filter((r) => !isTerminalDriverRunStatus(r.status));
    this.runs.clear();
    this.recoveredRunDetails.clear();
    this.liveProcessRuns.clear();
    this.sessionTokens.clear();
    this.sessionCwds.clear();
    this.sessionLatestRunId.clear();
    this.pendingSessionCleanups.clear();
    this.sessionSpawnQueues.clear();
    await Promise.allSettled(
      active.map(async (record) => {
        if (record.timeoutTimer !== null) {
          clearTimeout(record.timeoutTimer);
        }
        record.abortRequested = true;
        try {
          await record.handle?.abort();
        } catch {
          // Best-effort teardown.
        }
        if (!isTerminalDriverRunStatus(record.status)) {
          this.finalize(
            record,
            record.timedOut ? 'timed_out' : 'aborted',
            record.timedOut ? 'Run timed out.' : 'Run aborted.',
          );
        } else {
          record.releaseSessionGate();
        }
        try {
          this.mcpServer.revokeSession(record.sessionId);
        } catch {
          // Best-effort teardown.
        }
      }),
    );
    await Promise.allSettled(
      this.registry.list().map((driver) => Promise.resolve(driver.disposeAll?.())),
    );
    this.permissionBroker.disposeAll();
  }
}
