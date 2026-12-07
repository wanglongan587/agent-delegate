import {
  type AssetTargetCliId,
  CONTROL_CHAR_REGEX,
  ENV_VAR_NAME_REGEX,
  type McpAssetServer,
  type McpAssetTransport,
} from '@agent-delegate/shared';
import * as tomlPatch from '@decimalturn/toml-patch';
import * as jsoncParser from 'jsonc-parser';
import { DaemonServiceError } from '../services/service-errors.js';

const PLAINTEXT_SECRET_REGEX =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|Bearer\s+(?!\{?env:|\$\{)[A-Za-z0-9._-]{12,})/i;

const ENV_PLACEHOLDER_REGEX = /^(?:\{env:([A-Z_][A-Z0-9_]*)\}|\$\{([A-Z_][A-Z0-9_]*)\})$/;
const BEARER_ENV_PLACEHOLDER_REGEX =
  /^Bearer\s+(?:\{env:([A-Z_][A-Z0-9_]*)\}|\$\{([A-Z_][A-Z0-9_]*)\})$/i;

export type McpServerValidationInput = Pick<
  McpAssetServer,
  'name' | 'transport' | 'command' | 'args' | 'url' | 'envKeys' | 'bearerTokenEnvVar'
>;

export interface PatchMcpConfigOptions {
  /** Managed server names from prior syncs that should be removed if omitted or disabled. */
  readonly previousManagedNames?: readonly string[];
}

export interface ExtractedMcpServerDraft {
  readonly name: string;
  readonly transport: McpAssetTransport;
  readonly command: string | null;
  readonly args: string[];
  readonly url: string | null;
  readonly envKeys: string[];
  readonly bearerTokenEnvVar: string | null;
  readonly enabled: boolean;
  readonly detectedPlaintextSecrets: string[];
}

function containsControlChar(value: string): boolean {
  return CONTROL_CHAR_REGEX.test(value);
}

function containsPlaintextSecret(value: string): boolean {
  return PLAINTEXT_SECRET_REGEX.test(value);
}

/**
 * Validates that an MCP server definition contains zero plaintext secret tokens or control
 * characters and uses valid `http:`/`https:` URLs and `ENV_VAR_NAME_REGEX` references,
 * while permitting legitimate `--flag=value` CLI arguments and `?k=v` query strings.
 */
export function assertNoPlaintextSecrets(server: McpServerValidationInput): void {
  if (typeof server.name !== 'string' || server.name.trim().length === 0 || containsControlChar(server.name)) {
    throw new DaemonServiceError(
      400,
      'VALIDATION_ERROR',
      `Invalid MCP server name "${String(server.name)}": must be non-empty without control characters.`,
    );
  }

  for (const envKey of server.envKeys) {
    if (!ENV_VAR_NAME_REGEX.test(envKey)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `Invalid envKey "${envKey}" on MCP server "${server.name}": must match ${ENV_VAR_NAME_REGEX.source}.`,
      );
    }
  }

  if (server.bearerTokenEnvVar !== null && server.bearerTokenEnvVar !== undefined) {
    if (!ENV_VAR_NAME_REGEX.test(server.bearerTokenEnvVar)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `Invalid bearerTokenEnvVar "${server.bearerTokenEnvVar}" on MCP server "${server.name}": must match ${ENV_VAR_NAME_REGEX.source}.`,
      );
    }
  }

  if (server.command !== null) {
    if (containsControlChar(server.command)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" command must not contain control or NUL characters.`,
      );
    }
    if (containsPlaintextSecret(server.command)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" command appears to contain a plaintext secret token; use envKeys instead.`,
      );
    }
  }

  for (const arg of server.args) {
    if (typeof arg !== 'string' || containsControlChar(arg)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" args must not contain control or NUL characters.`,
      );
    }
    if (containsPlaintextSecret(arg)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" arg appears to contain a plaintext secret token; use envKeys instead.`,
      );
    }
  }

  if (server.url !== null) {
    if (containsControlChar(server.url)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" URL must not contain control or NUL characters.`,
      );
    }
    if (containsPlaintextSecret(server.url)) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" URL appears to contain a plaintext secret token; use bearerTokenEnvVar instead.`,
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(server.url);
    } catch (err) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" has an invalid URL "${server.url}".`,
        { cause: err },
      );
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" URL must use http: or https: protocol.`,
      );
    }
    if (parsedUrl.username !== '' || parsedUrl.password !== '') {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `MCP server "${server.name}" URL must not embed userinfo credentials; use bearerTokenEnvVar instead.`,
      );
    }
  }

  if (server.transport === 'stdio' && (server.command === null || server.command.trim().length === 0)) {
    throw new DaemonServiceError(
      400,
      'VALIDATION_ERROR',
      `MCP server "${server.name}" with stdio transport requires a non-empty command.`,
    );
  }
  if (server.transport === 'streamable_http' && (server.url === null || server.url.trim().length === 0)) {
    throw new DaemonServiceError(
      400,
      'VALIDATION_ERROR',
      `MCP server "${server.name}" with streamable_http transport requires a non-empty URL.`,
    );
  }
}

