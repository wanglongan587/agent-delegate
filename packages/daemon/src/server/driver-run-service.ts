import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AbortDriverRunResponse,
  type CanonicalAgentEvent,
  CreateDriverRunRequestSchema,
  type CreateDriverRunRequest,
  type CreateDriverRunResponse,
  DEFAULT_TRUST_MODE,
  type DriverRunDetailResponse,
  type DriverRunStatus,
  DriverRunDetailResponseSchema,
  EntityIdSchema,
  type McpServerRef,
  type McpSessionRole,
  PERMISSION_MCP_TOOL_NAME,
  type PermissionDecision,
  type PermissionRequestRecord,
  PLANNER_MCP_TOOL_NAMES,
  type RosterAgent,
  toPermissionRequestRecord,
  type AdapterId,
  type TurnFailureReason,
  type Workspace,
  isTerminalDriverRunStatus,
} from '@agent-delegate/shared';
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
import type { DriverTurnHandle, DriverTurnResult } from '../drivers/core/types.js';
import type { DriverProcessSpawnInfo } from '../drivers/_shared/driver-process-info.js';
import type { ListPermissionRequestsFilter } from '../db/repositories/permission-requests.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { SandboxError } from '../sandbox/types.js';
import type { EventBus } from '../bus/event-bus.js';

export type DriverRunServiceErrorCode =
  | 'ADAPTER_UNAVAILABLE'
  | 'RUN_NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'ROSTER_AGENT_NOT_FOUND'
  | 'ROSTER_AGENT_DISABLED'
  | 'UNKNOWN_SKILL';

/** Max time abort() waits for the driver's result promise to settle before force-finalizing. */
export const ABORT_GRACE_MS = 5000;
/** Max time the result path waits for trailing events to drain after `result` settles. */
export const EVENT_DRAIN_GRACE_MS = 1000;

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
  /** Optional per-run live process observer fired as soon as this run owns a spawned/reused CLI process. */
  readonly onProcessSpawned?: (info: DriverProcessSpawnInfo) => void;
}

