import crypto from 'node:crypto';
import {
  CONTROL_CHAR_REGEX,
  DEFAULT_TRUST_MODE,
  EntityIdSchema,
  type McpServerRef,
  McpServerRefSchema,
  type TrustMode,
} from '@agent-delegate/shared';
import {
  PRIVATE_FILE_MODE,
  writePrivateFileAtomic,
} from '../config/index.js';
import { sanitizeSecretEnv } from './env-sanitizer.js';
import { SandboxError } from './types.js';

export const SESSION_MCP_TOKEN_BYTE_LENGTH = 32;
export const SESSION_MCP_TOKEN_REGEX = /^[0-9a-f]{64}$/;
export const DEFAULT_DAEMON_MCP_SERVER_NAME = 'agent-delegate';

export function constantTimeEquals(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const hashMatch = crypto.timingSafeEqual(hashA, hashB);
  return hashMatch && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Generates a fresh 256-bit (64 lowercase hex char) session-scoped MCP token guaranteed
 * distinct from `daemonToken` via constant-time comparison.
 */
export function generateSessionMcpToken(daemonToken?: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = crypto.randomBytes(SESSION_MCP_TOKEN_BYTE_LENGTH).toString('hex');
    if (daemonToken === undefined || !constantTimeEquals(candidate, daemonToken)) {
      return candidate;
    }
  }
  throw new SandboxError(
    'INVALID_SESSION_TOKEN',
    'Failed to generate a session MCP token distinct from daemonToken.',
  );
}

export function resolveSessionMcpToken(
  providedToken: string | undefined,
  daemonToken?: string,
): string {
  if (providedToken === undefined) {
    return generateSessionMcpToken(daemonToken);
  }
  if (typeof providedToken !== 'string' || !SESSION_MCP_TOKEN_REGEX.test(providedToken)) {
    throw new SandboxError(
      'INVALID_SESSION_TOKEN',
      'sessionMcpToken must be a 64-character lowercase hex string (256-bit).',
    );
  }
  if (daemonToken !== undefined && constantTimeEquals(providedToken, daemonToken)) {
    throw new SandboxError(
      'INVALID_SESSION_TOKEN',
      'sessionMcpToken must be strictly distinct from the master daemonToken.',
    );
  }
  return providedToken;
}

export function validateMcpUrl(rawUrl: string): string {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.trim().length === 0 ||
    CONTROL_CHAR_REGEX.test(rawUrl)
  ) {
    throw new SandboxError(
      'INVALID_MCP_URL',
      'mcpUrl must be a valid HTTP(S) URL without control characters.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new SandboxError('INVALID_MCP_URL', `Invalid mcpUrl "${rawUrl}".`, { cause: err });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SandboxError(
      'INVALID_MCP_URL',
      `Unsupported mcpUrl protocol "${parsed.protocol}"; only http: and https: are allowed.`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SandboxError(
      'INVALID_MCP_URL',
      'mcpUrl must not contain embedded userinfo credentials.',
    );
  }
  return parsed.toString();
}

function validateAndSanitizeMcpRefs(
  rawRefs: readonly McpServerRef[] | undefined,
  mcpServerName: string,
  daemonToken: string | undefined,
): McpServerRef[] {
  if (rawRefs === undefined || rawRefs.length === 0) {
    return [];
  }

  const seenIds = new Set<string>();
  const sanitized: McpServerRef[] = [];

  for (const rawRef of rawRefs) {
    const parsed = McpServerRefSchema.parse(rawRef);
    if (parsed.id === mcpServerName) {
      throw new SandboxError(
        'RESERVED_MCP_SERVER_NAME',
        `External MCP server ref cannot shadow reserved daemon server name "${mcpServerName}".`,
      );
    }
    if (seenIds.has(parsed.id)) {
      throw new SandboxError(
        'DUPLICATE_MCP_SERVER_NAME',
        `Duplicate external MCP server ref id "${parsed.id}".`,
      );
    }
    seenIds.add(parsed.id);

    if (parsed.transport === 'streamable_http') {
      const validUrl = validateMcpUrl(parsed.url);
      if (parsed.headers !== undefined) {
        const cleanHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed.headers)) {
          if (CONTROL_CHAR_REGEX.test(k) || CONTROL_CHAR_REGEX.test(v)) {
            throw new SandboxError(
              'INVALID_MCP_URL',
              `External MCP server "${parsed.id}" contains control characters in headers.`,
            );
          }
          if (daemonToken !== undefined && daemonToken.length > 0 && v.includes(daemonToken)) {
            throw new SandboxError(
              'SECRET_LEAK_DETECTED',
              `Refusing to write daemonToken into external MCP server "${parsed.id}" headers.`,
            );
          }
          cleanHeaders[k] = v;
        }
        sanitized.push({
          id: parsed.id,
          transport: 'streamable_http',
          url: validUrl,
          headers: cleanHeaders,
        });
      } else {
        sanitized.push({
          id: parsed.id,
          transport: 'streamable_http',
          url: validUrl,
        });
      }
    } else {
      const cleanEnv =
        parsed.env !== undefined
          ? sanitizeSecretEnv(parsed.env, [daemonToken])
          : undefined;
      if (cleanEnv !== undefined && Object.keys(cleanEnv).length > 0) {
        sanitized.push({
          id: parsed.id,
          transport: 'stdio',
          command: parsed.command,
          args: [...parsed.args],
          env: cleanEnv,
        });
      } else {
        sanitized.push({
          id: parsed.id,
          transport: 'stdio',
          command: parsed.command,
          args: [...parsed.args],
        });
      }
    }
  }

  return sanitized;
}

