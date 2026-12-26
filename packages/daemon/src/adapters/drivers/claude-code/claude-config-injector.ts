import { CLAUDE_CODE_KNOWN_MODELS } from '../../../ports/agent-driver.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DRIVER_CAPABILITIES, type DriverCapabilities } from '@agent-delegate/contracts';
import { looksLikeAuthFile } from '../_shared/driver-utils.js';
import { runProbeCommand } from '../../../config/probe-runner.js';
import {
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  buildSafeResumeArgs,
  computeSessionProcessFingerprint,
  type DriverImageAttachment,
  type DriverTurnRequest,
  getStartupToolPolicy,
  resolveAdapterBinary,
} from '../core/index.js';

export const CLAUDE_CODE_DRIVER_CAPABILITIES: Readonly<DriverCapabilities> =
  DEFAULT_DRIVER_CAPABILITIES['claude-code'];

export { CLAUDE_CODE_KNOWN_MODELS };

export const CLAUDE_MCP_SERVER_NAME = 'agent-delegate';
export const CLAUDE_PERMISSION_PROMPT_TOOL = 'approve_tool';
export const CLAUDE_TOOLLESS_DISALLOWED_TOOLS = 'Read,Edit,Write,Bash,Glob,Grep,WebFetch,Task';
export const CLAUDE_READ_ONLY_TOOLS = 'Read,Grep,Glob,LS';
export const CLAUDE_READ_ONLY_DISALLOWED_TOOLS =
  'Edit,MultiEdit,Write,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Task,Agent,Skill';
export const DEFAULT_CLAUDE_GRACE_MS = 3000;

const CLAUDE_ENV_AUTH_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const;

export function buildClaudeUserMessageLine(
  prompt: string,
  images?: readonly DriverImageAttachment[],
): string {
  if (images === undefined || images.length === 0) {
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`;
  }
  const blocks: Array<Record<string, unknown>> = [];
  for (const img of images) {
    const data = fs.readFileSync(img.filePath).toString('base64');
    blocks.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType,
        data,
      },
    });
  }
  blocks.push({ type: 'text', text: prompt });
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: blocks } })}\n`;
}

interface ClaudeCliAuthStatus {
  readonly loggedIn: boolean;
  readonly authMethod?: string;
}

function parseClaudeAuthStatusJson(stdout: string): ClaudeCliAuthStatus | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || (parsed !== null) === false || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (typeof rec['loggedIn'] !== 'boolean') {
      return null;
    }
    const authMethod =
      typeof rec['authMethod'] === 'string' && rec['authMethod'].trim().length > 0
        ? rec['authMethod'].trim()
        : undefined;
    return authMethod !== undefined
      ? { loggedIn: rec['loggedIn'], authMethod }
      : { loggedIn: rec['loggedIn'] };
  } catch {
    return null;
  }
}

export function readConfiguredClaudeModels(env: NodeJS.ProcessEnv, home: string): string[] {
  const models: string[] = [];
  const pushUnique = (value: unknown): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !models.includes(trimmed)) {
        models.push(trimmed);
      }
    }
  };
  pushUnique(env['ANTHROPIC_MODEL']);
  const credDir =
    typeof env['CLAUDE_CONFIG_DIR'] === 'string' && env['CLAUDE_CONFIG_DIR'].trim().length > 0
      ? env['CLAUDE_CONFIG_DIR'].trim()
      : path.join(home, '.claude');
  const settingsPath = path.join(credDir, 'settings.json');
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      pushUnique(rec['model']);
      const recEnv = rec['env'];
      if (typeof recEnv === 'object' && recEnv !== null && !Array.isArray(recEnv)) {
        pushUnique((recEnv as Record<string, unknown>)['ANTHROPIC_MODEL']);
      }
      if (Array.isArray(rec['models'])) {
        for (const entry of rec['models']) {
          pushUnique(entry);
        }
      }
      const modelPicker = rec['modelPicker'];
      if (typeof modelPicker === 'object' && modelPicker !== null && !Array.isArray(modelPicker)) {
        const options = (modelPicker as Record<string, unknown>)['options'];
        if (Array.isArray(options)) {
          for (const option of options) {
            if (typeof option === 'object' && option !== null && !Array.isArray(option)) {
              pushUnique((option as Record<string, unknown>)['model']);
            }
          }
        }
      }
    }
  } catch {
    // Missing or unreadable settings.json is non-fatal.
  }
  return models;
}

