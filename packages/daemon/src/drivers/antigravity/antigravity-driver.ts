import { execFileSync } from 'node:child_process';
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
  type ReasoningEffort,
} from '@agent-delegate/contracts';
import type { SandboxMounter, WorkspaceBaseline } from '../../sandbox/index.js';
import type { ManagedExitResult, ProcessSupervisor } from '../../supervisor/index.js';
import type { JsonRpcNotification, JsonRpcServerRequest } from '../codex/jsonrpc-lines.js';
import { JsonRpcRequestError } from '../codex/jsonrpc-lines.js';
import { withProcessSpawnObserver, type DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import { runProbeCommand } from '../_shared/driver-utils.js';
import {
  type AgentDriver,
  AsyncEventQueue,
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  classifyTurnFailure,
  computeSessionProcessFingerprint,
  createCanonicalEvent,
  type DriverImageAttachment,
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  evaluatePermissionPolicy,
  type PermissionBroker,
  type PermissionPolicyContext,
  type PooledSessionProcess,
  resolveAdapterBinary,
  SessionProcessPool,
} from '../core/index.js';
import {
  type AcpContentBlock,
  type AcpMcpServer,
  type AcpSessionConfigOption,
  AntigravityAcpClient,
} from './antigravity-acp-client.js';
import {
  type AcpMapperState,
  accumulateAcpUsage,
  createAcpMapperState,
  extractAcpPermissionOptions,
  isAntigravityMcpSchemaReadPath,
  mapAcpSessionUpdate,
  pickAcpPermissionOutcome,
  resolveAcpToolCallName,
  unwrapAntigravityMcpToolCall,
} from './antigravity-event-mapper.js';

export const ANTIGRAVITY_DRIVER_CAPABILITIES: Readonly<DriverCapabilities> =
  DEFAULT_DRIVER_CAPABILITIES.antigravity;

export const HOST_ANTIGRAVITY_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_APP_DATA_DIR',
  'ANTIGRAVITY_USER_DATA_DIR',
  'ANTIGRAVITY_PLUGIN_SHIM_DIR',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_LS_VERSION',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CREDENTIAL_SCOPE',
  'ANTIGRAVITY_GEMINI_DIR',
  'ANTIGRAVITY_CONFIG_REL_DIR',
  'ANTIGRAVITY_DISABLE_LEGACY_PLUGIN_OAUTH_FALLBACK',
  'ANTIGRAVITY_USE_REMOTE_PLUGIN_OAUTH',
  'AGY_BROWSER_ACTIVE_PORT_FILE',
  'AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP',
]);

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 3000;
const WININET_PROXY_CACHE_TTL_MS = 60_000;
const REQUIRED_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1'] as const;

let cachedWinInetProxy: { readonly value: string | null; readonly fetchedAtMs: number } | null = null;

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathVal = env['PATH'] ?? env['Path'] ?? '';
  if (pathVal.trim().length === 0) {
    return null;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const extensions =
    platform === 'win32'
      ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];
  const hasExt = platform === 'win32' && /\.[A-Za-z0-9]+$/.test(name);

  for (const rawDir of pathVal.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (dir.length === 0) {
      continue;
    }
    if (hasExt || platform !== 'win32') {
      const candidate = path.join(dir, name);
      if (isExistingFile(candidate)) {
        return candidate;
      }
      continue;
    }
    for (const ext of extensions) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Resolves the executable path for Google Antigravity CLI (`agy`) with precedence:
 * 1. Explicit `opts.binaryPath`
 * 2. `AGENT_DELEGATE_ANTIGRAVITY_BIN`
 * 3. `AGENT_DELEGATE_AGY_BIN`
 * 4. `agy` found on `PATH`
 * 5. Standard install locations (`~/.gemini/bin/agy[.exe]`, `%LOCALAPPDATA%/agy/bin/agy.exe`, `~/.local/bin/agy`)
 * 6. Fallback `'agy'`
 */
export function resolveAntigravityBinary(opts?: {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly platform?: NodeJS.Platform;
}): string {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const home = opts?.userHomeDir ?? env['USERPROFILE'] ?? env['HOME'] ?? os.homedir();

  if (opts?.binaryPath !== undefined && opts.binaryPath.trim().length > 0) {
    return resolveAdapterBinary('antigravity', { binaryPath: opts.binaryPath, env }).binary;
  }

  const explicitPrimary = env['AGENT_DELEGATE_ANTIGRAVITY_BIN']?.trim();
  if (explicitPrimary && explicitPrimary.length > 0) {
    return resolveAdapterBinary('antigravity', { env }).binary;
  }

  const explicitAlias = env['AGENT_DELEGATE_AGY_BIN']?.trim();
  if (explicitAlias && explicitAlias.length > 0) {
    return explicitAlias;
  }

  const onPath = findExecutableOnPath('agy', env, platform);
  if (onPath !== null) {
    return onPath;
  }

  const candidates =
    platform === 'win32'
      ? [
          path.join(home, '.gemini', 'bin', 'agy.exe'),
          path.join(
            env['LOCALAPPDATA']?.trim() || path.join(home, 'AppData', 'Local'),
            'agy',
            'bin',
            'agy.exe',
          ),
        ]
      : [
          path.join(home, '.gemini', 'bin', 'agy'),
          path.join(home, '.local', 'bin', 'agy'),
        ];

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }

  return 'agy';
}

