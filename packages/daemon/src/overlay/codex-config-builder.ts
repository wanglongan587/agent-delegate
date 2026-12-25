import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONTROL_CHAR_REGEX, type McpServerRef, type TrustMode } from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  StateRootSecurityError,
} from '../config/index.js';
import {
  type DaemonMcpTransport,
  DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME,
  resolveMcpStdioBridgePath,
} from './mcp-bridge-paths.js';
import { SandboxError } from './types.js';

const FORBIDDEN_MULTILINE_CTRL_REGEX = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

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

export type CodexApprovalPolicy = 'on-request' | 'never';
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

interface CodexSandboxPolicy {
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

interface InheritedCodexProviderRouting {
  readonly topLevelLines: readonly string[];
  readonly sectionBlocks: readonly string[];
}

function extractCodexProviderRoutingFromToml(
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
      if (/^model_providers\.[A-Za-z0-9_."-]+(?:\.[A-Za-z0-9_."-]+)*$/.test(currentSection)) {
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

export function readUserCodexConfigSafely(userHomeDir?: string): {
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
      if (ref.id === DEFAULT_DELEGATE_MCP_HUB_SERVER_NAME && ref.transport === 'streamable_http') {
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
