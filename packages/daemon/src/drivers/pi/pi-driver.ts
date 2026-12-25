import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  ensurePrivateDirectory,
  PRIVATE_FILE_MODE,
  writePrivateFileAtomic,
} from '../../config/index.js';
import { DEFAULT_DAEMON_MCP_SERVER_NAME, resolveDaemonMcpTransport } from '../../overlay/mcp-bridge-paths.js';
import { buildPiMcpConfig } from '../../overlay/mcp-config.js';
import {
  type AdapterDoctorStatus,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  type DriverCapabilities,
  type PermissionDecision,
  type TurnFailureReason,
} from '@agent-delegate/contracts';
import type { SessionOverlay, WorkspaceBaseline } from '../../overlay/index.js';
import type { ManagedExitResult, ManagedProcessHandle, ProcessSupervisor } from '../../supervisor/index.js';
import { resolveSpawnTarget } from '../../supervisor/win32-spawn.js';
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
  classifyTurnFailure,
  computeSessionProcessFingerprint,
  createCanonicalEvent,
  getStartupToolPolicy,
  SessionProcessPool,
  type DriverProbeOptions,
  type DriverExecutionMode,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  type PermissionBroker,
  type PooledSessionProcess,
  resolveAdapterBinary,
} from '../core/index.js';
import {
  PI_MISSING_SESSION_ID_MESSAGE,
  PiStreamParser,
} from './pi-stream-parser.js';
import type { PiRpcCertification, PiRpcCertifier, PiRpcFlags } from './pi-rpc-capability-probe.js';
import {
  certifyPiRpc,
  LEGACY_WRITABLE_ENV,
  PiRpcCertificationCache,
  transportFromHandle,
} from './pi-rpc-capability-probe.js';
import { materializeVerifiedAsset, PI_APPROVAL_HOOK_SHA256 } from './pi-rpc-assets.js';
import { PiRpcProcess, type PiRpcRecordSink, type PiRpcResponse } from './pi-rpc-process.js';
import { canonicalPiSessionKey, classifyUiRequest } from './pi-rpc-protocol.js';
import {
  DEFAULT_PI_RPC_TIMEOUTS,
  PiRpcTurnRuntime,
  validatePiRpcStateData,
  type PiRpcState,
  type PiRpcTimeouts,
  type PiRpcTurnOutcome,
} from './pi-rpc-turn.js';
import { PiSessionLock } from './pi-session-lock.js';

export { PI_MISSING_SESSION_ID_MESSAGE, PiStreamParser } from './pi-stream-parser.js';
export { StderrTail } from '../_shared/driver-utils.js';

/** Minimal mounter surface the driver consumes: baseline capture + post-turn allowPaths verification. */
export type DriverMounter = Pick<SessionOverlay, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;

/** Minimal supervisor surface the driver consumes (structural; `ProcessSupervisor` satisfies it). */
export type DriverSupervisor = Pick<ProcessSupervisor, 'spawnManaged'>;

export interface PiDriverOptions {
  readonly supervisor: DriverSupervisor;
  /** Post-turn allowPaths verification seam (SessionOverlay satisfies it; tests use structural stubs). */
  readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  /**
   * Live process identity observer: fired the moment the turn's managed process spawn resolves
   * (process_runs row already carries pid + log paths), so orchestrators can report the live
   * `processRunId` while the turn is still active. Never fired on spawn failure.
   */
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  /** Directory for private, hash-verified copies of the approval hook (per spawn). */
  readonly assetDir?: string;
  /** Test seam: replaces the offline RPC self-test. */
  readonly rpcCertifier?: PiRpcCertifier;
  /** RPC handshake/command/abort timing (tests use small fixed values). */
  readonly rpcTimeouts?: Partial<PiRpcTimeouts>;
  /** Keep warm certified `pi --mode rpc` processes alive across consecutive turns of one session. */
  readonly persistentSessionPool?: boolean;
  /** Idle TTL (ms) before unused pooled Pi RPC processes are automatically reaped. */
  readonly persistentIdleTtlMs?: number;
}

export const PI_DRIVER_CAPABILITIES: Readonly<DriverCapabilities> = DEFAULT_DRIVER_CAPABILITIES.pi;

/** Environment variable Pi reads `models.json` / default session from. */
export const PI_CODING_AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';
export const PI_SESSION_FILE_NAME = 'session.jsonl';
export const PI_AGENT_DIR_NAME = 'pi-agent';
export const DEFAULT_PI_GRACE_MS = 3000;
/**
 * Pi's own session bookkeeping lives inside its agent dir (`session.jsonl`, models cache, …).
 * When the session file sits INSIDE the verified workspace (e.g. the F20 service falls back to
 * `cwd = sandboxDir`), that subtree is driver-managed state, not a user workspace edit, and is
 * excluded from post-turn allowPaths verification. Edits anywhere else stay fully verified.
 */
export const PI_SESSION_STATE_DIR_NAME = PI_AGENT_DIR_NAME;
const ABORT_MESSAGE = 'Turn aborted by user.';
const DEFAULT_LIST_MODELS_TIMEOUT_MS = 10_000;

export type PiSessionResolution =
  | { readonly ok: true; readonly sessionPath: string; readonly agentDir: string }
  | { readonly ok: false; readonly message: string };

/**
 * Pure resolution of the Pi session file:
 * 1. `req.sandboxDir` → `<sandboxDir>/pi-agent/session.jsonl`
 * 2. `req.env.PI_CODING_AGENT_DIR` → `<dir>/session.jsonl`
 * 3. otherwise → `ok: false` (the driver throws synchronously from `startTurn`).
 */
export function resolvePiSessionPath(req: DriverTurnRequest): PiSessionResolution {
  if (req.sandboxDir !== undefined && req.sandboxDir.trim().length > 0) {
    const agentDir = path.join(path.resolve(req.sandboxDir), PI_AGENT_DIR_NAME);
    return { ok: true, sessionPath: path.join(agentDir, PI_SESSION_FILE_NAME), agentDir };
  }
  const envDir = req.env?.[PI_CODING_AGENT_DIR_ENV];
  if (envDir !== undefined && envDir.trim().length > 0) {
    const agentDir = path.resolve(envDir);
    return { ok: true, sessionPath: path.join(agentDir, PI_SESSION_FILE_NAME), agentDir };
  }
  return {
    ok: false,
    message: `PiDriver requires req.sandboxDir or env.${PI_CODING_AGENT_DIR_ENV} to locate the Pi session file.`,
  };
}

export interface PiSupportedFlags {
  readonly noContextFiles: '--no-context-files' | '-nc' | null;
  readonly noExtensions: '--no-extensions' | '-ne' | null;
  readonly noMcp: boolean;
}

export const DEFAULT_PI_SUPPORTED_FLAGS: Readonly<PiSupportedFlags> = {
  noContextFiles: '-nc',
  noExtensions: '-ne',
  noMcp: true,
};

/**
 * Parses `pi --help` stdout/stderr to detect which isolation flags this Pi binary actually
 * supports (real `@mariozechner/pi-coding-agent` 0.x omits `--no-mcp` and `-nc` in some versions).
 */
export function parsePiHelpSupportedFlags(helpOutput: string): PiSupportedFlags {
  const hasShortNc = /(?:^|[\s,])(-nc)(?=[\s,]|$)/m.test(helpOutput);
  const hasLongNc = /(?:^|[\s,])(--no-context-files)(?=[\s,]|$)/m.test(helpOutput);
  const hasShortNe = /(?:^|[\s,])(-ne)(?=[\s,]|$)/m.test(helpOutput);
  const hasLongNe = /(?:^|[\s,])(--no-extensions)(?=[\s,]|$)/m.test(helpOutput);
  const hasNoMcp = /(?:^|[\s,])(--no-mcp)(?=[\s,]|$)/m.test(helpOutput);
  return {
    noContextFiles: hasShortNc ? '-nc' : hasLongNc ? '--no-context-files' : null,
    noExtensions: hasShortNe ? '-ne' : hasLongNe ? '--no-extensions' : null,
    noMcp: hasNoMcp,
  };
}

export interface PiTurnPlan {
  readonly binary: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionPath: string;
  readonly agentDir: string;
  readonly policyMode: 'none' | 'read_only' | 'writable';
}

/**
 * Builds the exact `pi` argv for one turn (pure; throws synchronously on unsafe input).
 *
 * ```
 * pi --mode json --session <path> [-nc|--no-context-files] [-ne|--no-extensions] [--no-mcp]
 *    [--model <m>] [--append-system-prompt <text>] <toolsFlag>
 * ```
 * with prompt delivered via `stdin` and `env.PI_CODING_AGENT_DIR = dirname(sessionPath)` forced.
 */
