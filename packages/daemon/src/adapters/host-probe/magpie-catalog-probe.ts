import fs from 'node:fs';
import path from 'node:path';
import type {
  MagpieAccountStatus,
  MagpieCatalogModel,
  MagpieCatalogProbe,
  MagpieProviderSummary,
  MagpieRoutingGroupSummary,
  ReasoningEffort,
} from '@agent-delegate/contracts';
import {
  DEFAULT_LOCAL_MAGPIE_API_KEY,
  isLoopbackEndpointUrl,
  isOpenAiV1BaseUrl,
  selectPreferredMagpieOpenAiBaseUrl,
} from '../../domain/routing/magpie-endpoint.js';
import {
  friendlyMagpieProviderName,
  normalizeMagpieGatewayAddrToV1Url,
  parseMagpieLabelMeta,
  resolveMagpieOpenAiV1BaseUrl,
  stripMagpieModelPrefix,
} from '../../domain/routing/magpie-model-routing.js';
import {
  isExistingFile,
  isRecord,
  parseCodexToml,
  parseReasoningEffortOrNull,
  type ProbeResolvedPaths,
  pushUnique,
  readJsonFileSafe,
  readNonEmptyEnv,
} from './model-probe-parsers.js';

interface GroupMeta {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly routing?: string;
  readonly memberCount?: number;
}

interface MagpieCatalogProbeOptions {
  readonly fetchImpl?: typeof fetch;
  readonly localProbeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

function listMagpieConfigDirs(paths: ProbeResolvedPaths): string[] {
  const candidates = [
    path.join(paths.xdgConfigHome, 'magpie'),
    path.join(paths.home, '.config', 'magpie'),
    path.join(paths.home, '.magpie'),
    path.join(paths.appDataDir, 'magpie'),
  ];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      unique.push(resolved);
    }
  }
  return unique;
}

