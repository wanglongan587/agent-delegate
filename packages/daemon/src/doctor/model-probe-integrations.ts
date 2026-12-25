import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  MagpieAccountStatus,
  MagpieCatalogModel,
  MagpieCatalogProbe,
  ReadonlyEngineProbe,
  ReasoningEffort,
} from '@agent-delegate/contracts';
import {
  isLoopbackEndpointUrl,
  isOpenAiV1BaseUrl,
  selectPreferredMagpieOpenAiBaseUrl,
} from '../domain/routing/magpie-endpoint.js';
import { runProbeCommand } from '../drivers/_shared/driver-utils.js';
import {
  firstNonEmptyLine,
  isExistingFile,
  isExistingPath,
  isRecord,
  parseCodexToml,
  parseReasoningEffortOrNull,
  type ProbeResolvedPaths,
  pushUnique,
  readJsonFileSafe,
  readNonEmptyEnv,
  resolveExecutableLocation,
} from './model-probe-parsers.js';

export async function probeCursorIntegration(params: {
  readonly paths: ProbeResolvedPaths;
  readonly probedAt: string;
  readonly probeTimeoutMs: number;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
}): Promise<ReadonlyEngineProbe> {
  const { paths, probedAt, probeTimeoutMs, platform, signal } = params;
  const configPath = path.join(paths.home, '.cursor', 'mcp.json');
  const configExists = isExistingFile(configPath);
  const dbPath =
    platform === 'win32'
      ? path.join(paths.appDataDir, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
      : path.join(paths.xdgConfigHome, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  const dbExists = isExistingFile(dbPath);

  const binary = readNonEmptyEnv(paths.env, 'AGENT_DELEGATE_CURSOR_BIN') ?? 'cursor';
  const res = await runProbeCommand({
    binary,
    args: ['--version'],
    env: paths.env,
    cwd: os.tmpdir(),
    timeoutMs: probeTimeoutMs,
    signal,
  });
  const binaryAvailable = res.ok;
  const executablePath = binaryAvailable
    ? resolveExecutableLocation(binary, paths.env, platform)
    : null;
  const version = binaryAvailable ? firstNonEmptyLine(res.stdout) : null;
  const detected = configExists || dbExists || binaryAvailable;
  const error =
    !res.ok && res.code !== 'ENOENT' && !detected
      ? (res.error ?? `Probe failed (${res.code})`)
      : null;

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

export async function probeAntigravityIntegration(params: {
  readonly paths: ProbeResolvedPaths;
  readonly probedAt: string;
  readonly probeTimeoutMs: number;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
}): Promise<ReadonlyEngineProbe> {
  const { paths, probedAt, probeTimeoutMs, platform, signal } = params;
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
    platform === 'win32'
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
    timeoutMs: probeTimeoutMs,
    signal,
  });
  const binaryAvailable = res.ok || localInstalledPath !== null;
  const executablePath = res.ok
    ? resolveExecutableLocation(binary, paths.env, platform)
    : localInstalledPath;
  const version = res.ok ? firstNonEmptyLine(res.stdout) : null;
  const detected = configExists || dbExists || binaryAvailable;
  const error =
    !res.ok && res.code !== 'ENOENT' && !detected
      ? (res.error ?? `Probe failed (${res.code})`)
      : null;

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

export async function probeMagpieCatalogIntegration(
  workspacePath: string | null,
  paths: ProbeResolvedPaths,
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
          const supportsVision = Array.isArray(item['input']) && item['input'].includes('image');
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
