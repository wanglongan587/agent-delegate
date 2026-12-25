import type { MagpieCatalogProbe } from '@agent-delegate/contracts';

export const DEFAULT_LOCAL_MAGPIE_API_KEY = 'magpie';

/**
 * Returns true when `rawUrl` targets the local loopback interface (`127.0.0.1`, `localhost`, `::1`).
 */
export function isLoopbackEndpointUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function effectiveUrlPort(url: URL): string {
  if (url.port.length > 0) {
    return url.port;
  }
  return url.protocol === 'https:' ? '443' : '80';
}

const CODEX_BACKEND_PATH_RE =
  /\/backend-api\/codex(?:\/v1)?(?:\/(?:chat\/completions|responses))?$/i;
const V1_ENDPOINT_SUFFIX_RE = /\/v1\/(?:chat\/completions|responses)$/i;

/**
 * Normalizes a Magpie base URL to an OpenAI-compatible `/v1` base URL.
 * Rewrites Codex Responses API paths (`/backend-api/codex`, `/backend-api/codex/v1`,
 * `/backend-api/codex/responses`, `/backend-api/codex/chat/completions`) and
 * `/v1/responses` / `/v1/chat/completions` to `/v1`, and trims trailing slashes.
 */
export function normalizeMagpieOpenAiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (CODEX_BACKEND_PATH_RE.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(CODEX_BACKEND_PATH_RE, '/v1');
    } else if (V1_ENDPOINT_SUFFIX_RE.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(V1_ENDPOINT_SUFFIX_RE, '/v1');
    } else {
      parsed.pathname = cleanPath || '/';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    const noTrailing = trimmed.replace(/\/+$/, '');
    if (CODEX_BACKEND_PATH_RE.test(noTrailing)) {
      return noTrailing.replace(CODEX_BACKEND_PATH_RE, '/v1');
    }
    if (V1_ENDPOINT_SUFFIX_RE.test(noTrailing)) {
      return noTrailing.replace(V1_ENDPOINT_SUFFIX_RE, '/v1');
    }
    return noTrailing;
  }
}

/**
 * Returns true when `rawUrl`'s pathname explicitly targets an OpenAI `/v1` base URL
 * (and is not a Codex `/backend-api/codex/...` Responses path).
 */
export function isOpenAiV1BaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (/\/backend-api\/codex(?:\/|$)/i.test(cleanPath)) {
      return false;
    }
    return /\/v1$/i.test(cleanPath);
  } catch {
    if (/\/backend-api\/codex(?:\/|$)/i.test(trimmed)) {
      return false;
    }
    return /\/v1\/?$/i.test(trimmed);
  }
}

/**
 * Selects the best OpenAI Chat Completions compatible base URL across Magpie config sources:
 * 1. Prefer an explicit `/v1` base URL from Pi or OpenCode (not rewritten from `/backend-api/codex`).
 * 2. Next prefer an explicit `/v1` base URL from Codex.
 * 3. Fall back to any other Pi or OpenCode base URL (normalized).
 * 4. Fall back to Codex's `base_url` normalized (`/backend-api/codex` -> `/v1`).
 */
export function selectPreferredMagpieOpenAiBaseUrl(candidates: {
  readonly piBaseUrl?: string | null;
  readonly opencodeBaseUrl?: string | null;
  readonly codexBaseUrl?: string | null;
}): string | null {
  const openaiSources = [candidates.piBaseUrl, candidates.opencodeBaseUrl]
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => u.length > 0);
  const codexRaw = typeof candidates.codexBaseUrl === 'string' ? candidates.codexBaseUrl.trim() : '';

  for (const raw of openaiSources) {
    if (isOpenAiV1BaseUrl(raw)) {
      return normalizeMagpieOpenAiBaseUrl(raw);
    }
  }
  if (codexRaw.length > 0 && isOpenAiV1BaseUrl(codexRaw)) {
    return normalizeMagpieOpenAiBaseUrl(codexRaw);
  }
  if (openaiSources.length > 0) {
    return normalizeMagpieOpenAiBaseUrl(openaiSources[0]!);
  }
  if (codexRaw.length > 0) {
    return normalizeMagpieOpenAiBaseUrl(codexRaw);
  }
  return null;
}