function tomlBasicString(value: string, label: string): string {
  if (CONTROL_CHAR_REGEX.test(value)) {
    throw new SandboxError(
      'INVALID_MCP_URL',
      `Refusing to serialize TOML ${label} containing control characters.`,
    );
  }
  return JSON.stringify(value);
}

export interface BuildMcpConfigsInput {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken: string;
  readonly mcpRefs?: readonly McpServerRef[];
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly daemonToken?: string;
}

export function buildClaudeMcpConfig(input: {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken: string;
  readonly mcpRefs: readonly McpServerRef[];
  readonly disableAllTools?: boolean;
}): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};

  if (!input.disableAllTools) {
    if (input.mcpUrl !== undefined) {
      mcpServers[input.mcpServerName] = {
        type: 'http',
        url: input.mcpUrl,
        headers: {
          Authorization: `Bearer ${input.sessionMcpToken}`,
        },
      };
    }

    for (const ref of input.mcpRefs) {
      if (ref.transport === 'streamable_http') {
        const entry: Record<string, unknown> = {
          type: 'http',
          url: ref.url,
        };
        if (ref.headers !== undefined && Object.keys(ref.headers).length > 0) {
          entry['headers'] = { ...ref.headers };
        }
        mcpServers[ref.id] = entry;
      } else {
        const entry: Record<string, unknown> = {
          type: 'stdio',
          command: ref.command,
          args: [...ref.args],
        };
        if (ref.env !== undefined && Object.keys(ref.env).length > 0) {
          entry['env'] = { ...ref.env };
        }
        mcpServers[ref.id] = entry;
      }
    }
  }

  return { mcpServers };
}

export type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never';
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface CodexSandboxPolicy {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly sandboxMode: CodexSandboxMode;
}

export function resolveCodexSandboxPolicy(input: {
  readonly disableAllTools?: boolean;
  readonly workspaceBound?: boolean;
  readonly readOnly?: boolean;
  readonly trustMode?: TrustMode;
}): CodexSandboxPolicy {
  if (input.disableAllTools === true || input.workspaceBound === false || input.readOnly === true) {
    return { approvalPolicy: 'untrusted', sandboxMode: 'read-only' };
  }
  const trustMode = input.trustMode ?? DEFAULT_TRUST_MODE;
  if (trustMode === 'strict') {
    return { approvalPolicy: 'untrusted', sandboxMode: 'workspace-write' };
  }
  return { approvalPolicy: 'on-request', sandboxMode: 'workspace-write' };
}

export function resolveOpenCodePermissionConfig(input: {
  readonly disableAllTools?: boolean;
  readonly workspaceBound?: boolean;
  readonly readOnly?: boolean;
  readonly trustMode?: TrustMode;
}): Record<string, 'allow' | 'ask' | 'deny'> {
  if (input.disableAllTools === true) {
    return { '*': 'deny' };
  }
  if (input.workspaceBound === false) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      read: 'deny',
      glob: 'deny',
      grep: 'deny',
      list: 'deny',
      external_directory: 'deny',
    };
  }
  if (input.readOnly === true) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      external_directory: 'deny',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    };
  }
  const trustMode = input.trustMode ?? DEFAULT_TRUST_MODE;
  if (trustMode === 'full_trust') {
    return {
      edit: 'allow',
      write: 'allow',
      patch: 'allow',
      multiedit: 'allow',
      bash: 'ask',
      external_directory: 'ask',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    };
  }
  return {
    edit: 'ask',
    write: 'ask',
    patch: 'ask',
    multiedit: 'ask',
    bash: 'ask',
    external_directory: 'ask',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
  };
}

