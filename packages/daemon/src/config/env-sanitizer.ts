import type { AdapterId } from '@agent-delegate/contracts';

export const FORBIDDEN_TOKEN_ENV_KEYS = [
  'AGENT_DELEGATE_DAEMON_TOKEN',
  'DAEMON_TOKEN',
  'AGENT_DELEGATE_TOKEN',
  'AGENT_DELEGATE_MASTER_TOKEN',
] as const;

const FORBIDDEN_TOKEN_ENV_KEYS_LOWER: ReadonlySet<string> = new Set(
  FORBIDDEN_TOKEN_ENV_KEYS.map((key) => key.toLowerCase()),
);

const GIT_OVERRIDE_ENV_KEYS_UPPER: ReadonlySet<string> = new Set<string>([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
]);

const SCRUBBED_SENSITIVE_ENV_KEYS_UPPER: ReadonlySet<string> = new Set<string>([
  'DAEMON_TOKEN',
  'SESSION_MCP_TOKEN',
]);

const MSYS_SHELL_ENV_KEYS_UPPER: ReadonlySet<string> = new Set<string>(['MSYSTEM']);

/**
 * Builds a scrubbed subprocess environment suitable for `git` / `gh` and diagnostic probes:
 * - Drops empty, `=`, and NUL-containing keys/values.
 * - Case-insensitively strips `MSYSTEM` (prevents Git Bash `0xC0000005` crashes on Windows),
 *   all repo-binding `GIT_*` override variables, `DAEMON_TOKEN`, `SESSION_MCP_TOKEN`, and all
 *   `AGENT_DELEGATE_*` variables.
 * - Forces `GIT_TERMINAL_PROMPT=0` so headless calls never hang waiting for interactive input.
 * - Applies `explicitOverrides` without mutating `baseEnv`.
 */
export function buildScrubbedEnv(
  explicitOverrides?: Readonly<Record<string, string | undefined>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!isValidEnvEntry(key, value)) {
      continue;
    }
    const upperKey = key.toUpperCase();
    if (upperKey.startsWith('AGENT_DELEGATE_')) {
      continue;
    }
    if (SCRUBBED_SENSITIVE_ENV_KEYS_UPPER.has(upperKey)) {
      continue;
    }
    if (GIT_OVERRIDE_ENV_KEYS_UPPER.has(upperKey)) {
      continue;
    }
    if (MSYS_SHELL_ENV_KEYS_UPPER.has(upperKey)) {
      continue;
    }
    cleanEnv[key] = value;
  }

  cleanEnv['GIT_TERMINAL_PROMPT'] = '0';

  if (explicitOverrides !== undefined) {
    for (const [key, value] of Object.entries(explicitOverrides)) {
      if (value === undefined) {
        delete cleanEnv[key];
      } else if (isValidEnvEntry(key, value)) {
        cleanEnv[key] = value;
      }
    }
  }

  return cleanEnv;
}

interface SanitizeChildEnvOptions {
  readonly adapterId?: AdapterId;
  readonly claudeConfigDir?: string | null;
  readonly codexHomeDir: string;
  readonly opencodeConfigPath: string;
  readonly opencodeConfigDir: string;
  readonly opencodeDataDir?: string;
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
 * Builds a sanitized child process environment for a mounted session overlay:
 * - Never mutates `baseEnv` (`process.env`) or `extraEnv`.
 * - Enforces isolated adapter directories (`CLAUDE_CONFIG_DIR` when `claudeConfigDir` is
 *   provided for `claude-code`, `CODEX_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`,
 *   `PI_CODING_AGENT_DIR`) AFTER merging `extraEnv` so callers cannot weaken isolation.
 * - Preserves existing `CLAUDE_CONFIG_DIR` fallback when `claudeConfigDir` is omitted.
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
  if (
    options.adapterId === 'claude-code' &&
    typeof options.claudeConfigDir === 'string' &&
    options.claudeConfigDir.trim().length > 0
  ) {
    merged['CLAUDE_CONFIG_DIR'] = options.claudeConfigDir;
  }
  if (options.adapterId === undefined || options.adapterId === 'codex') {
    merged['CODEX_HOME'] = options.codexHomeDir;
  }
  if (options.adapterId === undefined || options.adapterId === 'opencode') {
    merged['OPENCODE_CONFIG'] = options.opencodeConfigPath;
    merged['OPENCODE_CONFIG_DIR'] = options.opencodeConfigDir;
    if (
      typeof options.opencodeDataDir === 'string' &&
      options.opencodeDataDir.trim().length > 0
    ) {
      merged['XDG_DATA_HOME'] = options.opencodeDataDir;
    }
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