function getJsoncContainerKey(targetCli: AssetTargetCliId): 'mcp' | 'mcpServers' {
  if (targetCli === 'codex') {
    throw new DaemonServiceError(
      400,
      'VALIDATION_ERROR',
      'Codex uses TOML config (patchTomlMcpConfig), not JSONC.',
    );
  }
  return targetCli === 'opencode' ? 'mcp' : 'mcpServers';
}

function buildJsoncServerEntry(
  server: McpAssetServer,
  targetCli: AssetTargetCliId,
): Record<string, unknown> {
  if (targetCli === 'opencode') {
    if (server.transport === 'stdio') {
      const entry: Record<string, unknown> = {
        type: 'local',
        command: [server.command!, ...server.args],
      };
      if (server.envKeys.length > 0) {
        entry['environment'] = Object.fromEntries(
          server.envKeys.map((key) => [key, `{env:${key}}`]),
        );
      }
      entry['enabled'] = true;
      return entry;
    }
    const entry: Record<string, unknown> = {
      type: 'remote',
      url: server.url!,
    };
    if (server.bearerTokenEnvVar !== null) {
      entry['headers'] = {
        Authorization: `Bearer {env:${server.bearerTokenEnvVar}}`,
      };
    }
    entry['enabled'] = true;
    return entry;
  }

  if (server.transport === 'stdio') {
    const entry: Record<string, unknown> = {
      command: server.command!,
      args: [...server.args],
    };
    if (server.envKeys.length > 0) {
      entry['env'] = Object.fromEntries(
        server.envKeys.map((key) => [key, `\${${key}}`]),
      );
    }
    return entry;
  }

  const entry: Record<string, unknown> = {
    type: 'http',
    url: server.url!,
  };
  if (server.bearerTokenEnvVar !== null) {
    entry['headers'] = {
      Authorization: `Bearer \${${server.bearerTokenEnvVar}}`,
    };
  }
  return entry;
}

function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Losslessly patches a JSONC MCP config (`opencode.jsonc`, `.claude.json`, `.cursor/mcp.json`,
 * `.pi/agent/mcp.json`, `.gemini/antigravity/mcp_config.json`) using `jsonc-parser`
 * `parseTree` + `modify` + `applyEdits`, preserving comments, trailing commas, and unmanaged keys.
 */
