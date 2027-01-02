import { isLoopbackEndpointUrl, normalizeMagpieOpenAiBaseUrl } from './magpie-endpoint.js';

const MAGPIE_MODEL_PREFIX = 'magpie/';
const MAGPIE_ROUTING_GROUP_PROVIDER_ID = 'routing-group';
const MAGPIE_ROUTING_GROUP_LABEL = '路由组';

export function stripMagpieModelPrefix(model: string | null | undefined): string | null {
  if (typeof model !== 'string') {
    return null;
  }
  const trimmed = model.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith(MAGPIE_MODEL_PREFIX)) {
    const bare = trimmed.slice(MAGPIE_MODEL_PREFIX.length).trim();
    return bare.length > 0 ? bare : null;
  }
  return trimmed;
}

export function friendlyMagpieProviderName(providerId: string): string {
  const lower = providerId.toLowerCase();
  if (lower === 'chatgpt' || lower === 'codex') {
    return 'ChatGPT';
  }
  if (lower === 'antigravity') {
    return 'Antigravity';
  }
  if (lower === 'claude') {
    return 'Claude';
  }
  if (lower === 'gemini') {
    return 'Gemini';
  }
  if (lower === MAGPIE_ROUTING_GROUP_PROVIDER_ID) {
    return MAGPIE_ROUTING_GROUP_LABEL;
  }
  return providerId;
}

function inferProviderIdFromModelId(strippedId: string, ownedBy?: string | null): string {
  if (strippedId.startsWith('antigravity/') || strippedId.includes('antigravity')) {
    return 'antigravity';
  }
  const slashIdx = strippedId.indexOf('/');
  if (slashIdx > 0) {
    return strippedId.slice(0, slashIdx);
  }
  const cleanOwner = typeof ownedBy === 'string' ? ownedBy.trim() : '';
  if (cleanOwner.length > 0) {
    return cleanOwner;
  }
  if (/^(gpt|o1|o3|o4)/i.test(strippedId)) {
    return 'chatgpt';
  }
  if (/^claude/i.test(strippedId)) {
    return 'claude';
  }
  if (/^gemini/i.test(strippedId)) {
    return 'gemini';
  }
  return 'magpie';
}

export function isMagpieRoutingGroupId(strippedId: string, magpieLabel?: string | null): boolean {
  if (strippedId.startsWith('group/') || strippedId.startsWith('auto/')) {
    return true;
  }
  if (typeof magpieLabel === 'string') {
    const normalized = magpieLabel.trim().toLowerCase();
    if (normalized.endsWith('· routing group')) {
      return true;
    }
  }
  return false;
}

interface ParsedMagpieLabelMeta {
  readonly isRoutingGroup: boolean;
  readonly provider: string;
  readonly providerName: string;
  readonly displayNameFromLabel: string | null;
}

export function parseMagpieLabelMeta(input: {
  readonly strippedId: string;
  readonly magpieLabel?: string | null;
  readonly ownedBy?: string | null;
  readonly providerNameById?: ReadonlyMap<string, string>;
}): ParsedMagpieLabelMeta {
  const rawLabel = typeof input.magpieLabel === 'string' ? input.magpieLabel.trim() : '';
  const sepIdx = rawLabel.lastIndexOf(' · ');
  const labelPrefix = sepIdx > 0 ? rawLabel.slice(0, sepIdx).trim() : null;
  const labelSuffix = sepIdx > 0 ? rawLabel.slice(sepIdx + 3).trim() : null;

  if (isMagpieRoutingGroupId(input.strippedId, rawLabel)) {
    return {
      isRoutingGroup: true,
      provider: MAGPIE_ROUTING_GROUP_PROVIDER_ID,
      providerName: MAGPIE_ROUTING_GROUP_LABEL,
      displayNameFromLabel: labelPrefix && labelPrefix.length > 0 ? labelPrefix : null,
    };
  }

  const provider = inferProviderIdFromModelId(input.strippedId, input.ownedBy);
  const mappedName = input.providerNameById?.get(provider)?.trim();
  const providerName =
    labelSuffix && labelSuffix.length > 0
      ? labelSuffix
      : mappedName && mappedName.length > 0
        ? mappedName
        : friendlyMagpieProviderName(provider);

  return {
    isRoutingGroup: false,
    provider,
    providerName,
    displayNameFromLabel: labelPrefix && labelPrefix.length > 0 ? labelPrefix : null,
  };
}

export function resolveMagpieOpenAiV1BaseUrl(rawUrl: string): string {
  const normalized = normalizeMagpieOpenAiBaseUrl(rawUrl);
  if (normalized.length === 0) {
    return '';
  }
  try {
    const parsed = new URL(normalized);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (cleanPath.length === 0 || cleanPath === '/') {
      parsed.pathname = '/v1';
      return parsed.toString().replace(/\/+$/, '');
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return normalized;
  }
}

export function normalizeMagpieGatewayAddrToV1Url(addr: string): string | null {
  const trimmed = addr.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let candidate: string;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else {
    const ipv6Wildcard = /^\[::\]:(\d+)$/.exec(trimmed);
    const ipv4Wildcard = /^0\.0\.0\.0:(\d+)$/.exec(trimmed);
    const hostPortMatch = ipv6Wildcard ?? ipv4Wildcard;
    if (hostPortMatch?.[1] !== undefined) {
      candidate = `http://127.0.0.1:${hostPortMatch[1]}`;
    } else {
      candidate = `http://${trimmed}`;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!isLoopbackEndpointUrl(parsed.toString())) {
      return null;
    }
    return resolveMagpieOpenAiV1BaseUrl(parsed.toString());
  } catch {
    return null;
  }
}
