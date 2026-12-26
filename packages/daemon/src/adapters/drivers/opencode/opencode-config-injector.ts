import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterDoctorStatus,
  CanonicalAgentEvent,
  DriverCapabilities,
} from '@agent-delegate/contracts';
import { DEFAULT_TRUST_MODE } from '@agent-delegate/contracts';
import { getErrnoCode, readJsoncFileSafe } from '../../../config/index.js';
import {
  assertSafeCliFlagValue,
  buildSafeResumeArgs,
} from '../../../domain/runs/session-and-failure-policy.js';
import { categorizeTool, extractToolTargets } from '../../../domain/tools/tool-categorizer.js';
import { runProbeCommand } from '../../../config/probe-runner.js';
import {
  type DriverProbeOptions,
  type DriverTurnRequest,
  resolveAdapterBinary,
} from '../core/types.js';
import { splitOpenCodeModelVariant } from './opencode-serve-client.js';
import type { OpenCodePermissionRecord } from './opencode-sse-mapper.js';

const OPENCODE_PROVIDER_API_KEY_ENVS = [
  'OPENCODE_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
] as const;

const OPENCODE_CONFIG_FILENAMES = ['opencode.jsonc', 'opencode.json'] as const;
const MAX_KEY_FILE_BYTES = 64 * 1024;

export function isOpenCodeBinaryMissing(
  err: unknown,
  exitCode: number | null,
  stderrTail: string,
): boolean {
  const code = getErrnoCode(err);
  if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') {
    return true;
  }
  if (err instanceof Error && /\b(ENOENT|EACCES|ENOTDIR)\b/.test(err.message)) {
    return true;
  }
  if (exitCode !== null && (exitCode === 127 || exitCode === 126)) {
    return true;
  }
  // systemd-run (Tier 1) reports a missing executable on ITS stderr and exits 1.
  if (/Failed to find executable/.test(stderrTail)) {
    return true;
  }
  return /subreaper-wrapper: (?:command not found|permission denied|failed to spawn)/.test(
    stderrTail,
  );
}

export function describeOpenCodeBinaryMissing(binary: string): string {
  return `OpenCode binary not found: "${binary}" (set AGENT_DELEGATE_OPENCODE_BIN)`;
}

/** `1.2.0 (fake-opencode)` -> `1.2.0`. */
function parseOpenCodeVersion(stdout: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(stdout);
  return match?.[1] ?? null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function openCodeConfigCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  const candidates: string[] = [];
  const envConfig = readNonEmptyString(env['OPENCODE_CONFIG']);
  if (envConfig !== null) {
    candidates.push(envConfig);
  }
  const dirs: string[] = [];
  const envConfigDir = readNonEmptyString(env['OPENCODE_CONFIG_DIR']);
  if (envConfigDir !== null) {
    dirs.push(envConfigDir);
  }
  const xdgConfig = readNonEmptyString(env['XDG_CONFIG_HOME']) ?? path.join(home, '.config');
  dirs.push(path.join(xdgConfig, 'opencode'));
  for (const dir of dirs) {
    for (const name of OPENCODE_CONFIG_FILENAMES) {
      candidates.push(path.join(dir, name));
    }
  }
  return candidates;
}

function keyFileHasContent(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_KEY_FILE_BYTES) {
      return false;
    }
    const buffer = Buffer.alloc(stat.size);
    const bytesRead = fs.readSync(fd, buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead).toString('utf8').trim().length > 0;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close
      }
    }
  }
}

function apiKeyResolves(
  value: unknown,
  env: NodeJS.ProcessEnv,
  configDir: string,
  home: string,
): boolean {
  const raw = readNonEmptyString(value);
  if (raw === null) {
    return false;
  }
  let sawPlaceholder = false;
  let allResolved = true;
  const literal = raw.replace(/\{([^{}]*)\}/g, (_whole, token: string) => {
    sawPlaceholder = true;
    const separator = token.indexOf(':');
    const kind = separator < 0 ? '' : token.slice(0, separator);
    const argument = separator < 0 ? '' : token.slice(separator + 1);
    if (kind === 'env') {
      if (argument.length === 0 || readNonEmptyString(env[argument]) === null) {
        allResolved = false;
      }
    } else if (kind === 'file') {
      if (argument.length === 0) {
        allResolved = false;
      } else {
        const target = argument.startsWith('~/')
          ? path.join(home, argument.slice(2))
          : path.resolve(configDir, argument);
        if (!keyFileHasContent(target)) {
          allResolved = false;
        }
      }
    } else {
      allResolved = false;
    }
    return '';
  });
  if (!allResolved) {
    return false;
  }
  if (/[{}]/.test(literal)) {
    return false;
  }
  return sawPlaceholder || literal.trim().length > 0;
}