export function buildOpenCodeConfig(input: {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken: string;
  readonly mcpRefs: readonly McpServerRef[];
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
}): Record<string, unknown> {
  const mcp: Record<string, unknown> = {};

  if (!input.disableAllTools) {
    if (input.mcpUrl !== undefined) {
      mcp[input.mcpServerName] = {
        type: 'remote',
        url: input.mcpUrl,
        headers: {
          Authorization: `Bearer ${input.sessionMcpToken}`,
        },
        enabled: true,
      };
    }

    for (const ref of input.mcpRefs) {
      if (ref.transport === 'streamable_http') {
        const entry: Record<string, unknown> = {
          type: 'remote',
          url: ref.url,
          enabled: true,
        };
        if (ref.headers !== undefined && Object.keys(ref.headers).length > 0) {
          entry['headers'] = { ...ref.headers };
        }
        mcp[ref.id] = entry;
      } else {
        const entry: Record<string, unknown> = {
          type: 'local',
          command: [ref.command, ...ref.args],
          enabled: true,
        };
        if (ref.env !== undefined && Object.keys(ref.env).length > 0) {
          entry['environment'] = { ...ref.env };
        }
        mcp[ref.id] = entry;
      }
    }
  }

  const config: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
  };
  if (input.systemPromptContent.trim().length > 0) {
    config['instructions'] = [input.systemPromptPath];
  }
  if (typeof input.model === 'string' && input.model.trim().length > 0) {
    config['model'] = input.model.trim();
  }
  config['permission'] = resolveOpenCodePermissionConfig({
    ...(input.disableAllTools !== undefined ? { disableAllTools: input.disableAllTools } : {}),
    ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
    ...(input.trustMode !== undefined ? { trustMode: input.trustMode } : {}),
    ...(input.workspaceBound !== undefined ? { workspaceBound: input.workspaceBound } : {}),
  });
  config['mcp'] = mcp;
  return config;
}

