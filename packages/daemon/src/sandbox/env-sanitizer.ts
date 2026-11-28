import type { AdapterId } from '@agent-delegate/shared';

export const FORBIDDEN_TOKEN_ENV_KEYS = [
  'AGENT_DELEGATE_DAEMON_TOKEN',
  'DAEMON_TOKEN',
  'AGENT_DELEGATE_TOKEN',
  'AGENT_DELEGATE_MASTER_TOKEN',
] as const;

const FORBIDDEN_TOKEN_ENV_KEYS_LOWER: ReadonlySet<string> = new Set(
  FORBIDDEN_TOKEN_ENV_KEYS.map((key) => key.toLowerCase()),
);

export interface SanitizeChildEnvOptions {
  readonly adapterId?: AdapterId;
  readonly codexHomeDir: string;
  readonly opencodeConfigPath: string;
  readonly opencodeConfigDir: string;
  readonly piAgentDir: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: NodeJS.ProcessEnv;
  readonly daemonToken?: string;
  readonly sessionMcpToken?: string;
  readonly additionalSecretsToScrub?: readonly string[];
}

function isValidEnvEntry(key: string, value: string | undefined): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (key.length === 0 || key.includes('=') || key.includes('\0') || value.includes('\0')) {
    return false;
  }
  return true;
}

function normalizeSecrets(secrets: readonly (string | undefined)[]): string[] {
  const result: string[] = [];
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      result.push(s);
    }
  }
  return result;
}

function valueContainsAnySecret(value: string, secrets: readonly string[]): boolean {
  for (const secret of secrets) {
    if (value.includes(secret)) {
      return true;
    }
  }
  return false;
}

/**
 * Strips forbidden daemon token env variable names (case-insensitively) and any variable whose
 * value contains any secret string, without mutating the source map.
 */
export function sanitizeSecretEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  secrets: readonly (string | undefined)[] = [],
): Record<string, string> {
  const activeSecrets = normalizeSecrets(secrets);
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (!isValidEnvEntry(key, value)) {
      continue;
    }
    if (FORBIDDEN_TOKEN_ENV_KEYS_LOWER.has(key.toLowerCase())) {
      continue;
    }
    if (valueContainsAnySecret(value, activeSecrets)) {
      continue;
    }
    sanitized[key] = value;
  }

  return sanitized;
}

/**
 * Builds a sanitized child process environment for a mounted sandbox:
 * - Never mutates `baseEnv` (`process.env`) or `extraEnv`.
 * - Enforces isolated adapter directories (`CODEX_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`,
 *   `PI_CODING_AGENT_DIR`) AFTER merging `extraEnv` so callers cannot weaken sandbox isolation.
 * - Never overrides `CLAUDE_CONFIG_DIR` for `claude-code` so existing `~/.claude` auth works.
 * - Scrubs forbidden token env names (case-insensitive) AND any variable whose value contains
 *   `daemonToken`, `sessionMcpToken`, or `additionalSecretsToScrub`.
 */
export function sanitizeChildEnv(options: SanitizeChildEnvOptions): NodeJS.ProcessEnv {
  const baseEnv = options.baseEnv ?? process.env;
  const secrets = normalizeSecrets([
    options.daemonToken,
    options.sessionMcpToken,
    ...(options.additionalSecretsToScrub ?? []),
  ]);

  const merged: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (isValidEnvEntry(key, value)) {
      merged[key] = value;
    }
  }

  if (options.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (isValidEnvEntry(key, value)) {
        merged[key] = value;
      }
    }
  }

  // Enforce mandatory isolated adapter paths AFTER extraEnv so they cannot be overridden.
  if (options.adapterId === undefined || options.adapterId === 'codex') {
    merged['CODEX_HOME'] = options.codexHomeDir;
  }
  if (options.adapterId === undefined || options.adapterId === 'opencode') {
    merged['OPENCODE_CONFIG'] = options.opencodeConfigPath;
    merged['OPENCODE_CONFIG_DIR'] = options.opencodeConfigDir;
  }
  if (options.adapterId === undefined || options.adapterId === 'pi') {
    merged['PI_CODING_AGENT_DIR'] = options.piAgentDir;
  }

  // Final scrub pass across all keys.
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(merged)) {
    if (FORBIDDEN_TOKEN_ENV_KEYS_LOWER.has(key.toLowerCase())) {
      continue;
    }
    if (valueContainsAnySecret(value, secrets)) {
      continue;
    }
    out[key] = value;
  }

  return out;
}
