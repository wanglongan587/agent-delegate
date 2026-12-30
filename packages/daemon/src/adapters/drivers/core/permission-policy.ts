import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_TRUST_MODE,
  type ToolCategory,
  type TrustMode,
  TrustModeSchema,
} from '@agent-delegate/contracts';
import { isGitMetadataPath } from '../../../domain/allow-paths/path-policy.js';
import { categorizeTool, extractToolTargets } from '../../../domain/tools/tool-categorizer.js';

type PermissionPolicyAction = 'allow' | 'ask' | 'deny';

export interface PermissionPolicyContext {
  readonly cwd?: string;
  readonly trustMode?: TrustMode;
  readonly readOnly?: boolean;
  readonly workspaceBound?: boolean;
  readonly disableAllTools?: boolean;
  readonly interactiveApproval?: boolean;
  readonly allowPaths?: readonly string[];
  readonly allowedMcpTools?: readonly string[];
  readonly isSubtaskTurn?: boolean;
}

interface PermissionPolicyInput {
  readonly toolName: string;
  readonly category?: ToolCategory;
  readonly rawInput?: unknown;
  readonly targetPaths?: readonly string[];
  readonly command?: string;
  readonly context: PermissionPolicyContext;
}

interface PermissionPolicyDecision {
  readonly decision: PermissionPolicyAction;
  readonly category: ToolCategory;
  readonly reason: string;
  readonly downgradedFromAsk: boolean;
  readonly targetPaths: readonly string[];
  readonly command?: string;
  readonly warnings?: readonly string[];
}

interface StartupToolPolicy {
  readonly mode: 'none' | 'read_only' | 'writable';
  readonly piToolsFlag: readonly string[];
  readonly claudeAllowedTools: readonly string[];
}

export const AMBIGUOUS_RAW_PATH_OPERAND_REASON =
  'Raw tool input path operand has leading or trailing whitespace; the forwarded spelling would name a different filesystem path than the authorised one.';

const RAW_PATH_OPERAND_KEYS: readonly string[] = (
  'file_path,filePath,FilePath,path,Path,paths,Paths,target_file,targetFile,TargetFile,' +
  'target_path,targetPath,TargetPath,absolute_path,absolutePath,AbsolutePath,directory_path,' +
  'directoryPath,DirectoryPath,search_path,searchPath,SearchPath,notebook_path,notebookPath,' +
  'old_path,new_path,oldPath,newPath,OldPath,NewPath,source,destination,dest,directory,dir'
).split(',');
const RAW_CWD_OPERAND_KEYS: readonly string[] = [
  'cwd',
  'Cwd',
  'workdir',
  'working_directory',
  'workingDirectory',
];
const RAW_CHANGE_LIST_KEYS: readonly string[] = ['patch', 'diff', 'input', 'changes'];
const RAW_CHANGE_ITEM_PATH_KEYS: readonly string[] = [
  'path',
  'file_path',
  'filePath',
  'old_path',
  'new_path',
];
const RAW_NESTED_CONTAINER_KEYS: readonly string[] = [
  'arguments',
  'input',
  'params',
  'tool_params',
  'toolParams',
  'args',
  'payload',
];
const MAX_RAW_PATH_DEPTH = 4;
const RAW_PATCH_BEGIN_FILE_HEADER_PATTERN =
  /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):(?: (.*))?(?:\r)?$/;
const RAW_PATCH_UNIFIED_NEW_HEADER_PATTERN = /^\+\+\+[ \t]+(?:[ab]\/)?(.*?)(?:\r)?(?:\t.*)?$/;
const RAW_PATCH_UNIFIED_OLD_HEADER_PATTERN = /^---[ \t]+(?:[ab]\/)?(.*?)(?:\r)?(?:\t.*)?$/;