export async function probeClaudeAuth(
  env: NodeJS.ProcessEnv,
  home: string,
  deps?: {
    readonly checkDarwinKeychain?: () => Promise<boolean>;
    readonly checkCliAuthStatus?: () => Promise<ClaudeCliAuthStatus | null>;
    readonly binary?: string;
    readonly cwd?: string;
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
  },
): Promise<{
  readonly authStatus: 'authenticated' | 'unauthenticated';
  readonly credentialSource: string;
}> {
  for (const varName of CLAUDE_ENV_AUTH_VARS) {
    const val = env[varName];
    if (typeof val === 'string' && val.trim().length > 0) {
      return { authStatus: 'authenticated', credentialSource: `env:${varName}` };
    }
  }
  const credDir = env['CLAUDE_CONFIG_DIR'] ?? path.join(home, '.claude');
  if (
    looksLikeAuthFile(path.join(credDir, '.credentials.json')) === 'authenticated' ||
    looksLikeAuthFile(path.join(credDir, 'credentials.json')) === 'authenticated'
  ) {
    return { authStatus: 'authenticated', credentialSource: credDir };
  }

  const isHostHome = path.resolve(home) === path.resolve(os.homedir());
  if (deps?.checkCliAuthStatus !== undefined || (isHostHome && deps?.binary !== undefined)) {
    const cliStatus =
      deps?.checkCliAuthStatus !== undefined
        ? await deps.checkCliAuthStatus().catch(() => null)
        : await runProbeCommand({
            binary: deps!.binary!,
            args: ['auth', 'status'],
            env,
            cwd: deps?.cwd ?? os.tmpdir(),
            timeoutMs: Math.min(deps?.timeoutMs ?? 5000, 5000),
          })
            .then((res) => (res.ok ? parseClaudeAuthStatusJson(res.stdout) : null))
            .catch(() => null);
    if (cliStatus?.loggedIn === true) {
      return {
        authStatus: 'authenticated',
        credentialSource:
          cliStatus.authMethod !== undefined ? `cli:${cliStatus.authMethod}` : 'cli:auth-status',
      };
    }
  }

  const platform = deps?.platform ?? process.platform;
  const isDefaultHome = !env['CLAUDE_CONFIG_DIR'] && isHostHome;
  if (platform === 'darwin' && (isDefaultHome || deps?.checkDarwinKeychain !== undefined)) {
    const hasKeychain =
      deps?.checkDarwinKeychain !== undefined
        ? await deps.checkDarwinKeychain().catch(() => false)
        : await new Promise<boolean>((resolve) => {
            execFile(
              'security',
              ['find-generic-password', '-s', 'Claude Code-credentials'],
              { timeout: 2000 },
              (err) => resolve(err === null),
            );
          });
    if (hasKeychain) {
      return {
        authStatus: 'authenticated',
        credentialSource: 'keychain:Claude Code-credentials',
      };
    }
  }
  return { authStatus: 'unauthenticated', credentialSource: credDir };
}

export interface ClaudeTurnPlan {
  readonly binary: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly mcpEnabled: boolean;
  readonly mcpServerName: string;
  readonly policyMode: 'none' | 'read_only' | 'writable';
}