function parseEffortsFromEntry(entry: Record<string, unknown>): ReasoningEffort[] {
  const efforts: ReasoningEffort[] = [];
  const sources = [
    entry['reasoning_levels'],
    entry['supported_reasoning_levels'],
    entry['reasoning_efforts'],
  ];
  for (const rawLevels of sources) {
    if (!Array.isArray(rawLevels)) {
      continue;
    }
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
  return efforts;
}

function parseVisionFlagFromEntry(entry: Record<string, unknown>): boolean {
  if (entry['supports_vision'] === true) {
    return true;
  }
  if (Array.isArray(entry['input_modalities']) && entry['input_modalities'].includes('image')) {
    return true;
  }
  if (Array.isArray(entry['input']) && entry['input'].includes('image')) {
    return true;
  }
  if (
    isRecord(entry['modalities']) &&
    Array.isArray(entry['modalities']['input']) &&
    entry['modalities']['input'].includes('image')
  ) {
    return true;
  }
  return false;
}

function parseAccountsFromConfigJson(
  parsed: Record<string, unknown>,
  accounts: MagpieAccountStatus[],
): void {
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
    return;
  }
  if (Array.isArray(parsed['accounts'])) {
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

function parseProvidersJsonMetadata(
  parsed: Record<string, unknown>,
  providerNameById: Map<string, string>,
  groupMetaById: Map<string, GroupMeta>,
): void {
  // Read ONLY non-secret display metadata (id, name, routing, member count).
  // Never inspect, copy, or log API keys or credentials.
  const rawProviders = parsed['providers'];
  if (Array.isArray(rawProviders)) {
    for (const item of rawProviders) {
      if (!isRecord(item) || typeof item['id'] !== 'string') {
        continue;
      }
      const id = item['id'].trim();
      if (id.length === 0) {
        continue;
      }
      const rawName = typeof item['name'] === 'string' ? item['name'].trim() : '';
      providerNameById.set(id, rawName.length > 0 ? rawName : friendlyMagpieProviderName(id));
    }
  } else if (isRecord(rawProviders)) {
    for (const [key, item] of Object.entries(rawProviders)) {
      if (!isRecord(item)) {
        continue;
      }
      const id =
        typeof item['id'] === 'string' && item['id'].trim().length > 0
          ? item['id'].trim()
          : key.trim();
      if (id.length === 0) {
        continue;
      }
      const rawName = typeof item['name'] === 'string' ? item['name'].trim() : '';
      providerNameById.set(id, rawName.length > 0 ? rawName : friendlyMagpieProviderName(id));
    }
  }

  const rawGroups = parsed['groups'];
  if (Array.isArray(rawGroups)) {
    for (const item of rawGroups) {
      if (!isRecord(item) || typeof item['id'] !== 'string') {
        continue;
      }
      const rawId = item['id'].trim();
      if (rawId.length === 0) {
        continue;
      }
      const groupId =
        rawId.startsWith('group/') || rawId.startsWith('auto/') ? rawId : `group/${rawId}`;
      const rawName = typeof item['name'] === 'string' ? item['name'].trim() : '';
      const rawDesc = typeof item['description'] === 'string' ? item['description'].trim() : '';
      const rawRouting = typeof item['routing'] === 'string' ? item['routing'].trim() : '';
      const memberCount = Array.isArray(item['members']) ? item['members'].length : undefined;
      groupMetaById.set(groupId, {
        id: groupId,
        displayName: rawName.length > 0 ? rawName : groupId,
        ...(rawDesc.length > 0 ? { description: rawDesc } : {}),
        ...(rawRouting.length > 0 ? { routing: rawRouting } : {}),
        ...(memberCount !== undefined ? { memberCount } : {}),
      });
    }
  }
}

export async function probeMagpieCatalogIntegration(
  workspacePath: string | null,
  paths: ProbeResolvedPaths,
  options: MagpieCatalogProbeOptions = {},
): Promise<MagpieCatalogProbe> {
  const modelsMap = new Map<string, MagpieCatalogModel>();
  const routingGroupIds: string[] = [];
  const providerNameById = new Map<string, string>();
  const groupMetaById = new Map<string, GroupMeta>();
  const accounts: MagpieAccountStatus[] = [];

  let envGatewayUrl: string | null = null;
  let gatewayJsonUrl: string | null = null;
  let codexBaseUrl: string | null = null;
  let piBaseUrl: string | null = null;
  let opencodeBaseUrl: string | null = null;
  let detected = false;
  let gatewayReachable = false;

  const recordModel = (
    targetModelsMap: Map<string, MagpieCatalogModel>,
    targetRoutingGroupIds: string[],
    rawId: string,
    opts?: {
      readonly displayName?: string;
      readonly magpieLabel?: string;
      readonly ownedBy?: string;
      readonly description?: string;
      readonly efforts?: readonly ReasoningEffort[];
      readonly supportsVision?: boolean;
    },
    fallbackEntry?: MagpieCatalogModel,
  ): void => {
    const stripped = stripMagpieModelPrefix(rawId);
    if (stripped === null) {
      return;
    }
    detected = true;
    const labelMeta = parseMagpieLabelMeta({
      strippedId: stripped,
      magpieLabel: opts?.magpieLabel ?? null,
      ownedBy: opts?.ownedBy ?? null,
      providerNameById,
    });
    if (labelMeta.isRoutingGroup) {
      pushUnique(targetRoutingGroupIds, stripped);
    } else if (labelMeta.providerName.length > 0) {
      providerNameById.set(labelMeta.provider, labelMeta.providerName);
    }

    const existing = targetModelsMap.get(stripped) ?? fallbackEntry;
    const mergedEfforts: ReasoningEffort[] = existing ? [...existing.supportedEfforts] : [];
    for (const ef of opts?.efforts ?? []) {
      if (!mergedEfforts.includes(ef)) {
        mergedEfforts.push(ef);
      }
    }

    const groupMeta = labelMeta.isRoutingGroup ? groupMetaById.get(stripped) : undefined;
    const preferredDisplayName =
      opts?.displayName?.trim() ||
      labelMeta.displayNameFromLabel ||
      groupMeta?.displayName ||
      existing?.displayName ||
      stripped;
    const description =
      opts?.description?.trim() || groupMeta?.description || existing?.description;
    const providerName = labelMeta.isRoutingGroup
      ? labelMeta.providerName
      : (providerNameById.get(labelMeta.provider) ?? labelMeta.providerName);

    targetModelsMap.set(stripped, {
      id: stripped,
      displayName: preferredDisplayName,
      provider: labelMeta.provider,
      ...(providerName.length > 0 ? { providerName } : {}),
      ...(description !== undefined && description.length > 0 ? { description } : {}),
      isRoutingGroup: labelMeta.isRoutingGroup,
      supportedEfforts: mergedEfforts,
      supportsVision: opts?.supportsVision ?? existing?.supportsVision ?? false,
    });
  };

  // 1. Optional explicit loopback override via env
  const rawEnvUrl = readNonEmptyEnv(paths.env, 'AGENT_DELEGATE_MAGPIE_URL');
  if (rawEnvUrl !== undefined && isLoopbackEndpointUrl(rawEnvUrl)) {
    envGatewayUrl = resolveMagpieOpenAiV1BaseUrl(rawEnvUrl);
    if (envGatewayUrl.length > 0) {
      detected = true;
    }
  }

  // 2. Magpie config directories (gateway.json, providers.json non-secret metadata, config.json)
  for (const cfgDir of listMagpieConfigDirs(paths)) {
    const gatewayJsonPath = path.join(cfgDir, 'gateway.json');
    if (isExistingFile(gatewayJsonPath)) {
      const parsed = readJsonFileSafe(gatewayJsonPath, true);
      if (isRecord(parsed) && typeof parsed['addr'] === 'string') {
        const normalized = normalizeMagpieGatewayAddrToV1Url(parsed['addr']);
        if (normalized !== null) {
          detected = true;
          if (gatewayJsonUrl === null) {
            gatewayJsonUrl = normalized;
          }
        }
      }
    }

    const providersJsonPath = path.join(cfgDir, 'providers.json');
    if (isExistingFile(providersJsonPath)) {
      const parsed = readJsonFileSafe(providersJsonPath, true);
      if (isRecord(parsed)) {
        detected = true;
        parseProvidersJsonMetadata(parsed, providerNameById, groupMetaById);
      }
    }

    const configJsonPath = path.join(cfgDir, 'config.json');
    if (isExistingFile(configJsonPath)) {
      const parsed = readJsonFileSafe(configJsonPath, true);
      if (isRecord(parsed)) {
        detected = true;
        parseAccountsFromConfigJson(parsed, accounts);
      }
    }
  }

  // 3. Existing CLI configs (Codex, Pi, OpenCode)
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
      const description =
        typeof entry['description'] === 'string' ? entry['description'] : undefined;
      recordModel(modelsMap, routingGroupIds, slug, {
        ...(displayName !== undefined ? { displayName } : {}),
        ...(description !== undefined ? { description } : {}),
        efforts: parseEffortsFromEntry(entry),
        supportsVision: parseVisionFlagFromEntry(entry),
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
          recordModel(modelsMap, routingGroupIds, item);
        } else if (isRecord(item) && typeof item['id'] === 'string') {
          const name = typeof item['name'] === 'string' ? item['name'] : undefined;
          recordModel(modelsMap, routingGroupIds, item['id'], {
            ...(name !== undefined ? { displayName: name } : {}),
            supportsVision: parseVisionFlagFromEntry(item),
          });
        }
      }
    } else if (isRecord(rawModels)) {
      for (const [id, cfg] of Object.entries(rawModels)) {
        const name = isRecord(cfg) && typeof cfg['name'] === 'string' ? cfg['name'] : undefined;
        recordModel(
          modelsMap,
          routingGroupIds,
          id,
          name !== undefined ? { displayName: name } : undefined,
        );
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
          recordModel(
            modelsMap,
            routingGroupIds,
            id,
            name !== undefined ? { displayName: name } : undefined,
          );
        }
      } else if (Array.isArray(rawModels)) {
        for (const entry of rawModels) {
          if (typeof entry === 'string') {
            recordModel(modelsMap, routingGroupIds, entry);
          } else if (isRecord(entry) && typeof entry['id'] === 'string') {
            recordModel(modelsMap, routingGroupIds, entry['id']);
          }
        }
      }
    }
  }

  // 4. Seed routing groups discovered from providers.json (keeps offline fallback rich)
  for (const meta of groupMetaById.values()) {
    recordModel(modelsMap, routingGroupIds, meta.id, {
      displayName: meta.displayName,
      ...(meta.description !== undefined ? { description: meta.description } : {}),
    });
  }

  // 5. Resolve preferred loopback gateway URL (NEVER hardcode 127.0.0.1:3425 without evidence)
  const endpointUrl =
    envGatewayUrl ??
    gatewayJsonUrl ??
    selectPreferredMagpieOpenAiBaseUrl({
      piBaseUrl,
      opencodeBaseUrl,
      codexBaseUrl,
    });

  // 6. Live gateway probe against GET <endpointUrl>/models
  let activeModelsMap = modelsMap;
  let activeRoutingGroupIds = routingGroupIds;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.localProbeTimeoutMs ?? 800;
  if (endpointUrl !== null && isLoopbackEndpointUrl(endpointUrl)) {
    const modelsUrl = `${resolveMagpieOpenAiV1BaseUrl(endpointUrl)}/models`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal =
      options.signal !== undefined
        ? AbortSignal.any([timeoutSignal, options.signal])
        : timeoutSignal;
    try {
      const res = await fetchImpl(modelsUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${DEFAULT_LOCAL_MAGPIE_API_KEY}`,
        },
        signal,
      });
      if (res.ok) {
        const body = (await res.json()) as unknown;
        if (isRecord(body) && Array.isArray(body['data'])) {
          gatewayReachable = true;
          detected = true;
          const liveModelsMap = new Map<string, MagpieCatalogModel>();
          const liveRoutingGroupIds: string[] = [];
          for (const item of body['data']) {
            if (!isRecord(item) || typeof item['id'] !== 'string') {
              continue;
            }
            const stripped = stripMagpieModelPrefix(item['id']);
            const offlineMatch = stripped !== null ? modelsMap.get(stripped) : undefined;
            const displayName =
              typeof item['display_name'] === 'string'
                ? item['display_name']
                : typeof item['name'] === 'string'
                  ? item['name']
                  : undefined;
            const magpieLabel =
              typeof item['magpie_label'] === 'string' ? item['magpie_label'] : undefined;
            const ownedBy = typeof item['owned_by'] === 'string' ? item['owned_by'] : undefined;
            const description =
              typeof item['description'] === 'string' ? item['description'] : undefined;
            recordModel(
              liveModelsMap,
              liveRoutingGroupIds,
              item['id'],
              {
                ...(displayName !== undefined ? { displayName } : {}),
                ...(magpieLabel !== undefined ? { magpieLabel } : {}),
                ...(ownedBy !== undefined ? { ownedBy } : {}),
                ...(description !== undefined ? { description } : {}),
                efforts: parseEffortsFromEntry(item),
                supportsVision: parseVisionFlagFromEntry(item),
              },
              offlineMatch,
            );
          }
          // When the live gateway returns models, treat it as authoritative so stale offline
          // aliases (e.g. group/auto-glm-5-4 or bare Codex slugs) do not duplicate live entries.
          if (liveModelsMap.size > 0) {
            activeModelsMap = liveModelsMap;
            activeRoutingGroupIds = liveRoutingGroupIds;
          }
        }
      }
    } catch {
      // Gateway offline or timed out; keep config-derived catalog with gatewayReachable=false.
    }
  }

  // 7. Build ordered routingGroups (group/* before auto/*), routingGroupDetails, and providers
  const models = [...activeModelsMap.values()];
  const orderedRoutingGroups = [
    ...activeRoutingGroupIds.filter((id) => id.startsWith('group/')),
    ...activeRoutingGroupIds.filter((id) => id.startsWith('auto/')),
    ...activeRoutingGroupIds.filter((id) => !id.startsWith('group/') && !id.startsWith('auto/')),
  ];

  const routingGroupDetails: MagpieRoutingGroupSummary[] = orderedRoutingGroups.map((id) => {
    const model = activeModelsMap.get(id);
    const meta = groupMetaById.get(id);
    const description = model?.description ?? meta?.description;
    return {
      id,
      displayName: model?.displayName ?? meta?.displayName ?? id,
      ...(description !== undefined && description.length > 0 ? { description } : {}),
      ...(meta?.routing !== undefined ? { routing: meta.routing } : {}),
      ...(meta?.memberCount !== undefined ? { memberCount: meta.memberCount } : {}),
    };
  });

  const providerCounts = new Map<string, { displayName: string; modelCount: number }>();
  for (const model of models) {
    if (model.isRoutingGroup) {
      continue;
    }
    const existing = providerCounts.get(model.provider);
    if (existing !== undefined) {
      existing.modelCount += 1;
    } else {
      providerCounts.set(model.provider, {
        displayName:
          model.providerName?.trim() ||
          providerNameById.get(model.provider) ||
          friendlyMagpieProviderName(model.provider),
        modelCount: 1,
      });
    }
  }
  const providers: MagpieProviderSummary[] = [...providerCounts.entries()].map(([id, info]) => ({
    id,
    displayName: info.displayName,
    modelCount: info.modelCount,
  }));

  const doubleRoutingHint =
    orderedRoutingGroups.length > 0
      ? `检测到 Magpie 路由组（${orderedRoutingGroups.join('、')}）；专职角色也可直接绑定具体提供商模型，由任务委派路由组统一跨引擎派工。`
      : null;

  return {
    detected,
    gatewayReachable,
    endpointUrl,
    models,
    routingGroups: orderedRoutingGroups,
    routingGroupDetails,
    providers,
    accounts,
    doubleRoutingHint,
  };
}
