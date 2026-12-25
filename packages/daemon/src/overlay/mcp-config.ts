import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AdapterId,
  CONTROL_CHAR_REGEX,
  DEFAULT_TRUST_MODE,
  EntityIdSchema,
  type McpServerRef,
  McpServerRefSchema,
  PERMISSION_MCP_TOOL_NAME,
  type TrustMode,
} from '@agent-delegate/shared';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from '../config/index.js';
import { sanitizeSecretEnv } from './env-sanitizer.js';
import { type OverlayMcpServerRef, SandboxError } from './types.js';

export const SESSION_MCP_TOKEN_BYTE_LENGTH = 32;
export const SESSION_MCP_TOKEN_REGEX = /^[0-9a-f]{64}$/;
export const DEFAULT_DAEMON_MCP_SERVER_NAME = 'agent-delegate';
export const DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME = 'delegate_mcp_hub';
export type DaemonMcpTransport = 'streamable_http' | 'stdio';

/**
 * Wall-clock budget for the daemon's `approve_tool` MCP call in Claude Code.
 *
 * Claude Code caps an HTTP MCP request at 60s by default (and aborts a silent tool call after
 * the idle timeout). The permission prompt tool intentionally blocks until a human answers, so
 * the default cap kills every approval that takes longer than a minute and the run fails with
 * "MCP HTTP client disconnected before response.". Give the daemon MCP server a day-long budget
 * that comfortably exceeds any interactive approval wait.
 */
export const CLAUDE_PERMISSION_PROMPT_TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FORBIDDEN_MULTILINE_CTRL_REGEX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Resolves the pure-Node `<100`-line stdio->HTTP MCP forwarder script path. */
export function resolveMcpStdioBridgePath(): string {
  return path.resolve(THIS_DIR, '../drivers/core/mcp-stdio-bridge.mjs');
}

export function resolveDaemonMcpTransport(
  explicit: DaemonMcpTransport | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DaemonMcpTransport {
  if (explicit === 'stdio' || explicit === 'streamable_http') {
    return explicit;
  }
  const fromEnv = env['AGENT_DELEGATE_MCP_TRANSPORT']?.trim().toLowerCase();
  if (fromEnv === 'stdio') {
    return 'stdio';
  }
  return 'streamable_http';
}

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
    const refRunToken = typeof rawRef.runToken === 'string' && rawRef.runToken.length > 0 ? rawRef.runToken : undefined;
    if (refRunToken !== undefined) {
      if (CONTROL_CHAR_REGEX.test(refRunToken)) {
        throw new SandboxError(
          'INVALID_SESSION_TOKEN',
          `External MCP server "${parsed.id}" contains control characters in runToken.`,
        );
      }
      if (daemonToken !== undefined && daemonToken.length > 0 && refRunToken.includes(daemonToken)) {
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
        Object.keys(rawEnv).length > 0
          ? sanitizeSecretEnv(rawEnv, [daemonToken])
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

function tomlMultilineBasicString(value: string, label: string): string {
  if (FORBIDDEN_MULTILINE_CTRL_REGEX.test(value)) {
    throw new SandboxError(
      'INVALID_MCP_URL',
      `Refusing to serialize TOML ${label} containing forbidden control characters.`,
    );
  }
  return JSON.stringify(value);
}

export interface BuildMcpConfigsInput {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly daemonMcpTransport?: DaemonMcpTransport;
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
          timeout: CLAUDE_PERMISSION_PROMPT_TOOL_TIMEOUT_MS,
          env: {
            AGENT_DELEGATE_MCP_URL: input.mcpUrl,
            AGENT_DELEGATE_MCP_TOKEN: input.sessionMcpToken,
          },
        };
      } else {
        mcpServers[input.mcpServerName] = {
          type: 'http',
          url: input.mcpUrl,
          timeout: CLAUDE_PERMISSION_PROMPT_TOOL_TIMEOUT_MS,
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

export type CodexApprovalPolicy = 'on-request' | 'never';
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
    return { approvalPolicy: 'on-request', sandboxMode: 'read-only' };
  }
  return { approvalPolicy: 'on-request', sandboxMode: 'workspace-write' };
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
    ...(input.readOnlyExtraDirs !== undefined ? { readOnlyExtraDirs: input.readOnlyExtraDirs } : {}),
    ...(input.trustMode !== undefined ? { trustMode: input.trustMode } : {}),
    ...(input.workspaceBound !== undefined ? { workspaceBound: input.workspaceBound } : {}),
  });
  config['mcp'] = mcp;
  return config;
}