export function buildPiTurnPlan(
  req: DriverTurnRequest,
  deps: { readonly env: NodeJS.ProcessEnv; readonly supportedFlags?: PiSupportedFlags },
): PiTurnPlan {
  const session = resolvePiSessionPath(req);
  if (!session.ok) {
    throw new Error(session.message);
  }
  const resolved = resolveAdapterBinary('pi', { binaryPath: req.binaryPath, env: deps.env });
  const startupPolicy = getStartupToolPolicy({
    disableAllTools: req.disableAllTools,
    workspaceBound: req.workspaceBound,
    readOnly: req.readOnly,
    trustMode: req.trustMode,
    allowPaths: req.allowPaths,
    ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
  });

  const flags = deps.supportedFlags ?? DEFAULT_PI_SUPPORTED_FLAGS;
  const isolationArgs: string[] = [];
  if (flags.noContextFiles !== null) {
    isolationArgs.push(flags.noContextFiles);
  }
  if (flags.noExtensions !== null) {
    isolationArgs.push(flags.noExtensions);
  }
  if (flags.noMcp) {
    isolationArgs.push('--no-mcp');
  }

  const modelArgs = req.model !== undefined ? ['--model', assertSafeCliFlagValue(req.model, 'model')] : [];
  const clampedPiThinking =
    req.reasoningEffort === 'ultra' ? 'max' : req.reasoningEffort;
  const thinkingArgs = clampedPiThinking !== undefined
    ? ['--thinking', assertSafeCliFlagValue(clampedPiThinking, 'reasoningEffort')]
    : [];
  const systemPromptArgs = req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0
    ? ['--append-system-prompt', assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', { allowLeadingDash: true, allowMultiline: true })]
    : [];
  const toolsFlag = startupPolicy.piToolsFlag;

  const imageFileArgs =
    req.images !== undefined && req.images.length > 0
      ? ['--', ...req.images.map((img) => `@${img.filePath}`)]
      : [];

  const args = [
    '--mode',
    'json',
    '--session',
    session.sessionPath,
    ...isolationArgs,
    ...modelArgs,
    ...thinkingArgs,
    ...systemPromptArgs,
    ...toolsFlag,
    ...imageFileArgs,
  ];

  const env: NodeJS.ProcessEnv = { ...deps.env, [PI_CODING_AGENT_DIR_ENV]: session.agentDir };
  // The legacy-compat switch is a daemon-startup setting: it never reaches the child process.
  delete env[LEGACY_WRITABLE_ENV];

  return {
    binary: resolved.binary,
    args,
    cwd: req.cwd ?? req.sandboxDir ?? os.tmpdir(),
    env,
    sessionPath: session.sessionPath,
    agentDir: session.agentDir,
    policyMode: startupPolicy.mode,
  };
}

function normalizePiRpcSkillArgs(skillPaths: readonly string[] | undefined): string[] {
  return (skillPaths ?? []).flatMap((dir) => [
    '--skill',
    path.basename(dir) === 'SKILL.md' ? dir : path.join(dir, 'SKILL.md'),
  ]);
}

export function hasConfiguredPiMcpServers(agentDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(agentDir, 'mcp.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const servers = (parsed as Record<string, unknown>)['mcpServers'];
    if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
      return false;
    }
    for (const entry of Object.values(servers as Record<string, unknown>)) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        if ((entry as Record<string, unknown>)['enabled'] !== false) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function ensurePlannerPiMcpConfigIfMissing(req: DriverTurnRequest, plan: PiTurnPlan): void {
  if (
    req.disableAllTools === true ||
    req.mcpSessionRole !== 'planner' ||
    req.mcpEndpointUrl === undefined ||
    req.sessionMcpToken === undefined ||
    hasConfiguredPiMcpServers(plan.agentDir)
  ) {
    return;
  }
  const config = buildPiMcpConfig({
    mcpServerName: DEFAULT_DAEMON_MCP_SERVER_NAME,
    mcpUrl: req.mcpEndpointUrl,
    daemonMcpTransport: resolveDaemonMcpTransport(undefined, plan.env),
    sessionMcpToken: req.sessionMcpToken,
    mcpRefs: [],
    includeDaemonMcp: true,
  });
  writePrivateFileAtomic(
    path.join(plan.agentDir, 'mcp.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    { mode: PRIVATE_FILE_MODE },
  );
}

/**
 * Builds the exact `pi --mode rpc` argv for one turn. Isolation (`-ne`, the verified hook via `-e`,
 * `-ns`, `-np`) is unconditional; when `opts.enableMcp` is true, loads only `builtin:mcp` before the
 * approval hook (omitting `--no-mcp`) so `$PI_CODING_AGENT_DIR/mcp.json` connects under isolation.
 * With `-ns`, only service-validated skill directories are passed explicitly via `--skill`.
 */
export function buildPiRpcArgs(
  req: DriverTurnRequest,
  plan: PiTurnPlan,
  flags: PiRpcFlags,
  hookPath: string,
  opts?: { readonly enableMcp?: boolean },
): string[] {
  const startupPolicy = getStartupToolPolicy({
    disableAllTools: req.disableAllTools,
    workspaceBound: req.workspaceBound,
    readOnly: req.readOnly,
    trustMode: req.trustMode,
    allowPaths: req.allowPaths,
    ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
  });
  const skillArgs = normalizePiRpcSkillArgs(req.skillPaths);
  const mcpArgs = opts?.enableMcp === true ? ['-e', 'builtin:mcp'] : ['--no-mcp'];
  return [
    '--mode',
    'rpc',
    '--session',
    plan.sessionPath,
    '-ne',
    ...mcpArgs,
    '-e',
    hookPath,
    ...(flags.noContextFiles ? ['-nc'] : []),
    '-ns',
    '-np',
    ...skillArgs,
    ...(flags.noApprove ? ['-na'] : []),
    ...(req.model !== undefined ? ['--model', assertSafeCliFlagValue(req.model, 'model')] : []),
    ...(req.reasoningEffort !== undefined
      ? [
          '--thinking',
          assertSafeCliFlagValue(
            req.reasoningEffort === 'ultra'
              ? 'max'
              : req.reasoningEffort,
            'reasoningEffort',
          ),
        ]
      : []),
    ...(req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0
      ? [
          '--append-system-prompt',
          assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', { allowLeadingDash: true, allowMultiline: true }),
        ]
      : []),
    ...startupPolicy.piToolsFlag,
  ];
}

const RELEVANT_PI_ENV_EXACT = new Set([
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'PATH',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NODE_USE_ENV_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

function canonicalPathForFingerprint(p: string): string {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Keep resolved path when target does not exist yet.
  }
  return process.platform === 'win32' ? resolved.replace(/\//g, '\\').toLowerCase() : resolved;
}

function pickRelevantPiPoolEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of Object.keys(env).sort()) {
    const val = env[key];
    if (typeof val !== 'string') {
      continue;
    }
    if (
      RELEVANT_PI_ENV_EXACT.has(key) ||
      /^(?:PI|FAKE|OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|OPENROUTER|DEEPSEEK|GROQ|MISTRAL|XAI|AWS|VERTEX)_/.test(key) ||
      /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BASE_URL|ENDPOINT|SECRET)$/i.test(key)
    ) {
      picked[key] = val;
    }
  }
  return picked;
}

function computePiPoolFingerprint(opts: {
  readonly certKey: string | null;
  readonly binary: string;
  readonly plan: PiTurnPlan;
  readonly slotKey: string;
  readonly sessionId: string;
  readonly req: DriverTurnRequest;
  readonly env: NodeJS.ProcessEnv;
  readonly flags: PiRpcFlags;
  readonly enableMcp: boolean;
}): string {
  const startupPolicy = getStartupToolPolicy({
    disableAllTools: opts.req.disableAllTools,
    workspaceBound: opts.req.workspaceBound,
    readOnly: opts.req.readOnly,
    trustMode: opts.req.trustMode,
    allowPaths: opts.req.allowPaths,
    ...(opts.req.allowedMcpTools !== undefined ? { allowedMcpTools: opts.req.allowedMcpTools } : {}),
  });
  return computeSessionProcessFingerprint({
    parts: {
      certKey: opts.certKey,
      binary: opts.binary,
      hookSha256: PI_APPROVAL_HOOK_SHA256,
      cwd: canonicalPathForFingerprint(opts.plan.cwd),
      sessionPath: opts.slotKey,
      agentDir: canonicalPathForFingerprint(opts.plan.agentDir),
      sessionId: opts.sessionId,
      env: pickRelevantPiPoolEnv(opts.env),
      model: opts.req.model ?? null,
      reasoningEffort: opts.req.reasoningEffort ?? null,
      systemPrompt:
        opts.req.systemPrompt !== undefined && opts.req.systemPrompt.trim().length > 0
          ? opts.req.systemPrompt
          : null,
      policyMode: opts.plan.policyMode,
      startupTools: startupPolicy.piToolsFlag,
      readOnly: opts.req.readOnly === true,
      disableAllTools: opts.req.disableAllTools === true,
      workspaceBound: opts.req.workspaceBound !== false,
      trustMode: opts.req.trustMode ?? 'sandbox_smart',
      enableMcp: opts.enableMcp,
      mcpSessionRole: opts.req.mcpSessionRole ?? 'executor',
      allowedMcpTools: [...(opts.req.allowedMcpTools ?? [])].sort(),
      noContextFiles: opts.flags.noContextFiles,
      noApprove: opts.flags.noApprove,
      skills: normalizePiRpcSkillArgs(opts.req.skillPaths),
    },
    configFilePaths: [
      path.join(opts.plan.agentDir, 'models.json'),
      path.join(opts.plan.agentDir, 'auth.json'),
      path.join(opts.plan.agentDir, 'settings.json'),
      path.join(opts.plan.agentDir, 'mcp.json'),
      opts.env['FAKE_PI_RPC_SCRIPT'],
    ],
  });
}

function raceBounded(p: Promise<unknown>, ms: number): Promise<'done' | 'timeout'> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), Math.max(0, ms));
    t.unref?.();
    p.then(
      () => {
        clearTimeout(t);
        resolve('done');
      },
      () => {
        clearTimeout(t);
        resolve('done');
      },
    );
  });
}

function removeDirBestEffort(dirPath: string | null): void {
  if (dirPath === null) {
    return;
  }
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best effort temp directory cleanup.
  }
}

class PiPooledProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly slotKey: string;
  readonly sessionId: string;
  readonly handle: ManagedProcessHandle;
  readonly proc: PiRpcProcess;
  readonly processRunId: string;
  readonly pid: number | null;

  nativeSessionId: string | null = null;
  corrupted = false;

  private activeLogPath: string | null = null;
  private activeStderrPath: string | null = null;
  private stderrSink: ((chunk: Buffer) => void) | null = null;
  private readonly earlyStderr: Buffer[] = [];
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private readonly exitWaitMs: number;
  private readonly graceMs: number;
  private readonly cleanupAssets: () => void;
  private readonly onClosingStart: (slotKey: string, promise: Promise<void>) => void;

  private readonly idleSink: PiRpcRecordSink = {
    onMalformed: () => {
      this.corrupted = true;
    },
    onParseError: () => {
      this.corrupted = true;
    },
    onClosed: () => {},
    onRecord: (record) => {
      const type = record['type'];
      if (type === 'extension_ui_request') {
        const cls = classifyUiRequest(record);
        if (cls.kind !== 'notify') {
          if (cls.uiId !== null) {
            void this.proc.respondUi(cls.uiId, { cancelled: true });
          }
          this.corrupted = true;
        }
        return;
      }
      if (type === 'tool_execution_start' || type === 'tool_execution_end') {
        this.corrupted = true;
      }
    },
  };

  constructor(opts: {
    readonly fingerprint: string;
    readonly slotKey: string;
    readonly sessionId: string;
    readonly handle: ManagedProcessHandle;
    readonly proc: PiRpcProcess;
    readonly exitWaitMs: number;
    readonly graceMs: number;
    readonly cleanupAssets: () => void;
    readonly onClosingStart: (slotKey: string, promise: Promise<void>) => void;
  }) {
    this.fingerprint = opts.fingerprint;
    this.slotKey = opts.slotKey;
    this.sessionId = opts.sessionId;
    this.handle = opts.handle;
    this.proc = opts.proc;
    this.processRunId = opts.handle.runId;
    this.pid = opts.handle.pid;
    this.exitWaitMs = opts.exitWaitMs;
    this.graceMs = opts.graceMs;
    this.cleanupAssets = opts.cleanupAssets;
    this.onClosingStart = opts.onClosingStart;
  }

  get logPath(): string {
    return this.activeLogPath ?? this.handle.logPath;
  }

  get stderrPath(): string {
    return this.activeStderrPath ?? this.handle.stderrPath;
  }

  rotateLogs(nextRunId: string): { readonly logPath: string; readonly stderrPath: string } {
    const rotated = this.handle.rotateLogs?.(nextRunId);
    if (rotated !== undefined) {
      this.activeLogPath = rotated.logPath;
      this.activeStderrPath = rotated.stderrPath;
      return rotated;
    }
    return { logPath: this.logPath, stderrPath: this.stderrPath };
  }

  setStderrSink(sink: ((chunk: Buffer) => void) | null): void {
    this.stderrSink = sink;
    if (sink !== null && this.earlyStderr.length > 0) {
      while (this.earlyStderr.length > 0) {
        sink(this.earlyStderr.shift()!);
      }
    }
  }

  dispatchStderr(chunk: Buffer): void {
    if (this.stderrSink !== null) {
      this.stderrSink(chunk);
    } else if (this.earlyStderr.length < 64) {
      this.earlyStderr.push(chunk);
    }
  }

  parkIdle(): void {
    this.stderrSink = null;
    this.proc.setSink(this.idleSink);
  }

  isAlive(): boolean {
    return !this.closing && !this.corrupted && !this.proc.closed;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closing = true;
    this.stderrSink = null;
    if (this.proc.currentSink === this.idleSink) {
      this.proc.setSink(null);
    }
    const p = (async () => {
      try {
        if (!this.proc.closed) {
          await this.proc.closeStdin();
          await raceBounded(this.proc.waitForClose(), this.exitWaitMs);
          if (!this.proc.closed) {
            await this.handle.stop(this.graceMs).catch(() => {});
            await raceBounded(this.proc.waitForClose(), this.graceMs + 2_000);
          }
        }
        await this.handle.wait().catch(() => {});
      } finally {
        this.cleanupAssets();
      }
    })();
    this.closePromise = p;
    this.onClosingStart(this.slotKey, p);
    return p;
  }
}

const SLOT_GATE_CAP_MS = 10 * 60_000;

function raceWithCap(p: Promise<void>, capMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, capMs);
    t.unref?.();
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      () => {
        clearTimeout(t);
        resolve();
      },
    );
  });
}

/**
 * Parses `pi --list-models` stdout, handling both single-column `<provider>/<model>` lines and
 * multi-column tables (`provider  model  context  max-out  thinking  images`), while filtering
 * headers, dividers, and empty/login hints such as `"No models available..."`.
 */
export function parsePiListModelsOutput(stdout: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (/^[-─=]+(?:\s+[-─=]+)*$/.test(line)) {
      continue;
    }
    if (/^provider\s+model\b/i.test(line)) {
      continue;
    }
    if (
      /^no models available\b/i.test(line) ||
      /^set an api key\b/i.test(line) ||
      /^run \/login\b/i.test(line)
    ) {
      continue;
    }
    const cols = line.split(/\s+/);
    let modelId: string | null = null;
    if (cols.length === 1) {
      const single = cols[0]!;
      if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/.test(single)) {
        modelId = single;
      }
    } else if (cols.length >= 2) {
      const provider = cols[0]!;
      const model = cols[1]!;
      if (/^[A-Za-z0-9._-]+$/.test(provider) && /^[A-Za-z0-9._:/-]+$/.test(model)) {
        modelId = model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
      }
    }
    if (modelId !== null && !seen.has(modelId)) {
      seen.add(modelId);
      models.push(modelId);
    }
  }
  return models;
}

export class PiDriver {
  readonly adapterId = 'pi' as const;
  readonly capabilities: Readonly<DriverCapabilities> = PI_DRIVER_CAPABILITIES;
  readonly supportsSessionSlotAcquired = true;

  private readonly supervisor: DriverSupervisor;
  private readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string;
  private readonly now: () => string;

  private readonly inFlight = new Map<
    string,
    {
      readonly sessionId: string | undefined;
      readonly abort: () => Promise<void>;
      readonly done: Promise<void>;
      readonly isLive?: (requestId: string) => boolean;
    }
  >();
  private readonly flagCache = new Map<string, PiSupportedFlags>();
  private readonly sessionLock = new PiSessionLock();
  private readonly certCache: PiRpcCertificationCache;
  private readonly baseSupervisor: DriverSupervisor;
  private readonly onProcessSpawned?: DriverProcessSpawnListener;
  private readonly assetDir: string;
  private readonly rpcTimeouts: PiRpcTimeouts;
  private readonly persistentSessionPool: boolean;
  private readonly pool: SessionProcessPool<PiPooledProcess>;
  private readonly sessionSlotKeys = new Map<string, Set<string>>();
  private readonly closingBySlot = new Map<string, Promise<void>>();

