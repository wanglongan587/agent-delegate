import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  type DriverCapabilities,
  type ReasoningEffort,
} from '@agent-delegate/contracts';
import {
  type DriverImageAttachment,
  type DriverTurnRequest,
  resolveAdapterBinary,
} from '../core/index.js';
import type {
  AcpContentBlock,
  AcpMcpServer,
  AcpSessionConfigOption,
} from './antigravity-acp-client.js';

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

const WININET_PROXY_CACHE_TTL_MS = 60_000;
const REQUIRED_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1'] as const;

let cachedWinInetProxy: { readonly value: string | null; readonly fetchedAtMs: number } | null =
  null;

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
      : [path.join(home, '.gemini', 'bin', 'agy'), path.join(home, '.local', 'bin', 'agy')];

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

function detectWin32SystemProxyUrl(nowMs: number = Date.now()): string | null {
  if (process.platform !== 'win32') {
    return null;
  }
  if (
    cachedWinInetProxy !== null &&
    nowMs - cachedWinInetProxy.fetchedAtMs < WININET_PROXY_CACHE_TTL_MS
  ) {
    return cachedWinInetProxy.value;
  }
  let resolved: string | null = null;
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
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

  if (
    platform === 'win32' &&
    !hasExplicitProxy &&
    (isHostHome || opts?.detectSystemProxy !== undefined)
  ) {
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

export function parseAgyModelsOutput(stdout: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (
      /^(?:fetching|available|error|warning|usage|please\s+sign\s+in|note:|model\s+id)/i.test(line)
    ) {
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

export function readAntigravityCliSettings(home: string): {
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
      model:
        typeof rec['model'] === 'string' && rec['model'].trim().length > 0
          ? rec['model'].trim()
          : null,
    };
  } catch {
    return { modelProvider: null, model: null };
  }
}

export function isAntigravityAuthErrorText(text: string): boolean {
  return /please\s+sign\s+in|authentication\s+required|not\s+logged\s+in|you\s+are\s+not\s+logged|unauthenticated|-32000/i.test(
    text,
  );
}

export function buildAcpMcpServers(req: DriverTurnRequest): AcpMcpServer[] {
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
                typeof entry['headers'] === 'object' &&
                entry['headers'] !== null &&
                !Array.isArray(entry['headers'])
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
                typeof entry['env'] === 'object' &&
                entry['env'] !== null &&
                !Array.isArray(entry['env'])
                  ? (entry['env'] as Record<string, unknown>)
                  : {};
              const env = Object.entries(envObj)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => ({ name: k, value: v as string }));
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

export function buildAcpPromptBlocks(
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

export function resolveMatchingThoughtLevel(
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

export function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}
