import crypto from 'node:crypto';
import path from 'node:path';
import {
  type AdapterId,
  CONTROL_CHAR_REGEX,
  DEFAULT_TRUST_MODE,
  EntityIdSchema,
  type McpServerRef,
  McpServerRefSchema,
  PERMISSION_MCP_TOOL_NAME,
  type TrustMode,
} from '@agent-delegate/contracts';
import { PRIVATE_FILE_MODE, writePrivateFileAtomic } from '../config/index.js';
import { buildCodexConfigToml, readUserCodexConfigSafely } from './codex-config-builder.js';
import { sanitizeSecretEnv } from './env-sanitizer.js';
import {
  type DaemonMcpTransport,
  DEFAULT_DAEMON_MCP_SERVER_NAME,
  DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME,
  resolveDaemonMcpTransport,
  resolveMcpStdioBridgePath,
} from './mcp-bridge-paths.js';
import { type OverlayMcpServerRef, SandboxError } from './types.js';

const SESSION_MCP_TOKEN_BYTE_LENGTH = 32;
export const SESSION_MCP_TOKEN_REGEX = /^[0-9a-f]{64}$/;

function constantTimeEquals(a: string, b: string): boolean {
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
function generateSessionMcpToken(daemonToken?: string): string {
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

function resolveSessionMcpToken(providedToken: string | undefined, daemonToken?: string): string {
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

function validateMcpUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0 || CONTROL_CHAR_REGEX.test(rawUrl)) {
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
  rawRefs: readonly OverlayMcpServerRef[] | undefined,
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
    const refRunToken =
      typeof rawRef.runToken === 'string' && rawRef.runToken.length > 0
        ? rawRef.runToken
        : undefined;
    if (refRunToken !== undefined) {
      if (CONTROL_CHAR_REGEX.test(refRunToken)) {
        throw new SandboxError(
          'INVALID_SESSION_TOKEN',
          `External MCP server "${parsed.id}" contains control characters in runToken.`,
        );
      }
      if (
        daemonToken !== undefined &&
        daemonToken.length > 0 &&
        refRunToken.includes(daemonToken)
      ) {
        throw new SandboxError(
          'SECRET_LEAK_DETECTED',
          `Refusing to write daemonToken into external MCP server "${parsed.id}" runToken.`,
        );
      }
    }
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
      const mergedHeaders: Record<string, string> = {
        ...(parsed.headers ?? {}),
        ...(refRunToken !== undefined ? { 'X-Delegate-Run-Token': refRunToken } : {}),
      };
      if (Object.keys(mergedHeaders).length > 0) {
        const cleanHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(mergedHeaders)) {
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
      const rawEnv = {
        ...(parsed.env ?? {}),
        ...(refRunToken !== undefined ? { AGENT_DELEGATE_MCP_RUN_TOKEN: refRunToken } : {}),
      };
      const cleanEnv =
        Object.keys(rawEnv).length > 0 ? sanitizeSecretEnv(rawEnv, [daemonToken]) : undefined;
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

export function buildClaudeMcpConfig(input: {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly daemonMcpTransport?: DaemonMcpTransport;
  readonly sessionMcpToken: string;
  readonly mcpRefs: readonly McpServerRef[];
  readonly disableAllTools?: boolean;
}): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};

  if (!input.disableAllTools) {
    if (input.mcpUrl !== undefined) {
      if (input.daemonMcpTransport === 'stdio') {
        mcpServers[input.mcpServerName] = {
          type: 'stdio',
          command: process.execPath,
          args: [resolveMcpStdioBridgePath()],
          env: {
            AGENT_DELEGATE_MCP_URL: input.mcpUrl,
            AGENT_DELEGATE_MCP_TOKEN: input.sessionMcpToken,
          },
        };
      } else {
        mcpServers[input.mcpServerName] = {
          type: 'http',
          url: input.mcpUrl,
          headers: {
            Authorization: `Bearer ${input.sessionMcpToken}`,
          },
        };
      }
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

export function resolveOpenCodePermissionConfig(input: {
  readonly disableAllTools?: boolean;
  readonly workspaceBound?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyExtraDirs?: readonly string[];
  readonly trustMode?: TrustMode;
}): Record<string, 'allow' | 'ask' | 'deny' | Record<string, 'allow' | 'ask' | 'deny'>> {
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
    const extraDirs = (input.readOnlyExtraDirs ?? [])
      .map((dir) => path.resolve(dir).replace(/\\/g, '/').replace(/\/+$/, ''))
      .filter((dir) => dir.length > 0);
    const externalDirRule: 'deny' | Record<string, 'allow' | 'ask' | 'deny'> =
      extraDirs.length > 0
        ? {
            '*': 'deny',
            ...Object.fromEntries(
              extraDirs.flatMap((dir) => [
                [dir, 'allow' as const],
                [`${dir}/**`, 'allow' as const],
              ]),
            ),
          }
        : 'deny';
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      external_directory: externalDirRule,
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
  readonly daemonMcpTransport?: DaemonMcpTransport;
  readonly sessionMcpToken: string;
  readonly mcpRefs: readonly McpServerRef[];
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyExtraDirs?: readonly string[];
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
}): Record<string, unknown> {
  const mcp: Record<string, unknown> = {};

  if (!input.disableAllTools) {
    if (input.mcpUrl !== undefined) {
      if (input.daemonMcpTransport === 'stdio') {
        mcp[input.mcpServerName] = {
          type: 'local',
          command: [process.execPath, resolveMcpStdioBridgePath()],
          environment: {
            AGENT_DELEGATE_MCP_URL: input.mcpUrl,
            AGENT_DELEGATE_MCP_TOKEN: input.sessionMcpToken,
          },
          enabled: true,
        };
      } else {
        mcp[input.mcpServerName] = {
          type: 'remote',
          url: input.mcpUrl,
          headers: {
            Authorization: `Bearer ${input.sessionMcpToken}`,
          },
          enabled: true,
        };
      }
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
    ...(input.readOnlyExtraDirs !== undefined
      ? { readOnlyExtraDirs: input.readOnlyExtraDirs }
      : {}),
    ...(input.trustMode !== undefined ? { trustMode: input.trustMode } : {}),
    ...(input.workspaceBound !== undefined ? { workspaceBound: input.workspaceBound } : {}),
  });
  config['mcp'] = mcp;
  return config;
}

export function buildPiMcpConfig(input: {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly daemonMcpTransport?: DaemonMcpTransport;
  readonly sessionMcpToken: string;
  readonly mcpRefs: readonly McpServerRef[];
  readonly includeDaemonMcp?: boolean;
  readonly disableAllTools?: boolean;
}): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};

  if (!input.disableAllTools) {
    if (input.includeDaemonMcp !== false && input.mcpUrl !== undefined) {
      if (input.daemonMcpTransport === 'stdio') {
        mcpServers[input.mcpServerName] = {
          type: 'stdio',
          command: process.execPath,
          args: [resolveMcpStdioBridgePath()],
          env: {
            AGENT_DELEGATE_MCP_URL: input.mcpUrl,
            AGENT_DELEGATE_MCP_TOKEN: input.sessionMcpToken,
          },
          exposure: 'direct',
          toolExposure: {
            [PERMISSION_MCP_TOOL_NAME]: 'hidden',
          },
        };
      } else {
        mcpServers[input.mcpServerName] = {
          type: 'http',
          url: input.mcpUrl,
          headers: {
            Authorization: `Bearer ${input.sessionMcpToken}`,
          },
          exposure: 'direct',
          toolExposure: {
            [PERMISSION_MCP_TOOL_NAME]: 'hidden',
          },
        };
      }
    }

    for (const ref of input.mcpRefs) {
      if (ref.transport === 'streamable_http') {
        const entry: Record<string, unknown> = {
          type: 'http',
          url: ref.url,
          exposure: 'direct',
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
          exposure: 'direct',
        };
        if (ref.env !== undefined && Object.keys(ref.env).length > 0) {
          entry['env'] = { ...ref.env };
        }
        mcpServers[ref.id] = entry;
      }
    }
  }

  return {
    autoEnableCodemode: false,
    mcpServers,
  };
}

interface WriteSandboxMcpConfigsOptions {
  readonly mcpConfigPath: string;
  readonly opencodeConfigPath: string;
  readonly codexConfigPath: string;
  readonly piMcpConfigPath?: string;
  readonly includeDaemonMcpForPi?: boolean;
  readonly systemPromptPath: string;
  readonly systemPromptContent: string;
  readonly adapterId?: AdapterId;
  readonly userHomeDir?: string;
  readonly mcpServerName?: string;
  readonly mcpUrl?: string;
  readonly mcpHubUrl?: string;
  readonly runToken?: string;
  readonly daemonMcpTransport?: DaemonMcpTransport;
  readonly sessionMcpToken?: string;
  readonly daemonToken?: string;
  readonly mcpRefs?: readonly OverlayMcpServerRef[];
  readonly model?: string;
  readonly disableAllTools?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyExtraDirs?: readonly string[];
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
}

interface WrittenSandboxMcpConfigs {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken: string;
}

function assertNoDaemonTokenLeak(
  serialized: string,
  daemonToken: string | undefined,
  fileLabel: string,
): void {
  if (daemonToken !== undefined && daemonToken.length > 0 && serialized.includes(daemonToken)) {
    throw new SandboxError(
      'SECRET_LEAK_DETECTED',
      `Refusing to write master daemonToken into overlay config: ${fileLabel}`,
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
  const validatedMcpUrl = options.mcpUrl !== undefined ? validateMcpUrl(options.mcpUrl) : undefined;
  const daemonMcpTransport = resolveDaemonMcpTransport(options.daemonMcpTransport);
  const rawRefs: OverlayMcpServerRef[] = [...(options.mcpRefs ?? [])];
  if (
    !options.disableAllTools &&
    options.mcpHubUrl !== undefined &&
    options.runToken !== undefined &&
    !rawRefs.some((r) => r.id === DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME)
  ) {
    rawRefs.push({
      id: DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME,
      transport: 'streamable_http',
      url: options.mcpHubUrl,
      headers: {
        'X-Delegate-Run-Token': options.runToken,
      },
    });
  }
  const sanitizedRefs = options.disableAllTools
    ? []
    : validateAndSanitizeMcpRefs(rawRefs, mcpServerName, options.daemonToken);

  const claudeConfig = buildClaudeMcpConfig({
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    daemonMcpTransport,
    sessionMcpToken,
    mcpRefs: sanitizedRefs,
    ...(options.disableAllTools !== undefined ? { disableAllTools: options.disableAllTools } : {}),
  });
  const opencodeConfig = buildOpenCodeConfig({
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    daemonMcpTransport,
    sessionMcpToken,
    mcpRefs: sanitizedRefs,
    systemPromptPath: options.systemPromptPath,
    systemPromptContent: options.systemPromptContent,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.disableAllTools !== undefined ? { disableAllTools: options.disableAllTools } : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.readOnlyExtraDirs !== undefined
      ? { readOnlyExtraDirs: options.readOnlyExtraDirs }
      : {}),
    ...(options.trustMode !== undefined ? { trustMode: options.trustMode } : {}),
    ...(options.workspaceBound !== undefined ? { workspaceBound: options.workspaceBound } : {}),
  });
  const userCodexCfg =
    options.adapterId === undefined || options.adapterId === 'codex'
      ? readUserCodexConfigSafely(options.userHomeDir)
      : null;

  const codexToml = buildCodexConfigToml({
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    daemonMcpTransport,
    sessionMcpToken,
    mcpRefs: sanitizedRefs,
    systemPromptPath: options.systemPromptPath,
    systemPromptContent: options.systemPromptContent,
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.disableAllTools !== undefined ? { disableAllTools: options.disableAllTools } : {}),
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.trustMode !== undefined ? { trustMode: options.trustMode } : {}),
    ...(options.workspaceBound !== undefined ? { workspaceBound: options.workspaceBound } : {}),
    ...(userCodexCfg !== null
      ? {
          userCodexConfigRaw: userCodexCfg.rawToml,
          userCodexHomeDir: userCodexCfg.userCodexHomeDir,
        }
      : {}),
    overlayCodexHomeDir: path.dirname(options.codexConfigPath),
    ...(options.daemonToken !== undefined ? { daemonToken: options.daemonToken } : {}),
  });

  const claudeJson = `${JSON.stringify(claudeConfig, null, 2)}\n`;
  const opencodeJson = `${JSON.stringify(opencodeConfig, null, 2)}\n`;

  assertNoDaemonTokenLeak(claudeJson, options.daemonToken, 'mcp-config.json');
  assertNoDaemonTokenLeak(opencodeJson, options.daemonToken, 'opencode.json');
  assertNoDaemonTokenLeak(codexToml, options.daemonToken, 'config.toml');

  writePrivateFileAtomic(options.mcpConfigPath, claudeJson, { mode: PRIVATE_FILE_MODE });
  writePrivateFileAtomic(options.opencodeConfigPath, opencodeJson, { mode: PRIVATE_FILE_MODE });
  writePrivateFileAtomic(options.codexConfigPath, codexToml, { mode: PRIVATE_FILE_MODE });

  if (options.piMcpConfigPath !== undefined) {
    const piConfig = buildPiMcpConfig({
      mcpServerName,
      ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
      daemonMcpTransport,
      sessionMcpToken,
      mcpRefs: sanitizedRefs,
      includeDaemonMcp: options.includeDaemonMcpForPi ?? false,
      ...(options.disableAllTools !== undefined
        ? { disableAllTools: options.disableAllTools }
        : {}),
    });
    const piJson = `${JSON.stringify(piConfig, null, 2)}\n`;
    assertNoDaemonTokenLeak(piJson, options.daemonToken, 'pi-agent/mcp.json');
    writePrivateFileAtomic(options.piMcpConfigPath, piJson, { mode: PRIVATE_FILE_MODE });
  }

  return {
    mcpServerName,
    ...(validatedMcpUrl !== undefined ? { mcpUrl: validatedMcpUrl } : {}),
    sessionMcpToken,
  };
}