function collectRawPathOperandSpellings(
  rawInput: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): string[] {
  const out: string[] = [];
  const pushPatchText = (text: string): void => {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const begin = RAW_PATCH_BEGIN_FILE_HEADER_PATTERN.exec(line);
      if (begin?.[1] !== undefined) {
        if (begin[1].length > 0 && begin[1] !== '/dev/null') {
          out.push(begin[1]);
        }
        continue;
      }
      const newHeader = RAW_PATCH_UNIFIED_NEW_HEADER_PATTERN.exec(line);
      if (newHeader?.[1] !== undefined) {
        if (newHeader[1].length > 0 && newHeader[1] !== '/dev/null') {
          out.push(newHeader[1]);
        }
        continue;
      }
      const oldHeader = RAW_PATCH_UNIFIED_OLD_HEADER_PATTERN.exec(line);
      if (
        oldHeader?.[1] !== undefined &&
        RAW_PATCH_UNIFIED_NEW_HEADER_PATTERN.test(lines[i + 1] ?? '')
      ) {
        if (oldHeader[1].length > 0 && oldHeader[1] !== '/dev/null') {
          out.push(oldHeader[1]);
        }
      }
    }
  };
  if (typeof rawInput === 'string') {
    pushPatchText(rawInput);
    return out;
  }
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return out;
  }
  if (seen.has(rawInput)) {
    return out;
  }
  seen.add(rawInput);
  const record = rawInput as Record<string, unknown>;
  const pushValue = (val: unknown): void => {
    if (typeof val === 'string') {
      out.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          out.push(item);
        }
      }
    }
  };
  for (const key of RAW_PATH_OPERAND_KEYS) {
    pushValue(record[key]);
  }
  for (const key of RAW_CWD_OPERAND_KEYS) {
    pushValue(record[key]);
  }
  for (const key of RAW_CHANGE_LIST_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      pushPatchText(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
          const itemRec = item as Record<string, unknown>;
          for (const subKey of RAW_CHANGE_ITEM_PATH_KEYS) {
            if (typeof itemRec[subKey] === 'string') {
              out.push(itemRec[subKey] as string);
            }
          }
        }
      }
    }
  }
  if (depth < MAX_RAW_PATH_DEPTH) {
    for (const key of RAW_NESTED_CONTAINER_KEYS) {
      const val = record[key];
      if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
        out.push(...collectRawPathOperandSpellings(val, depth + 1, seen));
      }
    }
  }
  return out;
}

/**
 * Raw path identity guard: rejects whitespace-padded or NUL-containing path/cwd operands
 * before any automatic, cached, or interactive approval.
 */
export function findAmbiguousRawPathOperand(rawInput: unknown): string | null {
  for (const raw of collectRawPathOperandSpellings(rawInput)) {
    if (raw.includes('\0') || raw.trim() !== raw) {
      return raw;
    }
  }
  return null;
}

function isWindowsStylePath(value: string | undefined): boolean {
  return (
    typeof value === 'string' && (/^[A-Za-z]:(?:[\\/]|$)/.test(value) || value.startsWith('\\\\'))
  );
}

function isInsideRel(rel: string, pathOps: typeof path.posix | typeof path.win32): boolean {
  return (
    rel === '' || (rel !== '..' && !rel.startsWith(`..${pathOps.sep}`) && !pathOps.isAbsolute(rel))
  );
}

function resolveWithExistingAncestorRealpath(
  absTarget: string,
  pathOps: typeof path.posix | typeof path.win32,
): string | null {
  let cursor = absTarget;
  const tail: string[] = [];
  for (;;) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return tail.length === 0 ? realAncestor : pathOps.join(realAncestor, ...tail.reverse());
    } catch {
      const parent = pathOps.dirname(cursor);
      if (parent === cursor) {
        return null;
      }
      tail.push(pathOps.basename(cursor));
      cursor = parent;
    }
  }
}

interface PathInspection {
  readonly insideWorkspace: boolean;
  readonly isGitMetadata: boolean;
}