function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  // WinINET supports `http=127.0.0.1:7897;https=127.0.0.1:7897` format.
  if (trimmed.includes('=')) {
    const parts = trimmed.split(';');
    for (const prefix of ['https=', 'http=']) {
      const hit = parts.find((p) => p.trim().toLowerCase().startsWith(prefix));
      if (hit !== undefined) {
        const val = hit.trim().slice(prefix.length).trim();
        if (val.length > 0) {
          return normalizeProxyUrl(val);
        }
      }
    }
    return null;
  }
  return `http://${trimmed}`;
}

export function detectWin32SystemProxyUrl(nowMs: number = Date.now()): string | null {
  if (process.platform !== 'win32') {
    return null;
  }
  if (cachedWinInetProxy !== null && nowMs - cachedWinInetProxy.fetchedAtMs < WININET_PROXY_CACHE_TTL_MS) {
    return cachedWinInetProxy.value;
  }
  let resolved: string | null = null;
  try {
    const output = execFileSync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      ],
      {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const enabledMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(output);
    const enabled = enabledMatch !== null && Number.parseInt(enabledMatch[1]!, 16) === 1;
    if (enabled) {
      const serverMatch = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(output);
      if (serverMatch?.[1] !== undefined) {
        resolved = normalizeProxyUrl(serverMatch[1]);
      }
    }
  } catch {
    resolved = null;
  }
  cachedWinInetProxy = { value: resolved, fetchedAtMs: nowMs };
  return resolved;
}

function mergeNoProxy(existing: string | undefined): string {
  const entries = (existing ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const seen = new Set(entries.map((e) => e.toLowerCase()));
  for (const required of REQUIRED_NO_PROXY_ENTRIES) {
    if (!seen.has(required)) {
      entries.push(required);
      seen.add(required);
    }
  }
  return entries.join(',');
}

/**
 * Builds a sanitized child environment for `agy`:
 * - Strips internal host Antigravity App env vars so spawning from inside Antigravity never cross-wires state.
 * - On Windows (when using the real host home and no proxy env vars are already set), inherits the
 *   Windows WinINET system proxy so `agy` can reach Google OAuth/APIs.
 * - Always ensures `NO_PROXY` / `no_proxy` bypass loopback (`127.0.0.1,localhost,::1`) for daemon `/mcp`.
 */
export function buildAntigravityChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  opts?: {
    readonly userHomeDir?: string;
    readonly platform?: NodeJS.Platform;
    readonly detectSystemProxy?: () => string | null;
  },
): NodeJS.ProcessEnv {
  const platform = opts?.platform ?? process.platform;
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== 'string') {
      continue;
    }
    if (HOST_ANTIGRAVITY_ENV_KEYS.has(k) || HOST_ANTIGRAVITY_ENV_KEYS.has(k.toUpperCase())) {
      continue;
    }
    out[k] = v;
  }

  const effectiveHome = opts?.userHomeDir ?? out['USERPROFILE'] ?? out['HOME'] ?? os.homedir();
  const isHostHome = path.resolve(effectiveHome) === path.resolve(os.homedir());
  const hasExplicitProxy = Boolean(
    out['HTTP_PROXY']?.trim() ||
      out['http_proxy']?.trim() ||
      out['HTTPS_PROXY']?.trim() ||
      out['https_proxy']?.trim(),
  );

  if (platform === 'win32' && !hasExplicitProxy && (isHostHome || opts?.detectSystemProxy !== undefined)) {
    const proxyUrl = (opts?.detectSystemProxy ?? detectWin32SystemProxyUrl)();
    if (proxyUrl !== null && proxyUrl.length > 0) {
      out['HTTP_PROXY'] = proxyUrl;
      out['HTTPS_PROXY'] = proxyUrl;
      out['http_proxy'] = proxyUrl;
      out['https_proxy'] = proxyUrl;
    }
  }

  const mergedNoProxy = mergeNoProxy(out['NO_PROXY'] ?? out['no_proxy']);
  out['NO_PROXY'] = mergedNoProxy;
  out['no_proxy'] = mergedNoProxy;
  return out;
}

/**
 * Parses model slugs from `agy models` stdout (e.g. `gemini-4-neon-xhigh  Gemini Neon (XHigh)`).
 */
export function parseAgyModelsOutput(stdout: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (/^(?:fetching|available|error|warning|usage|please\s+sign\s+in|note:|model\s+id)/i.test(line)) {
      continue;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9._:/-]{1,120})(?:\s{2,}.*|\t.*)?$/.exec(line);
    if (match?.[1] !== undefined) {
      const slug = match[1];
      if (!seen.has(slug)) {
        seen.add(slug);
        models.push(slug);
      }
    }
  }
  return models;
}

function readAntigravityCliSettings(home: string): {
  readonly modelProvider: string | null;
  readonly model: string | null;
} {
  const settingsPath = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { modelProvider: null, model: null };
    }
    const rec = parsed as Record<string, unknown>;
    return {
      modelProvider: typeof rec['modelProvider'] === 'string' ? rec['modelProvider'].trim() : null,
      model: typeof rec['model'] === 'string' && rec['model'].trim().length > 0 ? rec['model'].trim() : null,
    };
  } catch {
    return { modelProvider: null, model: null };
  }
}

function isAuthErrorText(text: string): boolean {
  return /please\s+sign\s+in|authentication\s+required|not\s+logged\s+in|you\s+are\s+not\s+logged|unauthenticated|-32000/i.test(
    text,
  );
}