/**
 * Normalizes an endpoint URL for OpenAI Chat Completions (`POST .../chat/completions`).
 * - Rewrites `/backend-api/codex` (including `/v1`, `/chat/completions`, or `/responses`)
 *   and `/v1/responses` to `/v1/chat/completions`.
 * - Upgrades bare `/v1` base URLs to `/v1/chat/completions`.
 * - When `treatAsBaseUrl` is true, upgrades bare origins to `/v1/chat/completions` and
 *   appends `/chat/completions` to custom non-empty base paths if not already present.
 * - Preserves custom full paths (e.g., `/route`) when `treatAsBaseUrl` is false.
 */
export function resolveOpenAiChatCompletionsUrl(
  rawUrl: string,
  options?: { readonly treatAsBaseUrl?: boolean },
): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const treatAsBase = options?.treatAsBaseUrl === true;
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (CODEX_BACKEND_PATH_RE.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(CODEX_BACKEND_PATH_RE, '/v1/chat/completions');
    } else if (/\/v1\/responses$/i.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(/\/v1\/responses$/i, '/v1/chat/completions');
    } else if (/\/chat\/completions$/i.test(cleanPath)) {
      parsed.pathname = cleanPath;
    } else if (/\/v1$/i.test(cleanPath)) {
      parsed.pathname = `${cleanPath}/chat/completions`;
    } else if (treatAsBase) {
      parsed.pathname = cleanPath.length === 0 ? '/v1/chat/completions' : `${cleanPath}/chat/completions`;
    } else {
      parsed.pathname = cleanPath || '/';
    }
    return parsed.toString();
  } catch {
    const noTrailing = trimmed.replace(/\/+$/, '');
    if (CODEX_BACKEND_PATH_RE.test(noTrailing)) {
      return noTrailing.replace(CODEX_BACKEND_PATH_RE, '/v1/chat/completions');
    }
    if (/\/v1\/responses$/i.test(noTrailing)) {
      return noTrailing.replace(/\/v1\/responses$/i, '/v1/chat/completions');
    }
    if (/\/chat\/completions$/i.test(noTrailing)) {
      return noTrailing;
    }
    if (/\/v1$/i.test(noTrailing) || treatAsBase) {
      return `${noTrailing}/chat/completions`;
    }
    return noTrailing;
  }
}

/**
 * Resolves the bearer API key for an OpenAI-compatible HTTP request:
 * - Explicit `explicitApiKey` always wins when non-empty.
 * - Otherwise, when `targetUrl` hits a detected loopback Magpie endpoint (`127.0.0.1` / `localhost` / `::1`)
 *   matching protocol and port, returns `'magpie'`.
 * - Otherwise returns `null` so no `Authorization` header is attached.
 */
export function resolveOpenAiEndpointApiKey(params: {
  readonly targetUrl: string;
  readonly explicitApiKey?: string | null;
  readonly magpieCatalog?: MagpieCatalogProbe | null;
}): string | null {
  const explicit = params.explicitApiKey?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const catalog = params.magpieCatalog;
  if (!catalog?.detected || !catalog.endpointUrl) {
    return null;
  }
  if (!isLoopbackEndpointUrl(params.targetUrl)) {
    return null;
  }
  try {
    const target = new URL(params.targetUrl.trim());
    const magpie = new URL(normalizeMagpieOpenAiBaseUrl(catalog.endpointUrl));
    if (!isLoopbackEndpointUrl(magpie.toString())) {
      return null;
    }
    if (target.protocol === magpie.protocol && effectiveUrlPort(target) === effectiveUrlPort(magpie)) {
      return DEFAULT_LOCAL_MAGPIE_API_KEY;
    }
    return null;
  } catch {
    return null;
  }
}