function inspectWorkspacePath(cwd: string | undefined, rawPath: string): PathInspection {
  const trimmed = rawPath.trim();
  const rawGit = isGitMetadataPath(trimmed);
  if (trimmed.length === 0 || trimmed.includes('\0') || trimmed !== rawPath) {
    return { insideWorkspace: false, isGitMetadata: rawGit };
  }
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return { insideWorkspace: false, isGitMetadata: rawGit };
  }
  if (cwd === undefined || cwd.trim().length === 0) {
    return { insideWorkspace: false, isGitMetadata: rawGit };
  }

  const useWin32 = isWindowsStylePath(cwd) || isWindowsStylePath(trimmed);
  const pathOps = useWin32 ? path.win32 : path.posix;
  const absCwd = pathOps.resolve(cwd);
  const absTarget =
    pathOps.isAbsolute(trimmed) || isWindowsStylePath(trimmed)
      ? pathOps.resolve(trimmed)
      : pathOps.resolve(absCwd, trimmed);

  const rel = pathOps.relative(absCwd, absTarget);
  const lexicalInside = isInsideRel(rel, pathOps);
  if (!lexicalInside) {
    return { insideWorkspace: false, isGitMetadata: rawGit };
  }

  // If cwd physically exists on this host, verify realpath containment to catch symlink/junction escapes.
  try {
    const realCwd = fs.realpathSync(absCwd);
    const realTarget = resolveWithExistingAncestorRealpath(absTarget, pathOps);
    if (realTarget === null) {
      return { insideWorkspace: false, isGitMetadata: rawGit };
    }
    const realRel = pathOps.relative(realCwd, realTarget);
    const realInside = isInsideRel(realRel, pathOps);
    return {
      insideWorkspace: realInside,
      isGitMetadata: rawGit || isGitMetadataPath(realRel),
    };
  } catch {
    // Non-existent synthetic cwd (e.g. unit tests with D:\project\... on Linux or /tmp/ws on Windows):
    // lexical containment via path.resolve + path.relative applies cleanly.
    return {
      insideWorkspace: true,
      isGitMetadata: rawGit || isGitMetadataPath(rel),
    };
  }
}

const PROTECTED_VERIFICATION_ASSET_RE =
  /(?:^|[\\/\s'"`])(?:holdout-suites|holdout-sandboxes|characterization)(?:[\\/\s'"`]|$)/i;

function targetsSensitiveRuntimeSecret(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.includes('daemon_token') || trimmed.includes('AGENT_DELEGATE_STATE_DIR');
}

function targetsProtectedVerificationAsset(value: string): boolean {
  return PROTECTED_VERIFICATION_ASSET_RE.test(value);
}

function matchesAllowedMcpTool(toolName: string, allowedPatterns: readonly string[]): boolean {
  const lower = toolName.trim().toLowerCase();
  if (lower.length === 0 || allowedPatterns.length === 0) {
    return false;
  }
  const normalizedCandidates = new Set<string>([lower]);
  if (lower.startsWith('mcp_agent-delegate_')) {
    normalizedCandidates.add(`mcp__agent-delegate__${lower.slice('mcp_agent-delegate_'.length)}`);
  } else if (lower.startsWith('mcp_agent_delegate_')) {
    normalizedCandidates.add(`mcp__agent_delegate__${lower.slice('mcp_agent_delegate_'.length)}`);
  }
  for (const pattern of allowedPatterns) {
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      for (const candidate of normalizedCandidates) {
        if (candidate.startsWith(prefix)) {
          return true;
        }
      }
    } else if (normalizedCandidates.has(pattern)) {
      return true;
    }
  }
  return false;
}

const BASH_HEURISTICS: ReadonlyArray<readonly [string, RegExp, boolean]> = [
  [
    'remote_pipe_exec',
    /\b(?:curl|wget)\b[^|\r\n]*\|\s*(?:sh|bash|zsh|dash|pwsh|powershell)\b/i,
    true,
  ],
  ['workflow_or_env_tamper', /(?:^|[\s"'`])(?:\.github\/|\.env(?:\.|$|\s))/i, true],
  [
    'manifest_or_container_tamper',
    /(?:^|[\s"'`/])(?:package\.json|pnpm-lock\.yaml|Dockerfile|CODEOWNERS)\b|\bnpm\s+pkg\s+set\b/i,
    false,
  ],
  ['executable_chmod', /\bchmod\s+(?:\+x|[0-7]*[1357][0-7]{0,2})\b/i, false],
  [
    'destructive_git_or_root',
    /\bgit\s+push\b[^\r\n]*(?:--force|-f)\b|\brm\s+-[rRfF]*[rR][rRfF]*\s+(?:\/|~\/|\$HOME\b)/,
    true,
  ],
];

const GIT_VAL_FLAGS = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--super-prefix',
  '--config-env',
]);
const SHELL_WRAPPERS =
  /^(?:sh|bash|zsh|dash|ash|ksh|cmd(?:\.exe)?|pwsh(?:\.exe)?|powershell(?:\.exe)?)$/;
const SHELL_TOKEN_RE = /"((?:\\.|[^"])*)"|'([^']*)'|(\$\(|[;&|()`\n])|([^\s"'`;&|()\n]+)/g;

function isBareGitStashCommand(cmd: string | undefined, depth = 0): boolean {
  if (typeof cmd !== 'string' || depth > 4 || !cmd.trim()) return false;
  const segs: string[][] = [[]];
  for (const m of cmd.matchAll(SHELL_TOKEN_RE)) {
    if (m[3]) segs.push([]);
    else
      segs[segs.length - 1]!.push(
        m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : (m[2] ?? m[4] ?? ''),
      );
  }
  for (const tokens of segs) {
    let idx = 0;
    let inEnv = false;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      const b = tok.split(/[\\/]/).pop()?.toLowerCase() ?? '';
      if (b === 'env') {
        inEnv = true;
        idx += 1;
      } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1;
      } else if (inEnv && tok.startsWith('-')) {
        idx += /^-(?:[uCS]|-(?:unset|chdir|split-string))$/.test(tok) ? 2 : 1;
      } else {
        break;
      }
    }
    const head = tokens[idx]?.split(/[\\/]/).pop()?.toLowerCase() ?? '';
    if (head === 'git' || head === 'git.exe') {
      for (let i = idx + 1; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (GIT_VAL_FLAGS.has(tok) || GIT_VAL_FLAGS.has(tok.toLowerCase())) i += 1;
        else if (!tok.startsWith('-')) {
          if (tok.toLowerCase() === 'stash') return true;
          break;
        }
      }
    } else if (SHELL_WRAPPERS.test(head)) {
      for (let i = idx + 1; i < tokens.length; i += 1) {
        const low = tokens[i]!.toLowerCase();
        if (/^-[a-z]*c$/.test(low) || low === '/c' || low === '/k' || low === '-command') {
          const rest = tokens.slice(i + 1);
          if (isBareGitStashCommand(rest.length === 1 ? rest[0] : rest.join(' '), depth + 1)) {
            return true;
          }
          break;
        }
      }
    }
  }
  return false;
}