export function patchJsoncMcpConfig(
  existingText: string,
  servers: readonly McpAssetServer[],
  targetCli: AssetTargetCliId,
  options?: PatchMcpConfigOptions,
): string {
  const containerKey = getJsoncContainerKey(targetCli);
  for (const server of servers) {
    assertNoPlaintextSecrets(server);
  }

  const eol = existingText.length > 0 ? detectEol(existingText) : '\n';
  const hasExistingContent = existingText.trim().length > 0;

  let current = hasExistingContent ? existingText : `{${eol}}${eol}`;
  if (hasExistingContent) {
    const errors: jsoncParser.ParseError[] = [];
    const tree = jsoncParser.parseTree(existingText, errors, {
      disallowComments: false,
      allowTrailingComma: true,
      allowEmptyContent: false,
    });
    if (errors.length > 0 || tree === undefined || tree.type !== 'object') {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        `Existing JSONC configuration for ${targetCli} contains syntax errors or is not a JSON object.`,
        { details: errors },
      );
    }
  }

  const formattingOptions: jsoncParser.FormattingOptions = {
    tabSize: 2,
    insertSpaces: true,
    eol,
  };

  const incomingByName = new Map<string, McpAssetServer>(servers.map((s) => [s.name, s]));

  // Remove stale managed servers that were previously synced but omitted now.
  if (options?.previousManagedNames) {
    for (const prevName of options.previousManagedNames) {
      if (incomingByName.has(prevName)) {
        continue;
      }
      const tree = jsoncParser.parseTree(current, [], {
        disallowComments: false,
        allowTrailingComma: true,
      });
      if (tree && jsoncParser.findNodeAtLocation(tree, [containerKey, prevName]) !== undefined) {
        const edits = jsoncParser.modify(current, [containerKey, prevName], undefined, {
          formattingOptions,
        });
        current = jsoncParser.applyEdits(current, edits);
      }
    }
  }

  for (const server of servers) {
    const tree = jsoncParser.parseTree(current, [], {
      disallowComments: false,
      allowTrailingComma: true,
    });
    const existingNode =
      tree !== undefined
        ? jsoncParser.findNodeAtLocation(tree, [containerKey, server.name])
        : undefined;

    if (!server.enabled) {
      if (existingNode !== undefined) {
        const edits = jsoncParser.modify(current, [containerKey, server.name], undefined, {
          formattingOptions,
        });
        current = jsoncParser.applyEdits(current, edits);
      }
      continue;
    }

    const entry = buildJsoncServerEntry(server, targetCli);
    const edits = jsoncParser.modify(current, [containerKey, server.name], entry, {
      formattingOptions,
    });
    current = jsoncParser.applyEdits(current, edits);
  }

  // Ensure the container object exists even when all servers were disabled/empty and no container existed.
  const finalTree = jsoncParser.parseTree(current, [], {
    disallowComments: false,
    allowTrailingComma: true,
  });
  if (
    finalTree !== undefined &&
    jsoncParser.findNodeAtLocation(finalTree, [containerKey]) === undefined
  ) {
    const edits = jsoncParser.modify(current, [containerKey], {}, { formattingOptions });
    current = jsoncParser.applyEdits(current, edits);
  }

  if (!current.endsWith('\n')) {
    current += eol;
  }

  const verifyErrors: jsoncParser.ParseError[] = [];
  const verified = jsoncParser.parse(current, verifyErrors, {
    disallowComments: false,
    allowTrailingComma: true,
    allowEmptyContent: false,
  });
  if (verifyErrors.length > 0 || typeof verified !== 'object' || verified === null || Array.isArray(verified)) {
    throw new DaemonServiceError(
      500,
      'PATCH_VERIFICATION_FAILED',
      `Patched JSONC configuration for ${targetCli} failed post-patch syntax verification.`,
      { details: verifyErrors },
    );
  }

  return current;
}

function normalizeEnvVarNameCandidate(rawKey: string): string | null {
  if (ENV_VAR_NAME_REGEX.test(rawKey)) {
    return rawKey;
  }
  const normalized = rawKey
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .replace(/^[^A-Z_]+/, '');
  return ENV_VAR_NAME_REGEX.test(normalized) ? normalized : null;
}

