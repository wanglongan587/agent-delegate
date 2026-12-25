import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type AdapterDoctorStatus,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  type DriverCapabilities,
  type PermissionDecision,
  type TurnFailureReason,
} from '@agent-delegate/shared';
import { CLAUDE_PERMISSION_PROMPT_TOOL_TIMEOUT_MS } from '../../overlay/mcp-config.js';
import type { SandboxMounter, WorkspaceBaseline } from '../../sandbox/index.js';
import type { ManagedExitResult, ManagedProcessHandle, ProcessSupervisor } from '../../supervisor/index.js';
import type { OversizedLineInfo, StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import {
  describeStartupFailure,
  getAmbientProbeAbortSignal,
  isStartupFailure,
  looksLikeAuthFile,
  probeCliVersion,
  readTailOfFile,
  runProbeCommand,
  StderrTail,
} from '../_shared/driver-utils.js';
import { withProcessSpawnObserver, type DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import {
  AsyncEventQueue,
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  buildSafeResumeArgs,
  classifyTurnFailure,
  computeSessionProcessFingerprint,
  createCanonicalEvent,
  type DriverImageAttachment,
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  getStartupToolPolicy,
  type McpPermissionServer,
  type PermissionBroker,
  type PermissionPolicyContext,
  type PooledSessionProcess,
  resolveAdapterBinary,
  SessionProcessPool,
  SteerFallbackError,
} from '../core/index.js';
import {
  type ClaudeResultFrame,
  ClaudeStreamParser,
  claudeFailureMessage,
  usageFromClaudeResult,
} from './claude-stream-parser.js';

export { ClaudeStreamParser } from './claude-stream-parser.js';

/** Builds a Claude `stream-json` user message line, emitting Anthropic image blocks when images are attached. */
export function buildClaudeUserMessageLine(
  prompt: string,
  images?: readonly DriverImageAttachment[],
): string {
  if (images === undefined || images.length === 0) {
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`;
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const img of images) {
    const data = fs.readFileSync(img.filePath).toString('base64');
    blocks.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType,
        data,
      },
    });
  }
  blocks.push({ type: 'text', text: prompt });
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: blocks } })}\n`;
}

/** Minimal mounter surface the driver consumes: baseline capture + post-turn allowPaths verification. */
export type DriverMounter = Pick<SandboxMounter, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;

/** Minimal supervisor surface the driver consumes (structural; `ProcessSupervisor` satisfies it). */
export type DriverSupervisor = Pick<ProcessSupervisor, 'spawnManaged'>;

export interface ClaudeCodeDriverOptions {
  readonly supervisor: DriverSupervisor;
  /** Post-turn allowPaths verification seam (SandboxMounter satisfies it; tests use structural stubs). */
  readonly mounter?: DriverMounter;
  readonly mcpServer?: McpPermissionServer;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  /**
   * Keep the MCP session registered (and the broker's `allow_session` grants) alive after a
   * turn ends instead of revoking it. Default `false` (revoke after every turn — the F20
   * orchestrator re-registers per turn). Set `true` only when the caller keeps the session
   * token stable across turns and wants `allow_session` cache hits.
   */
  readonly keepMcpSessionAcrossTurns?: boolean;
  /**
   * Keep warm `claude -p --input-format stream-json --output-format stream-json` processes alive
   * across consecutive turns for the same `sessionId` (ADR 0003). Default `false` for isolated
   * unit tests; enabled (`true`) in the daemon runtime (`m5-serve-config.ts`).
   */
  readonly persistentSessionPool?: boolean;
  /** Idle TTL (ms) before an unused pooled Claude process is reaped (unref'd timer). */
  readonly persistentIdleTtlMs?: number;
  /**
   * Live process identity observer: fired the moment the turn's managed process spawn resolves
   * (process_runs row already carries pid + log paths), so orchestrators can report the live
   * `processRunId` while the turn is still active. Never fired on spawn failure.
   */
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  /** Optional injectable macOS Keychain check for `probe()` tests. */
  readonly checkDarwinKeychain?: () => Promise<boolean>;
}

export const CLAUDE_CODE_DRIVER_CAPABILITIES: Readonly<DriverCapabilities> =
  DEFAULT_DRIVER_CAPABILITIES['claude-code'];

/** Static model list reported by `probe()` (neither the real nor the fake CLI lists models). */
export const CLAUDE_CODE_KNOWN_MODELS: readonly string[] = [
  'claude-sonnet-4-5',
  'claude-opus-4-1',
  'claude-haiku-4-5',
];

/** Reserved daemon MCP server name written by `SandboxMounter` into `mcp-config.json`. */
export const CLAUDE_MCP_SERVER_NAME = 'agent-delegate';
export const CLAUDE_PERMISSION_PROMPT_TOOL = 'approve_tool';
export const CLAUDE_TOOLLESS_DISALLOWED_TOOLS = 'Read,Edit,Write,Bash,Glob,Grep,WebFetch,Task';
export const CLAUDE_READ_ONLY_TOOLS = 'Read,Grep,Glob,LS';
export const CLAUDE_READ_ONLY_DISALLOWED_TOOLS =
  'Edit,MultiEdit,Write,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Task,Agent,Skill';
export const DEFAULT_CLAUDE_GRACE_MS = 3000;
const ABORT_MESSAGE = 'Turn aborted by user.';

const CLAUDE_ENV_AUTH_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const;

export interface ClaudeCliAuthStatus {
  readonly loggedIn: boolean;
  readonly authMethod?: string;
}

function parseClaudeAuthStatusJson(stdout: string): ClaudeCliAuthStatus | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (typeof rec['loggedIn'] !== 'boolean') {
      return null;
    }
    const authMethod =
      typeof rec['authMethod'] === 'string' && rec['authMethod'].trim().length > 0
        ? rec['authMethod'].trim()
        : undefined;
    return authMethod !== undefined
      ? { loggedIn: rec['loggedIn'], authMethod }
      : { loggedIn: rec['loggedIn'] };
  } catch {
    return null;
  }
}

function readConfiguredClaudeModels(env: NodeJS.ProcessEnv, home: string): string[] {
  const models: string[] = [];
  const pushUnique = (value: unknown): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !models.includes(trimmed)) {
        models.push(trimmed);
      }
    }
  };
  pushUnique(env['ANTHROPIC_MODEL']);
  const credDir =
    typeof env['CLAUDE_CONFIG_DIR'] === 'string' && env['CLAUDE_CONFIG_DIR'].trim().length > 0
      ? env['CLAUDE_CONFIG_DIR'].trim()
      : path.join(home, '.claude');
  const settingsPath = path.join(credDir, 'settings.json');
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      pushUnique(rec['model']);
      const recEnv = rec['env'];
      if (typeof recEnv === 'object' && recEnv !== null && !Array.isArray(recEnv)) {
        pushUnique((recEnv as Record<string, unknown>)['ANTHROPIC_MODEL']);
      }
      if (Array.isArray(rec['models'])) {
        for (const entry of rec['models']) {
          pushUnique(entry);
        }
      }
      const modelPicker = rec['modelPicker'];
      if (typeof modelPicker === 'object' && modelPicker !== null && !Array.isArray(modelPicker)) {
        const options = (modelPicker as Record<string, unknown>)['options'];
        if (Array.isArray(options)) {
          for (const option of options) {
            if (typeof option === 'object' && option !== null && !Array.isArray(option)) {
              pushUnique((option as Record<string, unknown>)['model']);
            }
          }
        }
      }
    }
  } catch {
    // Missing or unreadable settings.json is non-fatal.
  }
  return models;
}

