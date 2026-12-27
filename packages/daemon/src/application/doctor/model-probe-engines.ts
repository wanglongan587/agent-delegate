import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterDoctorStatus,
  AdapterId,
  ModelProbeEngineEntry,
  QuotaSnapshot,
  ReasoningEffort,
} from '@agent-delegate/contracts';
import { runProbeCommand } from '../../config/probe-runner.js';
import { CLAUDE_CODE_KNOWN_MODELS } from '../../ports/agent-driver.js';
import { resolveAdapterBinary } from '../../ports/agent-driver.js';
import { splitOpenCodeModelVariant } from '../../ports/agent-driver.js';
import type { CodexQuotaClient } from './codex-quota-client.js';
import {
  addModelVariant,
  isExistingFile,
  isRecord,
  parseCodexToml,
  parseReasoningEffortOrNull,
  type ProbeResolvedPaths,
  pushUnique,
  readJsonFileSafe,
  readNonEmptyEnv,
} from './model-probe-parsers.js';

const DEFAULT_ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS = 12_000;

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

interface EngineProbeDeps {
  readonly probeDriverSafe: (
    adapterId: AdapterId,
    includeQuota: boolean,
    paths: ProbeResolvedPaths,
    timeoutMs?: number,
  ) => Promise<AdapterDoctorStatus>;
  readonly quotaClient?: CodexQuotaClient;
  readonly fetchImpl: typeof fetch;
  readonly probeTimeoutMs: number;
  readonly hasExplicitProbeTimeout: boolean;
  readonly localProbeTimeoutMs: number;
}