function buildAcpMcpServers(req: DriverTurnRequest): AcpMcpServer[] {
  if (req.disableAllTools === true) {
    return [];
  }
  const servers: AcpMcpServer[] = [];
  const seenNames = new Set<string>();

  if (req.mcpConfigPath !== undefined && isExistingFile(req.mcpConfigPath)) {
    try {
      const raw = fs.readFileSync(req.mcpConfigPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const mcpServers = (parsed as Record<string, unknown>)['mcpServers'];
        if (typeof mcpServers === 'object' && mcpServers !== null && !Array.isArray(mcpServers)) {
          for (const [name, rawEntry] of Object.entries(mcpServers as Record<string, unknown>)) {
            if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
              continue;
            }
            const entry = rawEntry as Record<string, unknown>;
            const type = typeof entry['type'] === 'string' ? entry['type'] : '';
            if (type === 'http' || typeof entry['url'] === 'string') {
              const url = typeof entry['url'] === 'string' ? entry['url'].trim() : '';
              if (url.length === 0) {
                continue;
              }
              const headersObj =
                typeof entry['headers'] === 'object' && entry['headers'] !== null && !Array.isArray(entry['headers'])
                  ? (entry['headers'] as Record<string, unknown>)
                  : {};
              const headers = Object.entries(headersObj)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => ({ name: k, value: v as string }));
              servers.push({ type: 'http', name, url, headers });
              seenNames.add(name);
            } else if (typeof entry['command'] === 'string' && entry['command'].trim().length > 0) {
              const args = Array.isArray(entry['args'])
                ? entry['args'].filter((a): a is string => typeof a === 'string')
                : [];
              const envObj =
                typeof entry['env'] === 'object' && entry['env'] !== null && !Array.isArray(entry['env'])
                  ? (entry['env'] as Record<string, unknown>)
                  : {};
              const env = Object.entries(envObj)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => ({ name: k, value: v as string }));
              // ACP v1 McpServerStdio carries NO `type` field.
              servers.push({ name, command: entry['command'].trim(), args, env });
              seenNames.add(name);
            }
          }
        }
      }
    } catch {
      // Fall through to direct mcpEndpointUrl injection below.
    }
  }

  if (
    !seenNames.has('agent-delegate') &&
    req.mcpEndpointUrl !== undefined &&
    req.mcpEndpointUrl.trim().length > 0 &&
    req.sessionMcpToken !== undefined &&
    req.sessionMcpToken.trim().length > 0
  ) {
    servers.push({
      type: 'http',
      name: 'agent-delegate',
      url: req.mcpEndpointUrl.trim(),
      headers: [{ name: 'Authorization', value: `Bearer ${req.sessionMcpToken.trim()}` }],
    });
  }

  return servers;
}

function buildAcpPromptBlocks(
  prompt: string,
  images?: readonly DriverImageAttachment[],
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  if (images !== undefined && images.length > 0) {
    for (const img of images) {
      const data = fs.readFileSync(img.filePath).toString('base64');
      blocks.push({ type: 'image', mimeType: img.mimeType, data });
    }
  }
  blocks.push({ type: 'text', text: prompt });
  return blocks;
}

