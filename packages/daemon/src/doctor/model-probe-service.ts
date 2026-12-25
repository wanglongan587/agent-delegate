import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ADAPTER_IDS,
  type AdapterDoctorStatus,
  type AdapterId,
  DriversModelsResponseSchema,
  type DriversModelsResponse,
  type MagpieAccountStatus,
  type MagpieCatalogModel,
  type MagpieCatalogProbe,
  type ModelProbeEngineEntry,
  type QuotaSnapshot,
  type ReadonlyEngineProbe,
  type ReasoningEffort,
  ReasoningEffortSchema,
} from '@agent-delegate/contracts';
import { stripJsoncCommentsAndTrailingCommas } from '../config/jsonc.js';
import { CLAUDE_CODE_KNOWN_MODELS } from '../drivers/claude-code/claude-config-injector.js';
import type { DriverRegistry } from '../drivers/core/driver-registry.js';
import { resolveAdapterBinary } from '../drivers/core/types.js';
import { splitOpenCodeModelVariant } from '../drivers/opencode/opencode-serve-client.js';
import { awaitAbortedProbes, runProbeCommand, withProbeAbortSignal } from '../drivers/_shared/driver-utils.js';
import {
  isLoopbackEndpointUrl,
  isOpenAiV1BaseUrl,
  selectPreferredMagpieOpenAiBaseUrl,
} from '../domain/routing/magpie-endpoint.js';
import { resolveWin32CommandPath } from '../supervisor/win32-spawn.js';
import type { CodexQuotaClient } from './codex-quota-client.js';
import type { DoctorService } from './doctor-service.js';

export { stripJsoncCommentsAndTrailingCommas } from '../config/jsonc.js';

export const DEFAULT_MODEL_PROBE_CACHE_TTL_MS = 30_000;
export const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 4_000;
const DEFAULT_ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS = 12_000;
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
const ANTIGRAVITY_SUPPORTED_EFFORTS: readonly ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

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
  readonly modelProvider: string | null;
  readonly openaiBaseUrl: string | null;
  readonly modelCatalogJson: string | null;
  readonly modelReasoningEffort: ReasoningEffort | null;
  readonly profileModels: readonly string[];
  readonly providerBaseUrls: Readonly<Record<string, string>>;
}