export async function probeClaudeAuth(
  env: NodeJS.ProcessEnv,
  home: string,
  deps?: {
    readonly checkDarwinKeychain?: () => Promise<boolean>;
    readonly checkCliAuthStatus?: () => Promise<ClaudeCliAuthStatus | null>;
    readonly binary?: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
  },
): Promise<{ readonly authStatus: 'authenticated' | 'unauthenticated'; readonly credentialSource: string }> {
  for (const varName of CLAUDE_ENV_AUTH_VARS) {
    const val = env[varName];
    if (typeof val === 'string' && val.trim().length > 0) {
      return { authStatus: 'authenticated', credentialSource: `env:${varName}` };
    }
  }
  const credDir = env['CLAUDE_CONFIG_DIR'] ?? path.join(home, '.claude');
  if (
    looksLikeAuthFile(path.join(credDir, '.credentials.json')) === 'authenticated' ||
    looksLikeAuthFile(path.join(credDir, 'credentials.json')) === 'authenticated'
  ) {
    return { authStatus: 'authenticated', credentialSource: credDir };
  }

  const isHostHome = path.resolve(home) === path.resolve(os.homedir());
  if (deps?.checkCliAuthStatus !== undefined || (isHostHome && deps?.binary !== undefined)) {
    const cliStatus =
      deps?.checkCliAuthStatus !== undefined
        ? await deps.checkCliAuthStatus().catch(() => null)
        : await runProbeCommand({
            binary: deps!.binary!,
            args: ['auth', 'status'],
            env,
            cwd: deps?.cwd ?? os.tmpdir(),
            timeoutMs: Math.min(deps?.timeoutMs ?? 5000, 5000),
          })
            .then((res) => (res.ok ? parseClaudeAuthStatusJson(res.stdout) : null))
            .catch(() => null);
    if (cliStatus?.loggedIn === true) {
      return {
        authStatus: 'authenticated',
        credentialSource: cliStatus.authMethod !== undefined ? `cli:${cliStatus.authMethod}` : 'cli:auth-status',
      };
    }
  }

  const platform = deps?.platform ?? process.platform;
  const isDefaultHome = !env['CLAUDE_CONFIG_DIR'] && isHostHome;
  if (platform === 'darwin' && (isDefaultHome || deps?.checkDarwinKeychain !== undefined)) {
    const hasKeychain = deps?.checkDarwinKeychain !== undefined
      ? await deps.checkDarwinKeychain().catch(() => false)
      : await new Promise<boolean>((resolve) => {
          execFile(
            'security',
            ['find-generic-password', '-s', 'Claude Code-credentials'],
            { timeout: 2000 },
            (err) => resolve(err === null),
          );
        });
    if (hasKeychain) {
      return { authStatus: 'authenticated', credentialSource: 'keychain:Claude Code-credentials' };
    }
  }
  return { authStatus: 'unauthenticated', credentialSource: credDir };
}

export interface ClaudeTurnPlan {
  readonly binary: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly mcpEnabled: boolean;
  readonly mcpServerName: string;
  readonly policyMode: 'none' | 'read_only' | 'writable';
}

/**
 * Builds the exact `claude` argv for one turn (pure; throws synchronously on unsafe input).
 *
 * ```
 * claude -p --input-format stream-json --output-format stream-json --verbose
 *        [--resume <id>] [--model <m>] [--append-system-prompt <text>]
 *        [--mcp-config <path> --strict-mcp-config]
 *        [--allowedTools <csv>] [--disallowedTools <csv>]
 *        [--permission-prompt-tool mcp__<server>__approve_tool --permission-mode default]
 * ```
 */
export function buildClaudeTurnPlan(
  req: DriverTurnRequest,
  deps: { readonly env: NodeJS.ProcessEnv; readonly hasMcpServer: boolean },
): ClaudeTurnPlan {
  const resolved = resolveAdapterBinary('claude-code', { binaryPath: req.binaryPath, env: deps.env });
  const startupPolicy = getStartupToolPolicy({
    disableAllTools: req.disableAllTools,
    workspaceBound: req.workspaceBound,
    readOnly: req.readOnly,
    trustMode: req.trustMode,
    allowPaths: req.allowPaths,
    allowedMcpTools: req.allowedMcpTools,
  });
  const mode = startupPolicy.mode;

  const resumeArgs = req.resumeNativeSessionId !== undefined
    ? [
        ...buildSafeResumeArgs('claude-code', assertSafeNativeSessionId(req.resumeNativeSessionId)),
        ...(req.forkSession === true ? ['--fork-session'] : []),
      ]
    : [];
  const modelArgs = req.model !== undefined ? ['--model', assertSafeCliFlagValue(req.model, 'model')] : [];
  const claudeClampedEffort =
    req.reasoningEffort === 'xhigh'
      ? 'high'
      : req.reasoningEffort === 'ultra'
        ? 'max'
        : req.reasoningEffort;
  const effortArgs = claudeClampedEffort !== undefined
    ? ['--effort', assertSafeCliFlagValue(claudeClampedEffort, 'reasoningEffort')]
    : [];
  const systemPromptArgs = req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0
    ? ['--append-system-prompt', assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', { allowLeadingDash: true, allowMultiline: true })]
    : [];

  const mcpEnabled =
    req.mcpConfigPath !== undefined &&
    req.sessionMcpToken !== undefined &&
    mode !== 'none' &&
    deps.hasMcpServer;
  const mcpServerName = CLAUDE_MCP_SERVER_NAME;

  const mcpConfigArgs =
    req.mcpConfigPath !== undefined && mode !== 'none'
      ? ['--mcp-config', assertSafeCliFlagValue(req.mcpConfigPath, 'mcpConfigPath'), '--strict-mcp-config']
      : mode === 'none' || req.readOnly === true
        ? ['--strict-mcp-config']
        : [];

  const allowedTools = startupPolicy.claudeAllowedTools;
  const allowedArgs = mode !== 'none' && allowedTools.length > 0 ? ['--allowedTools', allowedTools.join(',')] : [];
  const noneArgs = mode === 'none' ? ['--tools', ''] : [];
  const readOnlyArgs =
    mode !== 'none' && req.readOnly === true
      ? ['--tools', CLAUDE_READ_ONLY_TOOLS, '--disallowedTools', CLAUDE_READ_ONLY_DISALLOWED_TOOLS]
      : [];

  const promptToolArgs = mcpEnabled
    ? [
        '--permission-prompt-tool',
        `mcp__${mcpServerName}__${CLAUDE_PERMISSION_PROMPT_TOOL}`,
        '--permission-mode',
        'default',
      ]
    : [];

  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    // Empirical claude.exe 2.1.332 verification: '--setting-sources ""' disables CLAUDE_CONFIG_DIR/skills,
    // whereas '--setting-sources user' loads CLAUDE_CONFIG_DIR/skills + settings while ignoring repo project/local .claude/.
    '--setting-sources',
    'user',
    ...resumeArgs,
    ...modelArgs,
    ...effortArgs,
    ...systemPromptArgs,
    ...mcpConfigArgs,
    ...allowedArgs,
    ...noneArgs,
    ...readOnlyArgs,
    ...promptToolArgs,
  ];

  return {
    binary: resolved.binary,
    args,
    cwd: req.cwd ?? req.sandboxDir ?? os.tmpdir(),
    mcpEnabled,
    mcpServerName,
    policyMode: mode,
  };
}