function extractEnvKeysAndDetectSecrets(
  rawEnv: unknown,
  detectedPlaintextSecrets: string[],
): string[] {
  if (typeof rawEnv !== 'object' || rawEnv === null || Array.isArray(rawEnv)) {
    return [];
  }
  const keys = new Set<string>();
  for (const [rawKey, rawVal] of Object.entries(rawEnv as Record<string, unknown>)) {
    const valStr = typeof rawVal === 'string' ? rawVal : '';
    const refMatch = ENV_PLACEHOLDER_REGEX.exec(valStr);
    if (refMatch) {
      const refName = refMatch[1] ?? refMatch[2];
      if (refName && ENV_VAR_NAME_REGEX.test(refName)) {
        keys.add(refName);
        continue;
      }
    }

    const candidateKey = normalizeEnvVarNameCandidate(rawKey);
    if (valStr.length > 0 && containsPlaintextSecret(valStr)) {
      detectedPlaintextSecrets.push(
        `Masked plaintext secret for env "${rawKey}"${candidateKey ? ` -> use ${candidateKey}` : ''}.`,
      );
    } else if (
      valStr.length > 0 &&
      /(?:KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH)/i.test(rawKey) &&
      !ENV_PLACEHOLDER_REGEX.test(valStr)
    ) {
      detectedPlaintextSecrets.push(
        `Masked literal credential value for env "${rawKey}"${candidateKey ? ` -> use ${candidateKey}` : ''}.`,
      );
    }
    if (candidateKey !== null) {
      keys.add(candidateKey);
    }
  }
  return Array.from(keys);
}

function extractBearerEnvVarFromHeaders(
  rawHeaders: unknown,
  detectedPlaintextSecrets: string[],
): string | null {
  if (typeof rawHeaders !== 'object' || rawHeaders === null || Array.isArray(rawHeaders)) {
    return null;
  }
  for (const [headerName, headerValue] of Object.entries(rawHeaders as Record<string, unknown>)) {
    if (headerName.toLowerCase() !== 'authorization' || typeof headerValue !== 'string') {
      continue;
    }
    const envMatch = BEARER_ENV_PLACEHOLDER_REGEX.exec(headerValue.trim());
    if (envMatch) {
      const envName = envMatch[1] ?? envMatch[2];
      if (envName && ENV_VAR_NAME_REGEX.test(envName)) {
        return envName;
      }
    }
    if (/^Bearer\s+/i.test(headerValue.trim())) {
      detectedPlaintextSecrets.push(
        'Masked literal Authorization Bearer token -> substituted placeholder API_BEARER_TOKEN.',
      );
      return 'API_BEARER_TOKEN';
    }
  }
  return null;
}

/**
 * Extracts normalized MCP server drafts from JSONC config (`opencode.jsonc` or `mcpServers` JSON),
 * masking/flagging any literal secret values instead of returning plaintext credentials.
 */