function findInlineProviderApiKey(
  config: Record<string, unknown>,
  configPath: string,
  env: NodeJS.ProcessEnv,
  home: string,
): string | null {
  const providerMap = config['provider'];
  if (!isPlainRecord(providerMap)) {
    return null;
  }
  const configDir = path.dirname(configPath);
  for (const [providerId, providerVal] of Object.entries(providerMap)) {
    if (!isPlainRecord(providerVal)) {
      continue;
    }
    const options = providerVal['options'];
    if (isPlainRecord(options) && apiKeyResolves(options['apiKey'], env, configDir, home)) {
      return `${configPath}#provider:${providerId}.options.apiKey`;
    }
  }
  return null;
}

interface OpenCodeConfigEvidence {
  readonly configuredModel: string | null;
  readonly inlineApiKeySource: string | null;
}

function readOpenCodeConfigEvidence(env: NodeJS.ProcessEnv, home: string): OpenCodeConfigEvidence {
  let configuredModel: string | null = null;
  let inlineApiKeySource: string | null = null;
  const seen = new Set<string>();
  for (const candidate of openCodeConfigCandidates(env, home)) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    const parsed = readJsoncFileSafe(resolved);
    if (!isPlainRecord(parsed)) {
      continue;
    }
    if (configuredModel === null) {
      configuredModel = readNonEmptyString(parsed['model']);
    }
    if (inlineApiKeySource === null) {
      inlineApiKeySource = findInlineProviderApiKey(parsed, resolved, env, home);
    }
  }
  return { configuredModel, inlineApiKeySource };
}

export async function probeOpenCodeAdapter(params: {
  readonly opts: DriverProbeOptions;
  readonly defaultEnv: NodeJS.ProcessEnv;
  readonly defaultUserHomeDir: string | undefined;
  readonly defaultProbeMs: number;
  readonly capabilities: Readonly<DriverCapabilities>;
}): Promise<AdapterDoctorStatus> {
  const env = params.opts.env ?? params.defaultEnv;
  const resolved = resolveAdapterBinary('opencode', {
    binaryPath: params.opts.binaryPath,
    env,
  });
  const base: AdapterDoctorStatus = {
    adapterId: 'opencode',
    installed: false,
    executablePath: null,
    version: null,
    authStatus: 'unknown',
    availableModels: [],
    capabilities: params.capabilities,
  };
  const probeRes = await runProbeCommand({
    binary: resolved.binary,
    args: ['--version'],
    env,
    cwd: params.opts.cwd ?? os.tmpdir(),
    timeoutMs: params.opts.timeoutMs ?? params.defaultProbeMs,
    maxBytes: 1024 * 1024,
  });
  if (!probeRes.ok) {
    return { ...base, error: `opencode --version failed: ${probeRes.error ?? probeRes.code}` };
  }
  const stdout = probeRes.stdout;
  const home = params.opts.userHomeDir ?? params.defaultUserHomeDir ?? os.homedir();
  const xdgData =
    typeof env['XDG_DATA_HOME'] === 'string' && env['XDG_DATA_HOME'].trim().length > 0
      ? env['XDG_DATA_HOME'].trim()
      : null;
  const xdgAuthPath = xdgData !== null ? path.join(xdgData, 'opencode', 'auth.json') : null;
  const defaultAuthPath = path.join(home, '.local', 'share', 'opencode', 'auth.json');
  let authStatus: AdapterDoctorStatus['authStatus'] = 'unknown';
  let credentialSource: string | undefined;
  if (xdgAuthPath !== null && fs.existsSync(xdgAuthPath)) {
    authStatus = 'authenticated';
    credentialSource = '$XDG_DATA_HOME/opencode/auth.json';
  } else if (fs.existsSync(defaultAuthPath)) {
    authStatus = 'authenticated';
    credentialSource = '~/.local/share/opencode/auth.json';
  } else {
    for (const envKey of OPENCODE_PROVIDER_API_KEY_ENVS) {
      const val = env[envKey];
      if (typeof val === 'string' && val.trim().length > 0) {
        authStatus = 'authenticated';
        credentialSource = `env:${envKey}`;
        break;
      }
    }
  }
  const configEvidence = readOpenCodeConfigEvidence(env, home);
  if (authStatus === 'unknown' && configEvidence.inlineApiKeySource !== null) {
    authStatus = 'authenticated';
    credentialSource = configEvidence.inlineApiKeySource;
  }
  const configuredModel = configEvidence.configuredModel;
  const availableModels = configuredModel !== null ? [configuredModel] : [];
  return {
    ...base,
    installed: true,
    executablePath: resolved.binary,
    version: parseOpenCodeVersion(stdout),
    authStatus,
    ...(credentialSource !== undefined ? { credentialSource } : {}),
    availableModels,
  };
}

