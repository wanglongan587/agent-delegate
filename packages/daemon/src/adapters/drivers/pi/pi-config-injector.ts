import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PRIVATE_FILE_MODE, writePrivateFileAtomic } from '../../../config/index.js';
import type { SessionOverlayFullPort as SessionOverlay } from '../../../ports/session-overlay.js';
import {
  DEFAULT_DAEMON_MCP_SERVER_NAME,
  resolveDaemonMcpTransport,
} from '../../../ports/mcp-bridge-paths.js';
import { buildPiMcpConfig } from '../../../ports/workspace-vcs.js';
import type { ProcessSupervisorPort as ProcessSupervisor } from '../../../ports/process-supervisor.js';
import { resolveSpawnTarget } from '../../../config/win32-spawn.js';
import { runProbeCommand } from '../../../config/probe-runner.js';
import {
  assertSafeCliFlagValue,
  computeSessionProcessFingerprint,
  getStartupToolPolicy,
  type DriverTurnRequest,
  resolveAdapterBinary,
} from '../core/index.js';
import { PI_APPROVAL_HOOK_SHA256 } from './pi-rpc-assets.js';
import { LEGACY_WRITABLE_ENV, type PiRpcFlags } from './pi-rpc-capability-probe.js';

/** Minimal mounter surface the driver consumes: baseline capture + post-turn allowPaths verification. */
export type DriverMounter = Pick<SessionOverlay, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;

/** Minimal supervisor surface the driver consumes (structural; `ProcessSupervisor` satisfies it). */
export type DriverSupervisor = Pick<ProcessSupervisor, 'spawnManaged'>;

/** Environment variable Pi reads `models.json` / default session from. */
export const PI_CODING_AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';
export const PI_SESSION_FILE_NAME = 'session.jsonl';
export const PI_AGENT_DIR_NAME = 'pi-agent';
export const DEFAULT_PI_GRACE_MS = 3000;
export const PI_SESSION_STATE_DIR_NAME = PI_AGENT_DIR_NAME;
export const PI_ABORT_MESSAGE = 'Turn aborted by user.';
const DEFAULT_LIST_MODELS_TIMEOUT_MS = 10_000;

export type PiSessionResolution =
  | { readonly ok: true; readonly sessionPath: string; readonly agentDir: string }
  | { readonly ok: false; readonly message: string };

/**
 * Pure resolution of the Pi session file:
 * 1. `req.sandboxDir` -> `<sandboxDir>/pi-agent/session.jsonl`
 * 2. `req.env.PI_CODING_AGENT_DIR` -> `<dir>/session.jsonl`
 * 3. otherwise -> `ok: false` (the driver throws synchronously from `startTurn`).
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

export function piFlagsEqual(a: PiSupportedFlags, b: PiSupportedFlags): boolean {
  return (
    a.noContextFiles === b.noContextFiles &&
    a.noExtensions === b.noExtensions &&
    a.noMcp === b.noMcp
  );
}

export function looksLikeUnsupportedPiFlagError(stderr: string): boolean {
  if (stderr.trim().length === 0) {
    return false;
  }
  return (
    /(?:unknown|unrecognized|invalid|unexpected)\s+(?:option|flag|argument|switch)/i.test(stderr) ||
    /(?:--no-mcp|-nc|--no-context-files|-ne|--no-extensions)/i.test(stderr)
  );
}

export function probePiSupportedFlags(params: {
  readonly flagCache: Map<string, PiSupportedFlags>;
  readonly binary: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly attempted: PiSupportedFlags;
}): Promise<PiSupportedFlags> {
  const cached = params.flagCache.get(params.binary);
  if (cached !== undefined && !piFlagsEqual(cached, params.attempted)) {
    return Promise.resolve(cached);
  }
  return new Promise<PiSupportedFlags>((resolve) => {
    const target = resolveSpawnTarget(params.binary, ['--help'], params.env);
    execFile(
      target.command,
      [...target.args],
      {
        cwd: params.cwd,
        env: params.env,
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
        if (piFlagsEqual(next, params.attempted)) {
          next = { noContextFiles: null, noExtensions: null, noMcp: false };
        }
        params.flagCache.set(params.binary, next);
        resolve(next);
      },
    ).stdin?.end();
  });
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

  const modelArgs =
    req.model !== undefined ? ['--model', assertSafeCliFlagValue(req.model, 'model')] : [];
  const clampedPiThinking = req.reasoningEffort === 'ultra' ? 'max' : req.reasoningEffort;
  const thinkingArgs =
    clampedPiThinking !== undefined
      ? ['--thinking', assertSafeCliFlagValue(clampedPiThinking, 'reasoningEffort')]
      : [];
  const systemPromptArgs =
    req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0
      ? [
          '--append-system-prompt',
          assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', {
            allowLeadingDash: true,
            allowMultiline: true,
          }),
        ]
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

export function ensurePlannerPiMcpConfigIfMissing(req: DriverTurnRequest, plan: PiTurnPlan): void {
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
            req.reasoningEffort === 'ultra' ? 'max' : req.reasoningEffort,
            'reasoningEffort',
          ),
        ]
      : []),
    ...(req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0
      ? [
          '--append-system-prompt',
          assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', {
            allowLeadingDash: true,
            allowMultiline: true,
          }),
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
      /^(?:PI|FAKE|OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|OPENROUTER|DEEPSEEK|GROQ|MISTRAL|XAI|AWS|VERTEX)_/.test(
        key,
      ) ||
      /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BASE_URL|ENDPOINT|SECRET)$/i.test(key)
    ) {
      picked[key] = val;
    }
  }
  return picked;
}

export function computePiPoolFingerprint(opts: {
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
    ...(opts.req.allowedMcpTools !== undefined
      ? { allowedMcpTools: opts.req.allowedMcpTools }
      : {}),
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

export async function listPiModels(
  binary: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string[]> {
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