function stripTomlCommentOutsideQuotes(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlStringLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : null;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

export interface InheritedCodexProviderRouting {
  readonly topLevelLines: readonly string[];
  readonly sectionBlocks: readonly string[];
}

export function extractCodexProviderRoutingFromToml(
  rawToml: string,
  opts?: {
    readonly userCodexHomeDir?: string;
    readonly overlayCodexHomeDir?: string;
    readonly daemonToken?: string;
  },
): InheritedCodexProviderRouting {
  const topLevelLines: string[] = [];
  const sectionBlocks: string[] = [];
  let currentSection = '';
  let activeProviderBlock: string[] | null = null;
  let seenModelProvider = false;
  let seenModelCatalog = false;
  let seenOpenAiBaseUrl = false;

  const flushActiveBlock = (): void => {
    if (activeProviderBlock !== null && activeProviderBlock.length > 0) {
      sectionBlocks.push(activeProviderBlock.join('\n'));
    }
    activeProviderBlock = null;
  };

  for (const rawLine of rawToml.split(/\r?\n/)) {
    const cleaned = stripTomlCommentOutsideQuotes(rawLine).trim();
    if (cleaned.length === 0 || CONTROL_CHAR_REGEX.test(cleaned)) {
      continue;
    }
    if (
      opts?.daemonToken !== undefined &&
      opts.daemonToken.length > 0 &&
      cleaned.includes(opts.daemonToken)
    ) {
      continue;
    }

    const sectionMatch = /^\[([^\]]+)\]$/.exec(cleaned);
    if (sectionMatch?.[1] !== undefined) {
      flushActiveBlock();
      currentSection = sectionMatch[1].trim();
      if (
        /^model_providers\.[A-Za-z0-9_."-]+(?:\.[A-Za-z0-9_."-]+)*$/.test(currentSection)
      ) {
        activeProviderBlock = [`[${currentSection}]`];
      }
      continue;
    }

    if (currentSection === '') {
      const kvMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(cleaned);
      if (!kvMatch) {
        continue;
      }
      const key = kvMatch[1]!;
      const rawVal = kvMatch[2]!.trim();
      if (key === 'model_provider' && !seenModelProvider) {
        const strVal = unquoteTomlStringLiteral(rawVal);
        if (strVal !== null && strVal.trim().length > 0) {
          seenModelProvider = true;
          topLevelLines.push(
            `model_provider = ${tomlBasicString(strVal.trim(), 'model_provider')}`,
          );
        }
      } else if (key === 'model_catalog_json' && !seenModelCatalog) {
        const strVal = unquoteTomlStringLiteral(rawVal);
        if (strVal !== null && strVal.trim().length > 0) {
          seenModelCatalog = true;
          let resolvedCatalogPath = strVal.trim();
          if (
            opts?.overlayCodexHomeDir !== undefined &&
            path.basename(resolvedCatalogPath).toLowerCase() === 'magpie-models.json'
          ) {
            const isRelative = !path.isAbsolute(resolvedCatalogPath);
            const inUserCodexHome =
              opts.userCodexHomeDir !== undefined &&
              path.resolve(path.dirname(resolvedCatalogPath)) ===
                path.resolve(opts.userCodexHomeDir);
            if (isRelative || inUserCodexHome) {
              resolvedCatalogPath = path.join(opts.overlayCodexHomeDir, 'magpie-models.json');
            }
          }
          topLevelLines.push(
            `model_catalog_json = ${tomlBasicString(resolvedCatalogPath, 'model_catalog_json')}`,
          );
        }
      } else if (key === 'openai_base_url' && !seenOpenAiBaseUrl) {
        const strVal = unquoteTomlStringLiteral(rawVal);
        if (strVal !== null && strVal.trim().length > 0) {
          seenOpenAiBaseUrl = true;
          topLevelLines.push(
            `openai_base_url = ${tomlBasicString(strVal.trim(), 'openai_base_url')}`,
          );
        }
      }
      continue;
    }

    if (activeProviderBlock !== null) {
      const kvMatch = /^([A-Za-z0-9_."-]+)\s*=\s*(.+)$/.exec(cleaned);
      if (kvMatch) {
        activeProviderBlock.push(`${kvMatch[1]!} = ${kvMatch[2]!.trim()}`);
      }
    }
  }

  flushActiveBlock();
  return { topLevelLines, sectionBlocks };
}

function readUserCodexConfigSafely(userHomeDir?: string): {
  readonly rawToml: string;
  readonly userCodexHomeDir: string;
} | null {
  const rawHome = userHomeDir ?? os.homedir();
  const resolvedHome = path.resolve(assertValidPathInput(rawHome, 'userHomeDir'));
  const codexDir = path.join(resolvedHome, '.codex');
  assertPathContained(resolvedHome, codexDir);

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(codexDir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (dirStat.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing to traverse symlinked Codex config directory: ${codexDir}`,
      { targetPath: codexDir },
    );
  }
  if (!dirStat.isDirectory()) {
    return null;
  }
  assertOwnedByCurrentUid(dirStat, codexDir);

  const configPath = path.join(codexDir, 'config.toml');
  assertPathContained(codexDir, configPath);
  const opened = openExistingRegularFileNoFollow(configPath);
  if (opened === null) {
    return null;
  }
  try {
    const rawToml = fs.readFileSync(opened.fd, 'utf8');
    return { rawToml, userCodexHomeDir: codexDir };
  } finally {
    fs.closeSync(opened.fd);
  }
}

export function buildCodexConfigToml(input: {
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
  readonly trustMode?: TrustMode;
  readonly workspaceBound?: boolean;
  readonly userCodexConfigRaw?: string;
  readonly userCodexHomeDir?: string;
  readonly overlayCodexHomeDir?: string;
  readonly daemonToken?: string;
}): string {
  const codexPolicy = resolveCodexSandboxPolicy({
    ...(input.disableAllTools !== undefined ? { disableAllTools: input.disableAllTools } : {}),
    ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : {}),
    ...(input.trustMode !== undefined ? { trustMode: input.trustMode } : {}),
    ...(input.workspaceBound !== undefined ? { workspaceBound: input.workspaceBound } : {}),
  });
  const inherited =
    typeof input.userCodexConfigRaw === 'string' && input.userCodexConfigRaw.trim().length > 0
      ? extractCodexProviderRoutingFromToml(input.userCodexConfigRaw, {
          ...(input.userCodexHomeDir !== undefined
            ? { userCodexHomeDir: input.userCodexHomeDir }
            : {}),
          ...(input.overlayCodexHomeDir !== undefined
            ? { overlayCodexHomeDir: input.overlayCodexHomeDir }
            : {}),
          ...(input.daemonToken !== undefined ? { daemonToken: input.daemonToken } : {}),
        })
      : null;

  const lines: string[] = [
    '# Generated by agent-delegate zero-pollution session overlay',
    `approval_policy = ${tomlBasicString(codexPolicy.approvalPolicy, 'approval_policy')}`,
    `sandbox_mode = ${tomlBasicString(codexPolicy.sandboxMode, 'sandbox_mode')}`,
  ];

  // Use `developer_instructions` (inserted as a developer role message) rather than
  // `model_instructions_file`, which replaces Codex's built-in base instructions.
  if (input.systemPromptContent.trim().length > 0) {
    lines.push(
      `developer_instructions = ${tomlMultilineBasicString(input.systemPromptContent, 'developer_instructions')}`,
    );
  }
  if (typeof input.model === 'string' && input.model.trim().length > 0) {
    lines.push(`model = ${tomlBasicString(input.model.trim(), 'model')}`);
  }
  if (inherited !== null && inherited.topLevelLines.length > 0) {
    lines.push(...inherited.topLevelLines);
  }
  if (inherited !== null && inherited.sectionBlocks.length > 0) {
    for (const block of inherited.sectionBlocks) {
      lines.push('');
      lines.push(block);
    }
  }

  if (!input.disableAllTools) {
    if (input.mcpUrl !== undefined) {
      const quotedName = tomlBasicString(input.mcpServerName, 'mcpServerName');
      lines.push('');
      lines.push(`[mcp_servers.${quotedName}]`);
      if (input.daemonMcpTransport === 'stdio') {
        lines.push(`command = ${tomlBasicString(process.execPath, 'mcpBridge.command')}`);
        lines.push(`args = [${tomlBasicString(resolveMcpStdioBridgePath(), 'mcpBridge.args')}]`);
        lines.push('');
        lines.push(`[mcp_servers.${quotedName}.env]`);
        lines.push(
          `${tomlBasicString('AGENT_DELEGATE_MCP_URL', 'envKey')} = ${tomlBasicString(input.mcpUrl, 'mcpUrl')}`,
        );
        lines.push(
          `${tomlBasicString('AGENT_DELEGATE_MCP_TOKEN', 'envKey')} = ${tomlBasicString(input.sessionMcpToken, 'sessionMcpToken')}`,
        );
      } else {
        lines.push(`url = ${tomlBasicString(input.mcpUrl, 'mcpUrl')}`);
        lines.push('');
        lines.push(`[mcp_servers.${quotedName}.http_headers]`);
        lines.push(
          `${tomlBasicString('Authorization', 'header')} = ${tomlBasicString(`Bearer ${input.sessionMcpToken}`, 'Authorization')}`,
        );
      }
    }

    for (const ref of input.mcpRefs) {
      const quotedId = tomlBasicString(ref.id, 'mcpRef.id');
      lines.push('');
      lines.push(`[mcp_servers.${quotedId}]`);
      if (
        ref.id === DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME &&
        ref.transport === 'streamable_http'
      ) {
        const runTokenHeader =
          ref.headers?.['X-Delegate-Run-Token'] ?? ref.headers?.['x-delegate-run-token'];
        lines.push(`command = ${tomlBasicString(process.execPath, 'mcpHubBridge.command')}`);
        lines.push(`args = [${tomlBasicString(resolveMcpStdioBridgePath(), 'mcpHubBridge.args')}]`);
        lines.push('');
        lines.push(`[mcp_servers.${quotedId}.env]`);
        lines.push(
          `${tomlBasicString('AGENT_DELEGATE_MCP_URL', 'envKey')} = ${tomlBasicString(ref.url, 'mcpHubUrl')}`,
        );
        if (runTokenHeader !== undefined && runTokenHeader.length > 0) {
          lines.push(
            `${tomlBasicString('AGENT_DELEGATE_MCP_RUN_TOKEN', 'envKey')} = ${tomlBasicString(runTokenHeader, 'runToken')}`,
          );
        }
      } else if (ref.transport === 'streamable_http') {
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

export interface WriteSandboxMcpConfigsOptions {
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

export interface WrittenSandboxMcpConfigs {
  readonly mcpServerName: string;
  readonly mcpUrl?: string;
  readonly sessionMcpToken: string;
}

function assertNoDaemonTokenLeak(serialized: string, daemonToken: string | undefined, fileLabel: string): void {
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
  const validatedMcpUrl =
    options.mcpUrl !== undefined ? validateMcpUrl(options.mcpUrl) : undefined;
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
    ...(options.readOnlyExtraDirs !== undefined ? { readOnlyExtraDirs: options.readOnlyExtraDirs } : {}),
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
      ...(options.disableAllTools !== undefined ? { disableAllTools: options.disableAllTools } : {}),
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