  constructor(options: PiDriverOptions) {
    this.baseSupervisor = options.supervisor;
    this.certCache = new PiRpcCertificationCache(options.rpcCertifier ?? certifyPiRpc);
    this.assetDir =
      options.assetDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'agent-delegate-pi-assets-'));
    this.rpcTimeouts = { ...DEFAULT_PI_RPC_TIMEOUTS, ...(options.rpcTimeouts ?? {}) };
    this.persistentSessionPool = options.persistentSessionPool === true;
    this.pool = new SessionProcessPool<PiPooledProcess>(
      options.persistentIdleTtlMs !== undefined ? { idleTtlMs: options.persistentIdleTtlMs } : undefined,
    );
    this.onProcessSpawned = options.onProcessSpawned;
    // Observe the spawn seam (not the turn code): every managed process this driver spawns
    // reports its live identity through the same wrapper.
    this.supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    if (options.mounter !== undefined) {
      this.mounter = options.mounter;
    }
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir ?? os.homedir();
    this.now = options.now ?? (() => new Date().toISOString());
  }

  // ---------------------------------------------------------------------------------------
  // probe()
  // ---------------------------------------------------------------------------------------

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('pi', { binaryPath: opts.binaryPath, env });
    const probeCwd = opts.cwd ?? os.tmpdir();
    // Capabilities are per probe (per binary): never the shared mutable default object.
    let capabilities: Readonly<DriverCapabilities> = Object.freeze({ ...PI_DRIVER_CAPABILITIES });

    const probe = await probeCliVersion({ binary: resolved.binary, env, cwd: probeCwd, timeoutMs: opts.timeoutMs });
    if (!probe.ok || getAmbientProbeAbortSignal()?.aborted === true) {
      return {
        adapterId: 'pi',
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
    const piAgentDir = env[PI_CODING_AGENT_DIR_ENV] ?? path.join(home, '.pi', 'agent');
    const authStatus = looksLikeAuthFile(path.join(piAgentDir, 'auth.json'));

    const availableModels = await this.listModels(resolved.binary, env, probeCwd);

    // Interactive approval and built-in MCP are only reported when THIS binary passed the offline
    // RPC self-test (and advertised `builtin:mcp` support for MCP).
    // persistentProcess is gated by persistentSessionPool && cert.certified on THIS binary's frozen caps.
    let diagnostic: string | undefined;
    try {
      const cert = await this.certCache.get({
        supervisor: this.baseSupervisor,
        binary: resolved.binary,
        env,
        budgetMs: opts.timeoutMs ?? 15_000,
        ...(getAmbientProbeAbortSignal() !== undefined ? { signal: getAmbientProbeAbortSignal()! } : {}),
      });
      capabilities = Object.freeze({
        ...PI_DRIVER_CAPABILITIES,
        interactiveApproval: cert.certified,
        persistentProcess: this.persistentSessionPool && cert.certified,
        mcpStdio: cert.certified && cert.mcpSupported,
        mcpStreamableHttp: cert.certified && cert.mcpSupported,
      });
      if (!cert.certified) {
        diagnostic = `Pi RPC approval not certified: ${cert.reasons.join('; ')}`;
      }
    } catch (err) {
      diagnostic = `Pi RPC self-test error: ${err instanceof Error ? err.message : String(err)}`;
    }

    return {
      adapterId: 'pi',
      capabilities,
      installed: true,
      executablePath: resolved.binary,
      version: probe.version,
      authStatus,
      credentialSource: piAgentDir,
      availableModels,
    };
  }

  /** Present only while `requestId` is a live, answerable Pi RPC dialog. */
  isPermissionRequestLive(requestId: string): boolean {
    for (const entry of this.inFlight.values()) {
      if (entry.isLive?.(requestId) === true) {
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------------------------------
  // execution mode (RPC certification / degradation matrix)
  // ---------------------------------------------------------------------------------------

  private async resolveExecutionMode(
    req: DriverTurnRequest,
    plan: PiTurnPlan,
    usePool: boolean,
    enableMcp: boolean,
  ): Promise<
    | { readonly kind: 'json'; readonly diagnostic?: string }
    | { readonly kind: 'rpc'; readonly cert: PiRpcCertification }
    | { readonly kind: 'fail'; readonly message: string }
  > {
    // Non-pooled read-only / toolless / repo-less turns without MCP cannot write: JSON legacy is safe and needs no hook.
    if (plan.policyMode !== 'writable' && !usePool && !enableMcp) {
      return { kind: 'json' };
    }
    const cert = await this.certCache.get({
      supervisor: this.baseSupervisor,
      binary: plan.binary,
      env: plan.env,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
    return this.decideFromCert(req, plan, cert, enableMcp);
  }

  private decideFromCert(
    req: DriverTurnRequest,
    plan: PiTurnPlan,
    cert: PiRpcCertification,
    enableMcp: boolean,
  ):
    | { readonly kind: 'json'; readonly diagnostic?: string }
    | { readonly kind: 'rpc'; readonly cert: PiRpcCertification }
    | { readonly kind: 'fail'; readonly message: string } {
    if (cert.certified) {
      if (enableMcp && !cert.mcpSupported) {
        return {
          kind: 'fail',
          message:
            'Pi built-in MCP (builtin:mcp) is not certified for this binary. Upgrade Pi (reference: @earendil-works/pi-coding-agent 1.9.1+).',
        };
      }
      return { kind: 'rpc', cert };
    }
    if (enableMcp) {
      const reasons = cert.reasons.join('; ') || 'not certified';
      return {
        kind: 'fail',
        message:
          `Pi RPC approval is not certified for this binary: ${reasons}. ` +
          'Pi built-in MCP turns require certified RPC + builtin:mcp; upgrade Pi (reference: @earendil-works/pi-coding-agent 1.9.1+).',
      };
    }
    if (plan.policyMode !== 'writable') {
      return { kind: 'json' };
    }
    const reasons = cert.reasons.join('; ') || 'not certified';
    const strict = req.trustMode === 'strict';
    // The compat switch is read ONLY from the daemon's own startup env, never from req.env.
    const compat = this.env[LEGACY_WRITABLE_ENV] === '1';
    if (!strict && compat) {
      return {
        kind: 'json',
        diagnostic: `json-legacy: Pi RPC approval is not certified (${reasons}); running WITHOUT interactive approval because ${LEGACY_WRITABLE_ENV}=1 was set at daemon startup.`,
      };
    }
    return {
      kind: 'fail',
      message:
        `Pi RPC approval is not certified for this binary: ${reasons}. ` +
        `Writable Pi turns require native approval; upgrade Pi (reference: @earendil-works/pi-coding-agent 1.9.1)` +
        (strict ? '. Strict trust never falls back to an unapproved mode.' : `, or start the daemon with ${LEGACY_WRITABLE_ENV}=1 to accept json-legacy (no approvals).`),
    };
  }

  /** `pi --list-models` → one model id per line; any failure or abort degrades to `[]`. */
  private async listModels(binary: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string[]> {
    const res = await runProbeCommand({
      binary,
      args: ['--list-models'],
      env,
      cwd,
      timeoutMs: DEFAULT_LIST_MODELS_TIMEOUT_MS,
      maxBytes: 1024 * 1024,
    });
    if (!res.ok) {
      return [];
    }
    return parsePiListModelsOutput(res.stdout);
  }

  /**
   * Probes `pi --help` asynchronously on demand (only triggered when a Pi binary exits non-zero
   * rejecting an isolation flag like `--no-mcp` or `-nc`) and caches the detected flags per binary
   * path so subsequent turns never pay the probe cost or retry.
   */
  private probeSupportedFlags(
    binary: string,
    env: NodeJS.ProcessEnv,
    cwd: string,
    attempted: PiSupportedFlags,
  ): Promise<PiSupportedFlags> {
    const cached = this.flagCache.get(binary);
    if (cached !== undefined && !piFlagsEqual(cached, attempted)) {
      return Promise.resolve(cached);
    }
    return new Promise<PiSupportedFlags>((resolve) => {
      const target = resolveSpawnTarget(binary, ['--help'], env);
      execFile(
        target.command,
        [...target.args],
        {
          cwd,
          env,
          timeout: 2000,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 512 * 1024,
        },
        (_err, stdout, stderr) => {
          const combined = `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`;
          let next: PiSupportedFlags;
          if (/--mode\b|--session\b/.test(combined)) {
            next = parsePiHelpSupportedFlags(combined);
          } else {
            next = { noContextFiles: null, noExtensions: null, noMcp: false };
          }
          // If --help didn't narrow the flags we just failed with, fall back to minimal flags.
          if (piFlagsEqual(next, attempted)) {
            next = { noContextFiles: null, noExtensions: null, noMcp: false };
          }
          this.flagCache.set(binary, next);
          resolve(next);
        },
      ).stdin?.end();
    });
  }

  // ---------------------------------------------------------------------------------------
  // startTurn()
  // ---------------------------------------------------------------------------------------

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    // Synchronous guards: unsafe ids / flag values throw BEFORE anything is spawned.
    const sessionId = assertSafeSessionId(req.sessionId);
    // Pi resumes via the sandbox session FILE, never a raw remote id: validate only.
    if (req.resumeNativeSessionId !== undefined) {
      assertSafeNativeSessionId(req.resumeNativeSessionId);
    }
    const env = req.env ?? this.env;
    const plan = buildPiTurnPlan(req, { env });

    // An ALREADY-aborted signal is strictly knowable here: a cancelled turn performs NO
    // side-effecting setup (no session directory is created), and the run body settles
    // `aborted` with zero spawns.
    const preAborted = req.signal?.aborted === true;

    // 0700 private directory for the session file. `ensurePrivateDirectory` never creates
    // ancestors (and never changes ancestor permissions), so missing ancestors are created
    // first — the same two-step pattern `SessionOverlay` uses — then the agent dir is hardened.
    if (!preAborted) {
      try {
        fs.mkdirSync(path.dirname(plan.agentDir), { recursive: true });
        ensurePrivateDirectory(plan.agentDir);
        ensurePlannerPiMcpConfigIfMissing(req, plan);
      } catch (err) {
        throw new Error(
          `PiDriver could not prepare the session directory "${plan.agentDir}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const queue = new AsyncEventQueue<CanonicalAgentEvent>();
    const startedAtMs = Date.now();
    const stderrTail = new StderrTail();
    const parser = new PiStreamParser();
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
    // resolves (post-spawn) so a `running` run always has a live process identity — matching
    // codex/opencode, which emit it only after their transport is up. Pre-spawn terminal paths
    // (pre-abort / baseline failure) push it just before their terminal event via
    // `pushTurnStartedOnce`, preserving the [turn_started, turn_failed] shape with zero spawns.
    let turnStartedPushed = false;
    const pushTurnStartedOnce = (): void => {
      if (turnStartedPushed) {
        return;
      }
      turnStartedPushed = true;
      queue.push(createCanonicalEvent({ type: 'turn_started', ...eventBase(), adapterId: 'pi' }));
    };

    let handleRef: ManagedProcessHandle | null = null;
    let rpcRuntime: PiRpcTurnRuntime | null = null;
    let releaseSlot: (() => void) | null = null;
    const queueAbort = new AbortController();
    let execMode: DriverExecutionMode | undefined;
    let execDiag: string | undefined;
    let abortRequested = false;
    let abortPromise: Promise<void> | null = null;
    let removeSignalListener: (() => void) | null = null;
    // Latch for the spawn window: an abort requested BEFORE `spawnManaged` resolves has no handle
    // to stop. It waits here and is RE-APPLIED to the handle the run path publishes, instead of
    // caching a resolved no-op promise (which left `result` unresolved forever and leaked the child
    // until `shutdownAll()`; `disposeSession()` inherited the same trap).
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

    const doAbort = (): Promise<void> => {
      abortRequested = true;
      if (settled) {
        return Promise.resolve();
      }
      if (abortPromise !== null) {
        return abortPromise;
      }
      abortPromise = (async () => {
        queueAbort.abort();
        this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
        const rt = rpcRuntime;
        if (rt !== null) {
          // RPC: ordered, bounded abort (clear_queue → cancel dialogs → abort → EOF → stop).
          await rt.abort('user').catch(() => {});
          return;
        }
        const live = handleRef;
        if (live !== null) {
          await live.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
          return;
        }
        // No handle YET: wait for the spawn window to close (the run path settles the latch on
        // EVERY exit: pre-aborted, baseline failure, spawn failure, spawned) and stop what exists.
        const spawned = await spawnOutcome;
        if (spawned !== null) {
          await spawned.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
        }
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
      handleRef = null;
      rpcRuntime = null;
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
      resolveResult(
        execMode !== undefined
          ? {
              ...result,
              executionMode: execMode,
              ...(execDiag !== undefined ? { executionDiagnostic: execDiag } : {}),
            }
          : result,
      );
      // Hold the per-session slot until the orchestrator's post-turn audit is done (bounded cap).
      const rel = releaseSlot;
      releaseSlot = null;
      if (rel !== null) {
        void raceWithCap(req.sessionSlotReleaseGate ?? Promise.resolve(), SLOT_GATE_CAP_MS).then(rel);
      }
      queue.complete();
    };

    const failWithError = (err: unknown, exitCode: number | null): void => {
      const message = err instanceof Error ? err.message : String(err);
      const nativeSessionId = parser.nativeSessionId();
      finish(
        {
          runId,
          sessionId,
          adapterId: 'pi',
          status: 'failed',
          nativeSessionId,
          // No handle ⇒ no process was ever spawned (e.g. ENOENT): never fabricate a process id
          // (matches the abort path below, which already reports handleRef?.runId ?? null).
          processRunId: handleRef?.runId ?? null,
          logPath: handleRef?.logPath ?? null,
          stderrPath: handleRef?.stderrPath ?? null,
          text: parser.snapshot().text,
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
          message: message.length > 0 ? message : 'Pi turn failed.',
          exitCode,
        }),
      );
    };

    const abortResult = (): DriverTurnResult => ({
      runId,
      sessionId,
      adapterId: 'pi',
      status: 'aborted',
      nativeSessionId: parser.nativeSessionId(),
      processRunId: handleRef?.runId ?? null,
      logPath: handleRef?.logPath ?? null,
      stderrPath: handleRef?.stderrPath ?? null,
      text: parser.snapshot().text,
      durationMs: Date.now() - startedAtMs,
      exitCode: null,
      failureReason: 'aborted',
      errorMessage: ABORT_MESSAGE,
    });

    const abortTerminal = (): CanonicalAgentEvent => {
      const nativeSessionId = parser.nativeSessionId();
      return createCanonicalEvent({
        type: 'turn_failed',
        ...eventBase(),
        ...(nativeSessionId !== null ? { nativeSessionId } : {}),
        reason: 'aborted',
        message: ABORT_MESSAGE,
      });
    };

    const run = async (): Promise<void> => {
      let baseline: WorkspaceBaseline | null = null;

      // Strictly-knowable pre-abort: an ALREADY-aborted signal (or an abort requested during the
      // synchronous section above) is knowable before ANY pre-spawn work — settle `aborted` with
      // zero spawns and zero side-effecting setup, even when no mounter provides a pre-spawn await.
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }

      // R4: exclusive per-sessionPath slot BEFORE any baseline capture / spawn.
      const slotKey = canonicalPiSessionKey(plan.sessionPath);
      releaseSlot = this.sessionLock.tryAcquire(slotKey);
      if (releaseSlot === null) {
        try {
          releaseSlot = await this.sessionLock.acquire(slotKey, queueAbort.signal);
        } catch {
          abortRequested = true;
          publishSpawnOutcome(null);
          finish(abortResult(), abortTerminal());
          return;
        }
      }
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }
      if (req.onSessionSlotAcquired !== undefined) {
        try {
          await req.onSessionSlotAcquired();
        } catch (err) {
          publishSpawnOutcome(null);
          failWithError(err, null);
          return;
        }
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

      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }

      const enableMcp =
        req.disableAllTools !== true &&
        (req.mcpSessionRole === 'planner' || hasConfiguredPiMcpServers(plan.agentDir));
      const usePool = this.persistentSessionPool && req.persistentSession !== false;
      const needsRpcCheck = plan.policyMode === 'writable' || usePool || enableMcp;
      let flagsDecision: Awaited<ReturnType<PiDriver['resolveExecutionMode']>>;
      const cachedCert = needsRpcCheck ? this.certCache.peek({ binary: plan.binary, env: plan.env }) : null;
      if (!needsRpcCheck) {
        flagsDecision = { kind: 'json' };
      } else if (cachedCert !== null) {
        // Warm cache: stay synchronous so the spawn is issued in the same tick as before.
        flagsDecision = this.decideFromCert(req, plan, cachedCert, enableMcp);
      } else {
        try {
          flagsDecision = await this.resolveExecutionMode(req, plan, usePool, enableMcp);
        } catch (err) {
          flagsDecision = {
            kind: 'fail',
            message: `Pi RPC certification failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }
      if (flagsDecision.kind === 'fail') {
        publishSpawnOutcome(null);
        failWithError(new Error(flagsDecision.message), null);
        return;
      }
      if (flagsDecision.kind === 'rpc') {
        execMode = 'rpc-hook';
        await this.runRpcTurn({
          req,
          plan,
          sessionId,
          slotKey,
          usePool,
          enableMcp,
          cert: flagsDecision.cert,
          baseline,
          queue,
          startedAtMs,
          stderrTail,
          finish,
          failWithError,
          abortResult,
          abortTerminal,
          isAborted: () => abortRequested || req.signal?.aborted === true,
          publishSpawnOutcome,
          pushTurnStartedOnce,
          setHandle: (h) => {
            handleRef = h;
          },
          setRuntime: (rt) => {
            rpcRuntime = rt;
          },
        });
        return;
      }
      execMode = 'json-legacy';
      execDiag = flagsDecision.diagnostic;

      let supportedFlags = this.flagCache.get(plan.binary) ?? DEFAULT_PI_SUPPORTED_FLAGS;
      let activeParser = parser;
      let activeStderrTail = stderrTail;
      let attemptRunId = runId;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const spawnPlan = buildPiTurnPlan(req, { env, supportedFlags });
        attemptRunId = attempt === 0 ? runId : `${runId}_compat`;
        if (attempt > 0) {
          activeParser = new PiStreamParser();
          activeStderrTail = new StderrTail();
        }

        let spawned: ManagedProcessHandle;
        try {
          spawned = await this.supervisor.spawnManaged({
            runId: attemptRunId,
            command: spawnPlan.binary,
            args: spawnPlan.args,
            cwd: spawnPlan.cwd,
            env: spawnPlan.env,
            graceMs: DEFAULT_PI_GRACE_MS,
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            onStdoutLine: (frame: StdoutLineFrame) => {
              for (const ev of activeParser.ingest(frame, { runId, sessionId, timestamp: this.now() })) {
                queue.push(createCanonicalEvent(ev));
              }
            },
            onOversizedStdoutLine: (_info: OversizedLineInfo) => {
              activeParser.noteOversizedLine();
            },
            onStderrChunk: (chunk: Buffer) => {
              activeStderrTail.append(chunk);
            },
          });
        } catch (err) {
          publishSpawnOutcome(null);
          failWithError(err, null);
          return;
        }
        handleRef = spawned;
        // The handle now exists: release any abort that arrived during the spawn window BEFORE the
        // stdin close below, so `abort()` / `disposeSession()` / an external signal act on it.
        publishSpawnOutcome(spawned);
        // The CLI process exists (the supervisor row already carries pid + log paths and the
        // spawn observer has fired): NOW the turn is observably started.
        pushTurnStartedOnce();

        // Abort racing the spawn: the process is running and nothing was delivered to it. Stop it
        // through the normal grace path and finalize `aborted` — never leave it running.
        if (abortRequested || req.signal?.aborted) {
          abortRequested = true;
          handleRef = null;
          await spawned.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
          await spawned.wait().catch(() => null);
          this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
          finish(abortResult(), abortTerminal());
          return;
        }

        // Deliver prompt via stdin so `@`-prefixed prompts are not parsed as `@file` attachments.
        try {
          if (req.prompt.length > 0) {
            await spawned.writeStdin(req.prompt);
          }
          await spawned.closeStdin();
        } catch {
          // Process may already be gone; `wait()` reports the real status.
        }

        try {
          const exit = await spawned.wait();
          const logPath = exit.logPath;
          const stderrPath = exit.stderrPath;
          handleRef = null;

          // Reactive compatibility recovery for Pi 0.x CLIs that reject `--no-mcp` / `-nc`:
          // only probe `--help` when the CLI actually exited non-zero complaining about a flag
          // before producing any session output, then transparently retry once with cached flags.
          if (
            attempt === 0 &&
            !abortRequested &&
            !req.signal?.aborted &&
            !exit.timedOut &&
            !exit.stopRequested &&
            exit.exitCode !== 0 &&
            activeParser.nativeSessionId() === null &&
            activeParser.snapshot().text.length === 0
          ) {
            const attemptStderr = readTailOfFile(stderrPath, activeStderrTail.value);
            if (looksLikeUnsupportedPiFlagError(attemptStderr)) {
              const nextFlags = await this.probeSupportedFlags(
                plan.binary,
                plan.env,
                plan.cwd,
                supportedFlags,
              );
              if (abortRequested || req.signal?.aborted) {
                abortRequested = true;
                this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
                finish(abortResult(), abortTerminal());
                return;
              }
              if (!piFlagsEqual(nextFlags, supportedFlags)) {
                supportedFlags = nextFlags;
                continue;
              }
            }
          }

          this.broker.expirePendingForRun(runId, 'Turn finished before permission was resolved.');
          const outcome = await this.resolveOutcome(
            req,
            sessionId,
            attemptRunId,
            plan,
            activeParser,
            queue,
            exit,
            logPath,
            stderrPath,
            startedAtMs,
            activeStderrTail.value,
            baseline,
            abortRequested,
          );
          finish(outcome.result, outcome.terminal);
          return;
        } catch (err) {
          handleRef = null;
          failWithError(err, null);
          return;
        }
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

    const handle: DriverTurnHandle = {
      runId,
      sessionId,
      adapterId: 'pi',
      events: queue,
      result: resultPromise,
      abort: doAbort,
    };
    this.inFlight.set(runId, {
      sessionId,
      abort: doAbort,
      done: resultPromise.then(() => undefined, () => undefined),
      isLive: (id: string) => rpcRuntime?.isPermissionRequestLive(id) === true,
    });
    void run().catch((err: unknown) => {
      publishSpawnOutcome(null);
      failWithError(err, null);
    });
    return handle;
  }

  // ---------------------------------------------------------------------------------------
  // Terminal mapping (after `wait()`)
  // ---------------------------------------------------------------------------------------

  // ---------------------------------------------------------------------------------------
  // RPC turn (certified, hook-gated)
  // ---------------------------------------------------------------------------------------

  private trackSessionSlotKey(sessionId: string, slotKey: string): void {
    let keys = this.sessionSlotKeys.get(sessionId);
    if (keys === undefined) {
      keys = new Set();
      this.sessionSlotKeys.set(sessionId, keys);
    }
    keys.add(slotKey);
  }

  private async evictOtherSessionSlots(sessionId: string, activeSlotKey: string): Promise<void> {
    const keys = this.sessionSlotKeys.get(sessionId);
    if (keys === undefined) {
      return;
    }
    for (const key of [...keys]) {
      if (key !== activeSlotKey) {
        keys.delete(key);
        await this.pool.evict(key);
      }
    }
    if (keys.size === 0) {
      this.sessionSlotKeys.delete(sessionId);
    }
  }

  private async evictSessionSlots(sessionId: string): Promise<void> {
    const keys = this.sessionSlotKeys.get(sessionId);
    if (keys === undefined) {
      return;
    }
    this.sessionSlotKeys.delete(sessionId);
    for (const key of [...keys]) {
      await this.pool.evict(key);
    }
  }

  private registerSlotClosing(slotKey: string, promise: Promise<void>): void {
    this.closingBySlot.set(slotKey, promise);
    void promise.finally(() => {
      if (this.closingBySlot.get(slotKey) === promise) {
        this.closingBySlot.delete(slotKey);
      }
    });
  }

  private async releaseTurnProcess(
    slotKey: string,
    pooled: PiPooledProcess,
    usePool: boolean,
    keepWarm: boolean,
  ): Promise<void> {
    if (usePool) {
      await this.pool.release(slotKey, pooled, keepWarm);
      return;
    }
    await pooled.close();
  }

  private async checkPooledProcessHealth(
    pooled: PiPooledProcess,
    plannedSessionPath: string,
    resumeId: string | undefined,
  ): Promise<{ readonly ok: true; readonly state: PiRpcState } | { readonly ok: false }> {
    const proc = pooled.proc;
    if (pooled.corrupted || proc.closed || !proc.readySeen || proc.pendingCount > 0) {
      return { ok: false };
    }
    const parseErrorsBefore = proc.stats.parseErrors;
    const malformedBefore = proc.stats.malformedLines;
    const healthTimeoutMs = Math.min(this.rpcTimeouts.commandMs, this.rpcTimeouts.handshakeMs);

    const rawRes = await new Promise<PiRpcResponse | 'timeout' | Error>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve('timeout');
        }
      }, Math.max(1, healthTimeoutMs));
      timer.unref?.();
      try {
        proc.sendCommand('get_state', {}, healthTimeoutMs).then(
          (res) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(res);
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(err instanceof Error ? err : new Error(String(err)));
            }
          },
        );
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    if (
      rawRes === 'timeout' ||
      rawRes instanceof Error ||
      !rawRes.success ||
      rawRes.data === undefined ||
      pooled.corrupted ||
      proc.closed ||
      proc.stats.parseErrors !== parseErrorsBefore ||
      proc.stats.malformedLines !== malformedBefore
    ) {
      return { ok: false };
    }
    const validated = validatePiRpcStateData(rawRes.data, plannedSessionPath, {
      requireIdle: true,
      ...(resumeId !== undefined ? { expectedNativeSessionId: resumeId } : {}),
    });
    if (!validated.ok) {
      return { ok: false };
    }
    return { ok: true, state: validated.state };
  }

  private async runRpcTurn(c: {
    readonly req: DriverTurnRequest;
    readonly plan: PiTurnPlan;
    readonly sessionId: string;
    readonly slotKey: string;
    readonly usePool: boolean;
    readonly enableMcp: boolean;
    readonly cert: PiRpcCertification;
    readonly baseline: WorkspaceBaseline | null;
    readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
    readonly startedAtMs: number;
    readonly stderrTail: StderrTail;
    readonly finish: (result: DriverTurnResult, terminal: CanonicalAgentEvent | null) => void;
    readonly failWithError: (err: unknown, exitCode: number | null) => void;
    readonly abortResult: () => DriverTurnResult;
    readonly abortTerminal: () => CanonicalAgentEvent;
    readonly isAborted: () => boolean;
    readonly publishSpawnOutcome: (h: ManagedProcessHandle | null) => void;
    readonly pushTurnStartedOnce: () => void;
    readonly setHandle: (h: ManagedProcessHandle | null) => void;
    readonly setRuntime: (rt: PiRpcTurnRuntime | null) => void;
  }): Promise<void> {
    const { req, plan, sessionId, slotKey, usePool, enableMcp, cert } = c;
    const runId = req.runId;
    const t = this.rpcTimeouts;
    const flags = cert.flags;
    const env: NodeJS.ProcessEnv = { ...plan.env, PI_OFFLINE: '1' };
    delete env[LEGACY_WRITABLE_ENV];

    const resumeId =
      req.resumeNativeSessionId !== undefined ? assertSafeNativeSessionId(req.resumeNativeSessionId) : undefined;

    let pooled: PiPooledProcess | null = null;
    let reused = false;
    let initialState: PiRpcState | null = null;

    if (usePool) {
      await this.evictOtherSessionSlots(sessionId, slotKey);
      let fingerprint: string;
      try {
        // Validate CLI flag inputs before pooling/spawning so invalid model/effort/systemPrompt fail early.
        if (req.model !== undefined) {
          assertSafeCliFlagValue(req.model, 'model');
        }
        if (req.reasoningEffort !== undefined) {
          assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort');
        }
        if (req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0) {
          assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', { allowLeadingDash: true, allowMultiline: true });
        }
        fingerprint = computePiPoolFingerprint({
          certKey: cert.key,
          binary: plan.binary,
          plan,
          slotKey,
          sessionId,
          req,
          env,
          flags,
          enableMcp,
        });
      } catch (err) {
        c.publishSpawnOutcome(null);
        c.failWithError(err, null);
        return;
      }

      if (req.forkSession === true) {
        await this.pool.evict(slotKey);
      } else {
        pooled = await this.pool.acquire(
          slotKey,
          fingerprint,
          (entry) => resumeId === undefined || entry.nativeSessionId === resumeId,
        );
      }

      if (pooled !== null) {
        // Rotate to an ephemeral probe log BEFORE writing `get_state` so Turn N-1's agent.jsonl stays immutable.
        const probeRotated = pooled.handle.rotateLogs?.(`pi_probe_${crypto.randomBytes(6).toString('hex')}`);
        const probeLogDir = probeRotated !== undefined ? path.dirname(probeRotated.logPath) : null;
        const health = await this.checkPooledProcessHealth(pooled, plan.sessionPath, resumeId);
        if (!health.ok || c.isAborted()) {
          await this.pool.release(slotKey, pooled, false);
          removeDirBestEffort(probeLogDir);
          pooled = null;
          if (c.isAborted()) {
            c.publishSpawnOutcome(null);
            c.finish(c.abortResult(), c.abortTerminal());
            return;
          }
        } else {
          const rotated = pooled.rotateLogs(runId);
          removeDirBestEffort(probeLogDir);
          try {
            this.onProcessSpawned?.({
              processRunId: pooled.processRunId,
              driverRunId: runId,
              logPath: rotated.logPath,
              stderrPath: rotated.stderrPath,
            });
          } catch {
            // Observer failures are isolated.
          }
          pooled.setStderrSink((chunk: Buffer) => c.stderrTail.append(chunk));
          reused = true;
          initialState = health.state;
        }
      }

      if (pooled === null) {
        const pendingClose = this.closingBySlot.get(slotKey);
        if (pendingClose !== undefined) {
          await pendingClose.catch(() => {});
        }
        if (c.isAborted()) {
          c.publishSpawnOutcome(null);
          c.finish(c.abortResult(), c.abortTerminal());
          return;
        }
        pooled = await this.spawnRpcPooledProcess({
          c,
          fingerprint,
          env,
          flags,
          enableMcp,
        });
        if (pooled === null) {
          return;
        }
        this.trackSessionSlotKey(sessionId, slotKey);
        await this.pool.register(slotKey, pooled);
      }
    } else {
      if (this.pool.has(slotKey)) {
        await this.pool.evict(slotKey);
      }
      const pendingClose = this.closingBySlot.get(slotKey);
      if (pendingClose !== undefined) {
        await pendingClose.catch(() => {});
      }
      if (c.isAborted()) {
        c.publishSpawnOutcome(null);
        c.finish(c.abortResult(), c.abortTerminal());
        return;
      }
      pooled = await this.spawnRpcPooledProcess({
        c,
        fingerprint: '',
        env,
        flags,
        enableMcp,
      });
      if (pooled === null) {
        return;
      }
    }

    const activeProcess = pooled;
    const proc = activeProcess.proc;
    const handle = activeProcess.handle;
    const activeLogPath = activeProcess.logPath;
    const activeStderrPath = activeProcess.stderrPath;

    const runtime = new PiRpcTurnRuntime({
      process: proc,
      broker: this.broker,
      runId,
      sessionId,
      processRunId: activeProcess.processRunId,
      policyContext: {
        ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        ...(req.trustMode !== undefined ? { trustMode: req.trustMode } : {}),
        readOnly: req.readOnly === true,
        workspaceBound: req.workspaceBound !== false,
        disableAllTools: req.disableAllTools === true,
        interactiveApproval: true,
        ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
        ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
      },
      workspaceId: req.workspaceId ?? null,
      channelId: req.channelId ?? null,
      subtaskId: req.subtaskId ?? null,
      agentId: req.agentId ?? null,
      plannedSessionPath: plan.sessionPath,
      timeouts: t,
      emit: (ev) => c.queue.push(ev),
      now: this.now,
    });
    if (reused && initialState !== null) {
      runtime.seedVerifiedState(initialState);
    }

    c.setRuntime(runtime);
    c.setHandle(handle);
    c.publishSpawnOutcome(handle);
    c.pushTurnStartedOnce();

    if (c.isAborted()) {
      c.setRuntime(null);
      c.setHandle(null);
      await runtime.abort('user').catch(() => {});
      await this.releaseTurnProcess(slotKey, activeProcess, usePool, false).catch(() => {});
      this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
      c.finish(c.abortResult(), c.abortTerminal());
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null =
      req.timeoutMs !== undefined
        ? setTimeout(() => {
            void runtime.abort('timeout');
          }, req.timeoutMs)
        : null;
    timer?.unref?.();

    let finalizedPool = false;
    const markPoolFinalized = (): void => {
      finalizedPool = true;
    };

    try {
      if (!reused) {
        const hs = await runtime.handshake();
        if (hs.ok && !c.isAborted()) {
          runtime.submitPrompt(req.prompt);
        } else if (hs.ok) {
          void runtime.abort('user');
        }
      } else {
        runtime.submitPrompt(req.prompt);
      }
      const outcome = await runtime.outcome;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      await this.finishRpcOutcome(
        c,
        runtime,
        activeProcess,
        activeLogPath,
        activeStderrPath,
        usePool,
        markPoolFinalized,
        outcome,
      );
    } catch (err) {
      c.setRuntime(null);
      c.setHandle(null);
      if (!finalizedPool) {
        finalizedPool = true;
        await runtime.finalize().catch(() => {});
        await this.releaseTurnProcess(slotKey, activeProcess, usePool, false).catch(() => {});
      }
      c.failWithError(err, null);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      c.setRuntime(null);
      c.setHandle(null);
      if (!finalizedPool) {
        finalizedPool = true;
        await runtime.finalize().catch(() => {});
        await this.releaseTurnProcess(slotKey, activeProcess, usePool, false).catch(() => {});
      }
      this.broker.expirePendingForRun(runId, 'Turn finished before permission was resolved.');
    }
  }

  private async spawnRpcPooledProcess(opts: {
    readonly c: {
      readonly req: DriverTurnRequest;
      readonly plan: PiTurnPlan;
      readonly sessionId: string;
      readonly slotKey: string;
      readonly stderrTail: StderrTail;
      readonly isAborted: () => boolean;
      readonly publishSpawnOutcome: (h: ManagedProcessHandle | null) => void;
      readonly failWithError: (err: unknown, exitCode: number | null) => void;
    };
    readonly fingerprint: string;
    readonly env: NodeJS.ProcessEnv;
    readonly flags: PiRpcFlags;
    readonly enableMcp: boolean;
  }): Promise<PiPooledProcess | null> {
    const { c, fingerprint, env, flags, enableMcp } = opts;
    const { req, plan, sessionId, slotKey } = c;
    const runId = req.runId;
    const t = this.rpcTimeouts;
    const privateDir = path.join(this.assetDir, `${runId}-${crypto.randomBytes(3).toString('hex')}`);
    const cleanup = (): void => removeDirBestEffort(privateDir);

    let hookPath: string;
    try {
      hookPath = materializeVerifiedAsset({ name: 'approval-hook.mjs', privateDir });
    } catch (err) {
      c.publishSpawnOutcome(null);
      cleanup();
      c.failWithError(err, null);
      return null;
    }

    let args: string[];
    try {
      args = buildPiRpcArgs(req, plan, flags, hookPath, { enableMcp });
    } catch (err) {
      c.publishSpawnOutcome(null);
      cleanup();
      c.failWithError(err, null);
      return null;
    }

    const proc = new PiRpcProcess();
    let pooled: PiPooledProcess | null = null;
    const earlyStderr: Buffer[] = [];
    let handle: ManagedProcessHandle;
    try {
      handle = await this.supervisor.spawnManaged({
        runId,
        command: plan.binary,
        args,
        cwd: plan.cwd,
        env,
        graceMs: t.graceMs,
        // No timeoutMs: the RPC turn owns its timer so the abort sequence stays ordered.
        onStdoutLine: (frame: StdoutLineFrame) => proc.ingestFrame(frame),
        onOversizedStdoutLine: (info: OversizedLineInfo) => proc.ingestOversized(info),
        onStderrChunk: (chunk: Buffer) => {
          if (pooled !== null) {
            pooled.dispatchStderr(chunk);
          } else if (earlyStderr.length < 64) {
            earlyStderr.push(chunk);
          }
        },
      });
    } catch (err) {
      proc.abandon();
      c.publishSpawnOutcome(null);
      cleanup();
      c.failWithError(err, null);
      return null;
    }

    proc.attach(transportFromHandle(handle));
    pooled = new PiPooledProcess({
      fingerprint,
      slotKey,
      sessionId,
      handle,
      proc,
      exitWaitMs: t.exitWaitMs,
      graceMs: t.graceMs,
      cleanupAssets: cleanup,
      onClosingStart: (key, promise) => this.registerSlotClosing(key, promise),
    });
    for (const chunk of earlyStderr) {
      pooled.dispatchStderr(chunk);
    }
    pooled.setStderrSink((chunk: Buffer) => c.stderrTail.append(chunk));
    return pooled;
  }

  private async finishRpcOutcome(
    c: {
      readonly req: DriverTurnRequest;
      readonly plan: PiTurnPlan;
      readonly sessionId: string;
      readonly slotKey: string;
      readonly baseline: WorkspaceBaseline | null;
      readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
      readonly startedAtMs: number;
      readonly stderrTail: StderrTail;
      readonly isAborted: () => boolean;
      readonly setHandle: (h: ManagedProcessHandle | null) => void;
      readonly setRuntime: (rt: PiRpcTurnRuntime | null) => void;
      readonly finish: (result: DriverTurnResult, terminal: CanonicalAgentEvent | null) => void;
    },
    runtime: PiRpcTurnRuntime,
    pooled: PiPooledProcess,
    logPath: string,
    stderrPath: string,
    usePool: boolean,
    markPoolFinalized: () => void,
    outcome: PiRpcTurnOutcome,
  ): Promise<void> {
    const { req, plan, sessionId, slotKey } = c;
    const runId = req.runId;
    const proc = pooled.proc;
    const nativeSessionId = runtime.nativeState?.nativeSessionId ?? pooled.nativeSessionId ?? null;
    const snapshot = runtime.parser.snapshot();
    const usage = runtime.parser.usage();
    const stopReason = runtime.parser.stopReason() ?? undefined;
    const normalizedStop = stopReason?.trim().toLowerCase();
    const piErrorMessage = runtime.parser.errorMessage();
    const durationMs = Date.now() - c.startedAtMs;

    const fail = (
      status: DriverTurnTerminalStatus,
      reason: TurnFailureReason,
      message: string,
      extra: { readonly policyFailureKind?: 'permission_denied' | 'ungated_tool_execution'; readonly outOfScopePaths?: readonly string[] } = {},
    ): void => {
      const exitCode = proc.exit?.exitCode ?? null;
      c.finish(
        {
          runId,
          sessionId,
          adapterId: 'pi',
          status,
          nativeSessionId,
          processRunId: pooled.processRunId,
          logPath,
          stderrPath,
          text: snapshot.text,
          ...(stopReason !== undefined ? { stopReason } : {}),
          durationMs,
          exitCode,
          failureReason: reason,
          errorMessage: message,
          ...(usage !== null ? { usage } : {}),
          ...extra,
        },
        createCanonicalEvent({
          type: 'turn_failed',
          runId,
          sessionId,
          timestamp: this.now(),
          ...(nativeSessionId !== null ? { nativeSessionId } : {}),
          reason,
          message,
          exitCode,
        }),
      );
    };

    const evictAndClose = async (): Promise<void> => {
      markPoolFinalized();
      await runtime.finalize();
      await this.releaseTurnProcess(slotKey, pooled, usePool, false);
      c.setRuntime(null);
      c.setHandle(null);
    };

    const readStderr = (): string => readTailOfFile(stderrPath, c.stderrTail.value).trim();
    const withStderr = (m: string): string => {
      const stderr = readStderr();
      return stderr.length > 0 ? `${m} | stderr: ${stderr.slice(-400)}` : m;
    };

    switch (outcome.kind) {
      case 'handshake_failed':
        await evictAndClose();
        fail('failed', 'error', withStderr(outcome.message));
        return;
      case 'closed':
        await evictAndClose();
        fail('failed', 'error', withStderr(outcome.message));
        return;
      case 'prompt_rejected':
        await evictAndClose();
        fail('failed', 'error', outcome.message);
        return;
      case 'terminated':
        await evictAndClose();
        if (outcome.cause === 'user') {
          fail('aborted', 'aborted', ABORT_MESSAGE);
        } else if (outcome.cause === 'timeout') {
          fail('timed_out', 'error', `Pi turn timed out after ${String(req.timeoutMs ?? '?')}ms.`);
        } else {
          fail(
            'failed',
            'error',
            outcome.message,
            outcome.policyFailureKind !== undefined ? { policyFailureKind: outcome.policyFailureKind } : {},
          );
        }
        return;
      case 'settled':
        if (outcome.aborted) {
          await evictAndClose();
          fail('aborted', 'aborted', ABORT_MESSAGE);
          return;
        }
        break;
      case 'handled':
        break;
    }

    if (outcome.kind === 'settled') {
      const stopIsError = normalizedStop === 'error' || normalizedStop === 'length' || piErrorMessage !== null;
      if (stopIsError) {
        await evictAndClose();
        const stderr = readStderr();
        const exit = proc.exit;
        const message = piErrorMessage ?? `Pi reported stopReason "${stopReason ?? 'unknown'}".`;
        const reason = classifyTurnFailure({
          aborted: false,
          stopReason,
          message,
          stderr,
          exitCode: exit?.exitCode ?? null,
          signal: exit?.signal ?? null,
        });
        fail('failed', reason, message);
        return;
      }
      if (normalizedStop !== undefined && /^(?:aborted|cancelled|canceled)$/.test(normalizedStop)) {
        await evictAndClose();
        fail('aborted', 'aborted', messageOrDefault(piErrorMessage));
        return;
      }
    }

    if (!usePool) {
      // Non-pooled turns close cleanly before post-turn workspace verification, matching legacy behavior.
      await evictAndClose();
    } else {
      await runtime.waitForTurnTasks();
    }

    if (this.mounter !== undefined && c.baseline !== null && req.workspaceBound !== false) {
      let outOfScope: readonly string[] = [];
      try {
        const verification = await this.mounter.verifyAllowPaths(plan.cwd, c.baseline, req.allowPaths ?? [], {
          readOnly: req.readOnly,
          allowWholeWorkspace:
            req.allowWholeWorkspace === true && req.readOnly !== true && req.disableAllTools !== true,
          ...(req.skipNestedGitScan !== undefined ? { skipNestedGitScan: req.skipNestedGitScan } : {}),
        });
        if (!verification.ok) {
          outOfScope = filterPiSessionStatePaths(plan.cwd, plan.agentDir, verification.outOfScopePaths);
        }
      } catch (err) {
        if (usePool) {
          await evictAndClose();
        }
        fail('failed', 'error', `Post-turn workspace verification failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (outOfScope.length > 0) {
        if (usePool) {
          await evictAndClose();
        }
        fail('failed', 'error', `Out-of-scope workspace edits detected: ${outOfScope.join(', ')}`, { outOfScopePaths: outOfScope });
        return;
      }
    }

    if (usePool) {
      if (c.isAborted() || pooled.corrupted || proc.closed) {
        await evictAndClose();
        if (c.isAborted()) {
          fail('aborted', 'aborted', ABORT_MESSAGE);
        } else {
          fail('failed', 'error', withStderr('Pi RPC process became unhealthy before turn completion.'));
        }
        return;
      }
      pooled.nativeSessionId = nativeSessionId;
      c.setRuntime(null);
      c.setHandle(null);
      runtime.detachForPool();
      pooled.parkIdle();
      markPoolFinalized();
      await this.releaseTurnProcess(slotKey, pooled, true, true);
    }

    if (outcome.kind === 'settled' && usage !== null) {
      c.queue.push(createCanonicalEvent({ type: 'usage_updated', runId, sessionId, timestamp: this.now(), ...usage }));
    }

    const exitCode = proc.exit?.exitCode ?? null;
    const completedUsage: DriverTurnUsage | undefined = outcome.kind === 'settled' ? (usage ?? undefined) : undefined;
    c.finish(
      {
        runId,
        sessionId,
        adapterId: 'pi',
        status: 'completed',
        nativeSessionId,
        processRunId: pooled.processRunId,
        logPath,
        stderrPath,
        text: outcome.kind === 'settled' ? snapshot.text : '',
        ...(stopReason !== undefined && outcome.kind === 'settled' ? { stopReason } : {}),
        durationMs,
        exitCode,
        ...(completedUsage !== undefined ? { usage: completedUsage } : {}),
      },
      createCanonicalEvent({
        type: 'turn_completed',
        runId,
        sessionId,
        timestamp: this.now(),
        nativeSessionId: nativeSessionId ?? '',
        ...(stopReason !== undefined && outcome.kind === 'settled' ? { stopReason } : {}),
        durationMs,
      }),
    );
  }

  private async resolveOutcome(
    req: DriverTurnRequest,
    sessionId: string,
    processRunId: string,
    plan: PiTurnPlan,
    parser: PiStreamParser,
    queue: AsyncEventQueue<CanonicalAgentEvent>,
    exit: ManagedExitResult,
    logPath: string,
    stderrPath: string,
    startedAtMs: number,
    stderrTail: string,
    baseline: WorkspaceBaseline | null,
    abortRequested: boolean,
  ): Promise<{ result: DriverTurnResult; terminal: CanonicalAgentEvent }> {
    const runId = req.runId;
    const snapshot = parser.snapshot();
    const nativeSessionId = parser.nativeSessionId();
    const stopReason = parser.stopReason() ?? undefined;
    // Single normalization for CLASSIFICATION only (matches classifyTurnFailure, which trims
    // and case-folds): padded/mixed-case forms like "Length", " length ", "ERROR\n", " aborted "
    // must hit the same failure/abort gates as their exact forms. The RAW stopReason stays in
    // emitted result fields and diagnostic messages — nothing user-visible changes.
    const normalizedStopReason = stopReason?.trim().toLowerCase();
    const piErrorMessage = parser.errorMessage();
    const usage = parser.usage();
    const durationMs = Date.now() - startedAtMs;

    const failed = (
      status: DriverTurnTerminalStatus,
      reason: TurnFailureReason,
      message: string,
      outOfScopePaths?: readonly string[],
    ): { result: DriverTurnResult; terminal: CanonicalAgentEvent } => ({
      result: {
        runId,
        sessionId,
        adapterId: 'pi',
        status,
        nativeSessionId,
        processRunId,
        logPath,
        stderrPath,
        text: snapshot.text,
        ...(stopReason !== undefined ? { stopReason } : {}),
        durationMs,
        exitCode: exit.exitCode,
        failureReason: reason,
        errorMessage: message,
        ...(usage !== null ? { usage } : {}),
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
      return failed('timed_out', 'error', `Pi turn timed out after ${req.timeoutMs ?? '?'}ms.`);
    }
    if (abortRequested || exit.stopRequested) {
      return failed('aborted', 'aborted', ABORT_MESSAGE);
    }

    const authoritativeStderr = readTailOfFile(stderrPath, stderrTail);

    // `stopReason: 'length'` is a silent exit-0 failure (F19): the model hit its output-token
    // limit and the answer is truncated — the requested work did NOT complete. It must fail
    // with reason 'error' (classifyTurnFailure maps a non-abort/non-429 stopReason to 'error'),
    // never `completed`. `error` / `aborted` / 429 paths are unchanged.
    const stopIsError = normalizedStopReason === 'error' || normalizedStopReason === 'length' || piErrorMessage !== null;
    if (stopIsError) {
      const message = piErrorMessage ?? `Pi reported stopReason "${stopReason ?? 'unknown'}".`;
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

    // Error fidelity: ONLY a genuine STARTUP failure (the process failed AND never produced a
    // session header, assistant output, or a terminal agent_end/turn_end fact) reports the real
    // process outcome + stderr tail — e.g. a systemd spawn refusal ("Unit ... was already loaded
    // or has a fragment file") must never be masked by the downstream "no session id" symptom.
    // Mid-turn failures with a structured CLI diagnostic (rate-limit, exit-0 error) keep their
    // exact clean message above; mid-turn crashes keep the stderr-tail crash branch below.
    // The exit record's stderr log is authoritative (synced by `wait()`); the streamed tail is
    // the fallback. The F19 missing-session-id message stays reserved for the GENUINE case: the
    // process ran (exit 0 / produced output) but the session file yielded no usable id.
    const sawSessionHeader = snapshot.headerSessionId !== null;
    const sawTerminalFact = snapshot.sawAgentEnd || snapshot.turnEnd !== null;
    const sawUsableOutput = snapshot.text.length > 0 || snapshot.startedToolCalls.size > 0;
    const genuineStartupFailure = !sawSessionHeader && !sawTerminalFact && !sawUsableOutput;
    if (isStartupFailure(exit) && genuineStartupFailure) {
      const message = describeStartupFailure('Pi', exit, authoritativeStderr);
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

    // Missing session id is a hard failure (F19 "missing session_id check").
    if (nativeSessionId === null) {
      return failed('failed', 'error', PI_MISSING_SESSION_ID_MESSAGE);
    }

    const stopIsAbort = normalizedStopReason !== undefined && /^(?:aborted|cancelled|canceled)$/.test(normalizedStopReason);
    if (stopIsAbort) {
      return failed('aborted', 'aborted', messageOrDefault(piErrorMessage));
    }

    if (!snapshot.sawAgentEnd) {
      // Crashed before the agent_end frame: exit≠0 (crash) or signal.
      const tail = authoritativeStderr.trim();
      const message = tail.length > 0
        ? tail
        : exit.signal !== null
          ? `Pi terminated by ${exit.signal} before agent_end.`
          : `Pi exited with code ${exit.exitCode} before agent_end.`;
      return failed('failed', 'error', message);
    }

    // Success: exactly one usage_updated, then post-turn allowPaths verification.
    if (usage !== null) {
      queue.push(createCanonicalEvent({ type: 'usage_updated', runId, sessionId, timestamp: this.now(), ...usage }));
    }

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
          outOfScope = filterPiSessionStatePaths(plan.cwd, plan.agentDir, verification.outOfScopePaths);
        }
      } catch (err) {
        verifyError = err;
      }
      if (verifyError !== null) {
        const message = verifyError instanceof Error ? verifyError.message : String(verifyError);
        return failed('failed', 'error', `Post-turn workspace verification failed: ${message}`);
      }
      if (outOfScope.length > 0) {
        return failed(
          'failed',
          'error',
          `Out-of-scope workspace edits detected: ${outOfScope.join(', ')}`,
          outOfScope,
        );
      }
    }

    const completedUsage: DriverTurnUsage | undefined = usage ?? undefined;
    return {
      result: {
        runId,
        sessionId,
        adapterId: 'pi',
        status: 'completed',
        nativeSessionId,
        processRunId,
        logPath,
        stderrPath,
        text: snapshot.text,
        ...(stopReason !== undefined ? { stopReason } : {}),
        durationMs,
        exitCode: exit.exitCode,
        ...(completedUsage !== undefined ? { usage: completedUsage } : {}),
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
  // AgentDriver: resolvePermission / disposeSession (Pi: interactiveApproval = false)
  // ---------------------------------------------------------------------------------------

  /** Only a LIVE dialog may be answered: a late `allow_session` click must never create a grant. */
  async resolvePermission(requestId: string, decision: PermissionDecision, reason?: string): Promise<void> {
    if (decision === 'allow_session' && !(this.broker.hasPending(requestId) && this.isPermissionRequestLive(requestId))) {
      this.broker.expire(requestId, 'Permission request is no longer live.');
      return;
    }
    this.broker.resolve(requestId, decision, reason);
  }

  async disposeSession(sessionId: string): Promise<void> {
    const matching = [...this.inFlight.values()].filter((entry) => entry.sessionId === sessionId);
    await Promise.allSettled(
      matching.map(async (entry) => {
        await entry.abort();
        await entry.done;
      }),
    );
    await this.evictSessionSlots(sessionId);
    this.broker.disposeSession(sessionId, 'Session disposed.');
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.inFlight.values()];
    await Promise.allSettled(
      entries.map(async (entry) => {
        await entry.abort();
        await entry.done;
      }),
    );
    await this.pool.disposeAll();
    await Promise.allSettled([...this.closingBySlot.values()]);
  }
}

function messageOrDefault(message: string | null): string {
  return message !== null && message.trim().length > 0 ? message : ABORT_MESSAGE;
}

function piFlagsEqual(a: PiSupportedFlags, b: PiSupportedFlags): boolean {
  return (
    a.noContextFiles === b.noContextFiles &&
    a.noExtensions === b.noExtensions &&
    a.noMcp === b.noMcp
  );
}

function looksLikeUnsupportedPiFlagError(stderr: string): boolean {
  if (stderr.trim().length === 0) {
    return false;
  }
  return (
    /(?:unknown|unrecognized|invalid|unexpected)\s+(?:option|flag|argument|switch)/i.test(stderr) ||
    /(?:--no-mcp|-nc|--no-context-files|-ne|--no-extensions)/i.test(stderr)
  );
}

/**
 * Removes reported out-of-scope paths that lie inside Pi's own session-state directory
 * (`<sandboxDir>/pi-agent` by default) WHEN that directory is inside the verified workspace.
 * The Pi CLI writes its session JSONL there on every turn; that write is driver infrastructure,
 * not an agent workspace edit. Paths outside the agent dir are returned untouched, and nothing
 * is filtered when the agent dir lives outside the workspace (the normal sandbox layout).
 */
export function filterPiSessionStatePaths(
  cwd: string,
  agentDir: string,
  outOfScopePaths: readonly string[],
): readonly string[] {
  const rel = path.relative(path.resolve(cwd), path.resolve(agentDir));
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
    return outOfScopePaths;
  }
  const prefix = rel.split(path.sep).join('/') + '/';
  return outOfScopePaths.filter((p) => !p.startsWith(prefix));
}