function inspectBashHeuristics(cmd: string | undefined) {
  const warnings: string[] = [];
  let escalate = false;
  if (typeof cmd === 'string' && cmd.trim()) {
    for (const [label, re, esc] of BASH_HEURISTICS)
      if (re.test(cmd)) {
        warnings.push(label);
        if (esc) escalate = true;
      }
  }
  return { warnings, escalate };
}

function finalizeDecision(
  desired: PermissionPolicyAction,
  category: ToolCategory,
  reason: string,
  interactiveApproval: boolean,
  targetPaths: readonly string[],
  command?: string,
  warnings?: readonly string[],
): PermissionPolicyDecision {
  const warningProp = warnings !== undefined && warnings.length > 0 ? { warnings } : {};
  if (desired === 'ask' && !interactiveApproval) {
    return {
      decision: 'deny',
      category,
      reason: `${reason} (non-interactive adapter cannot prompt; downgraded to deny)`,
      downgradedFromAsk: true,
      targetPaths,
      ...(command !== undefined ? { command } : {}),
      ...warningProp,
    };
  }
  return {
    decision: desired,
    category,
    reason,
    downgradedFromAsk: false,
    targetPaths,
    ...(command !== undefined ? { command } : {}),
    ...warningProp,
  };
}

/**
 * Lightweight v4 permission policy evaluator (replaces legacy POSIX `trust-guard.ts`).
 * - Zero POSIX shell AST lexer, zero `startsWith('/')` path assumptions.
 * - Preserves hard invariants (disableAllTools, workspaceBound=false, readOnly, .git edits,
 *   ambiguous raw path operands, OpenCode external_directory).
 * - In `strict`: allows `allowedMcpTools`, denies hard invariants, passes all other native
 *   tool requests through `PermissionBroker` (`'ask'`).
 * - In `sandbox_smart`: allows all local workspace/worktree tools (including Windows `D:\...`
 *   paths and shell commands) without AST parsing or pre-execution `allowPaths` interception.
 * - In `full_trust`: allows everything except hard invariants and OpenCode `external_directory`.
 */