function resolveMatchingThoughtLevel(
  desired: ReasoningEffort,
  configOptions: readonly AcpSessionConfigOption[],
): string | null {
  const opt = configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
  if (opt === undefined || opt.options.length === 0) {
    return desired === 'ultra' ? 'max' : desired;
  }
  const available = new Set(opt.options.map((o) => o.value));
  if (available.has(desired)) {
    return desired;
  }
  const fallbacks: Readonly<Record<ReasoningEffort, readonly string[]>> = {
    low: ['low', 'medium'],
    medium: ['medium', 'low', 'high'],
    high: ['high', 'medium', 'xhigh'],
    xhigh: ['xhigh', 'max', 'high'],
    max: ['max', 'xhigh', 'high'],
    ultra: ['max', 'xhigh', 'high'],
  };
  for (const candidate of fallbacks[desired]) {
    if (available.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

class AntigravityPersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly client: AntigravityAcpClient;
  readonly acpSessionId: string;
  readonly configOptions: readonly AcpSessionConfigOption[];
  readonly systemPromptInjected: boolean;

  constructor(
    fingerprint: string,
    client: AntigravityAcpClient,
    acpSessionId: string,
    configOptions: readonly AcpSessionConfigOption[],
    systemPromptInjected: boolean,
  ) {
    this.fingerprint = fingerprint;
    this.client = client;
    this.acpSessionId = acpSessionId;
    this.configOptions = configOptions;
    this.systemPromptInjected = systemPromptInjected;
  }

  get processRunId(): string {
    return this.client.runId;
  }

  get pid(): number | null {
    return this.client.pid;
  }

  get logPath(): string | null {
    return this.client.logPath;
  }

  get stderrPath(): string | null {
    return this.client.stderrPath;
  }

  isAlive(): boolean {
    return this.client.isAlive;
  }

  async close(): Promise<void> {
    this.client.clearTurnHandlers();
    await this.client.closeSession(this.acpSessionId).catch(() => {});
    await this.client.close(STOP_GRACE_MS);
  }
}

export interface AntigravityDriverOptions {
  readonly supervisor: Pick<ProcessSupervisor, 'spawnManaged'>;
  readonly mounter?: Pick<SandboxMounter, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly persistentSessionPool?: boolean;
  readonly persistentIdleTtlMs?: number;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly detectSystemProxy?: () => string | null;
}

interface ActiveTurnState {
  readonly req: DriverTurnRequest;
  readonly abortCtl: AbortController;
  client: AntigravityAcpClient | null;
  acpSessionId: string | null;
  abortRequested: boolean;
  timedOut: boolean;
}

export class AntigravityDriver implements AgentDriver {
  readonly adapterId = 'antigravity' as const;
  readonly capabilities = ANTIGRAVITY_DRIVER_CAPABILITIES;

  private readonly supervisor: Pick<ProcessSupervisor, 'spawnManaged'>;
  private readonly mounter: Pick<SandboxMounter, 'captureWorkspaceBaseline' | 'verifyAllowPaths'> | undefined;
  private readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string | undefined;
  private readonly now: () => string;
  private readonly persistentSessionPool: boolean;
  private readonly pool: SessionProcessPool<AntigravityPersistentProcess>;
  private readonly onProcessSpawned: DriverProcessSpawnListener | undefined;
  private readonly detectSystemProxy: (() => string | null) | undefined;
  private readonly inFlight = new Map<string, ActiveTurnState>();

  constructor(options: AntigravityDriverOptions) {
    this.onProcessSpawned = options.onProcessSpawned;
    this.supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    this.mounter = options.mounter;
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.persistentSessionPool = options.persistentSessionPool === true;
    this.pool = new SessionProcessPool<AntigravityPersistentProcess>({
      ...(options.persistentIdleTtlMs !== undefined ? { idleTtlMs: options.persistentIdleTtlMs } : {}),
    });
    this.detectSystemProxy = options.detectSystemProxy;
  }

  async probe(opts?: DriverProbeOptions): Promise<AdapterDoctorStatus> {
    const baseEnv = opts?.env ?? this.env;
    const home = opts?.userHomeDir ?? this.userHomeDir ?? baseEnv['USERPROFILE'] ?? baseEnv['HOME'] ?? os.homedir();
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const cwd = opts?.cwd ?? os.tmpdir();
    const binary = resolveAntigravityBinary({
      ...(opts?.binaryPath !== undefined ? { binaryPath: opts.binaryPath } : {}),
      env: baseEnv,
      userHomeDir: home,
    });
    const childEnv = buildAntigravityChildEnv(baseEnv, {
      userHomeDir: home,
      ...(this.detectSystemProxy !== undefined ? { detectSystemProxy: this.detectSystemProxy } : {}),
    });

    const versionRes = await runProbeCommand({
      binary,
      args: ['--version'],
      env: childEnv,
      cwd,
      timeoutMs,
    });
    if (!versionRes.ok) {
      return {
        adapterId: 'antigravity',
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        credentialSource: null,
        availableModels: [],
        capabilities: { ...this.capabilities },
        error: versionRes.error ?? `agy --version failed (${versionRes.code})`,
      };
    }

    const versionMatch = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(versionRes.stdout);
    const version = versionMatch?.[1] ?? firstNonEmptyLine(versionRes.stdout);
    const settings = readAntigravityCliSettings(home);

    const modelsRes = await runProbeCommand({
      binary,
      args: ['models'],
      env: childEnv,
      cwd,
      timeoutMs: Math.min(timeoutMs, 15_000),
    });

    const parsedModels = modelsRes.ok ? parseAgyModelsOutput(modelsRes.stdout) : [];
    const availableModels = [...parsedModels];
    if (settings.model !== null && !availableModels.includes(settings.model)) {
      availableModels.unshift(settings.model);
    }

    const hasGeminiApiKey =
      settings.modelProvider === 'gemini' &&
      typeof childEnv['GEMINI_API_KEY'] === 'string' &&
      childEnv['GEMINI_API_KEY'].trim().length > 0;
    const hasAdc = childEnv['AGY_ADC_AUTH']?.trim().toLowerCase() === 'true';

    let authStatus: AdapterDoctorStatus['authStatus'] = 'unknown';
    let credentialSource: string | null = null;
    let error: string | undefined;

    if (modelsRes.ok && parsedModels.length > 0) {
      authStatus = 'authenticated';
      credentialSource = hasGeminiApiKey
        ? 'env:GEMINI_API_KEY'
        : hasAdc
          ? 'env:AGY_ADC_AUTH'
          : 'cli:keyring';
    } else if (hasGeminiApiKey) {
      authStatus = 'authenticated';
      credentialSource = 'env:GEMINI_API_KEY';
    } else {
      const combined = `${modelsRes.stderr ?? ''}\n${modelsRes.stdout ?? ''}`.trim();
      if (isAuthErrorText(combined)) {
        authStatus = 'unauthenticated';
        if (
          /\b(?:eof|tls|ssl|handshake|timeout|timed out|econnrefused|econnreset|enotfound|proxy|network)\b/i.test(
            combined,
          )
        ) {
          error = firstNonEmptyLine(combined) ?? undefined;
        }
      } else if (!modelsRes.ok) {
        authStatus = 'unknown';
        error = firstNonEmptyLine(combined) ?? modelsRes.error ?? `agy models failed (${modelsRes.code})`;
      } else {
        authStatus = 'unknown';
      }
    }

    return {
      adapterId: 'antigravity',
      installed: true,
      executablePath: binary,
      version,
      authStatus,
      credentialSource,
      availableModels,
      capabilities: { ...this.capabilities },
      ...(error !== undefined ? { error } : {}),
    };
  }

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    assertSafeSessionId(req.sessionId);
    if (req.resumeNativeSessionId !== undefined) {
      assertSafeNativeSessionId(req.resumeNativeSessionId);
    }
    if (req.model !== undefined) {
      assertSafeCliFlagValue(req.model, 'model');
    }
    if (req.reasoningEffort !== undefined) {
      assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort');
    }

    const queue = new AsyncEventQueue<CanonicalAgentEvent>();
    const abortCtl = new AbortController();
    const state: ActiveTurnState = {
      req,
      abortCtl,
      client: null,
      acpSessionId: null,
      abortRequested: false,
      timedOut: false,
    };
    this.inFlight.set(req.runId, state);

    const onExternalAbort = (): void => {
      state.abortRequested = true;
      abortCtl.abort();
      if (state.client !== null && state.acpSessionId !== null) {
        void state.client.cancel(state.acpSessionId);
      }
    };
    if (req.signal !== undefined) {
      if (req.signal.aborted) {
        onExternalAbort();
      } else {
        req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const resultPromise = this.runTurn(req, queue, state).finally(() => {
      this.inFlight.delete(req.runId);
      if (req.signal !== undefined) {
        req.signal.removeEventListener('abort', onExternalAbort);
      }
      queue.complete();
    });

    return {
      runId: req.runId,
      sessionId: req.sessionId,
      adapterId: 'antigravity',
      events: queue,
      result: resultPromise,
      abort: async () => {
        state.abortRequested = true;
        abortCtl.abort();
        if (state.client !== null && state.acpSessionId !== null) {
          await state.client.cancel(state.acpSessionId);
        }
        await this.pool.evict(req.sessionId);
      },
      steer: async (prompt: string) => {
        if (state.client === null || state.acpSessionId === null || !state.client.isAlive) {
          throw new Error('Cannot steer: no active Antigravity ACP session.');
        }
        await state.client.prompt(
          state.acpSessionId,
          [{ type: 'text', text: prompt }],
          req.timeoutMs,
        );
      },
    };
  }

  async resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void> {
    this.broker.resolve(requestId, decision, reason);
  }

  async disposeSession(sessionId: string): Promise<void> {
    const safeSessionId = assertSafeSessionId(sessionId);
    for (const active of this.inFlight.values()) {
      if (active.req.sessionId === safeSessionId) {
        active.abortRequested = true;
        active.abortCtl.abort();
        if (active.client !== null && active.acpSessionId !== null) {
          await active.client.cancel(active.acpSessionId);
        }
      }
    }
    await this.pool.evict(safeSessionId);
  }

  async disposeAll(): Promise<void> {
    for (const active of this.inFlight.values()) {
      active.abortRequested = true;
      active.abortCtl.abort();
      if (active.client !== null && active.acpSessionId !== null) {
        void active.client.cancel(active.acpSessionId);
      }
    }
    await this.pool.disposeAll();
  }

  private async runTurn(
    req: DriverTurnRequest,
    queue: AsyncEventQueue<CanonicalAgentEvent>,
    state: ActiveTurnState,
  ): Promise<DriverTurnResult> {
    const startedAt = Date.now();
    const baseEnv = req.env ?? this.env;
    const home = this.userHomeDir ?? baseEnv['USERPROFILE'] ?? baseEnv['HOME'] ?? os.homedir();
    const binary = resolveAntigravityBinary({
      ...(req.binaryPath !== undefined ? { binaryPath: req.binaryPath } : {}),
      env: baseEnv,
      userHomeDir: home,
    });
    const childEnv = buildAntigravityChildEnv(baseEnv, {
      userHomeDir: home,
      ...(this.detectSystemProxy !== undefined ? { detectSystemProxy: this.detectSystemProxy } : {}),
    });
    const effectiveCwd = req.cwd ?? req.sandboxDir ?? os.tmpdir();
    const mcpServers = buildAcpMcpServers(req);
    const systemPromptHash =
      req.systemPrompt !== undefined
        ? crypto.createHash('sha256').update(req.systemPrompt, 'utf8').digest('hex')
        : '';
    const fingerprint = computeSessionProcessFingerprint({
      parts: {
        binary,
        cwd: effectiveCwd,
        mcpEndpointUrl: req.mcpEndpointUrl ?? null,
        sessionMcpToken: req.sessionMcpToken ?? null,
        mcpSessionRole: req.mcpSessionRole ?? null,
        readOnly: req.readOnly === true,
        disableAllTools: req.disableAllTools === true,
        workspaceBound: req.workspaceBound !== false,
        trustMode: req.trustMode ?? 'sandbox_smart',
        systemPromptHash,
        model: req.model ?? null,
        reasoningEffort: req.reasoningEffort ?? null,
        allowPaths: [...(req.allowPaths ?? [])],
        allowWholeWorkspace: req.allowWholeWorkspace === true,
        skillPaths: [...(req.skillPaths ?? [])],
      },
      configFilePaths: req.mcpConfigPath !== undefined ? [req.mcpConfigPath] : undefined,
    });

    const mapperState: AcpMapperState = createAcpMapperState({
      runId: req.runId,
      sessionId: req.sessionId,
      adapterId: 'antigravity',
      now: this.now,
    });

    const policyContext: PermissionPolicyContext = {
      ...(req.workspaceBound !== false ? { cwd: effectiveCwd } : {}),
      trustMode: req.trustMode ?? 'sandbox_smart',
      readOnly: req.readOnly === true,
      workspaceBound: req.workspaceBound !== false,
      disableAllTools: req.disableAllTools === true,
      interactiveApproval: true,
      ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
      ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
    };

    const allowMcpSchemaReads =
      req.allowedMcpTools !== undefined && req.allowedMcpTools.length > 0 && req.disableAllTools !== true;

    let transportClosedExit: ManagedExitResult | null = null;
    let transportClosed = false;
    let baseline: WorkspaceBaseline | null = null;
    let pooled: AntigravityPersistentProcess | null = null;
    let activeLogPath: string | null = null;
    let activeStderrPath: string | null = null;
    let reusedProcess = false;
    let keepWarm = false;
    let policyFailureKind: DriverTurnResult['policyFailureKind'];

    const attachHandlers = (client: AntigravityAcpClient): void => {
      client.setTurnHandlers({
        onNotification: (notification: JsonRpcNotification, frame) => {
          if (notification.method === 'session/update') {
            for (const ev of mapAcpSessionUpdate(notification.params, mapperState, frame)) {
              queue.push(ev);
            }
          }
        },
        onServerRequest: (request: JsonRpcServerRequest) => {
          void this.handleServerRequest({
            client,
            request,
            req,
            queue,
            policyContext,
            allowMcpSchemaReads,
            home,
            signal: state.abortCtl.signal,
            onPolicyDenied: () => {
              policyFailureKind = 'permission_denied';
            },
          });
        },
        onTransportClosed: (exit) => {
          transportClosed = true;
          transportClosedExit = exit;
        },
      });
    };

    const makeResult = (
      status: DriverTurnTerminalStatus,
      opts?: {
        readonly nativeSessionId?: string | null;
        readonly stopReason?: string;
        readonly errorMessage?: string;
        readonly failureReason?: DriverTurnResult['failureReason'];
        readonly outOfScopePaths?: readonly string[];
      },
    ): DriverTurnResult => {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const usage = mapperState.hasUsage
        ? {
            inputTokens: mapperState.inputTokens,
            outputTokens: mapperState.outputTokens,
            ...(mapperState.cachedInputTokens > 0
              ? { cachedInputTokens: mapperState.cachedInputTokens }
              : {}),
            ...(mapperState.reasoningTokens > 0
              ? { reasoningTokens: mapperState.reasoningTokens }
              : {}),
          }
        : undefined;
      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId: 'antigravity',
        status,
        nativeSessionId: opts?.nativeSessionId ?? pooled?.acpSessionId ?? state.acpSessionId ?? null,
        processRunId: pooled?.processRunId ?? `${req.runId}_acp`,
        logPath: activeLogPath ?? pooled?.logPath ?? null,
        stderrPath: activeStderrPath ?? pooled?.stderrPath ?? null,
        text: mapperState.accumulatedText,
        ...(opts?.stopReason !== undefined ? { stopReason: opts.stopReason } : {}),
        durationMs,
        exitCode: transportClosedExit?.exitCode ?? (status === 'completed' ? 0 : null),
        ...(opts?.failureReason !== undefined ? { failureReason: opts.failureReason } : {}),
        ...(opts?.errorMessage !== undefined ? { errorMessage: opts.errorMessage } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(opts?.outOfScopePaths !== undefined && opts.outOfScopePaths.length > 0
          ? { outOfScopePaths: opts.outOfScopePaths }
          : {}),
        ...(policyFailureKind !== undefined ? { policyFailureKind } : {}),
      };
    };

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        state.timedOut = true;
        state.abortCtl.abort();
        if (state.client !== null && state.acpSessionId !== null) {
          void state.client.cancel(state.acpSessionId);
        }
      }, req.timeoutMs);
    }

    try {
      if (this.mounter !== undefined && req.workspaceBound !== false && req.cwd !== undefined) {
        baseline = await this.mounter.captureWorkspaceBaseline(req.cwd, {
          requireGitRepo: false,
          ...(req.skipNestedGitScan !== undefined
            ? { skipNestedGitScan: req.skipNestedGitScan }
            : {}),
        });
      }

      if (this.persistentSessionPool && req.persistentSession !== false) {
        pooled = await this.pool.acquire(
          req.sessionId,
          fingerprint,
          (entry) =>
            req.resumeNativeSessionId === undefined ||
            entry.acpSessionId === req.resumeNativeSessionId,
        );
      }

      if (pooled !== null) {
        reusedProcess = true;
        const rotated = pooled.client.rotateLogs(req.runId);
        activeLogPath = rotated.logPath;
        activeStderrPath = rotated.stderrPath;
        try {
          this.onProcessSpawned?.({
            processRunId: pooled.client.runId,
            driverRunId: req.runId,
            logPath: rotated.logPath ?? '',
            stderrPath: rotated.stderrPath ?? '',
          });
        } catch {
          // Observer failures are isolated.
        }
        attachHandlers(pooled.client);
      } else {
        const client = new AntigravityAcpClient({
          supervisor: this.supervisor,
          runId: `${req.runId}_acp`,
          binary,
          cwd: effectiveCwd,
          env: childEnv,
          graceMs: STOP_GRACE_MS,
          onNotification: () => {},
          onServerRequest: () => {},
        });
        attachHandlers(client);
        state.client = client;

        await client.start();
        activeLogPath = client.logPath;
        activeStderrPath = client.stderrPath;

        let sessionInfo;
        if (req.resumeNativeSessionId !== undefined) {
          sessionInfo = await client.resumeOrLoadSession({
            sessionId: req.resumeNativeSessionId,
            cwd: effectiveCwd,
            mcpServers,
            ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
          });
        } else {
          sessionInfo = await client.newSession({
            cwd: effectiveCwd,
            mcpServers,
            ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
          });
        }

        // Always keep ACP mode in `default` so every tool call routes through session/request_permission.
        if (
          sessionInfo.availableModeIds.length === 0 ||
          sessionInfo.availableModeIds.includes('default')
        ) {
          await client.setMode(sessionInfo.sessionId, 'default').catch(() => {});
        }
        if (req.model !== undefined) {
          await client.setModel(sessionInfo.sessionId, req.model);
        }
        if (req.reasoningEffort !== undefined) {
          const thoughtLevel = resolveMatchingThoughtLevel(
            req.reasoningEffort,
            sessionInfo.configOptions,
          );
          if (thoughtLevel !== null) {
            await client.setConfigOption(sessionInfo.sessionId, 'thought_level', thoughtLevel).catch(() => {});
          }
        }

        pooled = new AntigravityPersistentProcess(
          fingerprint,
          client,
          sessionInfo.sessionId,
          sessionInfo.configOptions,
          sessionInfo.systemPromptInjected,
        );
        if (this.persistentSessionPool && req.persistentSession !== false) {
          await this.pool.register(req.sessionId, pooled);
        }
      }

      state.client = pooled.client;
      state.acpSessionId = pooled.acpSessionId;

      queue.push(
        createCanonicalEvent({
          type: 'turn_started',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: this.now(),
          adapterId: 'antigravity',
          nativeSessionId: pooled.acpSessionId,
        }),
      );

      if (state.abortRequested || state.timedOut) {
        const status = state.timedOut ? 'timed_out' : 'aborted';
        const reason = state.timedOut ? 'error' : 'aborted';
        const msg = state.timedOut ? 'Antigravity turn timed out.' : 'Turn aborted by user.';
        queue.push(
          createCanonicalEvent({
            type: 'turn_failed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: this.now(),
            reason,
            message: msg,
          }),
        );
        return makeResult(status, { failureReason: reason, errorMessage: msg });
      }

      const effectivePrompt =
        !reusedProcess &&
        !pooled.systemPromptInjected &&
        req.systemPrompt !== undefined &&
        req.systemPrompt.trim().length > 0
          ? `<system_instructions>\n${req.systemPrompt.trim()}\n</system_instructions>\n\n${req.prompt}`
          : req.prompt;

      const blocks = buildAcpPromptBlocks(effectivePrompt, req.images);
      const prevIn = mapperState.inputTokens;
      const prevOut = mapperState.outputTokens;
      const prevCached = mapperState.cachedInputTokens;
      const prevReasoning = mapperState.reasoningTokens;
      const promptRes = await pooled.client.prompt(pooled.acpSessionId, blocks, req.timeoutMs);
      await pooled.client.drainNotifications();
      accumulateAcpUsage(mapperState, promptRes.usage);
      if (
        mapperState.hasUsage &&
        (mapperState.inputTokens !== prevIn ||
          mapperState.outputTokens !== prevOut ||
          mapperState.cachedInputTokens !== prevCached ||
          mapperState.reasoningTokens !== prevReasoning)
      ) {
        queue.push(
          createCanonicalEvent({
            type: 'usage_updated',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: this.now(),
            inputTokens: mapperState.inputTokens,
            outputTokens: mapperState.outputTokens,
            ...(mapperState.cachedInputTokens > 0
              ? { cachedInputTokens: mapperState.cachedInputTokens }
              : {}),
            ...(mapperState.reasoningTokens > 0
              ? { reasoningTokens: mapperState.reasoningTokens }
              : {}),
          }),
        );
      }

      if (state.timedOut) {
        const msg = `Antigravity turn timed out after ${req.timeoutMs}ms.`;
        queue.push(
          createCanonicalEvent({
            type: 'turn_failed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: this.now(),
            reason: 'error',
            message: msg,
          }),
        );
        return makeResult('timed_out', {
          stopReason: promptRes.stopReason,
          failureReason: 'error',
          errorMessage: msg,
        });
      }

      if (state.abortRequested || promptRes.stopReason === 'cancelled') {
        const msg = 'Turn aborted by user.';
        queue.push(
          createCanonicalEvent({
            type: 'turn_failed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: this.now(),
            reason: 'aborted',
            message: msg,
          }),
        );
        return makeResult('aborted', {
          stopReason: promptRes.stopReason,
          failureReason: 'aborted',
          errorMessage: msg,
        });
      }

      if (baseline !== null && this.mounter !== undefined && req.cwd !== undefined) {
        const allowWholeWorkspace =
          req.allowWholeWorkspace !== undefined
            ? req.allowWholeWorkspace === true &&
              req.readOnly !== true &&
              req.disableAllTools !== true
            : (req.allowPaths ?? []).length === 0 &&
              req.readOnly !== true &&
              req.disableAllTools !== true;
        const verification = await this.mounter.verifyAllowPaths(
          req.cwd,
          baseline,
          req.allowPaths ?? [],
          {
            readOnly: req.readOnly === true,
            allowWholeWorkspace,
            requireGitRepo: false,
            ...(req.skipNestedGitScan !== undefined
              ? { skipNestedGitScan: req.skipNestedGitScan }
              : {}),
          },
        );
        if (!verification.ok && verification.outOfScopePaths.length > 0) {
          const msg = `Out-of-scope file modifications detected: ${verification.outOfScopePaths.join(', ')}`;
          queue.push(
            createCanonicalEvent({
              type: 'turn_failed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: this.now(),
              reason: 'error',
              message: msg,
            }),
          );
          keepWarm = false;
          return makeResult('failed', {
            stopReason: promptRes.stopReason,
            failureReason: 'error',
            errorMessage: msg,
            outOfScopePaths: verification.outOfScopePaths,
          });
        }
      }

      keepWarm = this.persistentSessionPool && req.persistentSession !== false && pooled.isAlive();
      queue.push(
        createCanonicalEvent({
          type: 'turn_completed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: this.now(),
          nativeSessionId: pooled.acpSessionId,
          stopReason: promptRes.stopReason,
          durationMs: Math.max(0, Date.now() - startedAt),
        }),
      );
      return makeResult('completed', { stopReason: promptRes.stopReason });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const stderrTail = pooled?.client.stderrTail ?? state.client?.stderrTail ?? '';
      const failureReason = classifyTurnFailure({
        aborted: state.abortRequested,
        timedOut: state.timedOut,
        message: rawMessage,
        stderr: stderrTail,
        exitCode: (transportClosedExit as ManagedExitResult | null)?.exitCode ?? null,
      });
      const status: DriverTurnTerminalStatus = state.timedOut
        ? 'timed_out'
        : state.abortRequested
          ? 'aborted'
          : 'failed';
      const detail =
        transportClosed && stderrTail.trim().length > 0 && !rawMessage.includes(stderrTail.trim().slice(0, 40))
          ? `${rawMessage} (${firstNonEmptyLine(stderrTail) ?? stderrTail.trim().slice(0, 200)})`
          : err instanceof JsonRpcRequestError && err.rpcCode !== null
            ? `[ACP ${err.rpcCode}] ${rawMessage}`
            : rawMessage;

      queue.push(
        createCanonicalEvent({
          type: 'turn_failed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: this.now(),
          reason: failureReason,
          message: detail,
        }),
      );
      return makeResult(status, {
        failureReason,
        errorMessage: detail,
      });
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      this.broker.expirePendingForRun(req.runId, 'Antigravity turn ended.');
      if (pooled !== null) {
        pooled.client.clearTurnHandlers();
        if (this.persistentSessionPool && req.persistentSession !== false) {
          await this.pool.release(req.sessionId, pooled, keepWarm);
        } else {
          await pooled.close();
        }
      } else if (state.client !== null) {
        state.client.clearTurnHandlers();
        await state.client.close(STOP_GRACE_MS);
      }
    }
  }

  private async handleServerRequest(input: {
    readonly client: AntigravityAcpClient;
    readonly request: JsonRpcServerRequest;
    readonly req: DriverTurnRequest;
    readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
    readonly policyContext: PermissionPolicyContext;
    readonly allowMcpSchemaReads: boolean;
    readonly home: string;
    readonly signal: AbortSignal;
    readonly onPolicyDenied: () => void;
  }): Promise<void> {
    const { client, request, req, queue, policyContext, allowMcpSchemaReads, home, signal } = input;
    if (request.method !== 'session/request_permission') {
      await client.respondError(request.id, -32601, `Unsupported client method: ${request.method}`);
      return;
    }

    const toolCall =
      typeof request.params['toolCall'] === 'object' &&
      request.params['toolCall'] !== null &&
      !Array.isArray(request.params['toolCall'])
        ? (request.params['toolCall'] as Record<string, unknown>)
        : {};
    const options = extractAcpPermissionOptions(request.params['options']);
    const rawToolName = resolveAcpToolCallName(toolCall);
    const rawInput = toolCall['rawInput'];
    const unwrapped = unwrapAntigravityMcpToolCall(rawToolName, rawInput);

    let decision = evaluatePermissionPolicy({
      toolName: unwrapped.effectiveToolName,
      rawInput: unwrapped.effectiveInput,
      context: policyContext,
    });

    if (
      decision.decision !== 'allow' &&
      allowMcpSchemaReads &&
      (decision.category === 'read' || decision.category === 'search') &&
      decision.targetPaths.length > 0 &&
      decision.targetPaths.every((tp) => isAntigravityMcpSchemaReadPath(tp, home))
    ) {
      await client.respondPermission(request.id, pickAcpPermissionOutcome(options, 'allow_once'));
      return;
    }

    if (decision.decision === 'allow') {
      await client.respondPermission(request.id, pickAcpPermissionOutcome(options, 'allow_once'));
      return;
    }

    if (decision.decision === 'deny') {
      input.onPolicyDenied();
      await client.respondPermission(request.id, pickAcpPermissionOutcome(options, 'deny'));
      return;
    }

    const description =
      decision.command !== undefined && decision.command.length > 0
        ? `Execute ${unwrapped.effectiveToolName}: ${decision.command}`
        : decision.targetPaths.length > 0
          ? `Invoke ${unwrapped.effectiveToolName} on ${decision.targetPaths.join(', ')}`
          : `Invoke tool ${unwrapped.effectiveToolName}`;

    const outcome = await this.broker.requestApproval({
      runId: req.runId,
      sessionId: req.sessionId,
      adapterId: 'antigravity',
      toolName: unwrapped.effectiveToolName,
      category: decision.category,
      description,
      targetPaths: decision.targetPaths,
      ...(decision.command !== undefined ? { command: decision.command } : {}),
      rawInput: unwrapped.effectiveInput,
      processRunId: client.runId,
      workspaceId: req.workspaceId ?? null,
      channelId: req.channelId ?? null,
      subtaskId: req.subtaskId ?? null,
      agentId: req.agentId ?? null,
      onEvent: (ev) => {
        queue.push(ev);
      },
      signal,
    });

    if (outcome.decision === 'deny' || outcome.expired) {
      input.onPolicyDenied();
    }
    await client.respondPermission(request.id, pickAcpPermissionOutcome(options, outcome.decision));
  }
}