export function buildClaudeTurnPlan(
  req: DriverTurnRequest,
  deps: { readonly env: NodeJS.ProcessEnv; readonly hasMcpServer: boolean },
): ClaudeTurnPlan {
  const resolved = resolveAdapterBinary('claude-code', {
    binaryPath: req.binaryPath,
    env: deps.env,
  });
  const startupPolicy = getStartupToolPolicy({
    disableAllTools: req.disableAllTools,
    workspaceBound: req.workspaceBound,
    readOnly: req.readOnly,
    trustMode: req.trustMode,
    allowPaths: req.allowPaths,
    allowedMcpTools: req.allowedMcpTools,
  });
  const mode = startupPolicy.mode;

  const resumeArgs =
    req.resumeNativeSessionId !== undefined
      ? [
          ...buildSafeResumeArgs(
            'claude-code',
            assertSafeNativeSessionId(req.resumeNativeSessionId),
          ),
          ...(req.forkSession === true ? ['--fork-session'] : []),
        ]
      : [];
  const modelArgs =
    req.model !== undefined ? ['--model', assertSafeCliFlagValue(req.model, 'model')] : [];
  const claudeClampedEffort =
    req.reasoningEffort === 'xhigh'
      ? 'high'
      : req.reasoningEffort === 'ultra'
        ? 'max'
        : req.reasoningEffort;
  const effortArgs =
    claudeClampedEffort !== undefined
      ? ['--effort', assertSafeCliFlagValue(claudeClampedEffort, 'reasoningEffort')]
      : [];
  const systemPromptArgs =
    req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0
      ? [
          '--append-system-prompt',
          assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', {
            allowLeadingDash: true,
            allowMultiline: true,
          }),
        ]
      : [];

  const mcpEnabled =
    req.mcpConfigPath !== undefined &&
    req.sessionMcpToken !== undefined &&
    mode !== 'none' &&
    deps.hasMcpServer;
  const mcpServerName = CLAUDE_MCP_SERVER_NAME;

  const mcpConfigArgs =
    req.mcpConfigPath !== undefined && mode !== 'none'
      ? [
          '--mcp-config',
          assertSafeCliFlagValue(req.mcpConfigPath, 'mcpConfigPath'),
          '--strict-mcp-config',
        ]
      : mode === 'none' || req.readOnly === true
        ? ['--strict-mcp-config']
        : [];

  const allowedTools = startupPolicy.claudeAllowedTools;
  const allowedArgs =
    mode !== 'none' && allowedTools.length > 0 ? ['--allowedTools', allowedTools.join(',')] : [];
  const noneArgs = mode === 'none' ? ['--tools', ''] : [];
  const readOnlyArgs =
    mode !== 'none' && req.readOnly === true
      ? ['--tools', CLAUDE_READ_ONLY_TOOLS, '--disallowedTools', CLAUDE_READ_ONLY_DISALLOWED_TOOLS]
      : [];

  const promptToolArgs = mcpEnabled
    ? [
        '--permission-prompt-tool',
        `mcp__${mcpServerName}__${CLAUDE_PERMISSION_PROMPT_TOOL}`,
        '--permission-mode',
        'default',
      ]
    : [];

  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--setting-sources',
    'user',
    ...resumeArgs,
    ...modelArgs,
    ...effortArgs,
    ...systemPromptArgs,
    ...mcpConfigArgs,
    ...allowedArgs,
    ...noneArgs,
    ...readOnlyArgs,
    ...promptToolArgs,
  ];

  return {
    binary: resolved.binary,
    args,
    cwd: req.cwd ?? req.sandboxDir ?? os.tmpdir(),
    mcpEnabled,
    mcpServerName,
    policyMode: mode,
  };
}

export function buildClaudeProcessFingerprint(
  req: DriverTurnRequest,
  plan: ClaudeTurnPlan,
  env: NodeJS.ProcessEnv,
): string {
  return computeSessionProcessFingerprint({
    parts: {
      binary: plan.binary,
      cwd: plan.cwd,
      model: req.model ?? null,
      reasoningEffort: req.reasoningEffort ?? null,
      systemPrompt: req.systemPrompt ?? null,
      mcpConfigPath: req.mcpConfigPath ?? null,
      mcpEnabled: plan.mcpEnabled,
      mcpServerName: plan.mcpServerName,
      policyMode: plan.policyMode,
      trustMode: req.trustMode,
      readOnly: req.readOnly === true,
      disableAllTools: req.disableAllTools === true,
      workspaceBound: req.workspaceBound !== false,
      allowedMcpTools: req.allowedMcpTools ?? [],
      fakeScenario: env['FAKE_CLI_SCENARIO'] ?? null,
      claudeConfigDir: env['CLAUDE_CONFIG_DIR'] ?? null,
      forkSession: req.forkSession === true,
    },
    configFilePaths: [req.mcpConfigPath],
  });
}