export function buildOpenCodeRunArgs(
  resumeId: string | undefined,
  model: string | undefined,
  variant?: string,
  forkSession?: boolean,
  imagePaths?: readonly string[],
): string[] {
  const split = splitOpenCodeModelVariant(model);
  const effectiveModel = split.baseModel;
  const effectiveVariant = variant ?? split.variant;
  const fileArgs: string[] = [];
  if (imagePaths !== undefined && imagePaths.length > 0) {
    for (const imgPath of imagePaths) {
      fileArgs.push('-f', imgPath);
    }
  }
  return [
    'run',
    '--format',
    'json',
    ...(resumeId !== undefined ? buildSafeResumeArgs('opencode', resumeId) : []),
    ...(resumeId !== undefined && forkSession === true ? ['--fork'] : []),
    ...(effectiveModel !== undefined
      ? ['-m', assertSafeCliFlagValue(effectiveModel, 'model')]
      : []),
    ...(effectiveVariant !== undefined
      ? ['--variant', assertSafeCliFlagValue(effectiveVariant, 'variant')]
      : []),
    ...fileArgs,
  ];
}

const OPENCODE_RAW_PATH_METADATA_KEYS = [
  'filepath',
  'filePath',
  'file_path',
  'path',
  'target_file',
  'targetFile',
  'target_path',
  'targetPath',
  'parentDir',
  'directory',
  'dir',
  'files',
  'paths',
] as const;

export function buildOpenCodePermissionTrustInput(record: OpenCodePermissionRecord): {
  readonly toolName: string;
  readonly category: ReturnType<typeof categorizeTool>;
  readonly rawInput: Record<string, unknown>;
  readonly targetPaths: readonly string[];
  readonly cwdPaths: readonly string[];
  readonly command?: string;
} {
  const category =
    record.permission === 'external_directory' ? 'edit' : categorizeTool(record.permission);
  const rawInput: Record<string, unknown> = { ...(record.metadata ?? {}) };
  if (rawInput['filePath'] === undefined && rawInput['filepath'] !== undefined) {
    rawInput['filePath'] = rawInput['filepath'];
  }
  if (rawInput['directory'] === undefined && rawInput['parentDir'] !== undefined) {
    rawInput['directory'] = rawInput['parentDir'];
  }
  const rawPaths: string[] = [];
  for (const key of OPENCODE_RAW_PATH_METADATA_KEYS) {
    const val = rawInput[key];
    if (typeof val === 'string') {
      rawPaths.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          rawPaths.push(item);
        }
      }
    }
  }
  if (category !== 'bash' && record.patterns.length > 0) {
    rawPaths.push(...record.patterns);
  }
  if (rawPaths.length > 0) {
    rawInput['paths'] = rawPaths;
  }
  if (record.command.length > 0 && rawInput['command'] === undefined) {
    rawInput['command'] = record.command;
  }

  const extracted = extractToolTargets(record.permission, rawInput);
  const targetPaths = [...new Set([...record.targetPaths, ...extracted.targetPaths])];
  const command = record.command.length > 0 ? record.command : extracted.command;
  return {
    toolName: record.permission,
    category,
    rawInput,
    targetPaths,
    cwdPaths: extracted.cwdPaths,
    ...(command !== undefined ? { command } : {}),
  };
}

function hasObjectExternalDirectoryRuleInConfig(env?: NodeJS.ProcessEnv): boolean {
  const cfgPath = typeof env?.['OPENCODE_CONFIG'] === 'string' ? env['OPENCODE_CONFIG'].trim() : '';
  if (cfgPath.length === 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    const perm = parsed['permission'];
    if (typeof perm === 'object' && perm !== null && !Array.isArray(perm)) {
      const ext = (perm as Record<string, unknown>)['external_directory'];
      return typeof ext === 'object' && ext !== null && !Array.isArray(ext);
    }
  } catch {
    // Ignore missing or invalid config file.
  }
  return false;
}

/**
 * Computes `OPENCODE_PERMISSION` rules for non-interactive `opencode run` fallback
 * (`interactiveApproval: false`) matching the turn's trust mode and sandbox constraints.
 */
export function buildOpenCodeRunPermissionConfig(
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
  env?: NodeJS.ProcessEnv,
): Record<string, 'allow' | 'ask' | 'deny'> {
  if (req.disableAllTools === true) {
    return { '*': 'deny' };
  }
  if (req.workspaceBound === false) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      read: 'deny',
      glob: 'deny',
      grep: 'deny',
      list: 'deny',
      external_directory: 'deny',
    };
  }
  if (req.readOnly === true) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      ...(hasObjectExternalDirectoryRuleInConfig(env)
        ? {}
        : { external_directory: 'deny' as const }),
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    };
  }
  const trustMode = req.trustMode ?? DEFAULT_TRUST_MODE;
  if (trustMode === 'strict') {
    return {
      edit: 'ask',
      write: 'ask',
      patch: 'ask',
      multiedit: 'ask',
      bash: 'ask',
      external_directory: 'ask',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    };
  }
  if (trustMode === 'full_trust') {
    return { '*': 'allow' };
  }
  return {
    edit: 'allow',
    write: 'allow',
    patch: 'allow',
    multiedit: 'allow',
    bash: 'allow',
    external_directory: 'ask',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
  };
}