function parseCodexToml(raw: string): ParsedCodexToml {
  let currentSection = '';
  let model: string | null = null;
  let modelProvider: string | null = null;
  let openaiBaseUrl: string | null = null;
  let modelCatalogJson: string | null = null;
  let modelReasoningEffort: ReasoningEffort | null = null;
  const profileModels: string[] = [];
  const providerBaseUrls: Record<string, string> = {};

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
      } else if (key === 'model_provider' && modelProvider === null) {
        modelProvider = value;
      } else if (key === 'openai_base_url' && openaiBaseUrl === null) {
        openaiBaseUrl = value;
      } else if (key === 'model_catalog_json' && modelCatalogJson === null) {
        modelCatalogJson = value;
      } else if (key === 'model_reasoning_effort' && modelReasoningEffort === null) {
        modelReasoningEffort = parseReasoningEffortOrNull(value);
      }
    } else if (currentSection.startsWith('profiles.') && key === 'model') {
      pushUnique(profileModels, value);
    } else if (currentSection.startsWith('model_providers.') && key === 'base_url') {
      const providerKey = currentSection.slice('model_providers.'.length).replace(/^"|"$/g, '');
      if (providerKey.length > 0 && providerBaseUrls[providerKey] === undefined) {
        providerBaseUrls[providerKey] = value;
      }
    }
  }

  return {
    model,
    modelProvider,
    openaiBaseUrl,
    modelCatalogJson,
    modelReasoningEffort,
    profileModels,
    providerBaseUrls,
  };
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
  private readonly hasExplicitProbeTimeout: boolean;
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
    this.hasExplicitProbeTimeout = options.probeTimeoutMs !== undefined;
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
    readonly localAppDataDir: string;
    readonly xdgDataHome: string;
    readonly xdgConfigHome: string;
  } {
    const env = this.env ?? process.env;
    const home = this.userHomeDir ?? os.homedir();
    const appDataDir = readNonEmptyEnv(env, 'APPDATA') ?? path.join(home, 'AppData', 'Roaming');
    const localAppDataDir =
      readNonEmptyEnv(env, 'LOCALAPPDATA') ?? path.join(home, 'AppData', 'Local');
    const xdgDataHome = readNonEmptyEnv(env, 'XDG_DATA_HOME') ?? path.join(home, '.local', 'share');
    const xdgConfigHome = readNonEmptyEnv(env, 'XDG_CONFIG_HOME') ?? path.join(home, '.config');
    return { env, home, appDataDir, localAppDataDir, xdgDataHome, xdgConfigHome };
  }

  private async runFullProbe(
    workspacePath: string | null,
    signal: AbortSignal,
  ): Promise<DriversModelsResponse> {
    const paths = this.resolvePaths();
    const probedAt = this.now();

    const [engines, cursorProbe, antigravityProbe, magpieCatalog] = await Promise.all([
      Promise.all(
        ADAPTER_IDS.map((adapterId) =>
          this.probeAdapterEngine(adapterId, workspacePath, paths, probedAt, signal),
        ),
      ),
      this.probeCursor(paths, probedAt, signal),
      this.probeAntigravity(paths, probedAt, signal),
      this.probeMagpieCatalog(workspacePath, paths),
    ]);

    return DriversModelsResponseSchema.parse({
      probedAt,
      cached: false,
      engines,
      readonlyIntegrations: [cursorProbe, antigravityProbe],
      ...(magpieCatalog.detected ? { magpieCatalog } : {}),
    });
  }

  private async probeDriverSafe(
    adapterId: AdapterId,
    includeQuota: boolean,
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    timeoutMs: number = this.probeTimeoutMs,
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
        timeoutMs,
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
      case 'antigravity':
        return this.probeAntigravityEngine(paths, probedAt);
    }
  }

  private async probeAntigravityEngine(
    paths: ReturnType<ModelProbeService['resolvePaths']>,
    probedAt: string,
  ): Promise<ModelProbeEngineEntry> {
    const probeTimeoutMs = this.hasExplicitProbeTimeout
      ? this.probeTimeoutMs
      : Math.max(this.probeTimeoutMs, DEFAULT_ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS);
    const status = await this.probeDriverSafe('antigravity', false, paths, probeTimeoutMs);
    const configSources: string[] = [];
    const models: string[] = [];

    const settingsPath = path.join(paths.home, '.gemini', 'antigravity-cli', 'settings.json');
    let configuredModel: string | null = null;
    if (isExistingFile(settingsPath)) {
      configSources.push(settingsPath);
      const parsed = readJsonFileSafe(settingsPath);
      if (isRecord(parsed) && typeof parsed['model'] === 'string' && parsed['model'].trim().length > 0) {
        configuredModel = parsed['model'].trim();
        pushUnique(models, configuredModel);
      }
    }

    const envModel = readNonEmptyEnv(paths.env, 'GEMINI_MODEL');
    if (envModel !== undefined) {
      pushUnique(models, envModel);
      if (configuredModel === null) {
        configuredModel = envModel;
      }
    }

    for (const m of status.availableModels) {
      pushUnique(models, m);
    }

    return {
      adapterId: 'antigravity',
      displayName: 'Google Antigravity',
      executable: true,
      installed: status.installed,
      executablePath: status.executablePath,
      version: status.version,
      authStatus: status.authStatus,
      credentialSource: status.credentialSource ?? null,
      models,
      defaultModel: configuredModel ?? (status.installed ? (models[0] ?? null) : null),
      modelVariants: {},
      supportedEfforts: [...ANTIGRAVITY_SUPPORTED_EFFORTS],
      defaultEffort: 'high',
      supportsManualModel: true,
      configSources,
      quota: null,
      probedAt,
      error: status.error ?? null,
    };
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
          if (
            isRecord(parsed['env']) &&
            typeof parsed['env']['ANTHROPIC_MODEL'] === 'string' &&
            parsed['env']['ANTHROPIC_MODEL'].trim().length > 0
          ) {
            const m = parsed['env']['ANTHROPIC_MODEL'].trim();
            if (configuredModel === null) {
              configuredModel = m;
            }
            pushUnique(models, m);
          }
          if (Array.isArray(parsed['models'])) {
            for (const entry of parsed['models']) {
              if (typeof entry === 'string') {
                pushUnique(models, entry);
              }
            }
          }
          if (isRecord(parsed['modelPicker']) && Array.isArray(parsed['modelPicker']['options'])) {
            for (const option of parsed['modelPicker']['options']) {
              if (isRecord(option) && typeof option['model'] === 'string') {
                pushUnique(models, option['model']);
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
    let catalogPathFromToml: string | null = null;
    const codexSupportedEfforts: ReasoningEffort[] = [...CODEX_SUPPORTED_EFFORTS];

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
        if (parsed.modelCatalogJson !== null && catalogPathFromToml === null) {
          catalogPathFromToml = path.isAbsolute(parsed.modelCatalogJson)
            ? parsed.modelCatalogJson
            : path.join(codexHome, parsed.modelCatalogJson);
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

    const candidateCatalogPath = catalogPathFromToml ?? path.join(codexHome, 'magpie-models.json');
    if (isExistingFile(candidateCatalogPath)) {
      pushUnique(configSources, candidateCatalogPath);
      const catalogJson = readJsonFileSafe(candidateCatalogPath);
      const catalogModels = Array.isArray(catalogJson)
        ? catalogJson
        : isRecord(catalogJson) && Array.isArray(catalogJson['models'])
          ? catalogJson['models']
          : [];
      for (const entry of catalogModels) {
        if (!isRecord(entry)) {
          continue;
        }
        const slug =
          typeof entry['slug'] === 'string'
            ? entry['slug']
            : typeof entry['id'] === 'string'
              ? entry['id']
              : null;
        if (slug !== null && slug.trim().length > 0) {
          pushUnique(models, slug.trim());
        }
        const rawLevels = entry['supported_reasoning_levels'] ?? entry['reasoning_efforts'];
        if (Array.isArray(rawLevels)) {
          for (const lvl of rawLevels) {
            const rawEffort =
              typeof lvl === 'string'
                ? lvl
                : isRecord(lvl) && typeof lvl['effort'] === 'string'
                  ? lvl['effort']
                  : null;
            const eff = parseReasoningEffortOrNull(rawEffort);
            if (eff !== null && !codexSupportedEfforts.includes(eff)) {
              codexSupportedEfforts.push(eff);
            }
          }
        }
      }
    }
    if (parsedEffort !== null && !codexSupportedEfforts.includes(parsedEffort)) {
      codexSupportedEfforts.push(parsedEffort);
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
      supportedEfforts: codexSupportedEfforts,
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
              const qualified = modelId.startsWith(`${providerId}/`)
                ? modelId
                : `${providerId}/${modelId}`;
              const split = splitOpenCodeModelVariant(qualified);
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
              const qualified = rawId.startsWith(`${providerId}/`)
                ? rawId
                : `${providerId}/${rawId}`;
              const split = splitOpenCodeModelVariant(qualified);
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
                pushUnique(
                  models,
                  clean.startsWith(`${providerName}/`) ? clean : `${providerName}/${clean}`,
                );
              }
            }
          } else if (isRecord(rawModels)) {
            for (const modelId of Object.keys(rawModels)) {
              const clean = modelId.trim();
              if (clean.length > 0) {
                pushUnique(
                  models,
                  clean.startsWith(`${providerName}/`) ? clean : `${providerName}/${clean}`,
                );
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
        const defaultProvider =
          typeof parsed['defaultProvider'] === 'string' &&
          parsed['defaultProvider'].trim().length > 0
            ? parsed['defaultProvider'].trim()
            : null;
        const rawDefaultModel = parsed['defaultModel'] ?? parsed['model'];
        if (typeof rawDefaultModel === 'string' && rawDefaultModel.trim().length > 0) {
          const cleanDefault = rawDefaultModel.trim();
          defaultModel =
            defaultProvider !== null && !cleanDefault.startsWith(`${defaultProvider}/`)
              ? `${defaultProvider}/${cleanDefault}`
              : cleanDefault;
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

    const piSupportedEfforts: ReasoningEffort[] = [...PI_SUPPORTED_EFFORTS];
    if (
      (defaultEffort === 'max' || models.some((m) => m.startsWith('magpie/'))) &&
      !piSupportedEfforts.includes('max')
    ) {
      piSupportedEfforts.push('max');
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
      supportedEfforts: piSupportedEfforts,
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

  private async probeMagpieCatalog(
    workspacePath: string | null,
    paths: ReturnType<ModelProbeService['resolvePaths']>,
  ): Promise<MagpieCatalogProbe> {
    const modelsMap = new Map<string, MagpieCatalogModel>();
    const routingGroups: string[] = [];
    const accounts: MagpieAccountStatus[] = [];
    let codexBaseUrl: string | null = null;
    let piBaseUrl: string | null = null;
    let opencodeBaseUrl: string | null = null;
    let detected = false;

    const inferProvider = (modelId: string): string => {
      const stripped = modelId.startsWith('magpie/') ? modelId.slice('magpie/'.length) : modelId;
      if (stripped.startsWith('group/')) {
        return 'routing-group';
      }
      if (stripped.startsWith('antigravity/') || stripped.includes('antigravity')) {
        return 'antigravity';
      }
      if (stripped.includes('/')) {
        return stripped.split('/')[0]!;
      }
      if (/^(gpt|o1|o3|o4)/i.test(stripped)) {
        return 'chatgpt';
      }
      if (/^claude/i.test(stripped)) {
        return 'claude';
      }
      if (/^gemini/i.test(stripped)) {
        return 'gemini';
      }
      return 'magpie';
    };

    const recordModel = (
      rawId: string,
      opts?: {
        readonly displayName?: string;
        readonly efforts?: readonly ReasoningEffort[];
        readonly supportsVision?: boolean;
      },
    ): void => {
      const trimmed = rawId.trim();
      if (trimmed.length === 0) {
        return;
      }
      detected = true;
      const stripped = trimmed.startsWith('magpie/') ? trimmed.slice('magpie/'.length) : trimmed;
      const isRoutingGroup = stripped.startsWith('group/');
      if (isRoutingGroup) {
        pushUnique(routingGroups, stripped);
      }
      const existing = modelsMap.get(stripped);
      const mergedEfforts: ReasoningEffort[] = existing ? [...existing.supportedEfforts] : [];
      for (const ef of opts?.efforts ?? []) {
        if (!mergedEfforts.includes(ef)) {
          mergedEfforts.push(ef);
        }
      }
      modelsMap.set(stripped, {
        id: stripped,
        displayName:
          opts?.displayName && opts.displayName.trim().length > 0
            ? opts.displayName.trim()
            : (existing?.displayName ?? stripped),
        provider: inferProvider(stripped),
        isRoutingGroup,
        supportedEfforts: mergedEfforts,
        supportsVision: opts?.supportsVision ?? existing?.supportsVision ?? false,
      });
    };

    // 1. Codex config.toml + magpie-models.json
    const codexHome = readNonEmptyEnv(paths.env, 'CODEX_HOME') ?? path.join(paths.home, '.codex');
    const codexTomlPath = path.join(codexHome, 'config.toml');
    let codexCatalogPath = path.join(codexHome, 'magpie-models.json');
    if (isExistingFile(codexTomlPath)) {
      try {
        const parsed = parseCodexToml(fs.readFileSync(codexTomlPath, 'utf8'));
        if (parsed.modelCatalogJson !== null) {
          codexCatalogPath = path.isAbsolute(parsed.modelCatalogJson)
            ? parsed.modelCatalogJson
            : path.join(codexHome, parsed.modelCatalogJson);
        }
        const isCodexMagpieProvider = parsed.modelProvider?.toLowerCase() === 'magpie';
        if (isCodexMagpieProvider) {
          detected = true;
        }
        const magpieUrl = Object.entries(parsed.providerBaseUrls).find(
          ([k]) => k.toLowerCase() === 'magpie',
        )?.[1];
        if (magpieUrl !== undefined) {
          if (codexBaseUrl === null) {
            codexBaseUrl = magpieUrl.trim();
          }
          detected = true;
        } else if (parsed.openaiBaseUrl !== null) {
          const trimmedOpenAiBase = parsed.openaiBaseUrl.trim();
          const hasMagpieCatalogFile =
            isExistingFile(codexCatalogPath) &&
            path.basename(codexCatalogPath).toLowerCase().includes('magpie');
          const isLoopbackCodexPath =
            isLoopbackEndpointUrl(trimmedOpenAiBase) &&
            /\/backend-api\/codex(?:\/|$)/i.test(trimmedOpenAiBase);
          if (isCodexMagpieProvider || hasMagpieCatalogFile || isLoopbackCodexPath) {
            codexBaseUrl = trimmedOpenAiBase;
            detected = true;
          }
        }
      } catch {
        // Non-fatal.
      }
    }
    if (isExistingFile(codexCatalogPath)) {
      const catalog = readJsonFileSafe(codexCatalogPath);
      const entries = Array.isArray(catalog)
        ? catalog
        : isRecord(catalog) && Array.isArray(catalog['models'])
          ? catalog['models']
          : [];
      for (const entry of entries) {
        if (!isRecord(entry)) {
          continue;
        }
        const slug =
          typeof entry['slug'] === 'string'
            ? entry['slug']
            : typeof entry['id'] === 'string'
              ? entry['id']
              : null;
        if (slug === null) {
          continue;
        }
        const displayName =
          typeof entry['display_name'] === 'string'
            ? entry['display_name']
            : typeof entry['name'] === 'string'
              ? entry['name']
              : undefined;
        const efforts: ReasoningEffort[] = [];
        const rawLevels = entry['supported_reasoning_levels'] ?? entry['reasoning_efforts'];
        if (Array.isArray(rawLevels)) {
          for (const lvl of rawLevels) {
            const rawEf =
              typeof lvl === 'string'
                ? lvl
                : isRecord(lvl) && typeof lvl['effort'] === 'string'
                  ? lvl['effort']
                  : null;
            const ef = parseReasoningEffortOrNull(rawEf);
            if (ef !== null && !efforts.includes(ef)) {
              efforts.push(ef);
            }
          }
        }
        const supportsVision =
          entry['supports_vision'] === true ||
          (Array.isArray(entry['input_modalities']) && entry['input_modalities'].includes('image'));
        recordModel(slug, {
          ...(displayName !== undefined ? { displayName } : {}),
          efforts,
          supportsVision,
        });
      }
    }

    // 2. Pi ~/.pi/agent/models.json providers.magpie
    const piAgentDir =
      readNonEmptyEnv(paths.env, 'PI_CODING_AGENT_DIR') ?? path.join(paths.home, '.pi', 'agent');
    const piModelsJson = readJsonFileSafe(path.join(piAgentDir, 'models.json'));
    if (
      isRecord(piModelsJson) &&
      isRecord(piModelsJson['providers']) &&
      isRecord(piModelsJson['providers']['magpie'])
    ) {
      detected = true;
      const magpieProv = piModelsJson['providers']['magpie'];
      const candidatePiUrl =
        typeof magpieProv['baseUrl'] === 'string'
          ? magpieProv['baseUrl'].trim()
          : typeof magpieProv['baseURL'] === 'string'
            ? magpieProv['baseURL'].trim()
            : '';
      if (candidatePiUrl.length > 0 && piBaseUrl === null) {
        piBaseUrl = candidatePiUrl;
      }
      const rawModels = magpieProv['models'];
      if (Array.isArray(rawModels)) {
        for (const item of rawModels) {
          if (typeof item === 'string') {
            recordModel(item);
          } else if (isRecord(item) && typeof item['id'] === 'string') {
            const name = typeof item['name'] === 'string' ? item['name'] : undefined;
            const supportsVision =
              Array.isArray(item['input']) && item['input'].includes('image');
            recordModel(item['id'], {
              ...(name !== undefined ? { displayName: name } : {}),
              supportsVision,
            });
          }
        }
      } else if (isRecord(rawModels)) {
        for (const [id, cfg] of Object.entries(rawModels)) {
          const name = isRecord(cfg) && typeof cfg['name'] === 'string' ? cfg['name'] : undefined;
          recordModel(id, name !== undefined ? { displayName: name } : undefined);
        }
      }
    }

    // 3. OpenCode provider.magpie / providers.magpie
    const ocPaths: string[] = [];
    const envOcCfg = readNonEmptyEnv(paths.env, 'OPENCODE_CONFIG');
    if (envOcCfg !== undefined) {
      ocPaths.push(envOcCfg);
    }
    const opencodeConfigDir =
      readNonEmptyEnv(paths.env, 'OPENCODE_CONFIG_DIR') ?? path.join(paths.xdgConfigHome, 'opencode');
    ocPaths.push(
      path.join(opencodeConfigDir, 'opencode.jsonc'),
      path.join(opencodeConfigDir, 'opencode.json'),
    );
    const fallbackOcHomeConfigDir = path.join(paths.home, '.config', 'opencode');
    if (path.resolve(fallbackOcHomeConfigDir) !== path.resolve(opencodeConfigDir)) {
      ocPaths.push(
        path.join(fallbackOcHomeConfigDir, 'opencode.jsonc'),
        path.join(fallbackOcHomeConfigDir, 'opencode.json'),
      );
    }
    if (workspacePath !== null) {
      ocPaths.push(
        path.join(workspacePath, 'opencode.jsonc'),
        path.join(workspacePath, 'opencode.json'),
      );
    }
    const seenOcPaths = new Set<string>();
    for (const ocPath of ocPaths) {
      const resolvedOcPath = path.resolve(ocPath);
      if (seenOcPaths.has(resolvedOcPath)) {
        continue;
      }
      seenOcPaths.add(resolvedOcPath);
      const ocParsed = readJsonFileSafe(resolvedOcPath, true);
      if (!isRecord(ocParsed)) {
        continue;
      }
      for (const rootKey of ['provider', 'providers'] as const) {
        const provMap = ocParsed[rootKey];
        if (!isRecord(provMap) || !isRecord(provMap['magpie'])) {
          continue;
        }
        detected = true;
        const magpieCfg = provMap['magpie'];
        const candidateOcUrl =
          isRecord(magpieCfg['options']) && typeof magpieCfg['options']['baseURL'] === 'string'
            ? magpieCfg['options']['baseURL'].trim()
            : isRecord(magpieCfg['options']) && typeof magpieCfg['options']['baseUrl'] === 'string'
              ? magpieCfg['options']['baseUrl'].trim()
              : typeof magpieCfg['baseURL'] === 'string'
                ? magpieCfg['baseURL'].trim()
                : typeof magpieCfg['baseUrl'] === 'string'
                  ? magpieCfg['baseUrl'].trim()
                  : '';
        if (
          candidateOcUrl.length > 0 &&
          (opencodeBaseUrl === null ||
            (!isOpenAiV1BaseUrl(opencodeBaseUrl) && isOpenAiV1BaseUrl(candidateOcUrl)))
        ) {
          opencodeBaseUrl = candidateOcUrl;
        }
        const rawModels = magpieCfg['models'];
        if (isRecord(rawModels)) {
          for (const [id, cfg] of Object.entries(rawModels)) {
            const name = isRecord(cfg) && typeof cfg['name'] === 'string' ? cfg['name'] : undefined;
            recordModel(id, name !== undefined ? { displayName: name } : undefined);
          }
        } else if (Array.isArray(rawModels)) {
          for (const entry of rawModels) {
            if (typeof entry === 'string') {
              recordModel(entry);
            } else if (isRecord(entry) && typeof entry['id'] === 'string') {
              recordModel(entry['id']);
            }
          }
        }
      }
    }

    // 4. Local Magpie config summary (accounts & groups metadata only — never secret tokens)
    const magpieConfigCandidates = [
      path.join(paths.xdgConfigHome, 'magpie', 'config.json'),
      path.join(paths.home, '.config', 'magpie', 'config.json'),
      path.join(paths.home, '.magpie', 'config.json'),
      path.join(paths.appDataDir, 'magpie', 'config.json'),
    ];
    const seenMagpieCfg = new Set<string>();
    for (const cfgCandidate of magpieConfigCandidates) {
      const resolved = path.resolve(cfgCandidate);
      if (seenMagpieCfg.has(resolved) || !isExistingFile(resolved)) {
        continue;
      }
      seenMagpieCfg.add(resolved);
      const parsed = readJsonFileSafe(resolved, true);
      if (!isRecord(parsed)) {
        continue;
      }
      detected = true;
      if (isRecord(parsed['accounts'])) {
        for (const [prov, accVal] of Object.entries(parsed['accounts'])) {
          const count = Array.isArray(accVal)
            ? accVal.length
            : isRecord(accVal)
              ? Object.keys(accVal).length
              : 0;
          if (count > 0 && !accounts.some((a) => a.provider === prov)) {
            accounts.push({ provider: prov, accountCount: count, healthy: true });
          }
        }
      } else if (Array.isArray(parsed['accounts'])) {
        const countsByProv = new Map<string, number>();
        for (const acc of parsed['accounts']) {
          if (isRecord(acc) && typeof acc['provider'] === 'string') {
            const p = acc['provider'].trim();
            if (p.length > 0) {
              countsByProv.set(p, (countsByProv.get(p) ?? 0) + 1);
            }
          }
        }
        for (const [prov, count] of countsByProv.entries()) {
          if (!accounts.some((a) => a.provider === prov)) {
            accounts.push({ provider: prov, accountCount: count, healthy: true });
          }
        }
      }
    }

    const endpointUrl = selectPreferredMagpieOpenAiBaseUrl({
      piBaseUrl,
      opencodeBaseUrl,
      codexBaseUrl,
    });

    const doubleRoutingHint =
      routingGroups.length > 0
        ? `检测到 Magpie 路由组（${routingGroups.join('、')}）；建议在 Agent-Delegate 内为每个专职角色绑定具体底层模型，由任务委派路由组统一跨引擎派工，避免双重路由叠加。`
        : null;

    return {
      detected,
      endpointUrl,
      models: [...modelsMap.values()],
      routingGroups,
      accounts,
      doubleRoutingHint,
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

    const explicitBin = readNonEmptyEnv(paths.env, 'AGENT_DELEGATE_AGY_BIN');
    const winExeCandidate = path.join(
      paths.localAppDataDir,
      'Programs',
      'antigravity',
      'Antigravity.exe',
    );
    const agentApiCandidate =
      this.platform === 'win32'
        ? path.join(paths.home, '.gemini', 'antigravity', 'bin', 'agentapi.bat')
        : path.join(paths.home, '.gemini', 'antigravity', 'bin', 'agentapi');
    const localInstalledPath =
      explicitBin === undefined
        ? isExistingFile(winExeCandidate)
          ? winExeCandidate
          : isExistingFile(agentApiCandidate)
            ? agentApiCandidate
            : null
        : null;

    const binary = explicitBin ?? 'agy';
    const res = await runProbeCommand({
      binary,
      args: ['--version'],
      env: paths.env,
      cwd: os.tmpdir(),
      timeoutMs: this.probeTimeoutMs,
      signal,
    });
    const binaryAvailable = res.ok || localInstalledPath !== null;
    const executablePath = res.ok
      ? resolveExecutableLocation(binary, paths.env, this.platform)
      : localInstalledPath;
    const version = res.ok ? firstNonEmptyLine(res.stdout) : null;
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
