import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ADAPTER_IDS,
  type AdapterDoctorStatus,
  type AdapterId,
  DriversModelsResponseSchema,
  type DriversModelsResponse,
  type ModelProbeEngineEntry,
  type QuotaSnapshot,
  type ReadonlyEngineProbe,
  type ReasoningEffort,
  ReasoningEffortSchema,
} from '@agent-delegate/shared';
import { CLAUDE_CODE_KNOWN_MODELS } from '../drivers/claude-code/claude-code-driver.js';
import type { DriverRegistry } from '../drivers/core/driver-registry.js';
import { resolveAdapterBinary } from '../drivers/core/types.js';
import { splitOpenCodeModelVariant } from '../drivers/opencode/opencode-serve-client.js';
import { awaitAbortedProbes, runProbeCommand, withProbeAbortSignal } from '../drivers/_shared/driver-utils.js';
import { resolveWin32CommandPath } from '../supervisor/win32-spawn.js';
import type { CodexQuotaClient } from './codex-quota-client.js';
import type { DoctorService } from './doctor-service.js';

export const DEFAULT_MODEL_PROBE_CACHE_TTL_MS = 30_000;
export const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 4_000;
export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 800;

export interface ModelProbeServiceOptions {
  readonly registry: DriverRegistry;
  readonly doctorService?: DoctorService;
  readonly quotaClient?: CodexQuotaClient;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly fetchImpl?: typeof fetch;
  readonly probeTimeoutMs?: number;
  readonly localProbeTimeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly platform?: NodeJS.Platform;
}

export interface GetModelsOptions {
  readonly refresh?: boolean;
  readonly workspacePath?: string | null;
}

interface CacheEntry {
  readonly key: string;
  readonly expiresAtMs: number;
  readonly seq: number;
  readonly value: DriversModelsResponse;
}

const CLAUDE_SUPPORTED_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
const CODEX_SUPPORTED_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
const OPENCODE_SUPPORTED_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
const PI_SUPPORTED_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];

function readNonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExistingPath(targetPath: string): boolean {
  try {
    const st = fs.statSync(targetPath);
    return st.isFile() || st.isDirectory();
  } catch {
    return false;
  }
}