export function buildOpenCodeRunEnv(
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    OPENCODE_PERMISSION: JSON.stringify(buildOpenCodeRunPermissionConfig(req, baseEnv)),
  };
}

const OPENCODE_RUN_PERMISSION_REJECTION_PATTERNS: readonly RegExp[] = [
  /\bPermission(?:Rejected|Denied|Corrected)Error\b/i,
  /\buser rejected permission\b/i,
  /\bspecified a rule which prevents you from using this specific tool call\b/i,
  /\bpermission\b[\s\S]{0,60}\b(?:rejected|denied|blocked|prohibited|not allowed|unauthorized|required)\b/i,
  /\bsandbox\b[\s\S]{0,60}\b(?:rejected|denied|blocked|read-only|readonly|violation|not permitted)\b/i,
  /\b(?:EACCES|EPERM|EROFS)\b/,
  /\b(?:operation not permitted|access is denied|read-only file system)\b/i,
];

function stringifyToolOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (output === undefined || output === null) {
    return '';
  }
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

const OPENCODE_RUN_UNAVAILABLE_TOOL_PATTERN = /\bunavailable tool\s+['"]?([A-Za-z0-9_.:-]+)['"]?/i;

function isMutatingBlockedByPolicy(
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
): boolean {
  return (
    req.disableAllTools === true ||
    req.workspaceBound === false ||
    req.readOnly === true ||
    (req.trustMode ?? DEFAULT_TRUST_MODE) === 'strict'
  );
}

function isMutatingToolName(name: string): boolean {
  const cat = categorizeTool(name);
  return cat === 'edit' || cat === 'bash';
}

export function detectOpenCodeRunInvalidMutatingToolStart(
  ev: Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>,
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
): string | null {
  if (ev.toolName !== 'invalid' || !isMutatingBlockedByPolicy(req)) {
    return null;
  }
  if (typeof ev.input === 'object' && ev.input !== null && !Array.isArray(ev.input)) {
    const rec = ev.input as Record<string, unknown>;
    const attemptedTool = typeof rec['tool'] === 'string' ? rec['tool'].trim() : '';
    if (attemptedTool.length > 0 && isMutatingToolName(attemptedTool)) {
      const detail =
        typeof rec['error'] === 'string' && rec['error'].trim().length > 0
          ? rec['error'].trim()
          : `unavailable tool '${attemptedTool}'`;
      return `OpenCode run mutating tool "${attemptedTool}" blocked by permission/sandbox policy: ${detail}`;
    }
    if (typeof rec['error'] === 'string') {
      const match = OPENCODE_RUN_UNAVAILABLE_TOOL_PATTERN.exec(rec['error']);
      if (match?.[1] && isMutatingToolName(match[1])) {
        return `OpenCode run mutating tool "${match[1]}" blocked by permission/sandbox policy: ${rec['error'].trim()}`;
      }
    }
  }
  return null;
}

/**
 * Returns a truthful failure message when a mutating tool (`edit` or `bash`) in
 * `opencode run` fallback fails because of a permission or sandbox rejection,
 * while ignoring benign non-permission errors (such as `read` `ENOENT`).
 */
export function detectOpenCodeRunMutatingPermissionRejection(
  ev: Extract<CanonicalAgentEvent, { type: 'tool_call_finished' }>,
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
): string | null {
  const text = stringifyToolOutput(ev.output).trim();
  const mutatingBlockedByPolicy = isMutatingBlockedByPolicy(req);
  if (ev.toolName === 'invalid' && mutatingBlockedByPolicy) {
    const match = OPENCODE_RUN_UNAVAILABLE_TOOL_PATTERN.exec(text);
    if (match?.[1] && isMutatingToolName(match[1])) {
      return `OpenCode run mutating tool "${match[1]}" blocked by permission/sandbox policy: ${text}`;
    }
  }
  if (!ev.isError) {
    return null;
  }
  if (ev.category !== 'edit' && ev.category !== 'bash') {
    return null;
  }
  if (OPENCODE_RUN_PERMISSION_REJECTION_PATTERNS.some((re) => re.test(text))) {
    return `OpenCode run mutating tool "${ev.toolName}" rejected by permission/sandbox policy: ${text}`;
  }
  if (text.length === 0 && mutatingBlockedByPolicy) {
    return `OpenCode run mutating tool "${ev.toolName}" failed under restrictive permission policy (${req.trustMode ?? DEFAULT_TRUST_MODE}).`;
  }
  return null;
}