const PLANNER_RESTRICTED_MCP_TOOL_SET: ReadonlySet<string> = new Set<string>(
  PLANNER_MCP_TOOL_NAMES.flatMap((name) => [
    name.toLowerCase(),
    `mcp__agent-delegate__${name}`.toLowerCase(),
    `mcp__agent_delegate__${name}`.toLowerCase(),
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
    }
    tools.add(PERMISSION_MCP_TOOL_NAME);
    tools.add(`mcp__agent-delegate__${PERMISSION_MCP_TOOL_NAME}`);
    tools.add(`mcp__agent_delegate__${PERMISSION_MCP_TOOL_NAME}`);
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

export type DriverRunPolicyFailureKind = 'allow_paths_violation' | 'permission_denied';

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

export interface DriverRunServiceOptions {
  readonly registry: DriverRegistry;
  readonly mounter: SandboxMounter;
  readonly permissionBroker: PermissionBroker;
  readonly mcpServer: McpPermissionServer;
  readonly eventBus: EventBus;
  /** Used to resolve the bound loopback base URL lazily (after `server.start()`). */
  readonly getBaseUrl: () => string;
  readonly daemonToken: string;
  readonly workspacesRepo?: WorkspacesRepository;
  readonly rosterAgentsRepo?: RosterAgentsRepository;
  readonly skillsIndexRepo?: SkillsIndexRepository;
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
  handle: DriverTurnHandle | null;
  /** Resolves when the driver's event stream has fully drained (closed) or errored. */
  eventsDrained: Promise<void>;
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
  readonly suppressBusEvents: boolean;
  readonly onProcessSpawned?: (info: DriverProcessSpawnInfo) => void;
  readonly completionPromise: Promise<DriverRunCompletion>;
  readonly resolveCompletion: (completion: DriverRunCompletion) => void;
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

export class DriverRunService {
  private readonly registry: DriverRegistry;
  private readonly mounter: SandboxMounter;
  private readonly permissionBroker: PermissionBroker;
  private readonly mcpServer: McpPermissionServer;
  private readonly eventBus: EventBus;
  private readonly getBaseUrl: () => string;
  private readonly daemonToken: string;
  private readonly workspacesRepo: WorkspacesRepository | undefined;
  private readonly rosterAgentsRepo: RosterAgentsRepository | undefined;
  private readonly skillsIndexRepo: SkillsIndexRepository | undefined;
  private readonly statePaths: StatePaths | undefined;
  private readonly defaultCwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly userHomeDir: string | undefined;
  private readonly now: () => string;
  private readonly idGenerator: () => string;
  private readonly keepCompletedSessions: boolean;
  private readonly globalMaxParallel: number;
  private readonly onDriverProcessSpawned: ((runId: string, info: DriverProcessSpawnInfo) => void) | undefined;

  private readonly runs = new Map<string, RunRecord>();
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
    this.onDriverProcessSpawned = options.onDriverProcessSpawned;
  }

  /** Creates and starts a driver run. Throws `DriverRunServiceError('ADAPTER_UNAVAILABLE')` (503) for unknown adapters. */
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

    // 3. Resolve Skill IDs into skill directories and merge with explicit req.skillPaths.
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
    const resolvedSkillIdCanonicalSet = new Set(dedupedSkillIdDirs.map(canonicalizeSkillDirPath));
    const combinedSkillPaths = [...dedupedSkillIdDirs, ...explicitSkillPaths];

    const runId = this.idGenerator();
    const hasExplicitSession = req.sessionId !== undefined && req.sessionId.trim().length > 0;
    const sessionId = req.sessionId ?? `sess_${this.idGenerator()}`;
    const channelId = req.channelId ?? null;
    const effectiveCwd = req.cwd ?? workspace?.repoPath ?? this.defaultCwd;
    const workspaceBound = req.workspaceBound ?? (workspace !== null ? workspace.repoPath !== null : true);
    const effectiveTrustMode =
      req.trustMode ?? agent?.defaultTrustMode ?? workspace?.defaultTrustMode ?? DEFAULT_TRUST_MODE;
    const effectiveModel = req.model ?? agent?.model ?? undefined;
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
    let sb: Awaited<ReturnType<SandboxMounter['mountSession']>>;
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

    try {
      sb = await this.mounter.mountSession({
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
        ...(internalOpts?.extraInstructions !== undefined &&
        internalOpts.extraInstructions.length > 0
          ? { extraInstructions: internalOpts.extraInstructions }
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
    const baseline =
      workspaceBound && effectiveCwd !== undefined
        ? await this.mounter.captureWorkspaceBaseline(effectiveCwd)
        : null;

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
      handle: null,
      eventsDrained: Promise.resolve(),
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
      suppressBusEvents: internalOpts?.suppressBusEvents === true,
      ...(internalOpts?.onProcessSpawned !== undefined
        ? { onProcessSpawned: internalOpts.onProcessSpawned }
        : {}),
      completionPromise,
      resolveCompletion,
    };
    this.runs.set(runId, record);
    // Register the exact process ids this run's adapter may spawn (documented driver contract):
    // claude/pi spawn `runId`; codex spawns `runId_appsrv` (app-server) or `runId` (exec fallback);
    // opencode spawns `runId_serve` (serve) or `runId` (run fallback). Lookup is verbatim — the
    // reported id is never suffix-parsed, so concurrent runs of one adapter cannot cross-attribute.
    this.liveProcessRuns.set(runId, record);
    if (adapterId === 'codex') {
      this.liveProcessRuns.set(`${runId}_appsrv`, record);
    } else if (adapterId === 'opencode') {
      this.liveProcessRuns.set(`${runId}_serve`, record);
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
        ...(workspaceBound && effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(req.resumeNativeSessionId !== undefined
          ? { resumeNativeSessionId: req.resumeNativeSessionId }
          : {}),
        trustMode: effectiveTrustMode,
        ...(req.readOnly !== undefined ? { readOnly: req.readOnly } : {}),
        workspaceBound,
        ...(req.disableAllTools !== undefined ? { disableAllTools: req.disableAllTools } : {}),
        ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
        ...(internalOpts?.allowWholeWorkspace !== undefined
          ? { allowWholeWorkspace: internalOpts.allowWholeWorkspace }
          : {}),
        ...(effectiveAllowedMcpTools !== undefined
          ? { allowedMcpTools: effectiveAllowedMcpTools }
          : {}),
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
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
    void this.awaitResult(
      record,
      handle,
      baseline,
      effectiveCwd,
      req,
      eventsDrained,
      internalOpts?.allowWholeWorkspace === true,
    );

    return { runId, sessionId, adapterId, status: record.status };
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
      for await (const ev of handle.events) {
        if (this.disposed) {
          break;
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
            this.recordTurnStarted(record);
            if (record.status === 'starting') {
              this.transition(record, 'running');
            }
            break;
          case 'usage_updated':
            this.recordUsageSnapshot(record, ev.inputTokens, ev.outputTokens);
            break;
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

  private async finalizeWithCleanup(
    record: RunRecord,
    status: DriverRunStatus,
    error: string | null,
    result?: DriverTurnResult,
  ): Promise<void> {
    const keepSession = this.keepCompletedSessions && status === 'completed';
    if (!keepSession) {
      try {
        await this.registry.get(record.adapterId)?.disposeSession(record.sessionId);
      } catch {
        // Best-effort pool cleanup when MCP session is revoked.
      }
    }
    this.finalize(record, status, error, result);
  }

  private async awaitResult(
    record: RunRecord,
    handle: DriverTurnHandle,
    baseline: Awaited<ReturnType<SandboxMounter['captureWorkspaceBaseline']>> | null,
    effectiveCwd: string | undefined,
    req: CreateDriverRunRequest,
    eventsDrained: Promise<void>,
    allowWholeWorkspace = false,
  ) {
    let result: DriverTurnResult;
    try {
      result = await handle.result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.finalizeWithCleanup(record, 'failed', message);
      return;
    }

    // Give the event consumer a bounded chance to drain trailing events (e.g. turn_completed /
    // permission_resolved emitted right before `result` settles) so status transitions are not skipped.
    await raceWithDeadline(eventsDrained, EVENT_DRAIN_GRACE_MS);

    // Driver-reported out-of-scope edits always force a failure (blueprint step 8).
    const driverReportedOutOfScope = result.outOfScopePaths ?? [];
    if (driverReportedOutOfScope.length > 0) {
      record.policyFailureKind = 'allow_paths_violation';
      await this.finalizeWithCleanup(
        record,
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
          },
        );
        if (!verification.ok && verification.outOfScopePaths.length > 0) {
          record.policyFailureKind = 'allow_paths_violation';
          await this.finalizeWithCleanup(
            record,
            'failed',
            `Out-of-scope edits detected: ${verification.outOfScopePaths.join(', ')}`,
            result,
          );
          return;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        record.policyFailureKind = 'allow_paths_violation';
        await this.finalizeWithCleanup(record, 'failed', `allow_paths verification failed: ${message}`, result);
        return;
      }
    }

    record.nativeSessionId = result.nativeSessionId;
    record.processRunId = result.processRunId;
    record.logPath = result.logPath;
    record.stderrPath = result.stderrPath;

    // Daemon-side timeout is authoritative over whatever the driver reports after being aborted.
    if (record.timedOut) {
      await this.finalizeWithCleanup(
        record,
        'timed_out',
        `Driver run timed out after ${String(req.timeoutMs)}ms.`,
        result,
      );
      return;
    }

    // If abort was requested, the terminal status is always 'aborted' regardless of what the driver reported.
    if (record.abortRequested) {
      await this.finalizeWithCleanup(record, 'aborted', result.errorMessage ?? 'Run aborted.', result);
      return;
    }

    // Run-level deny semantics: the driver may end its turn gracefully (`completed`) after a
    // denied tool permission (F16 keeps the CLI-level result), but the RUN did not get the
    // authorization it asked for, so it finalizes `failed` with the denial as the error.
    if (record.permissionDenied && result.status === 'completed') {
      record.policyFailureKind = 'permission_denied';
      await this.finalizeWithCleanup(record, 'failed', 'Permission denied for this run.', result);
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

    await this.finalizeWithCleanup(record, status, error, result);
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
    if (isTerminalDriverRunStatus(record.status)) {
      return;
    }
    this.unregisterLiveProcess(record);
    if (record.timeoutTimer !== null) {
      clearTimeout(record.timeoutTimer);
      record.timeoutTimer = null;
    }
    if (result !== undefined) {
      record.nativeSessionId = result.nativeSessionId;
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
    this.publishStatus(record, status);

    // Terminal: expire any pending permissions for this run. Revoke the MCP session UNLESS the
    // run completed and keepCompletedSessions is on — then a follow-up turn with the same
    // sessionId reuses the token and the broker's allow_session grants. Every non-completed
    // terminal (failed/aborted/timed_out) always revokes.
    const keepSession = this.keepCompletedSessions && status === 'completed';
    if (!keepSession) {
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
    const perAdapterActive: Record<AdapterId, number> = {
      'claude-code': 0,
      codex: 0,
      opencode: 0,
      pi: 0,
    };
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

  get(runId: string): DriverRunDetailResponse | null {
    const record = this.runs.get(runId);
    if (record === undefined) {
      return null;
    }
    return toDetail(record);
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
      // and awaitResult() finalizes the record (after draining trailing events). Wait for the
      // result AND the drained stream, each bounded, then force-finalize only if the record is
      // still non-terminal (driver never settled) so abort() callers always observe a terminal
      // status. The deadline timers stay ref'd while pending — an unref'd grace would let an
      // otherwise-idle event loop drain before force-finalize could run.
      await raceWithDeadline(
        Promise.all([
          handle?.result.then(() => undefined, () => undefined) ?? Promise.resolve(),
          raceWithDeadline(record.eventsDrained, EVENT_DRAIN_GRACE_MS),
        ]),
        ABORT_GRACE_MS,
      );
      if (!isTerminalDriverRunStatus(record.status)) {
        this.finalize(record, record.timedOut ? 'timed_out' : 'aborted', record.timedOut ? 'Run timed out.' : 'Run aborted.');
      }
    })();
    record.abortPromise = abortPromise;
    await abortPromise;
    record.abortPromise = null;
    return { runId, aborted: true, status: record.status };
  }

  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): BrokerResolveResult {
    const result = this.permissionBroker.resolve(requestId, decision, reason);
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
    // Give every driver its documented disposal hook (aborts stray in-flight turns, releases
    // driver-side session state). Drivers must treat unknown sessions as a no-op.
    await this.registry.disposeSession(sessionId);
  }

  /** Actively aborts every non-terminal run and clears all records. */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    const active = [...this.runs.values()].filter((r) => !isTerminalDriverRunStatus(r.status));
    this.runs.clear();
    this.liveProcessRuns.clear();
    this.sessionTokens.clear();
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
