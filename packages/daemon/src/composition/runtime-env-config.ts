import type { GroupRouterL2Config } from '../application/rooms/index.js';

export const ENV_L2_ENDPOINT_URL = 'AGENT_DELEGATE_L2_ENDPOINT_URL';
export const ENV_L2_API_KEY = 'AGENT_DELEGATE_L2_API_KEY';
export const ENV_L2_MODEL = 'AGENT_DELEGATE_L2_MODEL';
export const ENV_L2_TIMEOUT_MS = 'AGENT_DELEGATE_L2_TIMEOUT_MS';
export const ENV_L1_MODEL = 'AGENT_DELEGATE_L1_MODEL';
export const ENV_L1_TIMEOUT_MS = 'AGENT_DELEGATE_L1_TIMEOUT_MS';
export const ENV_EXTRACTION_TIMEOUT_MS = 'AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS';

export interface ResolvedL1EnvConfig {
  readonly l1Model?: string;
  readonly l1TimeoutMs?: number;
  readonly extractionTimeoutMs?: number;
}

function parseBoundedEnvTimeout(
  env: NodeJS.ProcessEnv,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = env[name]?.trim() ?? '';
  if (raw.length === 0) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

export function resolveL1ConfigFromEnv(env: NodeJS.ProcessEnv): ResolvedL1EnvConfig {
  const rawModel = env[ENV_L1_MODEL]?.trim() ?? '';
  const l1TimeoutMs = parseBoundedEnvTimeout(env, ENV_L1_TIMEOUT_MS, 1000, 180_000);
  const extractionTimeoutMs = parseBoundedEnvTimeout(env, ENV_EXTRACTION_TIMEOUT_MS, 1000, 300_000);
  return {
    ...(rawModel.length > 0 ? { l1Model: rawModel } : {}),
    ...(l1TimeoutMs !== undefined ? { l1TimeoutMs } : {}),
    ...(extractionTimeoutMs !== undefined ? { extractionTimeoutMs } : {}),
  };
}

export function resolveL2ConfigFromEnv(env: NodeJS.ProcessEnv): GroupRouterL2Config | undefined {
  const rawEndpoint = env[ENV_L2_ENDPOINT_URL]?.trim() ?? '';
  const rawModel = env[ENV_L2_MODEL]?.trim() ?? '';
  const rawApiKey = env[ENV_L2_API_KEY]?.trim() ?? '';
  const rawTimeout = env[ENV_L2_TIMEOUT_MS]?.trim() ?? '';

  if (rawEndpoint.length === 0 && rawModel.length === 0) {
    return undefined;
  }
  if (rawEndpoint.length === 0) {
    throw new Error(`${ENV_L2_ENDPOINT_URL} is required when ${ENV_L2_MODEL} is set.`);
  }
  if (rawModel.length === 0) {
    throw new Error(`${ENV_L2_MODEL} is required when ${ENV_L2_ENDPOINT_URL} is set.`);
  }
  if (/[\s\0]/.test(rawEndpoint)) {
    throw new Error(`${ENV_L2_ENDPOINT_URL} must be a valid http/https URL without whitespace.`);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawEndpoint);
  } catch {
    throw new Error(`${ENV_L2_ENDPOINT_URL} is not a valid URL.`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`${ENV_L2_ENDPOINT_URL} must use http: or https: protocol.`);
  }

  let timeoutMs: number | undefined;
  if (rawTimeout.length > 0) {
    if (!/^\d+$/.test(rawTimeout)) {
      throw new Error(`${ENV_L2_TIMEOUT_MS} must be an integer between 100 and 120000.`);
    }
    const parsedTimeout = Number(rawTimeout);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < 100 || parsedTimeout > 120_000) {
      throw new Error(`${ENV_L2_TIMEOUT_MS} must be an integer between 100 and 120000.`);
    }
    timeoutMs = parsedTimeout;
  }

  return {
    endpointUrl: rawEndpoint,
    model: rawModel,
    ...(rawApiKey.length > 0 ? { apiKey: rawApiKey } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function buildDriverEnvWithoutL2Secrets(
  env: NodeJS.ProcessEnv,
  l2Config: GroupRouterL2Config | undefined,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  const secretValue = l2Config?.apiKey;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (key.toUpperCase() === ENV_L2_API_KEY) {
      continue;
    }
    if (secretValue !== undefined && secretValue.length > 0 && value === secretValue) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export function collectL2Secrets(
  env: NodeJS.ProcessEnv,
  l2Config: GroupRouterL2Config | undefined,
): string[] {
  const out: string[] = [];
  const rawEnvKey = env[ENV_L2_API_KEY]?.trim();
  if (rawEnvKey) {
    out.push(rawEnvKey);
  }
  if (l2Config?.apiKey && l2Config.apiKey.trim().length > 0) {
    out.push(l2Config.apiKey.trim());
  }
  if (l2Config?.headers !== undefined) {
    for (const [name, value] of Object.entries(l2Config.headers)) {
      const lower = name.toLowerCase();
      if (
        lower === 'authorization' ||
        lower === 'x-api-key' ||
        lower.includes('key') ||
        lower.includes('token')
      ) {
        const trimmed = value.trim();
        if (trimmed.length > 0) {
          out.push(trimmed);
          const strippedBearer = trimmed.replace(/^Bearer\s+/i, '').trim();
          if (strippedBearer.length > 0) {
            out.push(strippedBearer);
          }
        }
      }
    }
  }
  return out;
}
