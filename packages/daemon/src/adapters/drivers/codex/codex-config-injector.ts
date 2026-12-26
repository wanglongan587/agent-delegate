import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  type ReasoningEffort,
  type TrustMode,
} from '@agent-delegate/contracts';
import { getErrnoCode } from '../../../config/index.js';
import {
  assertSafeCliFlagValue,
  buildSafeResumeArgs,
} from '../../../domain/runs/session-and-failure-policy.js';

export const CODEX_DRIVER_CAPABILITIES = DEFAULT_DRIVER_CAPABILITIES.codex;

export const CODEX_KNOWN_MODELS: readonly string[] = [
  'gpt-5-codex',
  'gpt-5.3-codex',
  'o4-mini',
  'gpt-5-mini',
];

export const CODEX_STOP_GRACE_MS = 2000;
export const CODEX_STDERR_TAIL_BYTES = 8192;

export function isCodexBinaryMissing(
  err: unknown,
  exitCode: number | null,
  stderrTail: string,
): boolean {
  const code = getErrnoCode(err);
  if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') {
    return true;
  }
  if (err instanceof Error && /\b(ENOENT|EACCES|ENOTDIR)\b/.test(err.message)) {
    return true;
  }
  if (exitCode !== null && (exitCode === 127 || exitCode === 126)) {
    return true;
  }
  if (/Failed to find executable/.test(stderrTail)) {
    return true;
  }
  return /subreaper-wrapper: (?:command not found|permission denied|failed to spawn)/.test(
    stderrTail,
  );
}

export function describeCodexBinaryMissing(binary: string): string {
  return `Codex binary not found: "${binary}" (set AGENT_DELEGATE_CODEX_BIN)`;
}

const CODEX_EXEC_STDERR_POLICY_REJECTION_PATTERNS: readonly RegExp[] = [
  /rejected:\s*blocked by policy/i,
  /CreateProcess\s*\{\s*message:\s*"Rejected\(/i,
  /client approval request failed/i,
  /exec_command failed:.*(?:CreateProcess|rejected|blocked by policy|approval request failed|permission denied|access is denied|sandbox)/i,
  /(?:apply_patch|file_change|command_execution).*?(?:rejected:\s*blocked by policy|approval request failed|permission denied|blocked by sandbox)/i,
];

export function detectCodexExecStderrPolicyRejection(stderr: string): string | null {
  if (typeof stderr !== 'string' || stderr.trim().length === 0) {
    return null;
  }
  const lines = stderr.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (CODEX_EXEC_STDERR_POLICY_REJECTION_PATTERNS.some((re) => re.test(line))) {
      return `Codex exec command failed due to policy/sandbox rejection: ${line.slice(0, 300)}`;
    }
  }
  return null;
}

export function parseCodexVersion(stdout: string): string | null {
  const match = /(?:codex-cli|codex)\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i.exec(stdout);
  return match?.[1] ?? null;
}

export function readConfiguredCodexModel(env: NodeJS.ProcessEnv, home: string): string | null {
  const fromEnv = env['CODEX_MODEL'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  const codexHome =
    typeof env['CODEX_HOME'] === 'string' && env['CODEX_HOME'].trim().length > 0
      ? env['CODEX_HOME'].trim()
      : path.join(home, '.codex');
  const configPath = path.join(codexHome, 'config.toml');
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const topLevel = raw.split(/^\s*\[/m)[0] ?? raw;
    const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(topLevel);
    if (match?.[1] !== undefined && match[1].trim().length > 0) {
      return match[1].trim();
    }
  } catch {
    // Missing or unreadable config.toml is non-fatal.
  }
  return null;
}

export function buildCodexExecArgs(
  resumeId: string | undefined,
  model: string | undefined,
  cwd: string | undefined,
  reasoningEffort?: ReasoningEffort,
  policy?: {
    readonly trustMode?: TrustMode;
    readonly readOnly?: boolean;
    readonly disableAllTools?: boolean;
    readonly workspaceBound?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly imagePaths?: readonly string[];
  },
): string[] {
  const isResume = resumeId !== undefined;
  const sandboxArgs: string[] = [];
  if (policy !== undefined) {
    const restricted =
      policy.readOnly === true ||
      policy.disableAllTools === true ||
      policy.workspaceBound === false ||
      policy.trustMode === 'strict';
    if (restricted) {
      if (isResume) {
        sandboxArgs.push('-c', 'sandbox_mode="read-only"');
      } else {
        sandboxArgs.push('-s', 'read-only');
      }
    } else if (policy.trustMode === 'full_trust') {
      sandboxArgs.push('--dangerously-bypass-approvals-and-sandbox');
    } else {
      const platform = policy.platform ?? process.platform;
      const smartSandboxMode = platform === 'win32' ? 'danger-full-access' : 'workspace-write';
      if (isResume) {
        sandboxArgs.push(
          '-c',
          `sandbox_mode="${smartSandboxMode}"`,
          '-c',
          'approval_policy="never"',
        );
      } else {
        sandboxArgs.push('--sandbox', smartSandboxMode, '-c', 'approval_policy="never"');
      }
    }
  }
  const effortArgs =
    reasoningEffort !== undefined
      ? [
          '-c',
          `model_reasoning_effort=${assertSafeCliFlagValue(reasoningEffort, 'reasoningEffort')}`,
        ]
      : [];
  const imageArgs: string[] = [];
  if (policy?.imagePaths !== undefined && policy.imagePaths.length > 0) {
    for (const imgPath of policy.imagePaths) {
      imageArgs.push('-i', imgPath);
    }
  }
  return [
    ...(isResume ? buildSafeResumeArgs('codex', resumeId) : ['exec']),
    ...sandboxArgs,
    ...effortArgs,
    '--json',
    ...(model !== undefined ? ['-m', model] : []),
    ...(!isResume && cwd !== undefined ? ['-C', cwd] : []),
    ...imageArgs,
    '-',
  ];
}

export function readCodexStderrTail(stderrPath: string, streamedTail: string): string {
  try {
    const stat = fs.statSync(stderrPath);
    if (stat.size === 0) {
      return '';
    }
    const fd = fs.openSync(stderrPath, 'r');
    try {
      const len = Math.min(stat.size, CODEX_STDERR_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return streamedTail;
  }
}