export function extractJsoncMcpServers(
  text: string,
  targetCli: AssetTargetCliId,
): ExtractedMcpServerDraft[] {
  const containerKey = getJsoncContainerKey(targetCli);
  if (text.trim().length === 0) {
    return [];
  }

  const errors: jsoncParser.ParseError[] = [];
  const parsed: unknown = jsoncParser.parse(text, errors, {
    disallowComments: false,
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length > 0 || typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DaemonServiceError(
      400,
      'VALIDATION_ERROR',
      `Failed to parse JSONC MCP config for ${targetCli}.`,
      { details: errors },
    );
  }

  const container = (parsed as Record<string, unknown>)[containerKey];
  if (typeof container !== 'object' || container === null || Array.isArray(container)) {
    return [];
  }

  const drafts: ExtractedMcpServerDraft[] = [];
  for (const [name, rawEntry] of Object.entries(container as Record<string, unknown>)) {
    if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    const detectedPlaintextSecrets: string[] = [];

    if (targetCli === 'opencode') {
      const entryType = entry['type'];
      const enabled = typeof entry['enabled'] === 'boolean' ? entry['enabled'] : true;
      if (entryType === 'remote' || (typeof entry['url'] === 'string' && entry['url'].length > 0)) {
        const url = typeof entry['url'] === 'string' ? entry['url'] : null;
        const bearerTokenEnvVar = extractBearerEnvVarFromHeaders(
          entry['headers'],
          detectedPlaintextSecrets,
        );
        drafts.push({
          name,
          transport: 'streamable_http',
          command: null,
          args: [],
          url,
          envKeys: [],
          bearerTokenEnvVar,
          enabled,
          detectedPlaintextSecrets,
        });
      } else if (Array.isArray(entry['command']) && entry['command'].length > 0) {
        const cmdParts = entry['command'].filter((item): item is string => typeof item === 'string');
        const command = cmdParts[0] ?? null;
        const args = cmdParts.slice(1);
        const envKeys = extractEnvKeysAndDetectSecrets(
          entry['environment'],
          detectedPlaintextSecrets,
        );
        drafts.push({
          name,
          transport: 'stdio',
          command,
          args,
          url: null,
          envKeys,
          bearerTokenEnvVar: null,
          enabled,
          detectedPlaintextSecrets,
        });
      }
      continue;
    }

    // Standard mcpServers (claude-code, cursor, pi, antigravity)
    if (typeof entry['url'] === 'string' && entry['url'].length > 0) {
      const bearerTokenEnvVar = extractBearerEnvVarFromHeaders(
        entry['headers'],
        detectedPlaintextSecrets,
      );
      drafts.push({
        name,
        transport: 'streamable_http',
        command: null,
        args: [],
        url: entry['url'],
        envKeys: [],
        bearerTokenEnvVar,
        enabled: true,
        detectedPlaintextSecrets,
      });
    } else if (typeof entry['command'] === 'string' && entry['command'].length > 0) {
      const args = Array.isArray(entry['args'])
        ? entry['args'].filter((item): item is string => typeof item === 'string')
        : [];
      const envKeys = extractEnvKeysAndDetectSecrets(entry['env'], detectedPlaintextSecrets);
      drafts.push({
        name,
        transport: 'stdio',
        command: entry['command'],
        args,
        url: null,
        envKeys,
        bearerTokenEnvVar: null,
        enabled: true,
        detectedPlaintextSecrets,
      });
    }
  }

  return drafts;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildTomlServerTable(server: McpAssetServer): Record<string, unknown> {
  if (server.transport === 'stdio') {
    const table: Record<string, unknown> = {
      command: server.command!,
      args: [...server.args],
    };
    if (server.envKeys.length > 0) {
      table['env_vars'] = [...server.envKeys];
    }
    return table;
  }

  const table: Record<string, unknown> = {
    url: server.url!,
  };
  if (server.bearerTokenEnvVar !== null) {
    table['bearer_token_env_var'] = server.bearerTokenEnvVar;
  }
  return table;
}

/**
 * Losslessly patches Codex `config.toml` (`[mcp_servers.<safeName>]`) using `@decimalturn/toml-patch`,
 * preserving all comments, whitespace, `[models]`, `[profiles]`, `[projects]`, and unmanaged MCP sections.
 */
export function patchTomlMcpConfig(
  existingText: string,
  servers: readonly McpAssetServer[],
  options?: PatchMcpConfigOptions,
): string {
  for (const server of servers) {
    assertNoPlaintextSecrets(server);
  }

  const hasExisting = existingText.trim().length > 0;
  let parsedExisting: Record<string, unknown> = {};
  if (hasExisting) {
    try {
      const rawParsed: unknown = tomlPatch.parse(existingText);
      if (!isPlainRecord(rawParsed)) {
        throw new Error('TOML root is not a table.');
      }
      parsedExisting = rawParsed;
    } catch (err) {
      throw new DaemonServiceError(
        400,
        'VALIDATION_ERROR',
        'Existing Codex config.toml contains invalid TOML syntax.',
        { cause: err },
      );
    }
  }

  const existingMcpServers = isPlainRecord(parsedExisting['mcp_servers'])
    ? { ...parsedExisting['mcp_servers'] }
    : {};

  const incomingByName = new Map<string, McpAssetServer>(servers.map((s) => [s.name, s]));

  if (options?.previousManagedNames) {
    for (const prevName of options.previousManagedNames) {
      if (!incomingByName.has(prevName)) {
        delete existingMcpServers[prevName];
      }
    }
  }

  for (const server of servers) {
    if (!server.enabled) {
      delete existingMcpServers[server.name];
      continue;
    }
    existingMcpServers[server.name] = buildTomlServerTable(server);
  }

  const updatedDoc: Record<string, unknown> = {
    ...parsedExisting,
  };
  if (Object.keys(existingMcpServers).length > 0 || isPlainRecord(parsedExisting['mcp_servers'])) {
    updatedDoc['mcp_servers'] = existingMcpServers;
  }

  let patched: string;
  if (!hasExisting) {
    const fmt = tomlPatch.TomlFormat.default();
    fmt.inlineTableStart = 3;
    patched = tomlPatch.stringify(updatedDoc, fmt);
  } else {
    const fmt = tomlPatch.TomlFormat.autoDetectFormat(existingText);
    fmt.inlineTableStart = 3;
    patched = tomlPatch.patch(existingText, updatedDoc, fmt);
  }

  try {
    tomlPatch.parse(patched);
  } catch (err) {
    throw new DaemonServiceError(
      500,
      'PATCH_VERIFICATION_FAILED',
      'Patched Codex config.toml failed post-patch TOML verification.',
      { cause: err },
    );
  }

  return patched;
}

/**
 * Extracts `[mcp_servers.*]` tables from Codex `config.toml`, never persisting literal secrets.
 */
export function extractTomlMcpServers(text: string): ExtractedMcpServerDraft[] {
  if (text.trim().length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = tomlPatch.parse(text);
  } catch (err) {
    throw new DaemonServiceError(
      400,
      'VALIDATION_ERROR',
      'Failed to parse Codex config.toml.',
      { cause: err },
    );
  }
  if (!isPlainRecord(parsed)) {
    return [];
  }

  const mcpServers = parsed['mcp_servers'];
  if (!isPlainRecord(mcpServers)) {
    return [];
  }

  const drafts: ExtractedMcpServerDraft[] = [];
  for (const [name, rawEntry] of Object.entries(mcpServers)) {
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    const detectedPlaintextSecrets: string[] = [];
    const enabled = typeof rawEntry['enabled'] === 'boolean' ? rawEntry['enabled'] : true;

    if (typeof rawEntry['url'] === 'string' && rawEntry['url'].length > 0) {
      let bearerTokenEnvVar: string | null = null;
      if (
        typeof rawEntry['bearer_token_env_var'] === 'string' &&
        ENV_VAR_NAME_REGEX.test(rawEntry['bearer_token_env_var'])
      ) {
        bearerTokenEnvVar = rawEntry['bearer_token_env_var'];
      } else if (rawEntry['http_headers'] !== undefined) {
        bearerTokenEnvVar = extractBearerEnvVarFromHeaders(
          rawEntry['http_headers'],
          detectedPlaintextSecrets,
        );
      }

      drafts.push({
        name,
        transport: 'streamable_http',
        command: null,
        args: [],
        url: rawEntry['url'],
        envKeys: [],
        bearerTokenEnvVar,
        enabled,
        detectedPlaintextSecrets,
      });
    } else if (typeof rawEntry['command'] === 'string' && rawEntry['command'].length > 0) {
      const args = Array.isArray(rawEntry['args'])
        ? rawEntry['args'].filter((item): item is string => typeof item === 'string')
        : [];
      const envKeySet = new Set<string>();
      if (Array.isArray(rawEntry['env_vars'])) {
        for (const item of rawEntry['env_vars']) {
          if (typeof item === 'string' && ENV_VAR_NAME_REGEX.test(item)) {
            envKeySet.add(item);
          }
        }
      }
      if (rawEntry['env'] !== undefined) {
        for (const key of extractEnvKeysAndDetectSecrets(rawEntry['env'], detectedPlaintextSecrets)) {
          envKeySet.add(key);
        }
      }
      drafts.push({
        name,
        transport: 'stdio',
        command: rawEntry['command'],
        args,
        url: null,
        envKeys: Array.from(envKeySet),
        bearerTokenEnvVar: null,
        enabled,
        detectedPlaintextSecrets,
      });
    }
  }

  return drafts;
}