async function probeOllamaModels(
  fetchImpl: typeof fetch,
  localProbeTimeoutMs: number,
  signal: AbortSignal,
): Promise<string[]> {
  try {
    const res = await fetchImpl('http://127.0.0.1:11434/api/tags', {
      method: 'GET',
      signal: AbortSignal.any([AbortSignal.timeout(localProbeTimeoutMs), signal]),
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

async function probeLmStudioModels(
  fetchImpl: typeof fetch,
  localProbeTimeoutMs: number,
  signal: AbortSignal,
): Promise<string[]> {
  try {
    const res = await fetchImpl('http://127.0.0.1:1234/v1/models', {
      method: 'GET',
      signal: AbortSignal.any([AbortSignal.timeout(localProbeTimeoutMs), signal]),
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

export async function probeAdapterEngineEntry(params: {
  readonly adapterId: AdapterId;
  readonly workspacePath: string | null;
  readonly paths: ProbeResolvedPaths;
  readonly probedAt: string;
  readonly signal: AbortSignal;
  readonly deps: EngineProbeDeps;
}): Promise<ModelProbeEngineEntry> {
  const { adapterId, workspacePath, paths, probedAt, signal, deps } = params;
  switch (adapterId) {
    case 'claude-code':
      return probeClaudeCodeEngine(workspacePath, paths, probedAt, deps);
    case 'codex':
      return probeCodexEngine(paths, probedAt, signal, deps);
    case 'opencode':
      return probeOpenCodeEngine(workspacePath, paths, probedAt, signal, deps);
    case 'pi':
      return probePiEngine(paths, probedAt, deps);
    case 'antigravity':
      return probeAntigravityEngine(paths, probedAt, deps);
  }
}

async function probeAntigravityEngine(
  paths: ProbeResolvedPaths,
  probedAt: string,
  deps: EngineProbeDeps,
): Promise<ModelProbeEngineEntry> {
  const probeTimeoutMs = deps.hasExplicitProbeTimeout
    ? deps.probeTimeoutMs
    : Math.max(deps.probeTimeoutMs, DEFAULT_ANTIGRAVITY_MODEL_PROBE_TIMEOUT_MS);
  const status = await deps.probeDriverSafe('antigravity', false, paths, probeTimeoutMs);
  const configSources: string[] = [];
  const models: string[] = [];

  const settingsPath = path.join(paths.home, '.gemini', 'antigravity-cli', 'settings.json');
  let configuredModel: string | null = null;
  if (isExistingFile(settingsPath)) {
    configSources.push(settingsPath);
    const parsed = readJsonFileSafe(settingsPath);
    if (
      isRecord(parsed) &&
      typeof parsed['model'] === 'string' &&
      parsed['model'].trim().length > 0
    ) {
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

async function probeClaudeCodeEngine(
  workspacePath: string | null,
  paths: ProbeResolvedPaths,
  probedAt: string,
  deps: EngineProbeDeps,
): Promise<ModelProbeEngineEntry> {
  const status = await deps.probeDriverSafe('claude-code', false, paths);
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

async function probeCodexEngine(
  paths: ProbeResolvedPaths,
  probedAt: string,
  signal: AbortSignal,
  deps: EngineProbeDeps,
): Promise<ModelProbeEngineEntry> {
  const status = await deps.probeDriverSafe('codex', true, paths);
  let quota: QuotaSnapshot | null = status.quota ?? null;
  if (quota === null && status.installed && !signal.aborted && deps.quotaClient !== undefined) {
    try {
      quota = await deps.quotaClient.fetchQuota({
        env: paths.env,
        userHomeDir: paths.home,
        timeoutMs: deps.probeTimeoutMs,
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
  let hasCustomProvider = false;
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
      if (parsed.modelProvider !== null || parsed.openaiBaseUrl !== null) {
        hasCustomProvider = true;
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

  const candidateCatalogPath =
    catalogPathFromToml ??
    (hasCustomProvider ? path.join(codexHome, 'magpie-models.json') : null);
  if (candidateCatalogPath !== null && isExistingFile(candidateCatalogPath)) {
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

async function probeOpenCodeEngine(
  workspacePath: string | null,
  paths: ProbeResolvedPaths,
  probedAt: string,
  signal: AbortSignal,
  deps: EngineProbeDeps,
): Promise<ModelProbeEngineEntry> {
  const status = await deps.probeDriverSafe('opencode', false, paths);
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
        addModelVariant(modelVariants, split.baseModel, split.variant);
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
            addModelVariant(modelVariants, split.baseModel, split.variant);
            if (isRecord(modelCfg) && isRecord(modelCfg['variants'])) {
              for (const variantName of Object.keys(modelCfg['variants'])) {
                addModelVariant(modelVariants, split.baseModel, variantName);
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
            const qualified = rawId.startsWith(`${providerId}/`) ? rawId : `${providerId}/${rawId}`;
            const split = splitOpenCodeModelVariant(qualified);
            if (split.baseModel !== undefined) {
              pushUnique(models, split.baseModel);
              addModelVariant(modelVariants, split.baseModel, split.variant);
            }
            if (isRecord(item) && isRecord(item['variants']) && split.baseModel !== undefined) {
              for (const variantName of Object.keys(item['variants'])) {
                addModelVariant(modelVariants, split.baseModel, variantName);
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
          // Always probe in tmpdir so `opencode models` never writes `.git/opencode` into user repos.
          cwd: os.tmpdir(),
          timeoutMs: deps.probeTimeoutMs,
          signal,
        })
      : Promise.resolve(null),
    probeOllamaModels(deps.fetchImpl, deps.localProbeTimeoutMs, signal),
    probeLmStudioModels(deps.fetchImpl, deps.localProbeTimeoutMs, signal),
  ]);

  if (cliModelsRes !== null && cliModelsRes.ok) {
    for (const rawLine of cliModelsRes.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0 || /^[-─=]+/.test(line) || /^provider\s+model\b/i.test(line)) {
        continue;
      }
      const token = line.split(/\s+/)[0] ?? '';
      if (token.length === 0 || token.startsWith('[')) {
        continue;
      }
      const split = splitOpenCodeModelVariant(token);
      if (split.baseModel !== undefined) {
        pushUnique(models, split.baseModel);
        addModelVariant(modelVariants, split.baseModel, split.variant);
      }
    }
  }

  for (const m of status.availableModels) {
    const split = splitOpenCodeModelVariant(m);
    if (split.baseModel !== undefined) {
      pushUnique(models, split.baseModel);
      addModelVariant(modelVariants, split.baseModel, split.variant);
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
    defaultModel: configuredModel ?? models[0] ?? null,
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

async function probePiEngine(
  paths: ProbeResolvedPaths,
  probedAt: string,
  deps: EngineProbeDeps,
): Promise<ModelProbeEngineEntry> {
  const status = await deps.probeDriverSafe('pi', false, paths);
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
        typeof parsed['defaultProvider'] === 'string' && parsed['defaultProvider'].trim().length > 0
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