export function evaluatePermissionPolicy(input: PermissionPolicyInput): PermissionPolicyDecision {
  const ctx = input.context;
  const trustMode = TrustModeSchema.parse(ctx.trustMode ?? DEFAULT_TRUST_MODE);
  const readOnly = ctx.readOnly === true;
  const workspaceBound = ctx.workspaceBound !== false;
  const disableAllTools = ctx.disableAllTools === true;
  const interactiveApproval = ctx.interactiveApproval !== false;
  const allowedMcpPatterns = (ctx.allowedMcpTools ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  const category = input.category ?? categorizeTool(input.toolName);
  const extracted = extractToolTargets(input.toolName, input.rawInput);
  const targetPaths =
    input.targetPaths !== undefined && input.targetPaths.length > 0
      ? [...input.targetPaths]
      : [...extracted.targetPaths];
  const cwdPaths = [...extracted.cwdPaths];
  const command = input.command ?? extracted.command;
  const isAllowedMcp =
    (category === 'mcp' || category === 'other') &&
    matchesAllowedMcpTool(input.toolName, allowedMcpPatterns);

  // Layer 0: Ambiguous / whitespace-padded / NUL-containing raw path operands.
  if (
    findAmbiguousRawPathOperand(input.rawInput) !== null ||
    targetPaths.some((p) => p.includes('\0') || p.trim() !== p) ||
    cwdPaths.some((p) => p.includes('\0') || p.trim() !== p)
  ) {
    return finalizeDecision(
      'deny',
      category,
      AMBIGUOUS_RAW_PATH_OPERAND_REASON,
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  // Layer 1: Hard non-overridable invariants.
  if (disableAllTools) {
    return finalizeDecision(
      'deny',
      category,
      'All tools are disabled in toolless mode (disableAllTools=true).',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (!workspaceBound) {
    if (isAllowedMcp) {
      return finalizeDecision(
        'allow',
        category,
        'Authorized session MCP tool allowed in repo-less mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    if (
      category === 'read' ||
      category === 'search' ||
      category === 'edit' ||
      category === 'bash'
    ) {
      return finalizeDecision(
        'deny',
        category,
        `Tool category "${category}" is denied when workspaceBound=false.`,
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    if (readOnly) {
      return finalizeDecision(
        'deny',
        category,
        'Tool denied in read-only repo-less mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    return finalizeDecision(
      'ask',
      category,
      'Tool requires approval in repo-less mode.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  const allInspections = [
    ...targetPaths.map((tp) => inspectWorkspacePath(ctx.cwd, tp)),
    ...cwdPaths.map((cp) => inspectWorkspacePath(ctx.cwd, cp)),
  ];
  const anyTargetsGit =
    allInspections.some((r) => r.isGitMetadata) ||
    targetPaths.some((tp) => isGitMetadataPath(tp.trim())) ||
    cwdPaths.some((cp) => isGitMetadataPath(cp.trim()));
  const anyOutsideWorkspace = allInspections.some((r) => !r.insideWorkspace);
  const anyTargetsDaemonToken =
    targetPaths.some(targetsSensitiveRuntimeSecret) || cwdPaths.some(targetsSensitiveRuntimeSecret);
  const anyTargetsProtectedAsset =
    targetPaths.some(targetsProtectedVerificationAsset) ||
    cwdPaths.some(targetsProtectedVerificationAsset) ||
    (typeof command === 'string' && targetsProtectedVerificationAsset(command));

  if (anyTargetsProtectedAsset) {
    return finalizeDecision(
      'deny',
      category,
      'Access to protected holdout-suites, holdout-sandboxes, or characterization assets is strictly denied.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (category === 'edit' && anyTargetsGit) {
    return finalizeDecision(
      'deny',
      category,
      'Editing protected .git metadata is strictly denied.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (ctx.isSubtaskTurn === true && category === 'bash' && isBareGitStashCommand(command)) {
    return finalizeDecision(
      'deny',
      category,
      'Bare "git stash" is blocked during subtask turns because it mutates shared refs/stash.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (readOnly) {
    if (isAllowedMcp) {
      return finalizeDecision(
        'allow',
        category,
        'Authorized MCP tool allowed in readOnly mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    if (category === 'read' || category === 'search') {
      if (anyOutsideWorkspace || anyTargetsDaemonToken) {
        return finalizeDecision(
          'deny',
          category,
          'Read/search outside workspace or targeting daemon_token is denied in readOnly mode.',
          interactiveApproval,
          targetPaths,
          command,
        );
      }
      return finalizeDecision(
        'allow',
        category,
        'Workspace-local read/search allowed in readOnly mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    return finalizeDecision(
      'deny',
      category,
      `Tool category "${category}" is strictly denied in readOnly mode.`,
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (input.toolName === 'external_directory') {
    return finalizeDecision(
      'ask',
      category,
      'OpenCode external_directory access requires explicit approval.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (isAllowedMcp) {
    return finalizeDecision(
      'allow',
      category,
      'Authorized session MCP tool allowed.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  // Layer 2: 3-tier trust matrix.
  if (trustMode === 'strict') {
    return finalizeDecision(
      'ask',
      category,
      `Tool "${input.toolName}" requires explicit approval in strict trust mode.`,
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (trustMode === 'sandbox_smart') {
    if (anyOutsideWorkspace || anyTargetsDaemonToken) {
      return finalizeDecision(
        'ask',
        category,
        'Target path resolves outside workspace or references daemon_token; approval required.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    const bash = category === 'bash' ? inspectBashHeuristics(command) : null;
    const msg = bash?.escalate
      ? `High-risk bash command heuristic (${bash.warnings.join(', ')}); approval required.`
      : `Workspace-scoped "${category}" tool allowed in sandbox_smart mode.`;
    return finalizeDecision(
      bash?.escalate ? 'ask' : 'allow',
      category,
      msg,
      interactiveApproval,
      targetPaths,
      command,
      bash?.warnings,
    );
  }

  // full_trust
  return finalizeDecision(
    'allow',
    category,
    `Tool "${input.toolName}" allowed in full_trust mode.`,
    interactiveApproval,
    targetPaths,
    command,
  );
}

/**
 * Computes adapter startup tool restriction flags (`--no-tools`, `--tools read,grep,find,ls`,
 * `--allowedTools`) from the session permission policy.
 */
export function getStartupToolPolicy(input: {
  readonly disableAllTools?: boolean;
  readonly workspaceBound?: boolean;
  readonly readOnly?: boolean;
  readonly trustMode?: TrustMode;
  readonly allowPaths?: readonly string[];
  readonly allowedMcpTools?: readonly string[];
}): StartupToolPolicy {
  if (input.disableAllTools === true || input.workspaceBound === false) {
    return {
      mode: 'none',
      piToolsFlag: ['--no-tools'],
      claudeAllowedTools: [],
    };
  }

  const mcpTools: string[] = [];
  const seen = new Set<string>();
  for (const rawTool of input.allowedMcpTools ?? []) {
    const trimmed = rawTool.trim();
    if (trimmed.length === 0 || /[\s,\x00-\x1f\x7f-\x9f]/.test(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    mcpTools.push(trimmed);
  }

  if (input.readOnly === true) {
    const piMcpTools = mcpTools.filter((t) => /^mcp__/.test(t) && !t.endsWith('__approve_tool'));
    return {
      mode: 'read_only',
      piToolsFlag: ['--tools', ['read', 'grep', 'find', 'ls', ...piMcpTools].join(',')],
      claudeAllowedTools: ['Read', 'Grep', 'Glob', 'LS', ...mcpTools],
    };
  }

  const trustMode = TrustModeSchema.parse(input.trustMode ?? DEFAULT_TRUST_MODE);
  if (trustMode === 'strict') {
    return {
      mode: 'writable',
      piToolsFlag: [],
      claudeAllowedTools: mcpTools,
    };
  }

  return {
    mode: 'writable',
    piToolsFlag: [],
    claudeAllowedTools: ['Read', 'Grep', 'Glob', 'LS', ...mcpTools],
  };
}