function pushUnique(target: string[], value: string | null | undefined): void {
  if (typeof value !== 'string') {
    return;
  }
  const trimmed = value.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

function parseReasoningEffortOrNull(value: unknown): ReasoningEffort | null {
  if (typeof value !== 'string') {
    return null;
  }
  const parsed = ReasoningEffortSchema.safeParse(value.trim().toLowerCase());
  return parsed.success ? parsed.data : null;
}

/**
 * String-literal-aware zero-dependency JSONC stripper for `opencode.jsonc`:
 * removes `//` line comments, `/* ... *\/` block comments, and trailing commas before `}` / `]`
 * while preserving URLs and comment-like tokens inside JSON string literals.
 */
export function stripJsoncCommentsAndTrailingCommas(input: string): string {
  const out: string[] = [];
  const len = input.length;
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < len) {
    const ch = input[i]!;

    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      i += 1;
      continue;
    }

    // Line comment //
    if (ch === '/' && i + 1 < len && input[i + 1] === '/') {
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && i + 1 < len && input[i + 1] === '*') {
      i += 2;
      while (i < len) {
        if (input[i] === '*' && i + 1 < len && input[i + 1] === '/') {
          i += 2;
          break;
        }
        if (input[i] === '\n') {
          out.push('\n');
        }
        i += 1;
      }
      continue;
    }

    // Trailing comma before } or ] (skipping whitespace & comments)
    if (ch === ',') {
      let j = i + 1;
      let isTrailing = false;
      while (j < len) {
        const next = input[j]!;
        if (next === ' ' || next === '\t' || next === '\n' || next === '\r') {
          j += 1;
          continue;
        }
        if (next === '/' && j + 1 < len && input[j + 1] === '/') {
          j += 2;
          while (j < len && input[j] !== '\n' && input[j] !== '\r') {
            j += 1;
          }
          continue;
        }
        if (next === '/' && j + 1 < len && input[j + 1] === '*') {
          j += 2;
          while (j < len) {
            if (input[j] === '*' && j + 1 < len && input[j + 1] === '/') {
              j += 2;
              break;
            }
            j += 1;
          }
          continue;
        }
        if (next === '}' || next === ']') {
          isTrailing = true;
        }
        break;
      }
      if (isTrailing) {
        i += 1;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function readJsonFileSafe(filePath: string, allowJsonc = false): unknown {
  try {
    if (!isExistingFile(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = allowJsonc ? stripJsoncCommentsAndTrailingCommas(raw) : raw;
    return JSON.parse(clean) as unknown;
  } catch {
    return null;
  }
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function stripTomlInlineComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

interface ParsedCodexToml {
  readonly model: string | null;
  readonly modelReasoningEffort: ReasoningEffort | null;
  readonly profileModels: readonly string[];
}

function parseCodexToml(raw: string): ParsedCodexToml {
  let currentSection = '';
  let model: string | null = null;
  let modelReasoningEffort: ReasoningEffort | null = null;
  const profileModels: string[] = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (line.length === 0) {
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch?.[1] !== undefined) {
      currentSection = sectionMatch[1].trim();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kvMatch) {
      continue;
    }
    const key = kvMatch[1]!;
    const value = unquoteTomlString(kvMatch[2]!);
    if (value.length === 0) {
      continue;
    }
    if (currentSection === '') {
      if (key === 'model' && model === null) {
        model = value;
      } else if (key === 'model_reasoning_effort' && modelReasoningEffort === null) {
        modelReasoningEffort = parseReasoningEffortOrNull(value);
      }
    } else if (currentSection.startsWith('profiles.') && key === 'model') {
      pushUnique(profileModels, value);
    }
  }

  return { model, modelReasoningEffort, profileModels };
}

function resolveExecutableLocation(
  binary: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (platform === 'win32') {
    return resolveWin32CommandPath(binary, env);
  }
  if (binary.includes('/')) {
    return binary;
  }
  const rawPath = env['PATH'] ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const candidate = path.join(trimmed, binary);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return binary;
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

function addVariant(
  map: Record<string, string[]>,
  baseModel: string,
  variant: string | undefined,
): void {
  if (typeof variant !== 'string') {
    return;
  }
  const trimmed = variant.trim();
  if (trimmed.length === 0) {
    return;
  }
  const list = (map[baseModel] ??= []);
  if (!list.includes(trimmed)) {
    list.push(trimmed);
  }
}

export class ModelProbeService {
  private readonly registry: DriverRegistry;
  private readonly doctorService?: DoctorService;
  private readonly quotaClient?: CodexQuotaClient;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly userHomeDir?: string;
  private readonly now: () => string;
  private readonly fetchImpl: typeof fetch;
  private readonly probeTimeoutMs: number;
  private readonly localProbeTimeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly platform: NodeJS.Platform;

  private cache: CacheEntry | null = null;
  private readonly inflight = new Map<string, Promise<DriversModelsResponse>>();
  private readonly inflightRefresh = new Map<string, Promise<DriversModelsResponse>>();
  private probeSeq = 0;
  private disposed = false;
  private readonly disposalController = new AbortController();
  private readonly activeProbeSignals = new Set<AbortSignal>();
  private disposePromise: Promise<void> | null = null;

  constructor(options: ModelProbeServiceOptions) {
    this.registry = options.registry;
    if (options.doctorService !== undefined) {
      this.doctorService = options.doctorService;
      const doctorSignal =
        typeof (options.doctorService as { getDisposalSignal?: () => AbortSignal }).getDisposalSignal === 'function'
          ? (options.doctorService as { getDisposalSignal: () => AbortSignal }).getDisposalSignal()
          : undefined;
      if (doctorSignal !== undefined) {
        if (doctorSignal.aborted) {
          this.disposed = true;
          this.disposalController.abort();
        } else {
          doctorSignal.addEventListener(
            'abort',
            () => {
              this.disposed = true;
              this.disposalController.abort();
            },
            { once: true },
          );
        }
      }
    }
    if (options.quotaClient !== undefined) {
      this.quotaClient = options.quotaClient;
    }
    if (options.env !== undefined) {
      this.env = options.env;
    }
    if (options.userHomeDir !== undefined) {
      this.userHomeDir = options.userHomeDir;
    }
    this.now = options.now ?? (() => new Date().toISOString());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_MODEL_PROBE_TIMEOUT_MS;
    this.localProbeTimeoutMs = Math.min(
      options.localProbeTimeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
      DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
    );
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_MODEL_PROBE_CACHE_TTL_MS;
    this.platform = options.platform ?? process.platform;
  }

  getCachedModels(): DriversModelsResponse | null {
    return this.cache?.value ?? null;
  }

  clearCache(): void {
    this.cache = null;
  }

  /**
   * Aborts any in-flight model/CLI/quota probe child trees synchronously and awaits
   * bounded reaping so shutdown never leaks orphan probe subprocesses.
   */
  dispose(): Promise<void> {
    this.disposed = true;
    this.disposalController.abort();
    if (this.disposePromise !== null) {
      return this.disposePromise;
    }
    const signals = Array.from(this.activeProbeSignals);
    const pending = [...this.inflight.values(), ...this.inflightRefresh.values()];
    this.disposePromise = Promise.allSettled([
      ...signals.map((sig) => awaitAbortedProbes(sig, 2000)),
      ...pending,
    ]).then(() => {});
    return this.disposePromise;
  }

  async getModels(opts: GetModelsOptions = {}): Promise<DriversModelsResponse> {
    const workspacePath =
      typeof opts.workspacePath === 'string' && opts.workspacePath.trim().length > 0
        ? path.resolve(opts.workspacePath.trim())
        : null;
    const cacheKey = workspacePath ?? '';
    const refresh = opts.refresh === true;

    if (!refresh && this.cache !== null && this.cache.key === cacheKey && Date.now() < this.cache.expiresAtMs) {
      return DriversModelsResponseSchema.parse({
        ...this.cache.value,
        cached: true,
      });
    }

    if (this.disposed) {
      return this.runFullProbe(workspacePath, this.disposalController.signal);
    }

    const inflightMap = refresh ? this.inflightRefresh : this.inflight;
    const existing = inflightMap.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }

    const probeController = new AbortController();
    const onDisposeAbort = (): void => {
      probeController.abort();
    };
    if (this.disposalController.signal.aborted) {
      probeController.abort();
    } else {
      this.disposalController.signal.addEventListener('abort', onDisposeAbort, { once: true });
    }
    this.activeProbeSignals.add(probeController.signal);

    const seq = ++this.probeSeq;
    const promise = withProbeAbortSignal(probeController.signal, () =>
      this.runFullProbe(workspacePath, probeController.signal),
    )
      .then((response) => {
        if (!probeController.signal.aborted && (this.cache === null || seq >= this.cache.seq)) {
          this.cache = {
            key: cacheKey,
            expiresAtMs: Date.now() + this.cacheTtlMs,
            seq,
            value: response,
          };
        }
        return response;
      })
      .finally(() => {
        this.disposalController.signal.removeEventListener('abort', onDisposeAbort);
        this.activeProbeSignals.delete(probeController.signal);
        if (inflightMap.get(cacheKey) === promise) {
          inflightMap.delete(cacheKey);
        }
      });

    inflightMap.set(cacheKey, promise);
    return promise;
  }

  private resolvePaths(): {
    readonly env: NodeJS.ProcessEnv;
    readonly home: string;
    readonly appDataDir: string;
    readonly xdgDataHome: string;
    readonly xdgConfigHome: string;
  } {
    const env = this.env ?? process.env;
    const home = this.userHomeDir ?? os.homedir();
    const appDataDir = readNonEmptyEnv(env, 'APPDATA') ?? path.join(home, 'AppData', 'Roaming');
    const xdgDataHome = readNonEmptyEnv(env, 'XDG_DATA_HOME') ?? path.join(home, '.local', 'share');
    const xdgConfigHome = readNonEmptyEnv(env, 'XDG_CONFIG_HOME') ?? path.join(home, '.config');
    return { env, home, appDataDir, xdgDataHome, xdgConfigHome };
  }

  private async runFullProbe(
    workspacePath: string | null,
    signal: AbortSignal,
  ): Promise<DriversModelsResponse> {
    const paths = this.resolvePaths();
    const probedAt = this.now();

    const [engines, cursorProbe, antigravityProbe] = await Promise.all([
      Promise.all(
        ADAPTER_IDS.map((adapterId) =>
          this.probeAdapterEngine(adapterId, workspacePath, paths, probedAt, signal),
        ),
      ),
      this.probeCursor(paths, probedAt, signal),
      this.probeAntigravity(paths, probedAt, signal),
    ]);

    return DriversModelsResponseSchema.parse({
      probedAt,
      cached: false,
      engines,
      readonlyIntegrations: [cursorProbe, antigravityProbe],
    });
  }

  private async probeDriverSafe(
    adapterId: AdapterId,
    includeQuota: boolean,
    paths: ReturnType<ModelProbeService['resolvePaths']>,
  ): Promise<AdapterDoctorStatus> {
    const driver = this.registry.get(adapterId);
    if (driver === undefined) {
      // Fallback to cached doctor report if available and driver isn't registered directly
      const cachedAdapter = this.doctorService?.getCachedReport()?.adapters.find((a) => a.adapterId === adapterId);
      if (cachedAdapter !== undefined) {
        return cachedAdapter;
      }
      return {
        adapterId,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        capabilities: {
          interactiveApproval: false,
          mcpStreamableHttp: false,
          mcpStdio: false,
          persistentProcess: false,
        },
        error: `No driver registered for adapter "${adapterId}".`,
      };
    }

    try {
      return await driver.probe({
        env: paths.env,
        userHomeDir: paths.home,
        timeoutMs: this.probeTimeoutMs,
        includeQuota,
      });
    } catch (err) {
      return {
        adapterId,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        capabilities: driver.capabilities,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async probeAdapterEngine(
    adapterId: AdapterId,
    workspacePath: string | null,
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
    signal: AbortSignal,
  ): Promise<ModelProbeEngineEntry> {
    switch (adapterId) {
      case 'claude-code':
        return this.probeClaudeCode(workspacePath, paths, probedAt);
      case 'codex':
        return this.probeCodex(paths, probedAt, signal);
      case 'opencode':
        return this.probeOpenCode(workspacePath, paths, probedAt, signal);
      case 'pi':
        return this.probePi(paths, probedAt);
    }
  }

  private async probeClaudeCode(
    workspacePath: string | null,
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
  ): Promise<ModelProbeEngineEntry> {
    const status = await this.probeDriverSafe('claude-code', false, paths);
    const configSources: string[] = [];
    const models: string[] = [];

    const claudeConfigDir =
      readNonEmptyEnv(paths.env, 'CLAUDE_CONFIG_DIR') ?? path.join(paths.home, '.claude');
    const candidateFiles = [path.join(claudeConfigDir, 'settings.json')];
    if (workspacePath !== null) {
      candidateFiles.push(path.join(workspacePath, '.claude', 'settings.json'));
      candidateFiles.push(path.join(workspacePath, '.claude', 'settings.local.json'));
    }

    let configuredModel: string | null = null;
    for (const filePath of candidateFiles) {
      if (isExistingFile(filePath)) {
        configSources.push(filePath);
        const parsed = readJsonFileSafe(filePath);
        if (isRecord(parsed)) {
          if (typeof parsed['model'] === 'string' && parsed['model'].trim().length > 0) {
            const m = parsed['model'].trim();
            configuredModel = m;
            pushUnique(models, m);
          }
          if (Array.isArray(parsed['models'])) {
            for (const entry of parsed['models']) {
              if (typeof entry === 'string') {
                pushUnique(models, entry);
              }
            }
          }
        }
      }
    }

    const envModel = readNonEmptyEnv(paths.env, 'ANTHROPIC_MODEL');
    if (envModel !== undefined) {
      pushUnique(models, envModel);
      if (configuredModel === null) {
        configuredModel = envModel;
      }
    }

    for (const m of status.availableModels) {
      pushUnique(models, m);
    }
    for (const m of CLAUDE_CODE_KNOWN_MODELS) {
      pushUnique(models, m);
    }

    return {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: status.installed,
      executablePath: status.executablePath,
      version: status.version,
      authStatus: status.authStatus,
      credentialSource: status.credentialSource ?? null,
      models,
      defaultModel: configuredModel ?? (status.installed ? (models[0] ?? null) : null),
      modelVariants: {},
      supportedEfforts: [...CLAUDE_SUPPORTED_EFFORTS],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources,
      quota: null,
      probedAt,
      error: status.error ?? null,
    };
  }

  private async probeCodex(
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
    signal: AbortSignal,
  ): Promise<ModelProbeEngineEntry> {
    const status = await this.probeDriverSafe('codex', true, paths);
    let quota: QuotaSnapshot | null = status.quota ?? null;
    if (quota === null && status.installed && !signal.aborted && this.quotaClient !== undefined) {
      try {
        quota = await this.quotaClient.fetchQuota({
          env: paths.env,
          userHomeDir: paths.home,
          timeoutMs: this.probeTimeoutMs,
          signal,
        });
      } catch {
        quota = null;
      }
    }

    const configSources: string[] = [];
    const models: string[] = [];
    const codexHome = readNonEmptyEnv(paths.env, 'CODEX_HOME') ?? path.join(paths.home, '.codex');

    const tomlFiles: string[] = [];
    const primaryConfig = path.join(codexHome, 'config.toml');
    if (isExistingFile(primaryConfig)) {
      tomlFiles.push(primaryConfig);
    }
    try {
      if (fs.existsSync(codexHome) && fs.statSync(codexHome).isDirectory()) {
        const extra = fs
          .readdirSync(codexHome)
          .filter((name) => name.endsWith('.config.toml'))
          .sort()
          .map((name) => path.join(codexHome, name));
        for (const p of extra) {
          if (!tomlFiles.includes(p) && isExistingFile(p)) {
            tomlFiles.push(p);
          }
        }
      }
    } catch {
      // Unreadable codexHome is non-fatal.
    }

    let topLevelModel: string | null = null;
    let parsedEffort: ReasoningEffort | null = null;
    for (const filePath of tomlFiles) {
      configSources.push(filePath);
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = parseCodexToml(raw);
        if (parsed.model !== null) {
          if (topLevelModel === null) {
            topLevelModel = parsed.model;
          }
          pushUnique(models, parsed.model);
        }
        for (const pm of parsed.profileModels) {
          pushUnique(models, pm);
        }
        if (parsed.modelReasoningEffort !== null && parsedEffort === null) {
          parsedEffort = parsed.modelReasoningEffort;
        }
      } catch {
        // Non-fatal.
      }
    }

    const envModel = readNonEmptyEnv(paths.env, 'CODEX_MODEL');
    if (envModel !== undefined) {
      pushUnique(models, envModel);
    }
    for (const m of status.availableModels) {
      pushUnique(models, m);
    }

    const defaultModel = envModel ?? topLevelModel ?? (status.installed ? (models[0] ?? null) : null);

    return {
      adapterId: 'codex',
      displayName: 'OpenAI Codex',
      executable: true,
      installed: status.installed,
      executablePath: status.executablePath,
      version: status.version,
      authStatus: status.authStatus,
      credentialSource: status.credentialSource ?? null,
      models,
      defaultModel,
      modelVariants: {},
      supportedEfforts: [...CODEX_SUPPORTED_EFFORTS],
      defaultEffort: parsedEffort ?? 'medium',
      supportsManualModel: true,
      configSources,
      quota,
      probedAt,
      error: status.error ?? null,
    };
  }

  private async probeOpenCode(
    workspacePath: string | null,
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
    signal: AbortSignal,
  ): Promise<ModelProbeEngineEntry> {
    const status = await this.probeDriverSafe('opencode', false, paths);
    const configSources: string[] = [];
    const models: string[] = [];
    const modelVariants: Record<string, string[]> = {};
    let configuredModel: string | null = null;

    const candidateConfigs: string[] = [];
    const envCfg = readNonEmptyEnv(paths.env, 'OPENCODE_CONFIG');
    if (envCfg !== undefined) {
      candidateConfigs.push(envCfg);
    }
    const opencodeConfigDir =
      readNonEmptyEnv(paths.env, 'OPENCODE_CONFIG_DIR') ?? path.join(paths.xdgConfigHome, 'opencode');
    candidateConfigs.push(path.join(opencodeConfigDir, 'opencode.jsonc'));
    candidateConfigs.push(path.join(opencodeConfigDir, 'opencode.json'));
    const fallbackHomeConfigDir = path.join(paths.home, '.config', 'opencode');
    if (path.resolve(fallbackHomeConfigDir) !== path.resolve(opencodeConfigDir)) {
      candidateConfigs.push(path.join(fallbackHomeConfigDir, 'opencode.jsonc'));
      candidateConfigs.push(path.join(fallbackHomeConfigDir, 'opencode.json'));
    }
    if (workspacePath !== null) {
      candidateConfigs.push(path.join(workspacePath, 'opencode.jsonc'));
      candidateConfigs.push(path.join(workspacePath, 'opencode.json'));
    }

    const seenConfigs = new Set<string>();
    for (const cfgPath of candidateConfigs) {
      const resolvedPath = path.resolve(cfgPath);
      if (seenConfigs.has(resolvedPath) || !isExistingFile(resolvedPath)) {
        continue;
      }
      seenConfigs.add(resolvedPath);
      configSources.push(resolvedPath);
      const parsed = readJsonFileSafe(resolvedPath, true);
      if (!isRecord(parsed)) {
        continue;
      }
      if (typeof parsed['model'] === 'string' && parsed['model'].trim().length > 0) {
        const split = splitOpenCodeModelVariant(parsed['model']);
        if (split.baseModel !== undefined) {
          configuredModel = split.baseModel;
          pushUnique(models, split.baseModel);
          addVariant(modelVariants, split.baseModel, split.variant);
        }
      }
      for (const rootKey of ['provider', 'providers'] as const) {
        const providerMap = parsed[rootKey];
        if (!isRecord(providerMap)) {
          continue;
        }
        for (const [providerId, providerVal] of Object.entries(providerMap)) {
          if (!isRecord(providerVal)) {
            continue;
          }
          const rawModels = providerVal['models'];
          if (isRecord(rawModels)) {
            for (const [modelId, modelCfg] of Object.entries(rawModels)) {
              const split = splitOpenCodeModelVariant(
                modelId.includes('/') ? modelId : `${providerId}/${modelId}`,
              );
              if (split.baseModel === undefined) {
                continue;
              }
              pushUnique(models, split.baseModel);
              addVariant(modelVariants, split.baseModel, split.variant);
              if (isRecord(modelCfg) && isRecord(modelCfg['variants'])) {
                for (const variantName of Object.keys(modelCfg['variants'])) {
                  addVariant(modelVariants, split.baseModel, variantName);
                }
              }
            }
          } else if (Array.isArray(rawModels)) {
            for (const item of rawModels) {
              const rawId =
                typeof item === 'string'
                  ? item
                  : isRecord(item) && typeof item['id'] === 'string'
                    ? item['id']
                    : isRecord(item) && typeof item['name'] === 'string'
                      ? item['name']
                      : null;
              if (rawId === null) {
                continue;
              }
              const split = splitOpenCodeModelVariant(
                rawId.includes('/') ? rawId : `${providerId}/${rawId}`,
              );
              if (split.baseModel !== undefined) {
                pushUnique(models, split.baseModel);
                addVariant(modelVariants, split.baseModel, split.variant);
              }
              if (isRecord(item) && isRecord(item['variants']) && split.baseModel !== undefined) {
                for (const variantName of Object.keys(item['variants'])) {
                  addVariant(modelVariants, split.baseModel, variantName);
                }
              }
            }
          }
        }
      }
    }

    let authStatus = status.authStatus;
    let credentialSource = status.credentialSource ?? null;
    const xdgAuthPath = path.join(paths.xdgDataHome, 'opencode', 'auth.json');
    if (isExistingFile(xdgAuthPath)) {
      pushUnique(configSources, xdgAuthPath);
      if (authStatus === 'unknown') {
        authStatus = 'authenticated';
        credentialSource = credentialSource ?? xdgAuthPath;
      }
    }

    const opencodeBinary =
      status.executablePath ?? resolveAdapterBinary('opencode', { env: paths.env }).binary;
    const [cliModelsRes, ollamaModels, lmStudioModels] = await Promise.all([
      status.installed
        ? runProbeCommand({
            binary: opencodeBinary,
            args: ['models'],
            env: paths.env,
            cwd: workspacePath ?? os.tmpdir(),
            timeoutMs: this.probeTimeoutMs,
            signal,
          })
        : Promise.resolve(null),
      this.probeOllamaModels(signal),
      this.probeLmStudioModels(signal),
    ]);

    if (cliModelsRes !== null && cliModelsRes.ok) {
      for (const rawLine of cliModelsRes.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (
          line.length === 0 ||
          /^[-─=]+/.test(line) ||
          /^provider\s+model\b/i.test(line)
        ) {
          continue;
        }
        const token = line.split(/\s+/)[0] ?? '';
        if (token.length === 0 || token.startsWith('[')) {
          continue;
        }
        const split = splitOpenCodeModelVariant(token);
        if (split.baseModel !== undefined) {
          pushUnique(models, split.baseModel);
          addVariant(modelVariants, split.baseModel, split.variant);
        }
      }
    }

    for (const m of status.availableModels) {
      const split = splitOpenCodeModelVariant(m);
      if (split.baseModel !== undefined) {
        pushUnique(models, split.baseModel);
        addVariant(modelVariants, split.baseModel, split.variant);
      }
    }

    if (ollamaModels.length > 0) {
      pushUnique(configSources, 'http://127.0.0.1:11434/api/tags');
      for (const m of ollamaModels) {
        pushUnique(models, m);
      }
    }
    if (lmStudioModels.length > 0) {
      pushUnique(configSources, 'http://127.0.0.1:1234/v1/models');
      for (const m of lmStudioModels) {
        pushUnique(models, m);
      }
    }

    return {
      adapterId: 'opencode',
      displayName: 'OpenCode',
      executable: true,
      installed: status.installed,
      executablePath: status.executablePath,
      version: status.version,
      authStatus,
      credentialSource,
      models,
      defaultModel: configuredModel ?? (models[0] ?? null),
      modelVariants,
      supportedEfforts: [...OPENCODE_SUPPORTED_EFFORTS],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources,
      quota: null,
      probedAt,
      error: status.error ?? null,
    };
  }

  private async probeOllamaModels(signal: AbortSignal): Promise<string[]> {
    try {
      const res = await this.fetchImpl('http://127.0.0.1:11434/api/tags', {
        method: 'GET',
        signal: AbortSignal.any([AbortSignal.timeout(this.localProbeTimeoutMs), signal]),
      });
      if (!res.ok) {
        return [];
      }
      const data = (await res.json()) as unknown;
      if (!isRecord(data) || !Array.isArray(data['models'])) {
        return [];
      }
      const out: string[] = [];
      for (const item of data['models']) {
        if (isRecord(item) && typeof item['name'] === 'string' && item['name'].trim().length > 0) {
          pushUnique(out, `ollama/${item['name'].trim()}`);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private async probeLmStudioModels(signal: AbortSignal): Promise<string[]> {
    try {
      const res = await this.fetchImpl('http://127.0.0.1:1234/v1/models', {
        method: 'GET',
        signal: AbortSignal.any([AbortSignal.timeout(this.localProbeTimeoutMs), signal]),
      });
      if (!res.ok) {
        return [];
      }
      const data = (await res.json()) as unknown;
      if (!isRecord(data) || !Array.isArray(data['data'])) {
        return [];
      }
      const out: string[] = [];
      for (const item of data['data']) {
        if (isRecord(item) && typeof item['id'] === 'string' && item['id'].trim().length > 0) {
          pushUnique(out, `lmstudio/${item['id'].trim()}`);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private async probePi(
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
  ): Promise<ModelProbeEngineEntry> {
    const status = await this.probeDriverSafe('pi', false, paths);
    const configSources: string[] = [];
    const models: string[] = [];

    const piAgentDir =
      readNonEmptyEnv(paths.env, 'PI_CODING_AGENT_DIR') ?? path.join(paths.home, '.pi', 'agent');
    const modelsJsonPath = path.join(piAgentDir, 'models.json');
    const settingsJsonPath = path.join(piAgentDir, 'settings.json');
    const authJsonPath = path.join(piAgentDir, 'auth.json');

    let defaultModel: string | null = null;
    let defaultEffort: ReasoningEffort | null = null;

    if (isExistingFile(modelsJsonPath)) {
      configSources.push(modelsJsonPath);
      const parsed = readJsonFileSafe(modelsJsonPath);
      if (isRecord(parsed) && isRecord(parsed['providers'])) {
        for (const [providerName, providerCfg] of Object.entries(parsed['providers'])) {
          if (!isRecord(providerCfg)) {
            continue;
          }
          const rawModels = providerCfg['models'];
          if (Array.isArray(rawModels)) {
            for (const entry of rawModels) {
              const id =
                typeof entry === 'string'
                  ? entry
                  : isRecord(entry) && typeof entry['id'] === 'string'
                    ? entry['id']
                    : null;
              if (id !== null && id.trim().length > 0) {
                const clean = id.trim();
                pushUnique(models, clean.includes('/') ? clean : `${providerName}/${clean}`);
              }
            }
          } else if (isRecord(rawModels)) {
            for (const modelId of Object.keys(rawModels)) {
              const clean = modelId.trim();
              if (clean.length > 0) {
                pushUnique(models, clean.includes('/') ? clean : `${providerName}/${clean}`);
              }
            }
          }
        }
      }
    }

    if (isExistingFile(settingsJsonPath)) {
      configSources.push(settingsJsonPath);
      const parsed = readJsonFileSafe(settingsJsonPath);
      if (isRecord(parsed)) {
        const rawDefaultModel = parsed['defaultModel'] ?? parsed['model'];
        if (typeof rawDefaultModel === 'string' && rawDefaultModel.trim().length > 0) {
          defaultModel = rawDefaultModel.trim();
          pushUnique(models, defaultModel);
        }
        const rawThinking = parsed['defaultThinkingLevel'] ?? parsed['thinkingLevel'];
        const parsedThinking = parseReasoningEffortOrNull(rawThinking);
        if (parsedThinking !== null) {
          defaultEffort = parsedThinking;
        }
      }
    }

    let authStatus = status.authStatus;
    if (isExistingFile(authJsonPath)) {
      configSources.push(authJsonPath);
      if (authStatus === 'unknown') {
        authStatus = 'authenticated';
      }
    }

    for (const m of status.availableModels) {
      pushUnique(models, m);
    }

    return {
      adapterId: 'pi',
      displayName: 'Pi Coding Agent',
      executable: true,
      installed: status.installed,
      executablePath: status.executablePath,
      version: status.version,
      authStatus,
      credentialSource: status.credentialSource ?? piAgentDir,
      models,
      defaultModel: defaultModel ?? (status.installed ? (models[0] ?? null) : null),
      modelVariants: {},
      supportedEfforts: [...PI_SUPPORTED_EFFORTS],
      defaultEffort: defaultEffort ?? 'medium',
      supportsManualModel: true,
      configSources,
      quota: null,
      probedAt,
      error: status.error ?? null,
    };
  }

  private async probeCursor(
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
    signal: AbortSignal,
  ): Promise<ReadonlyEngineProbe> {
    const configPath = path.join(paths.home, '.cursor', 'mcp.json');
    const configExists = isExistingFile(configPath);
    const dbPath =
      this.platform === 'win32'
        ? path.join(paths.appDataDir, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
        : path.join(paths.xdgConfigHome, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    const dbExists = isExistingFile(dbPath);

    const binary = readNonEmptyEnv(paths.env, 'AGENT_DELEGATE_CURSOR_BIN') ?? 'cursor';
    const res = await runProbeCommand({
      binary,
      args: ['--version'],
      env: paths.env,
      cwd: os.tmpdir(),
      timeoutMs: this.probeTimeoutMs,
      signal,
    });
    const binaryAvailable = res.ok;
    const executablePath = binaryAvailable
      ? resolveExecutableLocation(binary, paths.env, this.platform)
      : null;
    const version = binaryAvailable ? firstNonEmptyLine(res.stdout) : null;
    const detected = configExists || dbExists || binaryAvailable;
    const error =
      !res.ok && res.code !== 'ENOENT' && !detected ? (res.error ?? `Probe failed (${res.code})`) : null;

    return {
      source: 'cursor',
      displayName: 'Cursor IDE',
      executable: false,
      detected,
      version,
      binaryAvailable,
      executablePath,
      configPath,
      configExists,
      dbPath,
      dbExists,
      probedAt,
      error,
    };
  }

  private async probeAntigravity(
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
    signal: AbortSignal,
  ): Promise<ReadonlyEngineProbe> {
    const configPath = path.join(paths.home, '.gemini', 'config', 'mcp_config.json');
    const configExists = isExistingFile(configPath);
    const dbPath = path.join(paths.home, '.gemini', 'antigravity');
    const dbExists = isExistingPath(dbPath);

    const binary = readNonEmptyEnv(paths.env, 'AGENT_DELEGATE_AGY_BIN') ?? 'agy';
    const res = await runProbeCommand({
      binary,
      args: ['--version'],
      env: paths.env,
      cwd: os.tmpdir(),
      timeoutMs: this.probeTimeoutMs,
      signal,
    });
    const binaryAvailable = res.ok;
    const executablePath = binaryAvailable
      ? resolveExecutableLocation(binary, paths.env, this.platform)
      : null;
    const version = binaryAvailable ? firstNonEmptyLine(res.stdout) : null;
    const detected = configExists || dbExists || binaryAvailable;
    const error =
      !res.ok && res.code !== 'ENOENT' && !detected ? (res.error ?? `Probe failed (${res.code})`) : null;

    return {
      source: 'antigravity',
      displayName: 'Google Antigravity',
      executable: false,
      detected,
      version,
      binaryAvailable,
      executablePath,
      configPath,
      configExists,
      dbPath,
      dbExists,
      probedAt,
      error,
    };
  }
}