interface ClaudeTurnSink {
  onStdoutLine(frame: StdoutLineFrame): void;
  onOversizedLine(info: OversizedLineInfo): void;
  onStderrChunk(chunk: Buffer): void;
  onProcessExit(exit: ManagedExitResult): void;
}

class ClaudePersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly handle: ManagedProcessHandle;
  readonly processRunId: string;
  readonly pid: number | null;

  nativeSessionId: string | null = null;
  exited = false;
  exitResult: ManagedExitResult | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private activeSink: ClaudeTurnSink | null = null;
  private readonly pendingLines: StdoutLineFrame[] = [];
  private readonly pendingStderr: Buffer[] = [];
  private readonly exitPromise: Promise<ManagedExitResult>;

  constructor(fingerprint: string, handle: ManagedProcessHandle, initialNativeSessionId: string | null) {
    this.fingerprint = fingerprint;
    this.handle = handle;
    this.processRunId = handle.runId;
    this.pid = handle.pid;
    this.nativeSessionId = initialNativeSessionId;
    this.exitPromise = handle.wait().then((exit) => {
      this.exited = true;
      this.exitResult = exit;
      const sink = this.activeSink;
      this.activeSink = null;
      sink?.onProcessExit(exit);
      return exit;
    });
    this.exitPromise.catch(() => {});
  }

  get logPath(): string {
    return this.handle.logPath;
  }

  get stderrPath(): string {
    return this.handle.stderrPath;
  }

  rotateLogs(nextRunId: string): void {
    this.handle.rotateLogs?.(nextRunId);
  }

  attachSink(sink: ClaudeTurnSink): void {
    this.activeSink = sink;
    while (this.pendingStderr.length > 0) {
      const chunk = this.pendingStderr.shift()!;
      this.activeSink?.onStderrChunk(chunk);
    }
    while (this.pendingLines.length > 0) {
      const frame = this.pendingLines.shift()!;
      this.activeSink?.onStdoutLine(frame);
    }
  }

  detachSink(): void {
    this.activeSink = null;
  }

  dispatchStdoutLine(frame: StdoutLineFrame): void {
    if (this.activeSink !== null) {
      this.activeSink.onStdoutLine(frame);
    } else if (this.pendingLines.length < 256) {
      this.pendingLines.push(frame);
    }
  }

  dispatchOversizedLine(info: OversizedLineInfo): void {
    this.activeSink?.onOversizedLine(info);
  }

  dispatchStderrChunk(chunk: Buffer): void {
    if (this.activeSink !== null) {
      this.activeSink.onStderrChunk(chunk);
    } else if (this.pendingStderr.length < 64) {
      this.pendingStderr.push(chunk);
    }
  }

  isAlive(): boolean {
    return !this.exited && !this.closing;
  }

  waitExit(): Promise<ManagedExitResult> {
    return this.exitPromise;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closing = true;
    this.activeSink = null;
    this.closePromise = (async () => {
      if (this.exited) {
        return;
      }
      await this.handle.closeStdin().catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exitedGracefully = await Promise.race([
        this.exitPromise.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 1500);
        }),
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (!exitedGracefully && !this.exited) {
        await this.handle.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
        await this.exitPromise.catch(() => {});
      }
    })();
    return this.closePromise;
  }
}

export class ClaudeCodeDriver {
  readonly adapterId = 'claude-code' as const;
  readonly capabilities: Readonly<DriverCapabilities> = CLAUDE_CODE_DRIVER_CAPABILITIES;

  private readonly supervisor: DriverSupervisor;
  private readonly mounter?: DriverMounter;
  private readonly mcpServer?: McpPermissionServer;
  readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string;
  private readonly now: () => string;
  private readonly keepMcpSessionAcrossTurns: boolean;
  private readonly persistentSessionPool: boolean;
  private readonly onProcessSpawned?: DriverProcessSpawnListener;
  private readonly checkDarwinKeychain?: () => Promise<boolean>;
  private readonly pool: SessionProcessPool<ClaudePersistentProcess>;

  private readonly inFlight = new Map<
    string,
    { readonly sessionId: string | undefined; readonly abort: () => Promise<void> }
  >();
  /** Sessions for which THIS driver instance called `mcpServer.registerSession`. */
  private readonly registeredMcpSessions = new Set<string>();

  constructor(options: ClaudeCodeDriverOptions) {
    // Observe the spawn seam (not the turn code): every managed process this driver spawns —
    // including future ones — reports its live identity through the same wrapper.
    this.supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    if (options.onProcessSpawned !== undefined) {
      this.onProcessSpawned = options.onProcessSpawned;
    }
    if (options.mounter !== undefined) {
      this.mounter = options.mounter;
    }
    if (options.mcpServer !== undefined) {
      this.mcpServer = options.mcpServer;
    }
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir ?? os.homedir();
    this.now = options.now ?? (() => new Date().toISOString());
    this.keepMcpSessionAcrossTurns = options.keepMcpSessionAcrossTurns === true;
    this.persistentSessionPool = options.persistentSessionPool === true;
    this.pool = new SessionProcessPool<ClaudePersistentProcess>({
      ...(options.persistentIdleTtlMs !== undefined ? { idleTtlMs: options.persistentIdleTtlMs } : {}),
    });
    if (options.checkDarwinKeychain !== undefined) {
      this.checkDarwinKeychain = options.checkDarwinKeychain;
    }
  }

  // ---------------------------------------------------------------------------------------
  // probe()
  // ---------------------------------------------------------------------------------------

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('claude-code', { binaryPath: opts.binaryPath, env });
    const probeCwd = opts.cwd ?? os.tmpdir();
    const capabilities = this.capabilities;

    const probe = await probeCliVersion({ binary: resolved.binary, env, cwd: probeCwd, timeoutMs: opts.timeoutMs });
    if (!probe.ok || getAmbientProbeAbortSignal()?.aborted === true) {
      return {
        adapterId: 'claude-code',
        capabilities,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        error: probe.ok ? 'Probe aborted.' : probe.error,
      };
    }

    const home = opts.userHomeDir ?? this.userHomeDir;
    const auth = await probeClaudeAuth(env, home, {
      ...(this.checkDarwinKeychain !== undefined ? { checkDarwinKeychain: this.checkDarwinKeychain } : {}),
      binary: resolved.binary,
      cwd: probeCwd,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });

    const configuredModels = readConfiguredClaudeModels(env, home);
    const availableModels: string[] = [...configuredModels];
    for (const known of CLAUDE_CODE_KNOWN_MODELS) {
      if (!availableModels.includes(known)) {
        availableModels.push(known);
      }
    }

    return {
      adapterId: 'claude-code',
      capabilities,
      installed: true,
      executablePath: resolved.binary,
      version: probe.version,
      authStatus: auth.authStatus,
      credentialSource: auth.credentialSource,
      availableModels,
    };
  }

  // ---------------------------------------------------------------------------------------
  // startTurn()
  // ---------------------------------------------------------------------------------------

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    // Synchronous guards: unsafe ids / flag values throw BEFORE anything is spawned.
    const sessionId = assertSafeSessionId(req.sessionId);
    const resumeId = req.resumeNativeSessionId !== undefined
      ? assertSafeNativeSessionId(req.resumeNativeSessionId)
      : undefined;
    const baseEnv = req.env ?? this.env;
    const plan = buildClaudeTurnPlan(req, { env: baseEnv, hasMcpServer: this.mcpServer !== undefined });
    // The daemon's `approve_tool` call blocks until a human approves or denies. Claude Code's
    // default MCP limits (60s HTTP request cap, 5min/30min idle watchdog) would otherwise abort
    // the approval with "MCP HTTP client disconnected before response." and fail the run.
    // Keep the MCP server entry timeout aligned with these env values so every transport and
    // older/newer Claude Code builds honor the long interactive-approval budget.
    const env: NodeJS.ProcessEnv = plan.mcpEnabled
      ? {
          ...baseEnv,
          MCP_TOOL_TIMEOUT: String(CLAUDE_PERMISSION_PROMPT_TOOL_TIMEOUT_MS),
          CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
        }
      : baseEnv;

    const queue = new AsyncEventQueue<CanonicalAgentEvent>();
    const startedAtMs = Date.now();
    const stderrTail = new StderrTail();
    const parser = new ClaudeStreamParser();
    const runId = req.runId;

    let resolveResult!: (result: DriverTurnResult) => void;
    const resultPromise = new Promise<DriverTurnResult>((resolve) => {
      resolveResult = resolve;
    });
    resultPromise.catch(() => {});

    const eventBase = (): { runId: string; sessionId: string; timestamp: string } => ({
      runId,
      sessionId,
      timestamp: this.now(),
    });

    // `turn_started` marks "the CLI process exists". It is pushed right after `spawnManaged`
    // resolves (post-spawn, pre-prompt) so a `running` run always has a live process identity —
    // matching codex/opencode, which emit it only after their transport is up. Pre-spawn
    // terminal paths (pre-abort / baseline failure) push it just before their terminal event
    // via `pushTurnStartedOnce`, preserving the [turn_started, turn_failed] shape with zero spawns.
    let turnStartedPushed = false;
    const pushTurnStartedOnce = (): void => {
      if (turnStartedPushed) {
        return;
      }
      turnStartedPushed = true;
      queue.push(
        createCanonicalEvent({
          type: 'turn_started',
          ...eventBase(),
          adapterId: 'claude-code',
          ...(resumeId !== undefined ? { nativeSessionId: resumeId } : {}),
        }),
      );
    };

    let handleRef: ManagedProcessHandle | null = null;
    let abortRequested = false;
    let turnFinished = false;
    let stdinClosedForResult = false;
    let pendingSteerCount = 0;
    let inflightSteerWrites = 0;
    let succeededSteerCount = 0;
    let receivedResults = 0;
    let turnResultCommitted = false;
    let lastConsumedSteerResult: ClaudeResultFrame | null = null;
    let activeSignalTurnDone: ((kind: 'result' | 'exited') => void) | null = null;
    let abortPromise: Promise<void> | null = null;
    let registeredMcp = false;
    let removeSignalListener: (() => void) | null = null;
    // Latch for the spawn window. An abort that lands BEFORE `spawnManaged` resolves cannot stop a
    // handle that does not exist yet; it waits here and is then RE-APPLIED to the handle the run
    // path publishes. `abort()` / an external `AbortSignal` / `disposeSession()` all funnel through
    // `doAbort`, so none of them may resolve into a cached "no handle" no-op (that used to leave
    // `result` unresolved forever and leak the child until `shutdownAll()`).
    let resolveSpawnOutcome!: (handle: ManagedProcessHandle | null) => void;
    const spawnOutcome = new Promise<ManagedProcessHandle | null>((resolve) => {
      resolveSpawnOutcome = resolve;
    });
    let spawnPublished = false;
    const publishSpawnOutcome = (handle: ManagedProcessHandle | null): void => {
      if (spawnPublished) {
        return;
      }
      spawnPublished = true;
      resolveSpawnOutcome(handle);
    };

    /**
     * Graceful CLI interrupt. Resolves as soon as the interrupt frame has been handed to the pipe
     * (or immediately when stdin is already closed) — it never waits for a backpressured drain,
     * because `stop()` below is authoritative and must not be blocked by a child that stops reading.
     */
    const interruptCli = (handle: ManagedProcessHandle): Promise<void> => {
      const requestId = `req_${crypto.randomUUID()}`;
      const frame = `${JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } })}\n`;
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 150);
        void handle.writeStdin(frame).then(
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
    };

    const doAbort = (): Promise<void> => {
      abortRequested = true;
      if (abortPromise !== null) {
        return abortPromise;
      }
      abortPromise = (async () => {
        this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
        const live = handleRef;
        if (live !== null) {
          await interruptCli(live);
          await live.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
          return;
        }
        // No handle YET: wait for the spawn window to close instead of returning a resolved no-op.
        // The run path settles the latch on every exit (spawn failed / aborted before spawn /
        // spawned), so this await is always bounded.
        const spawned = await spawnOutcome;
        if (spawned === null) {
          // Nothing was spawned (or the run path already finalized the abort): nothing to stop.
          return;
        }
        await interruptCli(spawned);
        await spawned.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
      })();
      return abortPromise;
    };

    // Exactly ONE terminal event and ONE `result` resolution, whatever the abort/spawn interleaving.
    let settled = false;
    const finish = (result: DriverTurnResult, terminal: CanonicalAgentEvent | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      turnFinished = true;
      // Preserve the [turn_started, terminal] event shape on paths that finalize before the
      // post-spawn push (pre-abort, baseline capture failure, spawn failure).
      pushTurnStartedOnce();
      if (terminal !== null) {
        // Terminal event is pushed BEFORE `result` resolves.
        queue.push(terminal);
      }
      this.inFlight.delete(runId);
      removeSignalListener?.();
      removeSignalListener = null;
      resolveResult(result);
      queue.complete();
    };

    const failWithError = (err: unknown, exitCode: number | null, status: DriverTurnTerminalStatus = 'failed'): void => {
      const message = err instanceof Error ? err.message : String(err);
      const nativeSessionId = parser.nativeSessionId();
      const text = parser.snapshot().text;
      finish(
        {
          runId,
          sessionId,
          adapterId: 'claude-code',
          status,
          nativeSessionId,
          // No handle ⇒ no process was ever spawned (e.g. ENOENT): never fabricate a process id.
          processRunId: handleRef?.runId ?? null,
          logPath: handleRef?.logPath ?? null,
          stderrPath: handleRef?.stderrPath ?? null,
          text,
          durationMs: Date.now() - startedAtMs,
          exitCode,
          failureReason: 'error',
          errorMessage: message,
        },
        createCanonicalEvent({
          type: 'turn_failed',
          ...eventBase(),
          ...(nativeSessionId !== null ? { nativeSessionId } : {}),
          reason: 'error',
          message: message.length > 0 ? message : 'Claude Code turn failed.',
          exitCode,
        }),
      );
    };

    const abortResult = (): DriverTurnResult => ({
      runId,
      sessionId,
      adapterId: 'claude-code',
      status: 'aborted',
      nativeSessionId: resumeId ?? null,
      processRunId: null,
      logPath: null,
      stderrPath: null,
      text: '',
      durationMs: Date.now() - startedAtMs,
      exitCode: null,
      failureReason: 'aborted',
      errorMessage: ABORT_MESSAGE,
    });

    const abortTerminal = (): CanonicalAgentEvent =>
      createCanonicalEvent({
        type: 'turn_failed',
        ...eventBase(),
        ...(resumeId !== undefined ? { nativeSessionId: resumeId } : {}),
        reason: 'aborted',
        message: ABORT_MESSAGE,
      });

    const run = async (): Promise<void> => {
      let baseline: WorkspaceBaseline | null = null;
      let turnTimedOut = false;
      let turnTimer: ReturnType<typeof setTimeout> | null = null;
      const clearTurnTimer = (): void => {
        if (turnTimer !== null) {
          clearTimeout(turnTimer);
          turnTimer = null;
        }
      };

      // Strictly-knowable pre-abort: an ALREADY-aborted signal (or an abort requested during the
      // synchronous section above) is knowable before ANY pre-spawn work — settle `aborted` with
      // zero spawns and zero side-effecting setup, even when no mounter provides a pre-spawn await.
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }

      try {
        if (this.mounter !== undefined && req.workspaceBound !== false) {
          baseline = await this.mounter.captureWorkspaceBaseline(plan.cwd, {
            requireGitRepo: false,
            ...(req.skipNestedGitScan !== undefined
              ? { skipNestedGitScan: req.skipNestedGitScan }
              : {}),
          });
        }
      } catch (err) {
        publishSpawnOutcome(null);
        failWithError(err, null);
        return;
      }

      // An abort may have landed while the baseline capture was in flight: never register an MCP
      // session (or spawn) for a turn that is already cancelled.
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        this.finalizeMcp(runId, sessionId, registeredMcp);
        finish(abortResult(), abortTerminal());
        return;
      }

      const registerMcpIfEnabled = (processRunIdForMcp: string): boolean => {
        if (!plan.mcpEnabled || this.mcpServer === undefined || req.sessionMcpToken === undefined) {
          return true;
        }
        try {
          const mcpSessionRole =
            req.mcpSessionRole ?? this.mcpServer.getSession(sessionId)?.mcpSessionRole ?? 'executor';
          this.mcpServer.registerSession({
            sessionId,
            runId,
            adapterId: 'claude-code',
            token: req.sessionMcpToken,
            processRunId: processRunIdForMcp,
            workspaceId: req.workspaceId ?? null,
            channelId: req.channelId ?? null,
            subtaskId: req.subtaskId ?? null,
            agentId: req.agentId ?? null,
            mcpSessionRole,
            trustContext: this.trustContextFor(req, plan.cwd),
            onEvent: (ev) => {
              queue.push(createCanonicalEvent(ev));
            },
          });
          registeredMcp = true;
          this.registeredMcpSessions.add(sessionId);
          return true;
        } catch (err) {
          publishSpawnOutcome(null);
          failWithError(err, null);
          return false;
        }
      };

      // Persistent session process pool path (ADR 0003)
      if (this.persistentSessionPool && req.persistentSession !== false) {
        const fingerprint = computeSessionProcessFingerprint({
          parts: {
            binary: plan.binary,
            cwd: plan.cwd,
            model: req.model ?? null,
            reasoningEffort: req.reasoningEffort ?? null,
            systemPrompt: req.systemPrompt ?? null,
            mcpConfigPath: req.mcpConfigPath ?? null,
            mcpEnabled: plan.mcpEnabled,
            mcpServerName: plan.mcpServerName,
            policyMode: plan.policyMode,
            trustMode: req.trustMode,
            readOnly: req.readOnly === true,
            disableAllTools: req.disableAllTools === true,
            workspaceBound: req.workspaceBound !== false,
            allowedMcpTools: req.allowedMcpTools ?? [],
            fakeScenario: env['FAKE_CLI_SCENARIO'] ?? null,
            claudeConfigDir: env['CLAUDE_CONFIG_DIR'] ?? null,
            forkSession: req.forkSession === true,
          },
          configFilePaths: [req.mcpConfigPath],
        });

        let proc = req.forkSession === true
          ? null
          : await this.pool.acquire(
              sessionId,
              fingerprint,
              (entry) => resumeId === undefined || entry.nativeSessionId === resumeId,
            );
        const reused = proc !== null;

        if (abortRequested || req.signal?.aborted) {
          abortRequested = true;
          if (proc !== null) {
            await this.pool.release(sessionId, proc, true);
          }
          publishSpawnOutcome(null);
          this.finalizeMcp(runId, sessionId, registeredMcp);
          finish(abortResult(), abortTerminal());
          return;
        }

        if (!registerMcpIfEnabled(proc?.processRunId ?? runId)) {
          if (proc !== null) {
            await this.pool.release(sessionId, proc, true);
          }
          return;
        }

        if (abortRequested || req.signal?.aborted) {
          abortRequested = true;
          if (proc !== null) {
            await this.pool.release(sessionId, proc, true);
          }
          publishSpawnOutcome(null);
          this.finalizeMcp(runId, sessionId, registeredMcp);
          finish(abortResult(), abortTerminal());
          return;
        }

        if (proc === null) {
          let createdProc: ClaudePersistentProcess | null = null;
          const earlyLines: StdoutLineFrame[] = [];
          const earlyStderr: Buffer[] = [];
          let spawned: ManagedProcessHandle;
          try {
            spawned = await this.supervisor.spawnManaged({
              runId,
              command: plan.binary,
              args: plan.args,
              cwd: plan.cwd,
              env,
              graceMs: DEFAULT_CLAUDE_GRACE_MS,
              onStdoutLine: (frame: StdoutLineFrame) => {
                if (createdProc !== null) {
                  createdProc.dispatchStdoutLine(frame);
                } else if (earlyLines.length < 256) {
                  earlyLines.push(frame);
                }
              },
              onOversizedStdoutLine: (info: OversizedLineInfo) => {
                createdProc?.dispatchOversizedLine(info);
              },
              onStderrChunk: (chunk: Buffer) => {
                if (createdProc !== null) {
                  createdProc.dispatchStderrChunk(chunk);
                } else if (earlyStderr.length < 64) {
                  earlyStderr.push(chunk);
                }
              },
            });
          } catch (err) {
            publishSpawnOutcome(null);
            this.finalizeMcp(runId, sessionId, registeredMcp);
            failWithError(err, null);
            return;
          }
          createdProc = new ClaudePersistentProcess(fingerprint, spawned, resumeId ?? null);
          for (const chunk of earlyStderr) {
            createdProc.dispatchStderrChunk(chunk);
          }
          for (const frame of earlyLines) {
            createdProc.dispatchStdoutLine(frame);
          }
          proc = createdProc;
          await this.pool.register(sessionId, proc);
        } else {
          proc.rotateLogs(runId);
          parser.seedInitialSessionId(proc.nativeSessionId);
          try {
            this.onProcessSpawned?.({
              processRunId: proc.processRunId,
              driverRunId: runId,
              logPath: proc.logPath,
              stderrPath: proc.stderrPath,
            });
          } catch {
            // Observer failures are isolated.
          }
        }

        handleRef = proc.handle;
        publishSpawnOutcome(proc.handle);
        pushTurnStartedOnce();

        if (abortRequested || req.signal?.aborted) {
          abortRequested = true;
          handleRef = null;
          await this.pool.release(sessionId, proc, false);
          this.finalizeMcp(runId, sessionId, registeredMcp);
          finish(abortResult(), abortTerminal());
          return;
        }

        let resolveTurnDone!: (kind: 'result' | 'exited') => void;
        const turnDonePromise = new Promise<'result' | 'exited'>((resolve) => {
          resolveTurnDone = resolve;
        });
        let turnDoneSettled = false;
        const signalTurnDone = (kind: 'result' | 'exited'): void => {
          if (!turnDoneSettled) {
            turnDoneSettled = true;
            turnResultCommitted = true;
            resolveTurnDone(kind);
          }
        };
        activeSignalTurnDone = signalTurnDone;

        proc.attachSink({
          onStdoutLine: (frame: StdoutLineFrame) => {
            for (const ev of parser.ingest(frame, { runId, sessionId, timestamp: this.now() })) {
              queue.push(createCanonicalEvent(ev));
            }
            if (parser.snapshot().result !== null) {
              receivedResults += 1;
              if (pendingSteerCount > 0) {
                pendingSteerCount -= 1;
                lastConsumedSteerResult = parser.consumeSteerResult();
                return;
              }
              lastConsumedSteerResult = null;
              signalTurnDone('result');
            }
          },
          onOversizedLine: (_info: OversizedLineInfo) => {
            parser.noteOversizedLine();
          },
          onStderrChunk: (chunk: Buffer) => {
            stderrTail.append(chunk);
          },
          onProcessExit: () => {
            signalTurnDone('exited');
          },
        });

        if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
          turnTimer = setTimeout(() => {
            turnTimedOut = true;
            void doAbort();
          }, req.timeoutMs);
          turnTimer.unref?.();
        }

        try {
          await proc.handle.writeStdin(buildClaudeUserMessageLine(req.prompt, req.images));
        } catch {
          // Process may have died; turnDonePromise settles via onProcessExit.
          if (proc.exited) {
            signalTurnDone('exited');
          }
        }

        try {
          const doneKind = proc.exited ? 'exited' : await turnDonePromise;
          clearTurnTimer();
          activeSignalTurnDone = null;
          turnFinished = true;
          proc.detachSink();
          handleRef = null;
          this.finalizeMcp(runId, sessionId, registeredMcp);

          const snap = parser.snapshot();
          const detectedSessionId = parser.nativeSessionId();
          const canKeepWarm =
            doneKind === 'result' &&
            !abortRequested &&
            !turnTimedOut &&
            !proc.exited &&
            snap.result !== null &&
            !snap.result.isError &&
            detectedSessionId !== null;

          if (canKeepWarm) {
            proc.nativeSessionId = detectedSessionId;
            const liveExit: Pick<ManagedExitResult, 'exitCode' | 'signal' | 'timedOut' | 'stopRequested'> = {
              exitCode: 0,
              signal: null,
              timedOut: false,
              stopRequested: false,
            };
            const outcome = await this.resolveOutcome(
              req,
              sessionId,
              plan,
              parser,
              queue,
              liveExit,
              proc.logPath,
              proc.stderrPath,
              startedAtMs,
              stderrTail.value,
              baseline,
              abortRequested,
              proc.processRunId,
            );
            const keepAfterVerify = outcome.result.status === 'completed';
            await this.pool.release(sessionId, proc, keepAfterVerify);
            finish(outcome.result, outcome.terminal);
            return;
          }

          await this.pool.release(sessionId, proc, false);
          const realExit: Pick<ManagedExitResult, 'exitCode' | 'signal' | 'timedOut' | 'stopRequested'> =
            proc.exitResult ?? {
              exitCode: null,
              signal: null,
              timedOut: turnTimedOut,
              stopRequested: abortRequested,
            };
          const normalizedExit = turnTimedOut
            ? { ...realExit, timedOut: true }
            : realExit;
          const outcome = await this.resolveOutcome(
            req,
            sessionId,
            plan,
            parser,
            queue,
            normalizedExit,
            proc.logPath,
            proc.stderrPath,
            startedAtMs,
            stderrTail.value,
            baseline,
            abortRequested && !turnTimedOut,
            proc.processRunId,
          );
          if (reused && outcome.result.status === 'failed' && !turnTimedOut) {
            // Ensure stale reused handle is already evicted (done by release(false) above).
          }
          finish(outcome.result, outcome.terminal);
        } catch (err) {
          clearTurnTimer();
          activeSignalTurnDone = null;
          proc.detachSink();
          handleRef = null;
          await this.pool.release(sessionId, proc, false);
          this.finalizeMcp(runId, sessionId, registeredMcp);
          failWithError(err, null);
        }
        return;
      }

      // Single-turn non-pooled path (default for isolated unit tests)
      if (!registerMcpIfEnabled(runId)) {
        return;
      }

      // Late abort while we were awaiting the baseline / registration.
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        this.finalizeMcp(runId, sessionId, registeredMcp);
        finish(abortResult(), abortTerminal());
        return;
      }

      let spawned: ManagedProcessHandle;
      try {
        spawned = await this.supervisor.spawnManaged({
          runId,
          command: plan.binary,
          args: plan.args,
          cwd: plan.cwd,
          env,
          graceMs: DEFAULT_CLAUDE_GRACE_MS,
          ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
          onStdoutLine: (frame: StdoutLineFrame) => {
            for (const ev of parser.ingest(frame, { runId, sessionId, timestamp: this.now() })) {
              queue.push(createCanonicalEvent(ev));
            }
            if (parser.snapshot().result !== null) {
              receivedResults += 1;
              if (pendingSteerCount > 0) {
                pendingSteerCount -= 1;
                lastConsumedSteerResult = parser.consumeSteerResult();
                return;
              }
              lastConsumedSteerResult = null;
              turnResultCommitted = true;
              if (!abortRequested && !stdinClosedForResult) {
                stdinClosedForResult = true;
                void spawned.closeStdin().catch(() => {});
              }
            }
          },
          onOversizedStdoutLine: (_info: OversizedLineInfo) => {
            parser.noteOversizedLine();
          },
          onStderrChunk: (chunk: Buffer) => {
            stderrTail.append(chunk);
          },
        });
      } catch (err) {
        publishSpawnOutcome(null);
        this.finalizeMcp(runId, sessionId, registeredMcp);
        failWithError(err, null);
        return;
      }
      handleRef = spawned;
      // The handle now exists: release any abort that arrived during the spawn window BEFORE the
      // prompt is delivered, so `abort()` / `disposeSession()` / an external signal act on it.
      publishSpawnOutcome(spawned);
      // The CLI process exists (the supervisor row already carries pid + log paths and the
      // spawn observer has fired): NOW the turn is observably started.
      pushTurnStartedOnce();

      // Abort racing the spawn: the process is already running but nothing was delivered to it.
      // Stop it through the normal grace path and finalize `aborted` — never leave it running.
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        handleRef = null;
        await spawned.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
        await spawned.wait().catch(() => null);
        this.finalizeMcp(runId, sessionId, registeredMcp);
        finish(abortResult(), abortTerminal());
        return;
      }

      // Deliver the prompt as a single stream-json user message; keep stdin open until the
      // terminal `result` frame arrives (or abort fires) so mid-turn control_request interrupts work.
      try {
        await spawned.writeStdin(buildClaudeUserMessageLine(req.prompt, req.images));
      } catch {
        // The process may have exited already; `wait()` below surfaces the real exit status.
      }

      try {
        const exit = await spawned.wait();
        turnFinished = true;
        const logPath = exit.logPath;
        const stderrPath = exit.stderrPath;
        handleRef = null;
        this.finalizeMcp(runId, sessionId, registeredMcp);
        const outcome = await this.resolveOutcome(
          req,
          sessionId,
          plan,
          parser,
          queue,
          exit,
          logPath,
          stderrPath,
          startedAtMs,
          stderrTail.value,
          baseline,
          abortRequested,
          runId,
        );
        finish(outcome.result, outcome.terminal);
      } catch (err) {
        handleRef = null;
        this.finalizeMcp(runId, sessionId, registeredMcp);
        failWithError(err, null);
      }
    };

    if (req.signal !== undefined) {
      const signal = req.signal;
      const onAbort = (): void => {
        void doAbort();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      removeSignalListener = () => signal.removeEventListener('abort', onAbort);
    }

    const doSteer = async (prompt: string): Promise<void> => {
      if (typeof prompt !== 'string' || prompt.trim().length === 0) {
        throw new Error('Steer prompt must be a non-empty string.');
      }
      const live = handleRef;
      if (
        settled ||
        turnFinished ||
        abortRequested ||
        stdinClosedForResult ||
        turnResultCommitted ||
        parser.snapshot().result !== null ||
        live === null
      ) {
        throw new SteerFallbackError('Claude Code turn is no longer active for mid-flight steer.');
      }
      pendingSteerCount += 1;
      inflightSteerWrites += 1;
      try {
        await live.writeStdin(
          `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`,
        );
        inflightSteerWrites -= 1;
        succeededSteerCount += 1;
      } catch (err) {
        inflightSteerWrites -= 1;
        pendingSteerCount = Math.max(0, pendingSteerCount - 1);
        if (
          pendingSteerCount === 0 &&
          inflightSteerWrites === 0 &&
          lastConsumedSteerResult !== null &&
          receivedResults >= 1 + succeededSteerCount
        ) {
          parser.restoreSteerResult(lastConsumedSteerResult);
          lastConsumedSteerResult = null;
          turnResultCommitted = true;
          if (activeSignalTurnDone !== null) {
            activeSignalTurnDone('result');
          } else if (!abortRequested && !stdinClosedForResult) {
            stdinClosedForResult = true;
            void live.closeStdin().catch(() => {});
          }
        }
        throw new SteerFallbackError(
          'Claude Code stdin closed before mid-flight steer could be delivered.',
          { cause: err },
        );
      }
    };

    const handle: DriverTurnHandle = {
      runId,
      sessionId,
      adapterId: 'claude-code',
      events: queue,
      result: resultPromise,
      abort: doAbort,
      steer: doSteer,
    };
    this.inFlight.set(runId, { sessionId, abort: doAbort });
    void run();
    return handle;
  }

  // ---------------------------------------------------------------------------------------
  // Terminal mapping (after `wait()`)
  // ---------------------------------------------------------------------------------------

  private async resolveOutcome(
    req: DriverTurnRequest,
    sessionId: string,
    plan: ClaudeTurnPlan,
    parser: ClaudeStreamParser,
    queue: AsyncEventQueue<CanonicalAgentEvent>,
    exit: Pick<ManagedExitResult, 'exitCode' | 'signal' | 'timedOut' | 'stopRequested'>,
    logPath: string,
    stderrPath: string,
    startedAtMs: number,
    stderrTail: string,
    baseline: WorkspaceBaseline | null,
    abortRequested: boolean,
    actualProcessRunId: string = req.runId,
  ): Promise<{ result: DriverTurnResult; terminal: CanonicalAgentEvent }> {
    const runId = req.runId;
    const snapshot = parser.snapshot();
    const nativeSessionId = parser.nativeSessionId();
    const resultFrame = snapshot.result;
    const durationMs = resultFrame?.durationMs ?? Date.now() - startedAtMs;
    const stopReason = resultFrame?.subtype || undefined;

    const failed = (
      status: DriverTurnTerminalStatus,
      reason: TurnFailureReason,
      message: string,
      outOfScopePaths?: readonly string[],
    ): { result: DriverTurnResult; terminal: CanonicalAgentEvent } => ({
      result: {
        runId,
        sessionId,
        adapterId: 'claude-code',
        status,
        nativeSessionId,
        processRunId: actualProcessRunId,
        logPath,
        stderrPath,
        text: snapshot.text,
        ...(stopReason !== undefined ? { stopReason } : {}),
        durationMs,
        exitCode: exit.exitCode,
        failureReason: reason,
        errorMessage: message,
        ...(outOfScopePaths !== undefined ? { outOfScopePaths } : {}),
      },
      terminal: createCanonicalEvent({
        type: 'turn_failed',
        runId,
        sessionId,
        timestamp: this.now(),
        ...(nativeSessionId !== null ? { nativeSessionId } : {}),
        reason,
        message,
        exitCode: exit.exitCode,
      }),
    });

    if (exit.timedOut) {
      return failed(
        'timed_out',
        'error',
        `Claude Code turn timed out after ${req.timeoutMs ?? '?'}ms (exit ${exit.exitCode ?? 'n/a'}).`,
      );
    }
    if (abortRequested || exit.stopRequested) {
      return failed('aborted', 'aborted', ABORT_MESSAGE);
    }
    // Authoritative stderr: the exit record's stderr log is synced by `wait()`; the streamed
    // tail is the fallback when the log cannot be read.
    const authoritativeStderr = readTailOfFile(stderrPath, stderrTail);
    if (resultFrame === null) {
      // Error fidelity: a genuine STARTUP failure — the process failed (non-zero exit / fatal
      // signal) AND never produced a session header (system/init or result), assistant output,
      // or the terminal result frame — must surface the REAL process outcome + stderr (e.g. a
      // systemd spawn refusal "Unit ... was already loaded or has a fragment file"), never a
      // protocol symptom. Mid-turn crashes WITH output keep the stderr-tail diagnostic below.
      const sawSessionHeader = snapshot.initSessionId !== null;
      const sawUsableOutput = snapshot.text.length > 0 || snapshot.startedToolCalls.size > 0;
      const genuineStartupFailure = !sawSessionHeader && !sawUsableOutput;
      if (isStartupFailure(exit) && genuineStartupFailure) {
        const message = describeStartupFailure('Claude Code', exit, authoritativeStderr);
        const reason = classifyTurnFailure({
          aborted: false,
          stopReason,
          message,
          stderr: authoritativeStderr,
          exitCode: exit.exitCode,
          signal: exit.signal,
        });
        return failed('failed', reason, message);
      }
      const tail = authoritativeStderr.trim();
      const message = tail.length > 0
        ? tail
        : exit.signal !== null
          ? `Claude Code terminated by ${exit.signal} without a result frame.`
          : `Claude Code exited with code ${exit.exitCode} without a result frame.`;
      return failed('failed', 'error', message);
    }
    if (resultFrame.isError) {
      // Structured CLI diagnostics (rate-limit, execution errors) always win over any
      // startup-failure wording: the result frame IS the process's own reported cause.
      const message = claudeFailureMessage(resultFrame, authoritativeStderr);
      const reason = classifyTurnFailure({
        aborted: false,
        stopReason: resultFrame.subtype,
        message,
        stderr: authoritativeStderr,
        exitCode: exit.exitCode,
        signal: exit.signal,
      });
      return failed('failed', reason, message);
    }

    // Success: emit usage, verify post-turn allowPaths, then complete.
    const usage: DriverTurnUsage = usageFromClaudeResult(resultFrame);
    const usageEvent: CanonicalAgentEvent = createCanonicalEvent({
      type: 'usage_updated',
      runId,
      sessionId,
      timestamp: this.now(),
      ...usage,
    });

    if (this.mounter !== undefined && baseline !== null && req.workspaceBound !== false) {
      let outOfScope: readonly string[] = [];
      let verifyError: unknown = null;
      try {
        const verification = await this.mounter.verifyAllowPaths(plan.cwd, baseline, req.allowPaths ?? [], {
          readOnly: req.readOnly,
          allowWholeWorkspace:
            req.allowWholeWorkspace === true && req.readOnly !== true && req.disableAllTools !== true,
          ...(req.skipNestedGitScan !== undefined
            ? { skipNestedGitScan: req.skipNestedGitScan }
            : {}),
        });
        if (!verification.ok) {
          outOfScope = verification.outOfScopePaths;
        }
      } catch (err) {
        verifyError = err;
      }
      if (verifyError !== null) {
        const message = verifyError instanceof Error ? verifyError.message : String(verifyError);
        return failed('failed', 'error', `Post-turn workspace verification failed: ${message}`);
      }
      if (outOfScope.length > 0) {
        // Usage is still reported so cost accounting stays complete on failed turns.
        queue.push(usageEvent);
        return failed(
          'failed',
          'error',
          `Out-of-scope workspace edits detected: ${outOfScope.join(', ')}`,
          outOfScope,
        );
      }
    }

    if (nativeSessionId === null) {
      queue.push(usageEvent);
      return failed(
        'failed',
        'error',
        'Claude Code completed without reporting a valid session id.',
      );
    }

    queue.push(usageEvent);
    return {
      result: {
        runId,
        sessionId,
        adapterId: 'claude-code',
        status: 'completed',
        nativeSessionId,
        processRunId: actualProcessRunId,
        logPath,
        stderrPath,
        text: snapshot.text,
        ...(stopReason !== undefined ? { stopReason } : {}),
        durationMs,
        exitCode: exit.exitCode,
        usage,
      },
      terminal: createCanonicalEvent({
        type: 'turn_completed',
        runId,
        sessionId,
        timestamp: this.now(),
        nativeSessionId,
        ...(stopReason !== undefined ? { stopReason } : {}),
        durationMs,
      }),
    };
  }

  // ---------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------

  private trustContextFor(req: DriverTurnRequest, cwd: string): PermissionPolicyContext {
    return {
      cwd,
      trustMode: req.trustMode,
      readOnly: req.readOnly,
      workspaceBound: req.workspaceBound,
      disableAllTools: req.disableAllTools,
      interactiveApproval: true,
      allowPaths: req.allowPaths,
      ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
    };
  }

  /**
   * After turn end: expire pending broker requests for the run, then revoke the MCP session
   * ONLY when this driver instance registered it (order per F20 contract).
   */
  private finalizeMcp(runId: string, sessionId: string, registeredMcp: boolean): void {
    this.broker.expirePendingForRun(runId, 'Turn finished before permission was resolved.');
    if (registeredMcp && this.mcpServer !== undefined && !this.keepMcpSessionAcrossTurns) {
      this.mcpServer.revokeSession(sessionId, 'Turn finished; session MCP token revoked.');
      this.registeredMcpSessions.delete(sessionId);
    }
  }

  // ---------------------------------------------------------------------------------------
  // AgentDriver: resolvePermission / disposeSession / disposeAll
  // ---------------------------------------------------------------------------------------

  async resolvePermission(requestId: string, decision: PermissionDecision, reason?: string): Promise<void> {
    const res = this.broker.resolve(requestId, decision, reason);
    if (res.status === 'not_found') {
      throw new Error(`Unknown permission request ${requestId}`);
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    const aborts: Array<() => Promise<void>> = [];
    for (const entry of this.inFlight.values()) {
      if (entry.sessionId === sessionId) {
        aborts.push(entry.abort);
      }
    }
    for (const abort of aborts) {
      await abort();
    }
    await this.pool.evict(sessionId);
    this.broker.disposeSession(sessionId, 'Session disposed.');
    if (this.mcpServer !== undefined && this.registeredMcpSessions.has(sessionId)) {
      this.mcpServer.revokeSession(sessionId, 'Session disposed.');
      this.registeredMcpSessions.delete(sessionId);
    }
  }

  async disposeAll(): Promise<void> {
    const aborts = [...this.inFlight.values()].map((e) => e.abort);
    for (const abort of aborts) {
      await abort();
    }
    await this.pool.disposeAll();
    for (const sid of [...this.registeredMcpSessions]) {
      this.broker.disposeSession(sid, 'Driver disposed.');
      this.mcpServer?.revokeSession(sid, 'Driver disposed.');
      this.registeredMcpSessions.delete(sid);
    }
  }
}