export function buildCodexConfigToml(input: {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken: string;
  readonly mcpRefs: readonly McpServerRef[];
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
}): string {
  const codexPolicy = resolveCodexSandboxPolicy({
    ...(input.disableAllTools !== undefined ? { disableAllTools: input.disableAllTools } : {}),
    ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
    ...(input.trustMode !== undefined ? { trustMode: input.trustMode } : {}),
    ...(input.workspaceBound !== undefined ? { workspaceBound: input.workspaceBound } : {}),
  });
  const lines: string[] = [
    '# Generated by agent-delegate zero-pollution sandbox mounter',
    `approval_policy = ${tomlBasicString(codexPolicy.approvalPolicy, 'approval_policy')}`,
    `sandbox_mode = ${tomlBasicString(codexPolicy.sandboxMode, 'sandbox_mode')}`,
  ];

  if (input.systemPromptContent.trim().length > 0) {
    lines.push(
      `model_instructions_file = ${tomlBasicString(input.systemPromptPath, 'model_instructions_file')}`,
    );
  }
  if (typeof input.model === 'string' && input.model.trim().length > 0) {
    lines.push(`model = ${tomlBasicString(input.model.trim(), 'model')}`);
  }

  if (!input.disableAllTools) {
    if (input.mcpUrl !== undefined) {
      const quotedName = tomlBasicString(input.mcpServerName, 'mcpServerName');
      lines.push('');
      lines.push(`[mcp_servers.${quotedName}]`);
      lines.push(`url = ${tomlBasicString(input.mcpUrl, 'mcpUrl')}`);
      lines.push('');
      lines.push(`[mcp_servers.${quotedName}.http_headers]`);
      lines.push(
        `${tomlBasicString('Authorization', 'header')} = ${tomlBasicString(`Bearer ${input.sessionMcpToken}`, 'Authorization')}`,
      );
    }

    for (const ref of input.mcpRefs) {
      const quotedId = tomlBasicString(ref.id, 'mcpRef.id');
      lines.push('');
      lines.push(`[mcp_servers.${quotedId}]`);
      if (ref.transport === 'streamable_http') {
        lines.push(`url = ${tomlBasicString(ref.url, 'mcpRef.url')}`);
        if (ref.headers !== undefined && Object.keys(ref.headers).length > 0) {
          lines.push('');
          lines.push(`[mcp_servers.${quotedId}.http_headers]`);
          for (const [headerKey, headerVal] of Object.entries(ref.headers)) {
            lines.push(
              `${tomlBasicString(headerKey, 'headerKey')} = ${tomlBasicString(headerVal, 'headerValue')}`,
            );
          }
        }
      } else {
        lines.push(`command = ${tomlBasicString(ref.command, 'mcpRef.command')}`);
        const serializedArgs = ref.args
          .map((arg) => tomlBasicString(arg, 'mcpRef.args'))
          .join(', ');
        lines.push(`args = [${serializedArgs}]`);
        if (ref.env !== undefined && Object.keys(ref.env).length > 0) {
          lines.push('');
          lines.push(`[mcp_servers.${quotedId}.env]`);
          for (const [envKey, envVal] of Object.entries(ref.env)) {
            lines.push(
              `${tomlBasicString(envKey, 'envKey')} = ${tomlBasicString(envVal, 'envValue')}`,
            );
          }
        }
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export interface WriteSandboxMcpConfigsOptions {
  readonly mcpConfigPath: string;
  readonly opencodeConfigPath: string;
  readonly codexConfigPath: string;
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly mcpServerName?: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken?: string;
  readonly daemonToken?: string;
  readonly mcpRefs?: readonly McpServerRef[];
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
}

export interface WrittenSandboxMcpConfigs {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken: string;
}

function assertNoDaemonTokenLeak(serialized: string, daemonToken: string | undefined, fileLabel: string): void {
  if (daemonToken !== undefined && daemonToken.length > 0 && serialized.includes(daemonToken)) {
    throw new SandboxError(
      'SECRET_LEAK_DETECTED',
      `Refusing to write master daemonToken into sandbox config: ${fileLabel}`,
    );
  }
}

/**
 * Generates or validates `sessionMcpToken`, serializes `0600` MCP configuration files for
 * Claude Code (`mcp-config.json`), OpenCode (`opencode.json`), and Codex (`config.toml`),
 * and verifies zero master `daemonToken` leakage before atomic write.
 */
export function writeSandboxMcpConfigs(
  options: WriteSandboxMcpConfigsOptions,
): WrittenSandboxMcpConfigs {
  const mcpServerName =
    options.mcpServerName !== undefined
      ? EntityIdSchema.parse(options.mcpServerName)
      : DEFAULT_DAEMON_MCP_SERVER_NAME;
  const sessionMcpToken = resolveSessionMcpToken(options.sessionMcpToken, options.daemonToken);
  const validatedMcpUrl =
    options.mcpUrl !== undefined ? validateMcpUrl(options.mcpUrl) : undefined;
  const sanitizedRefs = options.disableAllTools
    ? []
    : validateAndSanitizeMcpRefs(options.mcpRefs, mcpServerName, options.daemonToken);

  const claudeConfig = buildClaudeMcpConfig({
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    sessionMcpToken,
    mcpRefs: sanitizedRefs,
    ...(options.disableAllTools !== undefined ? { disableAllTools: options.disableAllTools } : {}),
  });
  const opencodeConfig = buildOpenCodeConfig({
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    sessionMcpToken,
    mcpRefs: sanitizedRefs,
    systemPromptPath: options.systemPromptPath,
    systemPromptContent: options.systemPromptContent,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.disableAllTools !== undefined ? { disableAllTools: options.disableAllTools } : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.trustMode !== undefined ? { trustMode: options.trustMode } : {}),
    ...(options.workspaceBound !== undefined ? { workspaceBound: options.workspaceBound } : {}),
  });
  const codexToml = buildCodexConfigToml({
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    sessionMcpToken,
    mcpRefs: sanitizedRefs,
    systemPromptPath: options.systemPromptPath,
    systemPromptContent: options.systemPromptContent,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.disableAllTools !== undefined ? { disableAllTools: options.disableAllTools } : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.trustMode !== undefined ? { trustMode: options.trustMode } : {}),
    ...(options.workspaceBound !== undefined ? { workspaceBound: options.workspaceBound } : {}),
  });

  const claudeJson = `${JSON.stringify(claudeConfig, null, 2)}\n`;
  const opencodeJson = `${JSON.stringify(opencodeConfig, null, 2)}\n`;

  assertNoDaemonTokenLeak(claudeJson, options.daemonToken, 'mcp-config.json');
  assertNoDaemonTokenLeak(opencodeJson, options.daemonToken, 'opencode.json');
  assertNoDaemonTokenLeak(codexToml, options.daemonToken, 'config.toml');

  writePrivateFileAtomic(options.mcpConfigPath, claudeJson, { mode: PRIVATE_FILE_MODE });
  writePrivateFileAtomic(options.opencodeConfigPath, opencodeJson, { mode: PRIVATE_FILE_MODE });
  writePrivateFileAtomic(options.codexConfigPath, codexToml, { mode: PRIVATE_FILE_MODE });

  return {
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    sessionMcpToken,
  };
}
