import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_TRUST_MODE,
  isValidRelativeAllowPath,
  normalizeAllowPath,
  type ToolCategory,
  type TrustMode,
  TrustModeSchema,
} from '@agent-delegate/shared';
import {
  getErrnoCode,
} from '../../config/index.js';
import {
  isGitMetadataPath,
  isPathAllowedByAllowPaths,
  normalizeAndValidateAllowPaths,
} from '../../sandbox/index.js';
import { categorizeTool, extractToolTargets } from './tool-categorizer.js';

export type TrustPolicyAction = 'allow' | 'ask' | 'deny';

export interface TrustPolicyContext {
  readonly cwd?: string;
  readonly trustMode?: TrustMode;
  readonly readOnly?: boolean;
  readonly workspaceBound?: boolean;
  readonly disableAllTools?: boolean;
  readonly interactiveApproval?: boolean;
  readonly allowPaths?: readonly string[];
  readonly allowedMcpTools?: readonly string[];
}

export interface TrustPolicyInput {
  readonly toolName: string;
  readonly category?: ToolCategory;
  readonly rawInput?: unknown;
  readonly targetPaths?: readonly string[];
  readonly command?: string;
  readonly context: TrustPolicyContext;
}

export interface TrustPolicyDecision {
  readonly decision: TrustPolicyAction;
  readonly category: ToolCategory;
  readonly reason: string;
  readonly downgradedFromAsk: boolean;
  readonly targetPaths: readonly string[];
  readonly command?: string;
}

export interface ResolvedWorkspacePath {
  readonly insideWorkspace: boolean;
  readonly relativePath: string | null;
  readonly resolvedPath: string | null;
  readonly isGitMetadata: boolean;
  readonly reason?: string;
}

const MAX_TRUST_GUARD_SYMLINK_HOPS = 40;

/**
 * Outcome of a physical path resolution. `ok: false` carries an attributable reason and MUST
 * be treated as "cannot approve automatically" by policy callers (fail closed), never as a
 * lexical best-effort path.
 */
type PhysicalResolution =
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Splits an absolute POSIX path into its root and components WITHOUT normalising: `.`/`..`
 * components, empty components (`//`) and trailing separators are kept so the walker applies
 * them in kernel order. Only `/` is a separator: a backslash is an ordinary POSIX filename
 * character and is never treated as one.
 */
function splitPosixAbsolutePathPreservingComponents(absPath: string): {
  readonly root: string;
  readonly components: readonly string[];
} {
  if (absPath.startsWith('//') && !absPath.startsWith('///')) {
    // POSIX leaves a leading `//` implementation-defined; keep it verbatim.
    const rest = absPath.slice(2);
    const idx = rest.indexOf('/');
    return idx === -1
      ? { root: '//', components: rest.length > 0 ? [rest] : [] }
      : { root: '//', components: [rest.slice(0, idx), ...rest.slice(idx + 1).split('/')] };
  }
  return { root: '/', components: absPath.slice(1).split('/') };
}

/**
 * Resolves `absPath` (an absolute POSIX path) component-by-component in kernel order, so a
 * symlink is always expanded BEFORE a trailing `..` is applied (POSIX semantics) and every
 * POSIX filename character (backslashes, repeated separators, `.`) is preserved.
 *
 * - When every component exists, the final spelling is canonicalised with the native
 *   `fs.realpathSync.native` on the ORIGINAL input (platform canonicalisation), which applies
 *   the same kernel ordering the walk just verified.
 * - For an absent tail, components are retained verbatim after the first missing one (a safe
 *   creation tail). A later component that exists again below a missing ancestor is ambiguous
 *   (the kernel fails with ENOENT before reaching it) and fails closed.
 *
 * Fail-closed results (never a lexical fallback): ELOOP, hop budget exhaustion, readlink /
 * lstat errors other than ENOENT/ENOTDIR, non-directory traversal (`file/child`), `..` beneath
 * a missing component, and an existing component below a missing ancestor.
 */
function resolvePhysicalPathErrorAware(absPath: string): PhysicalResolution {
  if (absPath.includes('\0')) {
    return { ok: false, reason: 'Target path contains NUL byte.' };
  }
  if (!absPath.startsWith('/')) {
    return { ok: false, reason: 'Target path is not an absolute POSIX path.' };
  }

  const split = splitPosixAbsolutePathPreservingComponents(absPath);
  const queue: string[] = [...split.components];

  // `resolved` is the physical (symlink-free) prefix; it always ends without a separator and is
  // `'/'` at the root. `nonDirectoryPrefix` marks a regular file reached with components left.
  let resolved = split.root === '/' ? '/' : `//${split.components[0] ?? ''}`;
  if (split.root === '//' && split.components.length > 0) {
    queue.shift();
  }
  let nonDirectoryPrefix = false;
  let hops = 0;
  let retainedMissing = false;
  const missingTail: string[] = [];

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg.length === 0 || seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (nonDirectoryPrefix) {
        // `file/..` is ENOTDIR in the kernel: the destination is indeterminate.
        return { ok: false, reason: 'Target path applies a parent reference to a non-directory component.' };
      }
      if (retainedMissing) {
        // `..` after a missing component: the kernel fails with ENOENT before applying it, so
        // the eventual destination is indeterminate for the approval decision.
        return {
          ok: false,
          reason: 'Target path contains a parent reference below a missing component; resolution is ambiguous.',
        };
      }
      nonDirectoryPrefix = false;
      const slash = resolved.lastIndexOf('/');
      resolved = slash <= 0 ? '/' : resolved.slice(0, slash);
      continue;
    }
    if (nonDirectoryPrefix) {
      return { ok: false, reason: 'Target path traverses a non-directory component.' };
    }

    if (retainedMissing) {
      // Creation-tail SUFFIX rule: once a component is missing the kernel never reaches any
      // later component, so the rest of the path is retained verbatim (only `..` is refused
      // above). No restriction is derived from same-named entries under other parents.
      missingTail.push(seg);
      continue;
    }

    const candidate = resolved.endsWith('/') ? `${resolved}${seg}` : `${resolved}/${seg}`;
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { ok: false, reason: `Failed to inspect target path ancestor (${code ?? 'error'}).` };
      }
      // Missing component: retain it (and everything after it) verbatim as a creation tail.
      retainedMissing = true;
      missingTail.push(seg);
      continue;
    }

    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_TRUST_GUARD_SYMLINK_HOPS) {
        return { ok: false, reason: 'Symlink hop limit exceeded.' };
      }
      let target: string;
      try {
        target = fs.readlinkSync(candidate);
      } catch (err) {
        return { ok: false, reason: `Failed to read symlink target (${getErrnoCode(err) ?? 'error'}).` };
      }
      if (target.includes('\0')) {
        return { ok: false, reason: 'Symlink target contains NUL byte.' };
      }
      if (target.startsWith('/')) {
        const targetSplit = splitPosixAbsolutePathPreservingComponents(target);
        resolved = targetSplit.root;
        if (targetSplit.root === '//' && targetSplit.components.length > 0) {
          resolved = `//${targetSplit.components[0]}`;
          queue.unshift(...targetSplit.components.slice(1));
        } else {
          queue.unshift(...targetSplit.components);
        }
      } else {
        // Relative link target is evaluated against the PHYSICAL parent of the link, which is
        // exactly `resolved` (every component of `resolved` is already real). Re-queue the
        // target components so nested links expand and any trailing `..` applies afterwards.
        queue.unshift(...target.split('/'));
      }
      continue;
    }

    resolved = candidate;
    nonDirectoryPrefix = !lst.isDirectory();
  }

  if (retainedMissing) {
    const tail = missingTail.join('/');
    return { ok: true, realPath: resolved.endsWith('/') ? `${resolved}${tail}` : `${resolved}/${tail}` };
  }

  // Every component exists: canonicalise the ORIGINAL spelling natively (platform case folds,
  // prefix canonicalisation) - it applies the same kernel ordering the walk just verified.
  try {
    return { ok: true, realPath: fs.realpathSync.native(absPath) };
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ELOOP') {
      return { ok: false, reason: 'Symlink loop detected while resolving target path.' };
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // Raced with a concurrent removal/creation after the walk inspected it: indeterminate.
      return {
        ok: false,
        reason: 'Target path changed while being resolved; resolution is ambiguous.',
      };
    }
    return { ok: false, reason: `Failed to resolve target path (${code ?? 'error'}).` };
  }
}

function tryRealpathNearestAncestor(absPath: string): PhysicalResolution {
  return resolvePhysicalPathErrorAware(absPath);
}

/**
 * Physically resolves an EXISTING directory (workspace root, tool working directory). These
 * are never creation paths: a missing, non-directory or unresolvable input yields `null` so the
 * caller fails closed instead of deriving decisions from a lexical or partially missing root.
 * Trailing separators are removed (`/` itself is kept).
 */
function resolveExistingPhysicalDirectory(dirPath: string): string | null {
  if (dirPath.includes('\0')) {
    return null;
  }
  let real: string;
  try {
    real = fs.realpathSync.native(dirPath);
  } catch {
    return null;
  }
  try {
    if (!fs.statSync(real).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }
  return real.length > 1 && real.endsWith('/') ? real.slice(0, -1) : real;
}

/**
 * Path-bearing operand keys of the raw tool input (mirrors the categorizer's filesystem
 * operand keys: plain path aliases, working-directory aliases and structured change lists).
 * Only filesystem operands are inspected - ordinary prose/content fields are untouched.
 */
const RAW_PATH_OPERAND_KEYS: readonly string[] = [
  'file_path', 'filePath', 'path', 'paths', 'target_file', 'targetFile', 'target_path', 'targetPath',
  'notebook_path', 'notebookPath', 'old_path', 'new_path', 'oldPath', 'newPath', 'source', 'destination',
  'dest', 'directory', 'dir',
];
const RAW_CWD_OPERAND_KEYS: readonly string[] = ['cwd', 'workdir', 'working_directory', 'workingDirectory'];
const RAW_CHANGE_LIST_KEYS: readonly string[] = ['patch', 'diff', 'input', 'changes'];
const RAW_CHANGE_ITEM_PATH_KEYS: readonly string[] = ['path', 'file_path', 'filePath', 'old_path', 'new_path'];
// Patch-text header shapes recognised by the categorizer. Only the DELIMITER whitespace between the
// marker and the filename (`: ` after `*** Update File:`, the `[ \t]+` run after `+++`/`---`) is
// removed; everything after it - including a whitespace-only remainder - is the raw filename
// spelling (a valid POSIX name) and is compared verbatim. An absent name (nothing after the
// delimiter) is not an operand. A unified `---` old-file header is scanned ONLY when the very
// next line is the matching `+++` new-file header (unified-diff grammar): inside a hunk, a
// deletion of the text `-- x` is an ordinary content line, never a path operand.
const RAW_PATCH_BEGIN_FILE_HEADER_PATTERN = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):(?: (.*))?(?:\r)?$/;
const RAW_PATCH_UNIFIED_NEW_HEADER_PATTERN = /^\+\+\+[ \t]+(?:[ab]\/)?(.*?)(?:\r)?(?:\t.*)?$/;
const RAW_PATCH_UNIFIED_OLD_HEADER_PATTERN = /^---[ \t]+(?:[ab]\/)?(.*?)(?:\r)?(?:\t.*)?$/;

/**
 * Collects every RAW (untrimmed) path-bearing operand spelling from the original tool input the
 * adapter will actually receive. The categorizer trims these values before extraction; this
 * helper re-reads the authoritative `rawInput` so a spelling that trimming would rewrite can be
 * detected before any automatic or cached approval. Patch/diff text is scanned header-by-header
 * with the filename captured BEFORE any trimming.
 */
function collectRawPathOperandSpellings(rawInput: unknown): string[] {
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
      if (oldHeader?.[1] !== undefined && RAW_PATCH_UNIFIED_NEW_HEADER_PATTERN.test(lines[i + 1] ?? '')) {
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
  return out;
}

/**
 * Raw path identity guard: the adapter receives the ORIGINAL tool input. When a path or cwd
 * operand's raw spelling has leading/trailing whitespace - INCLUDING a whitespace-only spelling,
 * which is a valid POSIX filename the trimmed extraction silently drops - it names a different
 * filesystem entry than the trimmed spelling that extraction (and any normalized permission or
 * grant key) is built from, or no entry at all. Such a request is ambiguous and MUST be denied
 * before automatic or cached approval. Missing (undefined / non-string) operands are not path
 * identities. Non-filesystem operands (prose, file content) are never inspected.
 *
 * Exported for McpPermissionServer's no-trustContext route, which bypasses
 * evaluateTrustPolicy but must apply the same raw-identity deny before approval.
 */
export function findAmbiguousRawPathOperand(rawInput: unknown): string | null {
  for (const raw of collectRawPathOperandSpellings(rawInput)) {
    if (raw.trim() !== raw) {
      return raw;
    }
  }
  return null;
}

/**
 * Anchors a supplied workspace root / working directory at an absolute spelling WITHOUT lexical
 * normalisation: an absolute spelling is kept verbatim and a relative spelling is concatenated
 * onto the physical process cwd (never `path.resolve`, which would collapse `..` ahead of symlink
 * expansion and could identify a different directory). Native realpath then applies kernel
 * component order. `null` when the input is not a usable non-empty path string (the caller keeps
 * its original missing-root behaviour).
 */
function anchorSuppliedRootRaw(cwd: string | undefined): string | null {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) {
    return null;
  }
  if (cwd.startsWith('/')) {
    return cwd;
  }
  return joinWithoutNormalizing(process.cwd(), cwd);
}

/**
 * Joins `base` and `relative` while preserving every `.`/`..` component, repeated separator and
 * trailing character of `relative` verbatim (never a lexical `path.join`/`path.resolve`, which
 * would move `..` ahead of a symlink component). `base` must already be a physical path.
 */
function joinWithoutNormalizing(base: string, relative: string): string {
  if (relative.length === 0) {
    return base;
  }
  return base.endsWith('/') ? `${base}${relative}` : `${base}/${relative}`;
}

/**
 * Resolves a tool target path relative to `cwd` with symlink-escape detection even when the
 * target file does not yet exist (e.g. creating a file through a symlinked directory).
 * Resolution is physical and error-aware: when the destination cannot be determined
 * unambiguously the result is `insideWorkspace: false` with an attributable `reason`
 * (fail closed) instead of a lexical approximation.
 */
export function resolveWorkspaceRelativePath(
  cwd: string,
  rawTargetPath: string,
): ResolvedWorkspacePath {
  if (typeof rawTargetPath !== 'string' || rawTargetPath.trim().length === 0) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: null,
      isGitMetadata: false,
      reason: 'Target path is empty.',
    };
  }
  if (rawTargetPath.includes('\0')) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: null,
      isGitMetadata: false,
      reason: 'Target path contains NUL byte.',
    };
  }
  // The RAW spelling is what the adapter will receive: leading/trailing whitespace (and any
  // other trimming) must never be silently rewritten before authorisation. A spelling that a
  // trim would alter is ambiguous for the decision and fails closed.
  const trimmed = rawTargetPath.trim();
  if (trimmed !== rawTargetPath) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: null,
      isGitMetadata: false,
      reason: 'Target path spelling has leading or trailing whitespace; resolution is ambiguous.',
    };
  }
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: null,
      isGitMetadata: false,
      reason: 'Home-relative path (~/) targets outside workspace.',
    };
  }

  const rawTargetsGit = isGitMetadataPath(trimmed.replace(/\\/g, '/'));

  // The workspace root MUST be an EXISTING, physically resolved directory: it is not a
  // creation path, and a lexical fallback would make every containment decision below
  // relative to a non-physical directory. The ORIGINAL cwd spelling is kept (no lexical
  // `path.resolve` collapse of `..` before symlink expansion); only a relative cwd is anchored
  // at the process cwd. Native realpath applies kernel component order.
  const realCwd = resolveExistingPhysicalDirectory(anchorSuppliedRootRaw(cwd) ?? cwd);
  if (realCwd === null) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: null,
      isGitMetadata: rawTargetsGit,
      reason: `Workspace root could not be physically resolved: "${cwd}" is not an existing, readable directory.`,
    };
  }

  // Build the absolute target WITHOUT lexical normalisation so `..` is applied by the physical
  // walker AFTER any symlink component has been expanded (kernel order). The raw spelling is
  // preserved component-for-component (no `path.join`/`path.resolve`, no separator rewriting).
  // Root prefix: an absolute target keeps its own leading `/`; a relative one is rooted at the
  // physical workspace directory.
  const absoluteTarget = trimmed.startsWith('/') ? trimmed : joinWithoutNormalizing(realCwd, trimmed);
  if (!absoluteTarget.startsWith('/')) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: null,
      isGitMetadata: rawTargetsGit,
      reason: 'Target path is not an absolute or workspace-relative path.',
    };
  }

  const canonical = tryRealpathNearestAncestor(absoluteTarget);
  if (!canonical.ok) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: null,
      isGitMetadata: rawTargetsGit,
      reason: canonical.reason,
    };
  }

  // Containment by physical prefix. With workspace root `/` the prefix is `/` itself (every
  // absolute physical path is inside); otherwise `<root>/` (segment boundary, never a
  // string-prefix false match such as `/repo-other` for `/repo`).
  const rootPrefix = realCwd.endsWith('/') ? realCwd : `${realCwd}/`;
  const insideWorkspace =
    canonical.realPath === realCwd || canonical.realPath.startsWith(rootPrefix);

  if (!insideWorkspace) {
    return {
      insideWorkspace: false,
      relativePath: null,
      resolvedPath: canonical.realPath,
      isGitMetadata: rawTargetsGit,
      reason: `Target path "${trimmed}" resolves outside workspace "${realCwd}".`,
    };
  }

  const relPosix = canonical.realPath === realCwd
    ? ''
    : canonical.realPath.slice(rootPrefix.length);
  const targetsGit = rawTargetsGit || isGitMetadataPath(relPosix);

  return {
    insideWorkspace: true,
    relativePath: relPosix,
    resolvedPath: canonical.realPath,
    isGitMetadata: targetsGit,
  };
}

export interface DangerousCommandAssessment {
  readonly isHighRisk: boolean;
  readonly isCatastrophicOrSecretAccess: boolean;
  readonly reasons: readonly string[];
}

const MAX_SHELL_RECURSION_DEPTH = 8;
const MAX_ANALYZED_SUBCOMMANDS = 128;

interface ShellWordToken {
  readonly kind: 'word';
  readonly raw: string;
  readonly value: string;
  readonly hasUnquotedBrace: boolean;
  readonly start: number;
  readonly end: number;
}

interface ShellRedirectToken {
  readonly kind: 'redirect';
  readonly fd: string;
  readonly op: string;
  readonly raw: string;
  heredocBody?: string;
  readonly start: number;
  readonly end: number;
}

interface ShellOperatorToken {
  readonly kind: 'operator';
  readonly op: '&&' | '||' | '|&' | '|' | ';' | ';;' | '&' | '\n' | '(' | ')';
  readonly start: number;
  readonly end: number;
}

type ShellToken = ShellWordToken | ShellRedirectToken | ShellOperatorToken;

interface LexResult {
  readonly tokens: readonly ShellToken[];
  readonly embeddedCommands: readonly string[];
  readonly hasCommandSubstitution: boolean;
  readonly hasProcessSubstitution: boolean;
}

interface ParsedAssignment {
  readonly name: string;
  readonly value: string;
  readonly raw: string;
}

interface ParsedRedirect {
  readonly fd: string;
  readonly op: string;
  readonly target: string | null;
  readonly rawTarget: string | null;
  readonly targetHasUnquotedBrace: boolean;
  readonly heredocBody: string | null;
}

interface ParsedSimpleCommand {
  readonly envAssignments: readonly ParsedAssignment[];
  readonly words: readonly ShellWordToken[];
  readonly redirects: readonly ParsedRedirect[];
  readonly pipedFromPrevious: boolean;
  readonly rawText: string;
}

const SECRET_AND_CATASTROPHIC_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  {
    pattern: /\b(?:daemon_token|AGENT_DELEGATE_DAEMON_TOKEN|AGENT_DELEGATE_STATE_DIR|AGENT_DELEGATE_MASTER_TOKEN)\b/,
    label: 'Accesses daemon_token or state root secret',
  },
  {
    pattern: /(?:~|\/home\/[^/\s]+|\/root|\$HOME|\$\{HOME\})\/\.(?:ssh|aws|gnupg|kube|codex\/auth\.json|pi\/agent\/auth\.json)/i,
    label: 'Accesses user credentials directory',
  },
  {
    pattern: /(?:^|[\s"'/=<>;&|(])\.git(?:\/|\\|$|[\s"'`;&|)])/i,
    label: 'Protected .git metadata command reference',
  },
  {
    pattern: /\b(?:mkfs\b|dd\s+if=|shutdown\b|reboot\b|halt\b|poweroff\b|chmod\s+-R\s+777\s+\/(?:\s|$))/i,
    label: 'Catastrophic system command',
  },
];

const HIGH_RISK_COMMAND_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  {
    pattern: /\b(?:npm\s+(?:i|install|add)\s+(?:-[A-Za-z]*g|--global)|pnpm\s+(?:add|i|install)\s+(?:-[A-Za-z]*g|--global)|yarn\s+global\b|apt(?:-get)?\s+install|brew\s+install|pip3?\s+install\s+--user)\b/i,
    label: 'global package installation',
  },
  { pattern: /\b(?:npm|pnpm|yarn)\s+publish\b/i, label: 'package publish' },
  { pattern: /\bgh\s+pr\s+merge\b/i, label: 'gh pr merge' },
  {
    pattern: /\b(?:curl|wget)\b[^\n;|&]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request(?:=|\s+)(?:POST|PUT|PATCH|DELETE)|(?:^|\s)(?:-d|--data(?:-[a-z]+)?|-F|--form|-T|--upload-file)\b)/i,
    label: 'network write request',
  },
  { pattern: /\b(?:ssh|scp|sftp|rsync\s+.*:|nc|ncat|netcat|telnet)\b/i, label: 'remote shell/network transfer' },
  {
    pattern: /(?:^|[\s"'=<>])(?:\/etc\/(?:passwd|shadow|sudoers|ssh)|\/proc\/|\/sys\/|\/root(?:\/|$|\s)|~\/|\$HOME\/|\$\{HOME\}\/|\.\.\/)/i,
    label: 'external or sensitive path access',
  },
];

const SHELL_PREFIX_KEYWORDS = new Set<string>([
  '{',
  '}',
  '!',
  'then',
  'do',
  'else',
  'elif',
  'if',
  'while',
  'until',
  'coproc',
  'time',
]);

const COPROC_COMPOUND_OPENERS = new Set<string>([
  '{',
  'if',
  'while',
  'until',
  'for',
  'select',
  'case',
  '[[',
]);

const SHELL_EXECUTABLES = new Set<string>([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'fish',
  'csh',
  'tcsh',
  'mksh',
  'pdksh',
]);

const SHELL_AND_INTERPRETER_EXECUTABLES = new Set<string>([
  ...SHELL_EXECUTABLES,
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
  'php',
  'lua',
  'pwsh',
]);

const CRITICAL_RM_ROOTS = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/var',
  '/home',
  '/root',
  '/boot',
  '/sys',
  '/proc',
  '/dev',
] as const;

const DANGEROUS_GIT_ENV_NAMES = new Set<string>([
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_ALLOW_PROTOCOL',
]);

const DANGEROUS_GIT_CONFIG_KEY_REGEX =
  /^(?:core\.(?:hooksPath|fsmonitor|fsmonitorHookVersion|sshCommand|editor|pager|askPass|gitProxy|attributesFile|excludesFile|worktree|alternateRefsCommand)|fsmonitor\.|init\.templateDir|credential\.|alias\.|filter\.|diff\.|difftool\.|merge\.|mergetool\.|http\.|url\.|protocol\.|uploadpack\.|receivepack\.|include\.|includeIf\.|gpg\.|ssh\.|sequence\.editor|pager\.|submodule\.|imap\.tunnel|sendemail\.|interactive\.diffFilter|tar\..+\.command|trailer\..+\.(?:cmd|command)|instaweb\.(?:httpd|browser)|help\.browser|gui\.(?:editor|diffTool)|remote\..+\.(?:uploadpack|receivepack|proxy|vcs)|browser\.|man\.|web\.browser)/i;

const WRITE_REDIRECT_OPS = new Set<string>(['>', '>>', '>|', '&>', '&>>', '<>']);

const ENV_ASSIGNMENT_VALUE_REGEX = /^[A-Za-z_][A-Za-z0-9_]*=/;

const SAFE_GIT_PAGER_REGEX = /^(?:cat|less|more)(?:\s+-[A-Za-z0-9]+)*$/;

function isSafeGitPagerValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return SAFE_GIT_PAGER_REGEX.test(trimmed);
}

function isDangerousGitEnvVar(name: string): boolean {
  const upper = name.toUpperCase();
  return DANGEROUS_GIT_ENV_NAMES.has(upper) || /^GIT_CONFIG_KEY_\d+$/.test(upper);
}

const FIND_WRITE_FILE_ONE_ARG = new Set<string>(['-fprint', '-fprint0', '-fls']);

const FIND_ONE_ARG_PREDICATES = new Set<string>([
  '-D',
  '-files0-from',
  '-maxdepth',
  '-mindepth',
  '-regextype',
  '-amin',
  '-anewer',
  '-atime',
  '-cmin',
  '-cnewer',
  '-context',
  '-ctime',
  '-fstype',
  '-gid',
  '-group',
  '-ilname',
  '-iname',
  '-inum',
  '-ipath',
  '-iregex',
  '-iwholename',
  '-links',
  '-lname',
  '-mmin',
  '-mtime',
  '-name',
  '-newer',
  '-path',
  '-perm',
  '-regex',
  '-samefile',
  '-size',
  '-type',
  '-uid',
  '-used',
  '-user',
  '-wholename',
  '-xtype',
  '-printf',
  '-fprint',
  '-fprint0',
  '-fls',
]);

const NOHUP_LONG_BOOL_FLAGS = new Set<string>(['--help', '--version']);
const TIME_LONG_BOOL_FLAGS = new Set<string>([
  '--append',
  '--portability',
  '--verbose',
  '--quiet',
  '--version',
  '--help',
]);
const TIME_LONG_VALUE_FLAGS = new Set<string>(['--format', '--output']);
const NICE_LONG_BOOL_FLAGS = new Set<string>(['--help', '--version']);
const NICE_LONG_VALUE_FLAGS = new Set<string>(['--adjustment']);
const TIMEOUT_LONG_BOOL_FLAGS = new Set<string>([
  '--foreground',
  '--preserve-status',
  '--verbose',
  '--help',
  '--version',
]);
const TIMEOUT_LONG_VALUE_FLAGS = new Set<string>(['--kill-after', '--signal']);
const STDBUF_LONG_BOOL_FLAGS = new Set<string>(['--help', '--version']);
const STDBUF_LONG_VALUE_FLAGS = new Set<string>(['--input', '--output', '--error']);
const ENV_LONG_BOOL_FLAGS = new Set<string>([
  '--ignore-environment',
  '--null',
  '--debug',
  '--list-signal-handling',
  '--help',
  '--version',
]);
const ENV_LONG_VALUE_FLAGS = new Set<string>(['--unset', '--argv0', '--chdir', '--split-string']);
const ENV_LONG_OPT_VALUE_FLAGS = new Set<string>([
  '--block-signal',
  '--default-signal',
  '--ignore-signal',
]);
const SUDO_LONG_BOOL_FLAGS = new Set<string>([
  '--askpass',
  '--background',
  '--bell',
  '--edit',
  '--set-home',
  '--help',
  '--login',
  '--remove-timestamp',
  '--reset-timestamp',
  '--list',
  '--non-interactive',
  '--preserve-groups',
  '--stdin',
  '--shell',
  '--version',
  '--validate',
]);
const SUDO_LONG_VALUE_FLAGS = new Set<string>([
  '--close-from',
  '--chdir',
  '--group',
  '--host',
  '--prompt',
  '--chroot',
  '--role',
  '--command-timeout',
  '--type',
  '--other-user',
  '--user',
]);
const SUDO_LONG_OPT_VALUE_FLAGS = new Set<string>(['--preserve-env']);
const PKEXEC_LONG_BOOL_FLAGS = new Set<string>([
  '--version',
  '--disable-internal-agent',
  '--help',
  '--keep-cwd',
]);
const PKEXEC_LONG_VALUE_FLAGS = new Set<string>(['--user']);
const SETSID_LONG_BOOL_FLAGS = new Set<string>(['--ctty', '--fork', '--wait', '--help', '--version']);
const IONICE_LONG_BOOL_FLAGS = new Set<string>(['--ignore', '--help', '--version']);
const IONICE_LONG_VALUE_FLAGS = new Set<string>(['--class', '--classdata', '--pid', '--pgid', '--uid']);
const CHRT_LONG_BOOL_FLAGS = new Set<string>([
  '--batch',
  '--deadline',
  '--fifo',
  '--idle',
  '--other',
  '--rr',
  '--reset-on-fork',
  '--all-tasks',
  '--max',
  '--pid',
  '--verbose',
  '--help',
  '--version',
]);
const CHRT_LONG_VALUE_FLAGS = new Set<string>([
  '--sched-runtime',
  '--sched-period',
  '--sched-deadline',
]);
const TASKSET_LONG_BOOL_FLAGS = new Set<string>([
  '--all-tasks',
  '--pid',
  '--cpu-list',
  '--help',
  '--version',
]);
const FLOCK_LONG_BOOL_FLAGS = new Set<string>([
  '--shared',
  '--exclusive',
  '--unlock',
  '--nonblock',
  '--close',
  '--no-fork',
  '--verbose',
  '--help',
  '--version',
]);
const FLOCK_LONG_VALUE_FLAGS = new Set<string>(['--timeout', '--conflict-exit-code', '--command']);
const PRLIMIT_LONG_BOOL_FLAGS = new Set<string>([
  '--noheadings',
  '--raw',
  '--verbose',
  '--help',
  '--version',
]);
const PRLIMIT_LONG_VALUE_FLAGS = new Set<string>(['--pid', '--output']);
const PRLIMIT_LONG_OPT_VALUE_FLAGS = new Set<string>([
  '--core',
  '--data',
  '--nice',
  '--fsize',
  '--sigpending',
  '--memlock',
  '--rss',
  '--nofile',
  '--msgqueue',
  '--rtprio',
  '--stack',
  '--cpu',
  '--nproc',
  '--as',
  '--locks',
  '--rttime',
]);
const SETARCH_ALIAS_BINARIES = new Set<string>([
  'linux32',
  'linux64',
  'uname26',
  'i386',
  'i486',
  'i586',
  'i686',
  'athlon',
  'x86_64',
]);
const SETARCH_KNOWN_ARCHES = new Set<string>([
  ...SETARCH_ALIAS_BINARIES,
  'amd64',
  'arm',
  'arm32',
  'arm64',
  'aarch64',
  'armv7l',
  'armv8l',
  'ppc',
  'ppc32',
  'ppc64',
  'ppc64le',
  's390',
  's390x',
  'sparc',
  'sparc32',
  'sparc64',
  'mips',
  'mips32',
  'mips64',
  'riscv32',
  'riscv64',
  'loongarch64',
  'alpha',
  'ia64',
  'parisc',
  'parisc32',
  'parisc64',
]);
const SETARCH_LONG_BOOL_FLAGS = new Set<string>([
  '--32bit',
  '--fdpic-funcptrs',
  '--short-inode',
  '--addr-compat-layout',
  '--addr-no-randomize',
  '--whole-seconds',
  '--sticky-timeouts',
  '--read-implies-exec',
  '--mmap-page-zero',
  '--3gb',
  '--4gb',
  '--uname-2.6',
  '--verbose',
  '--list',
  '--help',
  '--version',
]);
const SETARCH_LONG_OPT_VALUE_FLAGS = new Set<string>(['--show']);
const UNSHARE_LONG_BOOL_FLAGS = new Set<string>([
  '--fork',
  '--map-root-user',
  '--map-current-user',
  '--map-auto',
  '--keep-caps',
  '--help',
  '--version',
]);
const UNSHARE_LONG_VALUE_FLAGS = new Set<string>([
  '--map-user',
  '--map-group',
  '--map-users',
  '--map-groups',
  '--propagation',
  '--setgroups',
  '--root',
  '--wd',
  '--setuid',
  '--setgid',
  '--monotonic',
  '--boottime',
]);
const UNSHARE_LONG_OPT_VALUE_FLAGS = new Set<string>([
  '--mount',
  '--uts',
  '--ipc',
  '--net',
  '--pid',
  '--user',
  '--cgroup',
  '--time',
  '--kill-child',
  '--mount-proc',
]);
const NSENTER_LONG_BOOL_FLAGS = new Set<string>([
  '--all',
  '--preserve-credentials',
  '--env',
  '--no-fork',
  '--follow-context',
  '--help',
  '--version',
]);
const NSENTER_LONG_VALUE_FLAGS = new Set<string>(['--target', '--wdns']);
const NSENTER_LONG_OPT_VALUE_FLAGS = new Set<string>([
  '--mount',
  '--uts',
  '--ipc',
  '--net',
  '--pid',
  '--cgroup',
  '--user',
  '--time',
  '--setuid',
  '--setgid',
  '--root',
  '--wd',
]);
const CHROOT_LONG_BOOL_FLAGS = new Set<string>(['--skip-chdir', '--help', '--version']);
const CHROOT_LONG_VALUE_FLAGS = new Set<string>(['--groups', '--userspec']);
const SCRIPT_LONG_BOOL_FLAGS = new Set<string>([
  '--append',
  '--return',
  '--flush',
  '--force',
  '--quiet',
  '--help',
  '--version',
]);
const SCRIPT_LONG_VALUE_FLAGS = new Set<string>([
  '--log-in',
  '--log-out',
  '--log-io',
  '--log-timing',
  '--logging-format',
  '--command',
  '--echo',
  '--output-limit',
]);
const SCRIPT_LONG_OPT_VALUE_FLAGS = new Set<string>(['--timing']);
const WATCH_LONG_BOOL_FLAGS = new Set<string>([
  '--beep',
  '--color',
  '--no-color',
  '--errexit',
  '--chgexit',
  '--precise',
  '--no-rerun',
  '--no-title',
  '--no-wrap',
  '--exec',
  '--help',
  '--version',
]);
const WATCH_LONG_VALUE_FLAGS = new Set<string>(['--equexit', '--interval']);
const WATCH_LONG_OPT_VALUE_FLAGS = new Set<string>(['--differences']);
const SU_LONG_BOOL_FLAGS = new Set<string>([
  '--fast',
  '--login',
  '--preserve-environment',
  '--pty',
  '--help',
  '--version',
]);
const SU_LONG_VALUE_FLAGS = new Set<string>([
  '--command',
  '--session-command',
  '--group',
  '--supp-group',
  '--shell',
  '--whitelist-environment',
]);
const RUNUSER_LONG_VALUE_FLAGS = new Set<string>([...SU_LONG_VALUE_FLAGS, '--user']);
const SHELL_LONG_BOOL_FLAGS = new Set<string>([
  '--debug',
  '--debugger',
  '--dump-po-strings',
  '--dump-strings',
  '--help',
  '--login',
  '--noediting',
  '--noprofile',
  '--norc',
  '--posix',
  '--pretty-print',
  '--restricted',
  '--verbose',
  '--version',
  '--interactive',
  '--no-config',
  '--private',
]);
const SHELL_LONG_VALUE_FLAGS = new Set<string>(['--rcfile', '--init-file', '--command']);
const XARGS_LONG_BOOL_FLAGS = new Set<string>([
  '--null',
  '--open-tty',
  '--interactive',
  '--no-run-if-empty',
  '--show-limits',
  '--verbose',
  '--exit',
  '--help',
  '--version',
]);
const XARGS_LONG_VALUE_FLAGS = new Set<string>([
  '--arg-file',
  '--delimiter',
  '--max-args',
  '--max-procs',
  '--max-chars',
  '--process-slot-var',
]);
const XARGS_LONG_OPT_VALUE_FLAGS = new Set<string>(['--eof', '--replace', '--max-lines']);
const RM_LONG_BOOL_FLAGS = new Set<string>([
  '--force',
  '--recursive',
  '--dir',
  '--verbose',
  '--one-file-system',
  '--no-preserve-root',
  '--help',
  '--version',
]);
const RM_LONG_OPT_VALUE_FLAGS = new Set<string>(['--interactive', '--preserve-root']);
const TEE_LONG_BOOL_FLAGS = new Set<string>([
  '--append',
  '--ignore-interrupts',
  '--help',
  '--version',
]);
const TEE_LONG_OPT_VALUE_FLAGS = new Set<string>(['--output-error']);
const GIT_GLOBAL_LONG_BOOL_FLAGS = new Set<string>([
  '--version',
  '--help',
  '--html-path',
  '--man-path',
  '--info-path',
  '--paginate',
  '--no-pager',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--no-optional-locks',
  '--no-advice',
  '--bare',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
]);
const GIT_GLOBAL_LONG_VALUE_FLAGS = new Set<string>([
  '--config-env',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--attr-source',
  '--list-cmds',
]);
const GIT_GLOBAL_LONG_OPT_VALUE_FLAGS = new Set<string>(['--exec-path']);
const GIT_CONFIG_LONG_BOOL_FLAGS = new Set<string>([
  '--list',
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
  '--add',
  '--replace-all',
  '--unset',
  '--unset-all',
  '--remove-section',
  '--rename-section',
  '--edit',
  '--append',
  '--global',
  '--system',
  '--local',
  '--worktree',
  '--null',
  '--name-only',
  '--show-origin',
  '--show-scope',
  '--fixed-value',
  '--includes',
  '--no-includes',
  '--bool',
  '--int',
  '--bool-or-int',
  '--bool-or-str',
  '--path',
  '--expiry-date',
  '--no-type',
  '--all',
  '--show-names',
  '--regexp',
]);
const GIT_CONFIG_LONG_VALUE_FLAGS = new Set<string>([
  '--file',
  '--blob',
  '--type',
  '--default',
  '--comment',
  '--value',
  '--url',
]);
const GIT_INIT_LONG_BOOL_FLAGS = new Set<string>(['--bare', '--quiet']);
const GIT_INIT_LONG_VALUE_FLAGS = new Set<string>([
  '--template',
  '--separate-git-dir',
  '--initial-branch',
  '--object-format',
  '--ref-format',
]);
const GIT_INIT_LONG_OPT_VALUE_FLAGS = new Set<string>(['--shared']);
const GIT_CLONE_LONG_BOOL_FLAGS = new Set<string>([
  '--verbose',
  '--quiet',
  '--progress',
  '--reject-shallow',
  '--no-checkout',
  '--checkout',
  '--bare',
  '--mirror',
  '--local',
  '--no-hardlinks',
  '--hardlinks',
  '--shared',
  '--dissociate',
  '--single-branch',
  '--tags',
  '--shallow-submodules',
  '--ipv4',
  '--ipv6',
  '--also-filter-submodules',
  '--remote-submodules',
  '--sparse',
]);
const GIT_CLONE_LONG_VALUE_FLAGS = new Set<string>([
  '--jobs',
  '--template',
  '--reference',
  '--reference-if-able',
  '--origin',
  '--branch',
  '--revision',
  '--upload-pack',
  '--depth',
  '--shallow-since',
  '--shallow-exclude',
  '--separate-git-dir',
  '--ref-format',
  '--config',
  '--server-option',
  '--filter',
  '--bundle-uri',
]);
const GIT_CLONE_LONG_OPT_VALUE_FLAGS = new Set<string>(['--recurse-submodules', '--recursive']);
const GIT_DIFFTOOL_LONG_BOOL_FLAGS = new Set<string>([
  '--gui',
  '--dir-diff',
  '--no-prompt',
  '--prompt',
  '--symlinks',
  '--tool-help',
  '--trust-exit-code',
  '--no-index',
  '--index',
]);
const GIT_DIFFTOOL_LONG_VALUE_FLAGS = new Set<string>(['--tool', '--extcmd']);
const GIT_FETCH_PULL_LONG_BOOL_FLAGS = new Set<string>([
  '--all',
  '--append',
  '--atomic',
  '--auto-gc',
  '--auto-maintenance',
  '--commit',
  '--compact-summary',
  '--dry-run',
  '--edit',
  '--ff',
  '--ff-only',
  '--force',
  '--ipv4',
  '--ipv6',
  '--keep',
  '--multiple',
  '--negotiate-only',
  '--porcelain',
  '--prefetch',
  '--progress',
  '--prune',
  '--prune-tags',
  '--quiet',
  '--refetch',
  '--set-upstream',
  '--show-forced-updates',
  '--squash',
  '--stat',
  '--stdin',
  '--tags',
  '--unshallow',
  '--update-head-ok',
  '--update-shallow',
  '--verbose',
  '--verify',
  '--verify-signatures',
  '--write-commit-graph',
  '--write-fetch-head',
  '--allow-unrelated-histories',
  '--autostash',
]);
const GIT_FETCH_PULL_LONG_VALUE_FLAGS = new Set<string>([
  '--upload-pack',
  '--depth',
  '--shallow-since',
  '--shallow-exclude',
  '--deepen',
  '--refmap',
  '--server-option',
  '--negotiation-restrict',
  '--negotiation-tip',
  '--negotiation-include',
  '--filter',
  '--cleanup',
  '--strategy',
  '--strategy-option',
]);
const GIT_FETCH_PULL_LONG_OPT_VALUE_FLAGS = new Set<string>([
  '--jobs',
  '--recurse-submodules',
  '--rebase',
  '--log',
  '--signoff',
  '--gpg-sign',
]);
const GIT_LS_REMOTE_LONG_BOOL_FLAGS = new Set<string>([
  '--quiet',
  '--tags',
  '--branches',
  '--refs',
  '--get-url',
  '--exit-code',
  '--symref',
  '--heads',
]);
const GIT_LS_REMOTE_LONG_VALUE_FLAGS = new Set<string>([
  '--upload-pack',
  '--sort',
  '--server-option',
]);
const GIT_ARCHIVE_LONG_BOOL_FLAGS = new Set<string>([
  '--worktree-attributes',
  '--verbose',
  '--list',
]);
const GIT_ARCHIVE_LONG_VALUE_FLAGS = new Set<string>([
  '--format',
  '--prefix',
  '--add-file',
  '--add-virtual-file',
  '--output',
  '--mtime',
  '--remote',
  '--exec',
]);
const GIT_PUSH_LONG_BOOL_FLAGS = new Set<string>([
  '--verbose',
  '--quiet',
  '--all',
  '--branches',
  '--mirror',
  '--delete',
  '--tags',
  '--dry-run',
  '--porcelain',
  '--force',
  '--force-if-includes',
  '--thin',
  '--set-upstream',
  '--progress',
  '--prune',
  '--no-verify',
  '--verify',
  '--follow-tags',
  '--atomic',
  '--ipv4',
  '--ipv6',
]);
const GIT_PUSH_LONG_VALUE_FLAGS = new Set<string>([
  '--repo',
  '--receive-pack',
  '--exec',
  '--push-option',
  '--recurse-submodules',
]);
const GIT_PUSH_LONG_OPT_VALUE_FLAGS = new Set<string>(['--force-with-lease', '--signed']);
const GIT_SEND_PACK_LONG_BOOL_FLAGS = new Set<string>([
  '--verbose',
  '--quiet',
  '--all',
  '--dry-run',
  '--mirror',
  '--force',
  '--progress',
  '--thin',
  '--atomic',
  '--stateless-rpc',
  '--stdin',
  '--helper-status',
  '--force-if-includes',
]);
const GIT_SEND_PACK_LONG_VALUE_FLAGS = new Set<string>([
  '--receive-pack',
  '--exec',
  '--remote',
  '--push-option',
]);
const GIT_SEND_PACK_LONG_OPT_VALUE_FLAGS = new Set<string>(['--force-with-lease', '--signed']);
const GIT_GREP_LONG_BOOL_FLAGS = new Set<string>([
  '--cached',
  '--no-index',
  '--index',
  '--untracked',
  '--exclude-standard',
  '--recurse-submodules',
  '--invert-match',
  '--ignore-case',
  '--word-regexp',
  '--text',
  '--textconv',
  '--recursive',
  '--extended-regexp',
  '--basic-regexp',
  '--fixed-strings',
  '--perl-regexp',
  '--line-number',
  '--column',
  '--full-name',
  '--files-with-matches',
  '--name-only',
  '--files-without-match',
  '--null',
  '--only-matching',
  '--count',
  '--break',
  '--heading',
  '--show-function',
  '--function-context',
  '--and',
  '--or',
  '--not',
  '--quiet',
  '--all-match',
  '--ext-grep',
]);
const GIT_GREP_LONG_VALUE_FLAGS = new Set<string>([
  '--max-depth',
  '--context',
  '--before-context',
  '--after-context',
  '--threads',
  '--max-count',
]);
const GIT_GREP_LONG_OPT_VALUE_FLAGS = new Set<string>(['--color', '--open-files-in-pager']);
const GIT_FETCH_PACK_LONG_VALUE_FLAGS = new Set<string>([
  '--upload-pack',
  '--exec',
  '--depth',
  '--shallow-since',
  '--shallow-exclude',
  '--filter',
  '--server-option',
]);
const GIT_REBASE_LONG_BOOL_FLAGS = new Set<string>([
  '--keep-base',
  '--no-verify',
  '--verify',
  '--quiet',
  '--verbose',
  '--no-stat',
  '--stat',
  '--signoff',
  '--committer-date-is-author-date',
  '--reset-author-date',
  '--ignore-whitespace',
  '--force-rebase',
  '--no-ff',
  '--ff',
  '--continue',
  '--skip',
  '--abort',
  '--quit',
  '--edit-todo',
  '--show-current-patch',
  '--apply',
  '--merge',
  '--interactive',
  '--rerere-autoupdate',
  '--autosquash',
  '--update-refs',
  '--autostash',
  '--fork-point',
  '--root',
  '--reschedule-failed-exec',
  '--reapply-cherry-picks',
]);
const GIT_REBASE_LONG_VALUE_FLAGS = new Set<string>([
  '--onto',
  '--trailer',
  '--whitespace',
  '--empty',
  '--exec',
  '--strategy',
  '--strategy-option',
]);
const GIT_REBASE_LONG_OPT_VALUE_FLAGS = new Set<string>(['--gpg-sign', '--rebase-merges']);
const GIT_RESET_LONG_BOOL_FLAGS = new Set<string>([
  '--quiet',
  '--no-refresh',
  '--refresh',
  '--mixed',
  '--soft',
  '--hard',
  '--merge',
  '--keep',
  '--patch',
  '--auto-advance',
  '--intent-to-add',
  '--pathspec-file-nul',
]);
const GIT_RESET_LONG_VALUE_FLAGS = new Set<string>([
  '--unified',
  '--inter-hunk-context',
  '--pathspec-from-file',
]);
const GIT_RESET_LONG_OPT_VALUE_FLAGS = new Set<string>(['--recurse-submodules']);
const GIT_FILTER_BRANCH_LONG_BOOL_FLAGS = new Set<string>([
  '--force',
  '--remap-to-ancestor',
  '--prune-empty',
]);
const GIT_FILTER_BRANCH_LONG_VALUE_FLAGS = new Set<string>([
  '--setup',
  '--subdirectory-filter',
  '--env-filter',
  '--tree-filter',
  '--index-filter',
  '--parent-filter',
  '--msg-filter',
  '--commit-filter',
  '--tag-name-filter',
  '--original',
  '--state-branch',
]);
const GIT_FILTER_BRANCH_SCRIPT_FLAGS = new Set<string>([
  '--setup',
  '--env-filter',
  '--tree-filter',
  '--index-filter',
  '--parent-filter',
  '--msg-filter',
  '--commit-filter',
  '--tag-name-filter',
]);
const GIT_SUBMODULE_PRE_LONG_BOOL_FLAGS = new Set<string>(['--quiet', '--cached']);
const GIT_SUBMODULE_FOREACH_LONG_BOOL_FLAGS = new Set<string>(['--quiet', '--recursive']);
const GIT_SEND_EMAIL_LONG_VALUE_FLAGS = new Set<string>(['--sendmail-cmd', '--smtp-server']);
const GIT_CLEAN_LONG_BOOL_FLAGS = new Set<string>([
  '--force',
  '--quiet',
  '--dry-run',
  '--interactive',
]);
const GIT_CLEAN_LONG_VALUE_FLAGS = new Set<string>(['--exclude']);

function isOutsideWorkspaceShellPath(target: string): boolean {
  const t = target.trim();
  if (t.length === 0 || t === '/dev/null' || t === '-') {
    return false;
  }
  if (
    t.startsWith('/') ||
    /^~[^/\\]*(?:[\\/]|$)/.test(t) ||
    t.startsWith('$HOME') ||
    t.startsWith('${HOME}') ||
    t === '..' ||
    t.startsWith('../') ||
    t.startsWith('..\\')
  ) {
    return true;
  }
  const normRel = path.posix.normalize(t.replace(/\\/g, '/'));
  return normRel === '..' || normRel.startsWith('../');
}

function safeFromCodePoint(codePoint: number): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return '\uFFFD';
  }
  return String.fromCodePoint(codePoint);
}

function scanAnsiCString(
  src: string,
  startIdx: number,
): { readonly value: string; readonly raw: string; readonly nextIndex: number } {
  // startIdx points at '$' of "$'...'".
  let j = startIdx + 2;
  let value = '';
  while (j < src.length) {
    const ch = src[j]!;
    if (ch === "'") {
      return { value, raw: src.slice(startIdx, j + 1), nextIndex: j + 1 };
    }
    if (ch === '\\' && j + 1 < src.length) {
      const esc = src[j + 1]!;
      switch (esc) {
        case "'":
        case '"':
        case '\\':
        case '?':
          value += esc;
          j += 2;
          continue;
        case 'a':
          value += '\x07';
          j += 2;
          continue;
        case 'b':
          value += '\b';
          j += 2;
          continue;
        case 'e':
        case 'E':
          value += '\x1b';
          j += 2;
          continue;
        case 'f':
          value += '\f';
          j += 2;
          continue;
        case 'n':
          value += '\n';
          j += 2;
          continue;
        case 'r':
          value += '\r';
          j += 2;
          continue;
        case 't':
          value += '\t';
          j += 2;
          continue;
        case 'v':
          value += '\v';
          j += 2;
          continue;
        case 'x': {
          const hex = /^[0-9a-fA-F]{1,2}/.exec(src.slice(j + 2))?.[0];
          if (hex !== undefined) {
            value += String.fromCharCode(parseInt(hex, 16));
            j += 2 + hex.length;
            continue;
          }
          value += '\\x';
          j += 2;
          continue;
        }
        case 'u': {
          const hex = /^[0-9a-fA-F]{1,4}/.exec(src.slice(j + 2))?.[0];
          if (hex !== undefined) {
            value += safeFromCodePoint(parseInt(hex, 16));
            j += 2 + hex.length;
            continue;
          }
          value += '\\u';
          j += 2;
          continue;
        }
        case 'U': {
          const hex = /^[0-9a-fA-F]{1,8}/.exec(src.slice(j + 2))?.[0];
          if (hex !== undefined) {
            value += safeFromCodePoint(parseInt(hex, 16));
            j += 2 + hex.length;
            continue;
          }
          value += '\\U';
          j += 2;
          continue;
        }
        default: {
          const oct = /^[0-7]{1,3}/.exec(src.slice(j + 1))?.[0];
          if (oct !== undefined) {
            value += String.fromCharCode(parseInt(oct, 8) & 0xff);
            j += 1 + oct.length;
            continue;
          }
          value += `\\${esc}`;
          j += 2;
          continue;
        }
      }
    }
    value += ch;
    j += 1;
  }
  return { value, raw: src.slice(startIdx), nextIndex: src.length };
}

function scanBacktickSub(
  src: string,
  startIdx: number,
  inDoubleQuotes: boolean,
): { readonly inner: string; readonly raw: string; readonly nextIndex: number } {
  let j = startIdx + 1;
  let inner = '';
  while (j < src.length) {
    const ch = src[j]!;
    if (ch === '\\' && j + 1 < src.length) {
      const next = src[j + 1]!;
      if (next === '\\' || next === '`' || next === '$' || (inDoubleQuotes && next === '"')) {
        inner += next;
      } else {
        inner += `\\${next}`;
      }
      j += 2;
      continue;
    }
    if (ch === '`') {
      return { inner, raw: src.slice(startIdx, j + 1), nextIndex: j + 1 };
    }
    inner += ch;
    j += 1;
  }
  return { inner, raw: src.slice(startIdx), nextIndex: src.length };
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quotedDelimiter: boolean;
  readonly redirectToken?: ShellRedirectToken;
}

interface ParsedHeredocDelimiter {
  readonly delimiter: string;
  readonly raw: string;
  readonly quotedDelimiter: boolean;
  readonly start: number;
  readonly end: number;
  readonly nextIndex: number;
}

function scanHeredocDelimiterWord(src: string, startIdx: number): ParsedHeredocDelimiter | null {
  let i = startIdx;
  const len = src.length;
  // Skip horizontal blanks and unquoted line continuations between `<<`/`<<-` and delimiter word.
  while (i < len) {
    const ch = src[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '\r' && src[i + 2] === '\n') {
      i += 3;
      continue;
    }
    break;
  }

  if (i >= len || isWordBoundaryChar(src[i]!) || src[i] === '#') {
    return null;
  }

  const start = i;
  let delimiter = '';
  let quotedDelimiter = false;

  while (i < len) {
    const wc = src[i]!;
    if (isWordBoundaryChar(wc)) {
      break;
    }
    if (wc === '\\') {
      if (src[i + 1] === '\n') {
        i += 2;
        continue;
      }
      if (src[i + 1] === '\r' && src[i + 2] === '\n') {
        i += 3;
        continue;
      }
      quotedDelimiter = true;
      if (i + 1 < len) {
        delimiter += src[i + 1]!;
        i += 2;
        continue;
      }
      delimiter += '\\';
      i += 1;
      continue;
    }
    if (wc === "'") {
      quotedDelimiter = true;
      i += 1;
      while (i < len && src[i] !== "'") {
        delimiter += src[i]!;
        i += 1;
      }
      if (i < len && src[i] === "'") {
        i += 1;
      }
      continue;
    }
    if (wc === '$' && src[i + 1] === "'") {
      quotedDelimiter = true;
      const ansi = scanAnsiCString(src, i);
      delimiter += ansi.value;
      i = ansi.nextIndex;
      continue;
    }
    if (wc === '"' || (wc === '$' && src[i + 1] === '"')) {
      quotedDelimiter = true;
      i += wc === '$' ? 2 : 1;
      while (i < len) {
        const dc = src[i]!;
        if (dc === '"') {
          i += 1;
          break;
        }
        if (dc === '\\') {
          if (src[i + 1] === '\n') {
            i += 2;
            continue;
          }
          if (src[i + 1] === '\r' && src[i + 2] === '\n') {
            i += 3;
            continue;
          }
          const next = src[i + 1];
          if (next === '"' || next === '\\') {
            delimiter += next;
            i += 2;
            continue;
          }
          if (next !== undefined) {
            delimiter += `\\${next}`;
            i += 2;
            continue;
          }
          delimiter += '\\';
          i += 1;
          continue;
        }
        delimiter += dc;
        i += 1;
      }
      continue;
    }
    delimiter += wc;
    i += 1;
  }

  return {
    delimiter,
    raw: src.slice(start, i),
    quotedDelimiter,
    start,
    end: i,
    nextIndex: i,
  };
}

/**
 * Extracts command substitutions (`$(...)`, `$((...))`, backticks) from an UNQUOTED POSIX
 * heredoc body. Inside an unquoted heredoc, `'` and `"` are ordinary literal characters and
 * do NOT suppress command substitution; ONLY `\$`, `` \` ``, `\\`, and `\\\n` are backslash-escaped.
 */
function extractHeredocCommandSubs(body: string, nestingGuard: number): string[] {
  const subs: string[] = [];
  let k = 0;
  const len = body.length;
  while (k < len) {
    const ch = body[k]!;
    if (ch === '\\' && k + 1 < len) {
      const next = body[k + 1]!;
      if (next === '$' || next === '`' || next === '\\' || next === '\n') {
        k += 2;
        continue;
      }
      if (next === '\r' && body[k + 2] === '\n') {
        k += 3;
        continue;
      }
      k += 1;
      continue;
    }
    if (ch === '$' && body[k + 1] === '(') {
      if (body[k + 2] === '(') {
        const arith = scanBalancedArithmetic(body, k);
        if (arith.isArithmetic) {
          for (const ns of arith.nestedSubs) {
            if (ns.trim().length > 0) {
              subs.push(ns);
            }
          }
          k = arith.nextIndex;
          continue;
        }
      }
      const sub = scanBalancedCommandSub(body, k + 1, nestingGuard + 1);
      if (sub.inner.trim().length > 0) {
        subs.push(sub.inner);
      }
      k = sub.nextIndex;
      continue;
    }
    if (ch === '`') {
      const bt = scanBacktickSub(body, k, false);
      if (bt.inner.trim().length > 0) {
        subs.push(bt.inner);
      }
      k = bt.nextIndex;
      continue;
    }
    k += 1;
  }
  return subs;
}

/**
 * Drains the FIFO queue of pending POSIX heredocs immediately after an unquoted `\n`.
 * - Handles `<<` and `<<-` (leading `\t` stripping), `\r\n`, EOF termination, and multiple
 *   heredocs queued on the same command line.
 * - Inside `scanBalancedCommandSub` (`inCommandSub === true`), honors Bash `parse_comsub`'s
 *   exact rule where `<delimiter>[ \t]*)` terminates the heredoc right before `)` so `)` still
 *   closes `$(...)` (verified against host Bash: `echo "$(cat <<EOF\n)\nEOF)" && rm -rf /`).
 */
function consumePendingHeredocs(
  src: string,
  startIdx: number,
  pendingHeredocs: PendingHeredoc[],
  inCommandSub: boolean,
  nestingGuard: number,
  onEmbeddedSubs?: (subs: readonly string[]) => void,
): number {
  let cursor = startIdx;
  const len = src.length;

  while (pendingHeredocs.length > 0 && cursor < len) {
    const hd = pendingHeredocs.shift()!;
    const bodyStart = cursor;
    let bodyEnd = cursor;

    while (cursor < len) {
      const nlIdx = src.indexOf('\n', cursor);
      const hasNl = nlIdx !== -1;
      const rawLineEnd = hasNl ? nlIdx : len;
      const cmpLineEnd =
        rawLineEnd > cursor && src[rawLineEnd - 1] === '\r' ? rawLineEnd - 1 : rawLineEnd;

      let contentStart = cursor;
      if (hd.stripTabs) {
        while (contentStart < cmpLineEnd && src[contentStart] === '\t') {
          contentStart += 1;
        }
      }
      const strippedLine = src.slice(contentStart, cmpLineEnd);

      // 1. Standard POSIX full-line delimiter match.
      if (strippedLine === hd.delimiter) {
        bodyEnd = cursor;
        cursor = hasNl ? nlIdx + 1 : len;
        break;
      }

      // 2. Bash `$(...)` rule: `<delimiter>[ \t]*)` ends heredoc immediately before `)`.
      if (inCommandSub && hd.delimiter.length > 0 && strippedLine.startsWith(hd.delimiter)) {
        let afterDelim = contentStart + hd.delimiter.length;
        while (afterDelim < cmpLineEnd && (src[afterDelim] === ' ' || src[afterDelim] === '\t')) {
          afterDelim += 1;
        }
        if (afterDelim < cmpLineEnd && src[afterDelim] === ')') {
          bodyEnd = cursor;
          cursor = afterDelim; // Leave cursor AT `)` for `scanBalancedCommandSub`!
          break;
        }
      }

      cursor = hasNl ? nlIdx + 1 : len;
      bodyEnd = cursor;
    }

    const rawBody = src.slice(bodyStart, bodyEnd);
    const body = hd.stripTabs ? rawBody.replace(/^\t+/gm, '') : rawBody;
    if (hd.redirectToken !== undefined) {
      hd.redirectToken.heredocBody = body;
    }
    if (!hd.quotedDelimiter && onEmbeddedSubs !== undefined) {
      const subs = extractHeredocCommandSubs(rawBody, nestingGuard);
      if (subs.length > 0) {
        onEmbeddedSubs(subs);
      }
    }
  }

  return cursor;
}

function scanBalancedCommandSub(
  src: string,
  openParenIdx: number,
  nestingGuard = 0,
): { readonly inner: string; readonly nextIndex: number } {
  if (nestingGuard > 32) {
    return { inner: src.slice(openParenIdx + 1), nextIndex: src.length };
  }
  let j = openParenIdx + 1;
  let depth = 1;
  let quote: 'none' | 'single' | 'double' | 'ansiC' = 'none';
  let atWordStart = true;
  let atCmdStart = true;
  let afterTime = false;
  let awaitingFuncName = false;
  let expectFuncParens = false;
  let inFuncEmptyParens = false;
  let funcParenBaseDepth = 0;
  let afterCoproc = false;
  let afterCoprocName = false;
  let inWord = false;
  let curWord = '';
  let curWordQuoted = false;
  const caseStack: Array<{
    baseDepth: number;
    awaitingSubject: boolean;
    awaitingIn: boolean;
    inPattern: boolean;
    optionalPatternParen: boolean;
    sawPatternWord: boolean;
  }> = [];
  const pendingHeredocs: PendingHeredoc[] = [];

  const resetCompoundHeaderState = (): void => {
    afterTime = false;
    awaitingFuncName = false;
    expectFuncParens = false;
    afterCoproc = false;
    afterCoprocName = false;
  };

  const pushCaseFrame = (): void => {
    caseStack.push({
      baseDepth: depth,
      awaitingSubject: true,
      awaitingIn: false,
      inPattern: false,
      optionalPatternParen: false,
      sawPatternWord: false,
    });
    atCmdStart = false;
    resetCompoundHeaderState();
  };

  const finishWord = (): void => {
    if (!inWord) {
      return;
    }
    const w = curWord;
    const quoted = curWordQuoted;
    curWord = '';
    curWordQuoted = false;
    inWord = false;

    const top = caseStack.length > 0 ? caseStack[caseStack.length - 1] : undefined;
    if (top !== undefined) {
      if (top.awaitingSubject && depth === top.baseDepth) {
        top.awaitingSubject = false;
        top.awaitingIn = true;
        atCmdStart = false;
        resetCompoundHeaderState();
        return;
      }
      if (top.awaitingIn && depth === top.baseDepth) {
        if (!quoted && w === 'in') {
          top.awaitingIn = false;
          top.inPattern = true;
          top.sawPatternWord = false;
          atCmdStart = false;
          resetCompoundHeaderState();
        }
        return;
      }
      if (top.inPattern) {
        // Inside a `case` pattern list, `esac` only terminates the `case` when it is the
        // first unquoted pattern token without an opening `(`. Every other pattern word
        // (including `(a|case)`, `a|esac)`, `(esac)`) stays strictly in pattern mode.
        if (
          !top.optionalPatternParen &&
          !top.sawPatternWord &&
          depth === top.baseDepth &&
          !quoted &&
          w === 'esac'
        ) {
          caseStack.pop();
          atCmdStart = false;
          resetCompoundHeaderState();
          return;
        }
        top.sawPatternWord = true;
        return;
      }
      if (depth === top.baseDepth && !quoted && w === 'esac' && atCmdStart) {
        caseStack.pop();
        atCmdStart = false;
        resetCompoundHeaderState();
        return;
      }
    }

    if (awaitingFuncName) {
      awaitingFuncName = false;
      expectFuncParens = true;
      atCmdStart = true;
      return;
    }

    if (afterCoprocName) {
      afterCoprocName = false;
      if (!quoted && w === 'case') {
        pushCaseFrame();
        return;
      }
      if (!quoted && COPROC_COMPOUND_OPENERS.has(w)) {
        atCmdStart = true;
        return;
      }
      atCmdStart = false;
      return;
    }

    if (atCmdStart) {
      expectFuncParens = false;
      if (afterTime) {
        if (!quoted && w === '-p') {
          return;
        }
        if (!quoted && w === '--') {
          afterTime = false;
          return;
        }
        afterTime = false;
      }
      if (afterCoproc) {
        afterCoproc = false;
        if (!quoted && w === 'case') {
          pushCaseFrame();
          return;
        }
        if (!quoted && SHELL_PREFIX_KEYWORDS.has(w)) {
          return;
        }
        if (!quoted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) {
          afterCoprocName = true;
          atCmdStart = false;
          return;
        }
        atCmdStart = false;
        return;
      }
      if (!quoted && w === 'case') {
        pushCaseFrame();
        return;
      }
      if (!quoted && w === 'function') {
        awaitingFuncName = true;
        atCmdStart = false;
        return;
      }
      if (!quoted && w === 'time') {
        afterTime = true;
        return;
      }
      if (!quoted && w === 'coproc') {
        afterCoproc = true;
        return;
      }
      if (!quoted && SHELL_PREFIX_KEYWORDS.has(w)) {
        return;
      }
      atCmdStart = false;
      expectFuncParens = !quoted;
    } else {
      expectFuncParens = false;
    }
  };

  while (j < src.length && depth > 0) {
    const ch = src[j]!;
    if (quote === 'single') {
      if (ch === "'") quote = 'none';
      j += 1;
      continue;
    }
    if (quote === 'ansiC') {
      if (ch === '\\' && j + 1 < src.length) {
        j += 2;
        continue;
      }
      if (ch === "'") quote = 'none';
      j += 1;
      continue;
    }
    if (quote === 'double') {
      if (ch === '\\' && j + 1 < src.length) {
        j += 2;
        continue;
      }
      if (ch === '$' && src[j + 1] === '(') {
        const nested = scanBalancedCommandSub(src, j + 1, nestingGuard + 1);
        j = nested.nextIndex;
        continue;
      }
      if (ch === '`') {
        const bt = scanBacktickSub(src, j, true);
        j = bt.nextIndex;
        continue;
      }
      if (ch === '"') quote = 'none';
      j += 1;
      continue;
    }

    // quote === 'none'
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== ')') {
      inFuncEmptyParens = false;
    }
    if (ch === '\\' && j + 1 < src.length) {
      inWord = true;
      curWordQuoted = true;
      j += 2;
      atWordStart = false;
      continue;
    }
    if (ch === '#' && atWordStart) {
      while (j < src.length && src[j] !== '\n') j += 1;
      continue;
    }
    if (ch === '$' && src[j + 1] === "'") {
      quote = 'ansiC';
      inWord = true;
      curWordQuoted = true;
      j += 2;
      atWordStart = false;
      continue;
    }
    if (ch === "'") {
      quote = 'single';
      inWord = true;
      curWordQuoted = true;
      j += 1;
      atWordStart = false;
      continue;
    }
    if (ch === '"') {
      quote = 'double';
      inWord = true;
      curWordQuoted = true;
      j += 1;
      atWordStart = false;
      continue;
    }
    if (ch === '`') {
      const bt = scanBacktickSub(src, j, false);
      inWord = true;
      curWordQuoted = true;
      j = bt.nextIndex;
      atWordStart = false;
      continue;
    }
    if (ch === '$' && src[j + 1] === '(' && src[j + 2] !== '(') {
      const nested = scanBalancedCommandSub(src, j + 1, nestingGuard + 1);
      inWord = true;
      curWordQuoted = true;
      j = nested.nextIndex;
      atWordStart = false;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      finishWord();
      atWordStart = true;
      j += 1;
      continue;
    }
    if (ch === '\n') {
      finishWord();
      atWordStart = true;
      const top = caseStack.length > 0 ? caseStack[caseStack.length - 1] : undefined;
      if (!(top !== undefined && top.inPattern)) {
        atCmdStart = true;
        resetCompoundHeaderState();
      }
      j += 1;
      if (pendingHeredocs.length > 0) {
        j = consumePendingHeredocs(src, j, pendingHeredocs, true, nestingGuard);
      }
      continue;
    }
    if (ch === ';') {
      finishWord();
      const three = src.slice(j, j + 3);
      const two = src.slice(j, j + 2);
      if (three === ';;&' || two === ';;' || two === ';&') {
        const top = caseStack.length > 0 ? caseStack[caseStack.length - 1] : undefined;
        if (top !== undefined && !top.awaitingSubject && !top.awaitingIn && depth === top.baseDepth) {
          top.inPattern = true;
          top.optionalPatternParen = false;
          top.sawPatternWord = false;
        }
        j += three === ';;&' ? 3 : 2;
      } else {
        j += 1;
      }
      atWordStart = true;
      atCmdStart = true;
      resetCompoundHeaderState();
      continue;
    }
    if (ch === '&' || ch === '|') {
      finishWord();
      const two = src.slice(j, j + 2);
      const top = caseStack.length > 0 ? caseStack[caseStack.length - 1] : undefined;
      if (ch === '|' && two !== '||' && two !== '|&' && top !== undefined && top.inPattern) {
        top.sawPatternWord = true;
        j += 1;
        atWordStart = true;
        continue;
      }
      j += two === '&&' || two === '||' || two === '|&' ? 2 : 1;
      atWordStart = true;
      atCmdStart = true;
      resetCompoundHeaderState();
      continue;
    }
    if (ch === '<') {
      finishWord();
      const three = src.slice(j, j + 3);
      const two = src.slice(j, j + 2);
      if (three === '<<<') {
        // Here-string (NOT a heredoc!)
        j += 3;
        atWordStart = true;
        continue;
      }
      if (three === '<<-' || two === '<<') {
        const stripTabs = three === '<<-';
        j += stripTabs ? 3 : 2;
        const parsedDelim = scanHeredocDelimiterWord(src, j);
        if (parsedDelim !== null) {
          pendingHeredocs.push({
            delimiter: parsedDelim.delimiter,
            stripTabs,
            quotedDelimiter: parsedDelim.quotedDelimiter,
          });
          j = parsedDelim.nextIndex;
        }
        atWordStart = true;
        continue;
      }
      atWordStart = true;
      j += 1;
      continue;
    }
    if (ch === '>') {
      finishWord();
      atWordStart = true;
      j += 1;
      continue;
    }
    if (ch === '(') {
      const hadWord = inWord;
      finishWord();
      const top = caseStack.length > 0 ? caseStack[caseStack.length - 1] : undefined;
      if (top !== undefined && top.inPattern) {
        if (
          depth === top.baseDepth &&
          !top.optionalPatternParen &&
          !top.sawPatternWord &&
          !hadWord
        ) {
          top.optionalPatternParen = true;
        }
        depth += 1;
        j += 1;
        atWordStart = true;
        atCmdStart = false;
        continue;
      }
      if (expectFuncParens) {
        expectFuncParens = false;
        inFuncEmptyParens = true;
        funcParenBaseDepth = depth;
        depth += 1;
        j += 1;
        atWordStart = true;
        atCmdStart = false;
        continue;
      }
      resetCompoundHeaderState();
      depth += 1;
      j += 1;
      atWordStart = true;
      atCmdStart = true;
      continue;
    }
    if (ch === ')') {
      finishWord();
      const top = caseStack.length > 0 ? caseStack[caseStack.length - 1] : undefined;
      if (top !== undefined && top.inPattern) {
        if (top.optionalPatternParen && depth === top.baseDepth + 1) {
          depth -= 1;
          top.optionalPatternParen = false;
          top.inPattern = false;
          top.sawPatternWord = false;
          j += 1;
          atWordStart = true;
          atCmdStart = true;
          resetCompoundHeaderState();
          continue;
        }
        if (!top.optionalPatternParen && depth === top.baseDepth) {
          top.inPattern = false;
          top.sawPatternWord = false;
          j += 1;
          atWordStart = true;
          atCmdStart = true;
          resetCompoundHeaderState();
          continue;
        }
        // Nested paren inside pattern (e.g. extglob)
        depth -= 1;
        j += 1;
        atWordStart = false;
        atCmdStart = false;
        continue;
      }
      if (inFuncEmptyParens && depth === funcParenBaseDepth + 1) {
        inFuncEmptyParens = false;
        depth -= 1;
        j += 1;
        atWordStart = true;
        atCmdStart = true;
        resetCompoundHeaderState();
        continue;
      }
      inFuncEmptyParens = false;
      depth -= 1;
      j += 1;
      atWordStart = false;
      atCmdStart = false;
      resetCompoundHeaderState();
      continue;
    }

    inWord = true;
    curWord += ch;
    atWordStart = false;
    j += 1;
  }

  if (depth === 0) {
    return { inner: src.slice(openParenIdx + 1, j - 1), nextIndex: j };
  }
  return { inner: src.slice(openParenIdx + 1), nextIndex: src.length };
}

function scanBalancedArithmetic(
  src: string,
  dollarIdx: number,
):
  | { readonly isArithmetic: true; readonly nextIndex: number; readonly nestedSubs: readonly string[] }
  | { readonly isArithmetic: false } {
  // dollarIdx points at '$' of "$((...))".
  let j = dollarIdx + 3;
  let parenDepth = 0;
  let quote: 'none' | 'single' | 'double' | 'ansiC' = 'none';
  const nestedSubs: string[] = [];

  while (j < src.length) {
    const ch = src[j]!;
    if (quote === 'single') {
      if (ch === "'") quote = 'none';
      j += 1;
      continue;
    }
    if (quote === 'ansiC') {
      if (ch === '\\' && j + 1 < src.length) {
        j += 2;
        continue;
      }
      if (ch === "'") quote = 'none';
      j += 1;
      continue;
    }
    if (quote === 'double') {
      if (ch === '\\' && j + 1 < src.length) {
        j += 2;
        continue;
      }
      if (ch === '$' && src[j + 1] === '(') {
        const sub = scanBalancedCommandSub(src, j + 1);
        if (sub.inner.trim().length > 0) {
          nestedSubs.push(sub.inner);
        }
        j = sub.nextIndex;
        continue;
      }
      if (ch === '`') {
        const bt = scanBacktickSub(src, j, true);
        if (bt.inner.trim().length > 0) {
          nestedSubs.push(bt.inner);
        }
        j = bt.nextIndex;
        continue;
      }
      if (ch === '"') quote = 'none';
      j += 1;
      continue;
    }

    if (ch === '\\' && j + 1 < src.length) {
      j += 2;
      continue;
    }
    if (ch === '$' && src[j + 1] === "'") {
      quote = 'ansiC';
      j += 2;
      continue;
    }
    if (ch === "'") {
      quote = 'single';
      j += 1;
      continue;
    }
    if (ch === '"') {
      quote = 'double';
      j += 1;
      continue;
    }
    if (ch === '$' && src[j + 1] === '(') {
      const sub = scanBalancedCommandSub(src, j + 1);
      if (sub.inner.trim().length > 0) {
        nestedSubs.push(sub.inner);
      }
      j = sub.nextIndex;
      continue;
    }
    if (ch === '`') {
      const bt = scanBacktickSub(src, j, false);
      if (bt.inner.trim().length > 0) {
        nestedSubs.push(bt.inner);
      }
      j = bt.nextIndex;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      j += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) {
        if (src[j + 1] === ')') {
          return { isArithmetic: true, nextIndex: j + 2, nestedSubs };
        }
        // Single ')' followed by something else -> actually command sub `$( (subshell) ; ... )`.
        return { isArithmetic: false };
      }
      parenDepth -= 1;
      j += 1;
      continue;
    }
    j += 1;
  }

  return { isArithmetic: false };
}

function isWordBoundaryChar(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\r' ||
    ch === '\n' ||
    ch === ';' ||
    ch === '|' ||
    ch === '&' ||
    ch === '<' ||
    ch === '>' ||
    ch === '(' ||
    ch === ')'
  );
}

function lexPosixShell(src: string): LexResult {
  const tokens: ShellToken[] = [];
  const embeddedCommands: string[] = [];
  let hasCommandSubstitution = false;
  let hasProcessSubstitution = false;
  const pendingHeredocs: PendingHeredoc[] = [];

  let i = 0;
  const len = src.length;

  const queueHeredocDelimiterIfPresent = (redirTok: ShellRedirectToken): void => {
    const parsedDelim = scanHeredocDelimiterWord(src, i);
    if (parsedDelim === null) {
      return;
    }
    tokens.push({
      kind: 'word',
      raw: parsedDelim.raw,
      value: parsedDelim.delimiter,
      hasUnquotedBrace: false,
      start: parsedDelim.start,
      end: parsedDelim.end,
    });
    pendingHeredocs.push({
      delimiter: parsedDelim.delimiter,
      stripTabs: redirTok.op === '<<-',
      quotedDelimiter: parsedDelim.quotedDelimiter,
      redirectToken: redirTok,
    });
    i = parsedDelim.nextIndex;
  };

  while (i < len) {
    const ch = src[i]!;

    // 1. Horizontal whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }

    // 2. Unquoted line continuation
    if (ch === '\\' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      i += src[i + 1] === '\r' ? 3 : 2;
      continue;
    }

    // 3. Unquoted comment at token start
    if (ch === '#') {
      while (i < len && src[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // 4. Operators & redirections (longest-first so `>|` never splits on `|`, `&>` never splits on `&`)
    const two = src.slice(i, i + 2);
    const three = src.slice(i, i + 3);

    if (two === '&&' || two === '||' || two === '|&' || two === ';;') {
      tokens.push({ kind: 'operator', op: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (three === '&>>') {
      tokens.push({ kind: 'redirect', fd: '&', op: '&>>', raw: '&>>', start: i, end: i + 3 });
      i += 3;
      continue;
    }
    if (two === '&>') {
      tokens.push({ kind: 'redirect', fd: '&', op: '&>', raw: '&>', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&' || ch === '\n' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'operator', op: ch, start: i, end: i + 1 });
      i += 1;
      if (ch === '\n' && pendingHeredocs.length > 0) {
        i = consumePendingHeredocs(src, i, pendingHeredocs, false, 0, (subs) => {
          hasCommandSubstitution = true;
          for (const s of subs) {
            embeddedCommands.push(s);
          }
        });
      }
      continue;
    }

    // Process substitution `<(...)` / `>(...)` at word start
    if ((ch === '<' || ch === '>') && src[i + 1] === '(') {
      const start = i;
      const scanned = scanBalancedCommandSub(src, i + 1);
      hasProcessSubstitution = true;
      if (scanned.inner.trim().length > 0) {
        embeddedCommands.push(scanned.inner);
      }
      const raw = src.slice(start, scanned.nextIndex);
      tokens.push({
        kind: 'word',
        raw,
        value: raw,
        hasUnquotedBrace: false,
        start,
        end: scanned.nextIndex,
      });
      i = scanned.nextIndex;
      continue;
    }

    // Non-FD redirections
    if (three === '<<<' || three === '<<-') {
      const redirTok: ShellRedirectToken = {
        kind: 'redirect',
        fd: '',
        op: three,
        raw: three,
        start: i,
        end: i + 3,
      };
      tokens.push(redirTok);
      i += 3;
      if (three === '<<-') {
        queueHeredocDelimiterIfPresent(redirTok);
      }
      continue;
    }
    if (two === '>|' || two === '>>' || two === '>&' || two === '<<' || two === '<>' || two === '<&') {
      const redirTok: ShellRedirectToken = {
        kind: 'redirect',
        fd: '',
        op: two,
        raw: two,
        start: i,
        end: i + 2,
      };
      tokens.push(redirTok);
      i += 2;
      if (two === '<<') {
        queueHeredocDelimiterIfPresent(redirTok);
      }
      continue;
    }
    if (ch === '>' || ch === '<') {
      tokens.push({ kind: 'redirect', fd: '', op: ch, raw: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }

    // 5. FD-prefixed redirections at word start (`1>`, `2>`, `1>|`, `2>>`, `2>&1`, `0<`, etc.)
    if (ch >= '0' && ch <= '9') {
      const fdMatch = /^(\d+)(>\||>>|>&|>|<<<|<<-|<<|<>|<&|<)/.exec(src.slice(i));
      if (fdMatch !== null) {
        const fd = fdMatch[1]!;
        const op = fdMatch[2]!;
        const afterOp = src[i + fdMatch[0].length];
        if (!((op === '>' || op === '<') && afterOp === '(')) {
          const end = i + fdMatch[0].length;
          const redirTok: ShellRedirectToken = {
            kind: 'redirect',
            fd,
            op,
            raw: fdMatch[0],
            start: i,
            end,
          };
          tokens.push(redirTok);
          i = end;
          if (op === '<<' || op === '<<-') {
            queueHeredocDelimiterIfPresent(redirTok);
          }
          continue;
        }
      }
    }

    // 6. Word scanning with POSIX quotes, ANSI-C quotes, escapes, command subs & process subs
    const start = i;
    let value = '';
    let hasUnquotedBrace = false;
    while (i < len) {
      const wc = src[i]!;
      if ((wc === '<' || wc === '>') && src[i + 1] === '(') {
        const psStart = i;
        const scanned = scanBalancedCommandSub(src, i + 1);
        hasProcessSubstitution = true;
        if (scanned.inner.trim().length > 0) {
          embeddedCommands.push(scanned.inner);
        }
        value += src.slice(psStart, scanned.nextIndex);
        i = scanned.nextIndex;
        continue;
      }
      if (isWordBoundaryChar(wc)) {
        break;
      }
      if (wc === '\\') {
        if (src[i + 1] === '\n') {
          i += 2;
          continue;
        }
        if (src[i + 1] === '\r' && src[i + 2] === '\n') {
          i += 3;
          continue;
        }
        if (i + 1 < len) {
          value += src[i + 1]!;
          i += 2;
          continue;
        }
        value += '\\';
        i += 1;
        continue;
      }
      if (wc === "'") {
        i += 1;
        while (i < len && src[i] !== "'") {
          value += src[i]!;
          i += 1;
        }
        if (i < len && src[i] === "'") {
          i += 1;
        }
        continue;
      }
      if (wc === '$' && src[i + 1] === "'") {
        const ansi = scanAnsiCString(src, i);
        value += ansi.value;
        i = ansi.nextIndex;
        continue;
      }
      if (wc === '"' || (wc === '$' && src[i + 1] === '"')) {
        i += wc === '$' ? 2 : 1;
        while (i < len) {
          const dc = src[i]!;
          if (dc === '"') {
            i += 1;
            break;
          }
          if (dc === '\\') {
            if (src[i + 1] === '\n') {
              i += 2;
              continue;
            }
            if (src[i + 1] === '\r' && src[i + 2] === '\n') {
              i += 3;
              continue;
            }
            const next = src[i + 1];
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              value += next;
              i += 2;
              continue;
            }
            if (next !== undefined) {
              value += `\\${next}`;
              i += 2;
              continue;
            }
            value += '\\';
            i += 1;
            continue;
          }
          if (dc === '$' && src[i + 1] === '(') {
            if (src[i + 2] === '(') {
              const arith = scanBalancedArithmetic(src, i);
              if (arith.isArithmetic) {
                if (arith.nestedSubs.length > 0) {
                  hasCommandSubstitution = true;
                  for (const ns of arith.nestedSubs) {
                    embeddedCommands.push(ns);
                  }
                }
                value += src.slice(i, arith.nextIndex);
                i = arith.nextIndex;
                continue;
              }
            }
            const sub = scanBalancedCommandSub(src, i + 1);
            hasCommandSubstitution = true;
            if (sub.inner.trim().length > 0) {
              embeddedCommands.push(sub.inner);
            }
            value += src.slice(i, sub.nextIndex);
            i = sub.nextIndex;
            continue;
          }
          if (dc === '`') {
            const bt = scanBacktickSub(src, i, true);
            hasCommandSubstitution = true;
            if (bt.inner.trim().length > 0) {
              embeddedCommands.push(bt.inner);
            }
            value += bt.raw;
            i = bt.nextIndex;
            continue;
          }
          value += dc;
          i += 1;
        }
        continue;
      }
      if (wc === '$' && src[i + 1] === '(') {
        if (src[i + 2] === '(') {
          const arith = scanBalancedArithmetic(src, i);
          if (arith.isArithmetic) {
            if (arith.nestedSubs.length > 0) {
              hasCommandSubstitution = true;
              for (const ns of arith.nestedSubs) {
                embeddedCommands.push(ns);
              }
            }
            value += src.slice(i, arith.nextIndex);
            i = arith.nextIndex;
            continue;
          }
        }
        const sub = scanBalancedCommandSub(src, i + 1);
        hasCommandSubstitution = true;
        if (sub.inner.trim().length > 0) {
          embeddedCommands.push(sub.inner);
        }
        value += src.slice(i, sub.nextIndex);
        i = sub.nextIndex;
        continue;
      }
      if (wc === '`') {
        const bt = scanBacktickSub(src, i, false);
        hasCommandSubstitution = true;
        if (bt.inner.trim().length > 0) {
          embeddedCommands.push(bt.inner);
        }
        value += bt.raw;
        i = bt.nextIndex;
        continue;
      }
      if (wc === '{') {
        hasUnquotedBrace = true;
      }
      value += wc;
      i += 1;
    }

    if (i > start) {
      tokens.push({
        kind: 'word',
        raw: src.slice(start, i),
        value,
        hasUnquotedBrace,
        start,
        end: i,
      });
    } else {
      i += 1;
    }
  }

  return {
    tokens,
    embeddedCommands,
    hasCommandSubstitution,
    hasProcessSubstitution,
  };
}

function parseSimpleCommands(
  tokens: readonly ShellToken[],
  src: string,
  initialPiped = false,
): ParsedSimpleCommand[] {
  const commands: ParsedSimpleCommand[] = [];
  let sliceTokens: ShellToken[] = [];
  let pipedFromPrevious = initialPiped;

  const flushSlice = (nextPiped: boolean): void => {
    if (sliceTokens.length === 0) {
      pipedFromPrevious = nextPiped;
      return;
    }
    const envAssignments: ParsedAssignment[] = [];
    const words: ShellWordToken[] = [];
    const redirects: ParsedRedirect[] = [];
    let skipTimeOpts = false;

    for (let idx = 0; idx < sliceTokens.length; idx += 1) {
      const tok = sliceTokens[idx]!;
      if (tok.kind === 'redirect') {
        const nextTok = sliceTokens[idx + 1];
        if (nextTok !== undefined && nextTok.kind === 'word') {
          redirects.push({
            fd: tok.fd,
            op: tok.op,
            target: nextTok.value,
            rawTarget: nextTok.raw,
            targetHasUnquotedBrace: nextTok.hasUnquotedBrace,
            heredocBody: tok.heredocBody ?? null,
          });
          idx += 1;
        } else {
          redirects.push({
            fd: tok.fd,
            op: tok.op,
            target: null,
            rawTarget: null,
            targetHasUnquotedBrace: false,
            heredocBody: tok.heredocBody ?? null,
          });
        }
        continue;
      }
      if (tok.kind !== 'word') {
        continue;
      }

      if (words.length === 0 && envAssignments.length === 0) {
        if (skipTimeOpts) {
          if (tok.value === '-p') {
            continue;
          }
          if (tok.value === '--') {
            skipTimeOpts = false;
            continue;
          }
          skipTimeOpts = false;
        }
        const isUnquotedKeyword = tok.raw === tok.value;
        if (isUnquotedKeyword && tok.value === 'function') {
          const nextTok = sliceTokens[idx + 1];
          if (nextTok !== undefined && nextTok.kind === 'word') {
            idx += 1;
          }
          continue;
        }
        if (isUnquotedKeyword && tok.value === 'coproc') {
          const next1 = sliceTokens[idx + 1];
          const next2 = sliceTokens[idx + 2];
          if (
            next1 !== undefined &&
            next1.kind === 'word' &&
            /^[A-Za-z_][A-Za-z0-9_]*$/.test(next1.value) &&
            next2 !== undefined &&
            next2.kind === 'word' &&
            next2.raw === next2.value &&
            COPROC_COMPOUND_OPENERS.has(next2.value)
          ) {
            idx += 1;
          }
          continue;
        }
        if (isUnquotedKeyword && SHELL_PREFIX_KEYWORDS.has(tok.value)) {
          if (tok.value === 'time') {
            skipTimeOpts = true;
          }
          continue;
        }
      }

      if (
        words.length === 0 &&
        !/^['"\\]/.test(tok.raw) &&
        ENV_ASSIGNMENT_VALUE_REGEX.test(tok.raw)
      ) {
        const eqIdx = tok.value.indexOf('=');
        if (eqIdx > 0) {
          envAssignments.push({
            name: tok.value.slice(0, eqIdx),
            value: tok.value.slice(eqIdx + 1),
            raw: tok.raw,
          });
          continue;
        }
      }

      words.push(tok);
    }

    if (words.length > 0 || redirects.length > 0 || envAssignments.length > 0) {
      const rawStart = sliceTokens[0]!.start;
      const rawEnd = sliceTokens[sliceTokens.length - 1]!.end;
      commands.push({
        envAssignments,
        words,
        redirects,
        pipedFromPrevious,
        rawText: src.slice(rawStart, rawEnd),
      });
    }

    sliceTokens = [];
    pipedFromPrevious = nextPiped;
  };

  for (const tok of tokens) {
    if (tok.kind === 'operator') {
      if (tok.op === '|' || tok.op === '|&') {
        flushSlice(true);
      } else if (tok.op === '(' && sliceTokens.length === 0) {
        // Preserve pipedFromPrevious into a piped subshell (`cat <<'EOF' | ( sh )`).
        continue;
      } else {
        flushSlice(false);
      }
      continue;
    }
    sliceTokens.push(tok);
  }
  flushSlice(false);

  return commands;
}

interface PosixOptionEvent {
  /** Normalized option token prefix + name (e.g. `'-u'`, `'+O'`, `'--chdir'`, `'-'`). */
  readonly flag: string;
  /** Option identifier (`'u'`, `'O'`, `'--chdir'`, `'-'`). */
  readonly name: string;
  readonly prefix: '-' | '+' | '--';
  readonly value: string | undefined;
  readonly wordIndex: number;
  /** Index immediately following this option token and any consumed operand word(s). */
  readonly nextIndex: number;
}

interface PosixOptionSpec {
  /** Short boolean flags (single ASCII chars, e.g. `'0oprtvx'`). */
  readonly shortBoolChars?: string;
  /**
   * Mandatory-value short flags:
   * - In `'gnu'` mode (default): rest-of-cluster if non-empty, else next word (stops cluster).
   * - In `'shell_operands'` mode (POSIX/bash/sh/zsh): ALWAYS consumes next word in left-to-right
   *   order while continuing to scan remaining chars in the cluster (e.g. `bash -cOo extglob errexit 'cmd'`).
   */
  readonly shortValueChars?: string;
  /**
   * GNU `::` optional-value short flags (e.g. `xargs -i[R]`, `-e[END]`, `-l[N]`):
   * consumes rest-of-cluster if non-empty, NEVER consumes next word.
   */
  readonly shortOptionalValueChars?: string;
  readonly longBool?: ReadonlySet<string>;
  readonly longValue?: ReadonlySet<string>;
  readonly longOptionalValue?: ReadonlySet<string>;
  readonly shortClusterMode?: 'gnu' | 'shell_operands';
  readonly allowPlusPrefix?: boolean;
  /**
   * Bare `'-'` handling:
   * - `'positional'` (default): stops option parsing (or pushed to positionals if interleaved)
   * - `'end_of_options'`: consumes `'-'` and ends options (e.g. `env -`, `bash -c - 'cmd'`)
   * - `'flag'`: treated as a boolean flag without ending options (e.g. `su - root -c ...`)
   */
  readonly singleDashMode?: 'positional' | 'end_of_options' | 'flag';
  /** GNU `getopt` option/positional permutation (true for `rm`, `tee`, `su`, `git config/clone/init/clean/difftool/rebase`). */
  readonly allowInterleavedOptions?: boolean;
  /**
   * Unrecognized option token handling:
   * - `'stop'` (default for strict wrappers `command`/`builtin`/`exec`/`nohup`/`nice`/`stdbuf`): stop parsing
   * - `'skip_flag'` (for GNU utilities): skip unknown flag cleanly (1 word); in `'gnu'` cluster mode,
   *   unknown short chars are skipped and remaining chars in the cluster continue to be inspected
   *   against the complete `shortValueChars` / `shortOptionalValueChars` tables.
   */
  readonly unknownOptionBehavior?: 'stop' | 'skip_flag';
  /** Enable GNU `getopt_long` / Git `parse-options` unambiguous long-option prefix matching. */
  readonly allowAbbreviatedLong?: boolean;
  /** Enable Git `parse-options` `--no-<flag>` boolean negation (exact and unambiguous prefix). */
  readonly allowGitNoPrefix?: boolean;
  readonly customMatcher?: (
    words: readonly ShellWordToken[],
    idx: number,
  ) => { readonly consumed: number; readonly stop?: boolean } | null;
  readonly onOption?: (event: PosixOptionEvent) => void | 'stop';
}

interface PosixOptionWalkResult {
  readonly nextIndex: number;
  readonly positionals: readonly ShellWordToken[];
  readonly stoppedByCallback: boolean;
  readonly sawEndOfOptions: boolean;
}

type LongOptionKind = 'bool' | 'value' | 'optValue';

interface ResolvedLongOption {
  readonly canonicalName: string;
  readonly kind: LongOptionKind;
}

function resolveLongOption(
  optName: string,
  longBool: ReadonlySet<string> | undefined,
  longVal: ReadonlySet<string> | undefined,
  longOptVal: ReadonlySet<string> | undefined,
  allowAbbreviatedLong: boolean,
  allowGitNoPrefix: boolean,
): ResolvedLongOption | null {
  // 1. Exact match always wins over prefix matches (e.g. `--get` vs `--get-all`, `--unset` vs `--unset-all`).
  if (longVal?.has(optName)) {
    return { canonicalName: optName, kind: 'value' };
  }
  if (longOptVal?.has(optName)) {
    return { canonicalName: optName, kind: 'optValue' };
  }
  if (longBool?.has(optName)) {
    return { canonicalName: optName, kind: 'bool' };
  }

  // 2. Git exact `--no-<flag>` boolean negation (never consumes a following operand).
  if (allowGitNoPrefix && optName.startsWith('--no-') && optName.length > 5) {
    const positive = `--${optName.slice(5)}`;
    if (longBool?.has(positive) || longVal?.has(positive) || longOptVal?.has(positive)) {
      return { canonicalName: optName, kind: 'bool' };
    }
  }

  if (!allowAbbreviatedLong || optName.length < 3) {
    return null;
  }

  // 3. Unambiguous prefix matching across all known long options.
  const matches: ResolvedLongOption[] = [];
  const seen = new Set<string>();
  const addPrefixMatches = (set: ReadonlySet<string> | undefined, kind: LongOptionKind): void => {
    if (set === undefined) return;
    for (const candidate of set) {
      if (candidate.startsWith(optName) && !seen.has(candidate)) {
        seen.add(candidate);
        matches.push({ canonicalName: candidate, kind });
      }
    }
  };
  addPrefixMatches(longVal, 'value');
  addPrefixMatches(longOptVal, 'optValue');
  addPrefixMatches(longBool, 'bool');

  if (allowGitNoPrefix && ('--no-'.startsWith(optName) || optName.startsWith('--no-'))) {
    const addNegatedMatches = (set: ReadonlySet<string> | undefined): void => {
      if (set === undefined) return;
      for (const candidate of set) {
        if (candidate.startsWith('--no-')) continue;
        const negated = `--no-${candidate.slice(2)}`;
        if (negated.startsWith(optName) && !seen.has(negated)) {
          seen.add(negated);
          matches.push({ canonicalName: negated, kind: 'bool' });
        }
      }
    };
    addNegatedMatches(longBool);
    addNegatedMatches(longVal);
    addNegatedMatches(longOptVal);
  }

  return matches.length === 1 ? matches[0]! : null;
}

function consumePosixOptions(
  words: readonly ShellWordToken[],
  startIdx: number,
  spec: PosixOptionSpec,
): PosixOptionWalkResult {
  const shortBool = spec.shortBoolChars ?? '';
  const shortVal = spec.shortValueChars ?? '';
  const shortOptVal = spec.shortOptionalValueChars ?? '';
  const longBool = spec.longBool;
  const longVal = spec.longValue;
  const longOptVal = spec.longOptionalValue;
  const clusterMode = spec.shortClusterMode ?? 'gnu';
  const allowPlus = spec.allowPlusPrefix === true;
  const singleDash = spec.singleDashMode ?? 'positional';
  const interleaved = spec.allowInterleavedOptions === true;
  const unknownBehavior = spec.unknownOptionBehavior ?? 'stop';
  const allowAbbreviatedLong = spec.allowAbbreviatedLong === true;
  const allowGitNoPrefix = spec.allowGitNoPrefix === true;

  const positionals: ShellWordToken[] = [];
  let idx = startIdx;
  let sawEndOfOptions = false;
  let stoppedByCallback = false;

  while (idx < words.length) {
    const tok = words[idx]!;
    const arg = tok.value;

    if (sawEndOfOptions) {
      positionals.push(tok);
      idx += 1;
      continue;
    }

    if (spec.customMatcher !== undefined) {
      const custom = spec.customMatcher(words, idx);
      if (custom !== null) {
        idx = Math.min(words.length, idx + custom.consumed);
        if (custom.stop === true) {
          break;
        }
        continue;
      }
    }

    if (arg === '--') {
      sawEndOfOptions = true;
      idx += 1;
      if (!interleaved) {
        break;
      }
      continue;
    }

    if (arg === '-') {
      if (singleDash === 'end_of_options') {
        sawEndOfOptions = true;
        idx += 1;
        if (!interleaved) {
          break;
        }
        continue;
      }
      if (singleDash === 'flag') {
        const res = spec.onOption?.({
          flag: '-',
          name: '-',
          prefix: '-',
          value: undefined,
          wordIndex: idx,
          nextIndex: idx + 1,
        });
        idx += 1;
        if (res === 'stop') {
          stoppedByCallback = true;
          break;
        }
        continue;
      }
      if (!interleaved) {
        break;
      }
      positionals.push(tok);
      idx += 1;
      continue;
    }

    // Long option: `--name` or `--name=value`
    if (arg.startsWith('--') && arg.length > 2) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        const optName = arg.slice(0, eqIdx);
        const optVal = arg.slice(eqIdx + 1);
        const resolved = resolveLongOption(
          optName,
          longBool,
          longVal,
          longOptVal,
          allowAbbreviatedLong,
          allowGitNoPrefix,
        );
        if (resolved === null && unknownBehavior === 'stop') {
          break;
        }
        const canonical = resolved?.canonicalName ?? optName;
        const res = spec.onOption?.({
          flag: canonical,
          name: canonical,
          prefix: '--',
          value: optVal,
          wordIndex: idx,
          nextIndex: idx + 1,
        });
        idx += 1;
        if (res === 'stop') {
          stoppedByCallback = true;
          break;
        }
        continue;
      }

      const resolved = resolveLongOption(
        arg,
        longBool,
        longVal,
        longOptVal,
        allowAbbreviatedLong,
        allowGitNoPrefix,
      );
      if (resolved !== null) {
        if (resolved.kind === 'value') {
          const hasNext = idx + 1 < words.length;
          const val = hasNext ? words[idx + 1]!.value : undefined;
          const nextIndex = idx + (hasNext ? 2 : 1);
          const res = spec.onOption?.({
            flag: resolved.canonicalName,
            name: resolved.canonicalName,
            prefix: '--',
            value: val,
            wordIndex: idx,
            nextIndex,
          });
          idx = nextIndex;
          if (res === 'stop') {
            stoppedByCallback = true;
            break;
          }
          continue;
        }

        // 'bool' or 'optValue' without `=`
        const res = spec.onOption?.({
          flag: resolved.canonicalName,
          name: resolved.canonicalName,
          prefix: '--',
          value: undefined,
          wordIndex: idx,
          nextIndex: idx + 1,
        });
        idx += 1;
        if (res === 'stop') {
          stoppedByCallback = true;
          break;
        }
        continue;
      }

      if (unknownBehavior === 'stop') {
        break;
      }
      idx += 1;
      continue;
    }

    // Short option cluster: `-abc` or (when allowPlusPrefix) `+abc`
    const isMinusShort = arg.startsWith('-') && arg.length > 1;
    const isPlusShort = allowPlus && arg.startsWith('+') && arg.length > 1;
    if (isMinusShort || isPlusShort) {
      const prefix: '-' | '+' = isPlusShort ? '+' : '-';
      const chars = arg.slice(1);

      if (clusterMode === 'shell_operands') {
        if (unknownBehavior === 'stop') {
          let allRecognized = true;
          for (let ci = 0; ci < chars.length; ci += 1) {
            const c = chars[ci]!;
            if (!shortBool.includes(c) && !shortVal.includes(c)) {
              allRecognized = false;
              break;
            }
          }
          if (!allRecognized) {
            break;
          }
        }
        let extraWords = 0;
        let stopNow = false;
        for (let ci = 0; ci < chars.length; ci += 1) {
          const c = chars[ci]!;
          if (shortVal.includes(c)) {
            extraWords += 1;
            const val = words[idx + extraWords]?.value;
            const res = spec.onOption?.({
              flag: `${prefix}${c}`,
              name: c,
              prefix,
              value: val,
              wordIndex: idx,
              nextIndex: Math.min(words.length, idx + 1 + extraWords),
            });
            if (res === 'stop') {
              stopNow = true;
              break;
            }
          } else {
            const res = spec.onOption?.({
              flag: `${prefix}${c}`,
              name: c,
              prefix,
              value: undefined,
              wordIndex: idx,
              nextIndex: Math.min(words.length, idx + 1 + extraWords),
            });
            if (res === 'stop') {
              stopNow = true;
              break;
            }
          }
        }
        idx = Math.min(words.length, idx + 1 + extraWords);
        if (stopNow) {
          stoppedByCallback = true;
          break;
        }
        continue;
      }

      // GNU short-option cluster mode
      if (unknownBehavior === 'stop') {
        let validCluster = true;
        for (let ci = 0; ci < chars.length; ci += 1) {
          const c = chars[ci]!;
          if (shortVal.includes(c) || shortOptVal.includes(c)) {
            break;
          }
          if (shortBool.includes(c)) {
            continue;
          }
          validCluster = false;
          break;
        }
        if (!validCluster) {
          break;
        }
      }

      let consumed = 1;
      let stopNow = false;
      for (let ci = 0; ci < chars.length; ci += 1) {
        const c = chars[ci]!;
        if (shortVal.includes(c)) {
          const rest = chars.slice(ci + 1);
          if (rest.length > 0) {
            const res = spec.onOption?.({
              flag: `${prefix}${c}`,
              name: c,
              prefix,
              value: rest,
              wordIndex: idx,
              nextIndex: idx + 1,
            });
            if (res === 'stop') {
              stopNow = true;
            }
          } else {
            const hasNext = idx + 1 < words.length;
            consumed = hasNext ? 2 : 1;
            const val = hasNext ? words[idx + 1]!.value : undefined;
            const res = spec.onOption?.({
              flag: `${prefix}${c}`,
              name: c,
              prefix,
              value: val,
              wordIndex: idx,
              nextIndex: idx + consumed,
            });
            if (res === 'stop') {
              stopNow = true;
            }
          }
          break;
        }
        if (shortOptVal.includes(c)) {
          const rest = chars.slice(ci + 1);
          const res = spec.onOption?.({
            flag: `${prefix}${c}`,
            name: c,
            prefix,
            value: rest.length > 0 ? rest : undefined,
            wordIndex: idx,
            nextIndex: idx + 1,
          });
          if (res === 'stop') {
            stopNow = true;
          }
          break;
        }
        if (shortBool.includes(c)) {
          const res = spec.onOption?.({
            flag: `${prefix}${c}`,
            name: c,
            prefix,
            value: undefined,
            wordIndex: idx,
            nextIndex: idx + 1,
          });
          if (res === 'stop') {
            stopNow = true;
            break;
          }
        }
      }
      idx = Math.min(words.length, idx + consumed);
      if (stopNow) {
        stoppedByCallback = true;
        break;
      }
      continue;
    }

    // Positional argument
    if (!interleaved) {
      break;
    }
    positionals.push(tok);
    idx += 1;
  }

  return {
    nextIndex: idx,
    positionals: interleaved ? positionals : words.slice(idx),
    stoppedByCallback,
    sawEndOfOptions,
  };
}

function isAsciiSpace(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\v' ||
    ch === '\f'
  );
}

/**
 * Tokenizes a GNU coreutils `env -S` / `--split-string` argument into argv tokens
 * matching `coreutils/src/env.c: split_string` (quotes, escapes, `\_`, `\c`, `#` at
 * word start, ASCII whitespace separators, `${VAR}` lookup, literal shell metachars).
 */
function tokenizeEnvSplitString(
  raw: string,
  envLookup?: ReadonlyMap<string, string>,
): ShellWordToken[] {
  const tokens: ShellWordToken[] = [];
  let quote: 'none' | 'single' | 'double' = 'none';
  let inWord = false;
  let cur = '';
  let wordStart = 0;

  const ensureWord = (pos: number): void => {
    if (!inWord) {
      inWord = true;
      wordStart = pos;
    }
  };

  const flushWord = (endPos: number): void => {
    if (inWord) {
      tokens.push({
        kind: 'word',
        raw: cur,
        value: cur,
        hasUnquotedBrace: false,
        start: wordStart,
        end: endPos,
      });
      cur = '';
      inWord = false;
    }
  };

  const decodeEscape = (esc: string): string | null => {
    switch (esc) {
      case '"':
      case "'":
      case '\\':
      case '#':
      case '$':
        return esc;
      case 't':
        return '\t';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 'f':
        return '\f';
      case 'v':
        return '\v';
      default:
        return null;
    }
  };

  const tryExpandVar = (pos: number): { readonly nextIndex: number } | null => {
    if (raw[pos] !== '$' || raw[pos + 1] !== '{') {
      return null;
    }
    const closeIdx = raw.indexOf('}', pos + 2);
    if (closeIdx === -1) {
      return null;
    }
    const varName = raw.slice(pos + 2, closeIdx);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
      return null;
    }
    ensureWord(pos);
    if (envLookup !== undefined && envLookup.has(varName)) {
      cur += envLookup.get(varName)!;
    } else {
      cur += raw.slice(pos, closeIdx + 1);
    }
    return { nextIndex: closeIdx + 1 };
  };

  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;

    if (quote === 'single') {
      if (ch === "'") {
        quote = 'none';
      } else {
        cur += ch;
      }
      i += 1;
      continue;
    }

    if (quote === 'double') {
      if (ch === '"') {
        quote = 'none';
        i += 1;
        continue;
      }
      if (ch === '\\' && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === '_') {
          cur += ' ';
          i += 2;
          continue;
        }
        if (next === 'c') {
          break;
        }
        const decoded = decodeEscape(next);
        cur += decoded !== null ? decoded : `\\${next}`;
        i += 2;
        continue;
      }
      const varExpanded = tryExpandVar(i);
      if (varExpanded !== null) {
        i = varExpanded.nextIndex;
        continue;
      }
      cur += ch;
      i += 1;
      continue;
    }

    // quote === 'none'
    if (isAsciiSpace(ch)) {
      flushWord(i);
      i += 1;
      continue;
    }
    if (ch === '#' && !inWord) {
      break;
    }
    if (ch === "'") {
      ensureWord(i);
      quote = 'single';
      i += 1;
      continue;
    }
    if (ch === '"') {
      ensureWord(i);
      quote = 'double';
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === '_') {
        flushWord(i);
        i += 2;
        continue;
      }
      if (next === 'c') {
        flushWord(i);
        break;
      }
      ensureWord(i);
      const decoded = decodeEscape(next);
      cur += decoded !== null ? decoded : next;
      i += 2;
      continue;
    }
    const varExpanded = tryExpandVar(i);
    if (varExpanded !== null) {
      i = varExpanded.nextIndex;
      continue;
    }
    ensureWord(i);
    cur += ch;
    i += 1;
  }

  flushWord(i);
  return tokens;
}

interface UnwrappedCommand {
  readonly effectiveEnv: readonly ParsedAssignment[];
  readonly effectiveWords: readonly ShellWordToken[];
  readonly privilegeEscalationWrapper: boolean;
  readonly externalWrapperDirs: readonly string[];
  readonly wrapperDepthExceeded: boolean;
}

const FLOCK_COMMAND_ONLY_LONG = new Set<string>(['--command']);

function makeSyntheticWord(value: string, template?: ShellWordToken): ShellWordToken {
  return {
    kind: 'word',
    raw: value,
    value,
    hasUnquotedBrace: false,
    start: template?.start ?? 0,
    end: template?.end ?? 0,
  };
}

function unwrapCommandWrappers(
  words: readonly ShellWordToken[],
  initialEnv: readonly ParsedAssignment[],
  inheritedEnv?: ReadonlyMap<string, ParsedAssignment>,
): UnwrappedCommand {
  const effectiveEnv: ParsedAssignment[] = [...initialEnv];
  const externalWrapperDirs: string[] = [];
  let privilegeEscalationWrapper = false;
  let wrapperDepthExceeded = false;
  let activeWords: ShellWordToken[] = [...words];
  let idx = 0;
  let iterations = 0;

  while (idx < activeWords.length) {
    if (iterations >= 16) {
      wrapperDepthExceeded = true;
      break;
    }
    iterations += 1;
    const w0 = activeWords[idx]!;
    const base = path.posix.basename(w0.value).toLowerCase();

    if (base === 'command') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        shortBoolChars: 'pvV',
        unknownOptionBehavior: 'stop',
      }).nextIndex;
      continue;
    }

    if (base === 'builtin') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        unknownOptionBehavior: 'stop',
      }).nextIndex;
      continue;
    }

    if (base === 'exec') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        shortBoolChars: 'cl',
        shortValueChars: 'a',
        unknownOptionBehavior: 'stop',
      }).nextIndex;
      continue;
    }

    if (base === 'nohup') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        longBool: NOHUP_LONG_BOOL_FLAGS,
        unknownOptionBehavior: 'stop',
      }).nextIndex;
      continue;
    }

    if (base === 'time') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'apvqV',
        shortValueChars: 'fo',
        longBool: TIME_LONG_BOOL_FLAGS,
        longValue: TIME_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'stop',
      }).nextIndex;
      continue;
    }

    if (base === 'nice') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortValueChars: 'n',
        longBool: NICE_LONG_BOOL_FLAGS,
        longValue: NICE_LONG_VALUE_FLAGS,
        customMatcher: (w, i) => (/^--?\d+$/.test(w[i]!.value) ? { consumed: 1 } : null),
        unknownOptionBehavior: 'stop',
      }).nextIndex;
      continue;
    }

    if (base === 'timeout') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'v',
        shortValueChars: 'ks',
        longBool: TIMEOUT_LONG_BOOL_FLAGS,
        longValue: TIMEOUT_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
      }).nextIndex;
      // Consume required <duration> operand.
      if (idx < activeWords.length) {
        idx += 1;
      }
      continue;
    }

    if (base === 'stdbuf') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortValueChars: 'ioe',
        longBool: STDBUF_LONG_BOOL_FLAGS,
        longValue: STDBUF_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'stop',
      }).nextIndex;
      continue;
    }

    if (base === 'env') {
      let splicedEnvSplit = false;
      const walk = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'i0v',
        shortValueChars: 'uaCS',
        longBool: ENV_LONG_BOOL_FLAGS,
        longValue: ENV_LONG_VALUE_FLAGS,
        longOptionalValue: ENV_LONG_OPT_VALUE_FLAGS,
        singleDashMode: 'end_of_options',
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (ev.name === 'C' || ev.name === '--chdir') {
            if (ev.value !== undefined) {
              externalWrapperDirs.push(ev.value);
            }
            return;
          }
          if (ev.name === 'S' || ev.name === '--split-string') {
            const envLookup = new Map<string, string>();
            if (inheritedEnv !== undefined) {
              for (const [k, v] of inheritedEnv) {
                envLookup.set(k, v.value);
              }
            }
            for (const envEntry of effectiveEnv) {
              envLookup.set(envEntry.name, envEntry.value);
            }
            const splitTokens =
              ev.value !== undefined ? tokenizeEnvSplitString(ev.value, envLookup) : [];
            // In-place GNU env -S argv splice preserving `effectiveEnv`, `externalWrapperDirs`,
            // `privilegeEscalationWrapper`, and `pipedFromPrevious` on the same invocation!
            activeWords = [
              activeWords[idx]!,
              ...splitTokens,
              ...activeWords.slice(ev.nextIndex),
            ];
            idx = 0;
            splicedEnvSplit = true;
            return 'stop';
          }
          return;
        },
      });

      if (splicedEnvSplit) {
        continue;
      }

      idx = walk.nextIndex;
      while (idx < activeWords.length && ENV_ASSIGNMENT_VALUE_REGEX.test(activeWords[idx]!.value)) {
        const arg = activeWords[idx]!.value;
        const eqIdx = arg.indexOf('=');
        effectiveEnv.push({
          name: arg.slice(0, eqIdx),
          value: arg.slice(eqIdx + 1),
          raw: activeWords[idx]!.raw,
        });
        idx += 1;
      }
      continue;
    }

    if (base === 'sudo') {
      privilegeEscalationWrapper = true;
      const walk = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'ABbEeHiKklPnSsVv',
        shortValueChars: 'CDghpRrTtUu',
        longBool: SUDO_LONG_BOOL_FLAGS,
        longValue: SUDO_LONG_VALUE_FLAGS,
        longOptionalValue: SUDO_LONG_OPT_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if ((ev.name === 'D' || ev.name === '--chdir') && ev.value !== undefined) {
            externalWrapperDirs.push(ev.value);
          }
        },
      });
      idx = walk.nextIndex;
      while (idx < activeWords.length && ENV_ASSIGNMENT_VALUE_REGEX.test(activeWords[idx]!.value)) {
        const arg = activeWords[idx]!.value;
        const eqIdx = arg.indexOf('=');
        effectiveEnv.push({
          name: arg.slice(0, eqIdx),
          value: arg.slice(eqIdx + 1),
          raw: activeWords[idx]!.raw,
        });
        idx += 1;
      }
      continue;
    }

    if (base === 'doas') {
      privilegeEscalationWrapper = true;
      idx = consumePosixOptions(activeWords, idx + 1, {
        shortBoolChars: 'Lns',
        shortValueChars: 'Cu',
        unknownOptionBehavior: 'skip_flag',
      }).nextIndex;
      continue;
    }

    if (base === 'pkexec') {
      privilegeEscalationWrapper = true;
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        longBool: PKEXEC_LONG_BOOL_FLAGS,
        longValue: PKEXEC_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
      }).nextIndex;
      continue;
    }

    if (base === 'setsid') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'cfwhV',
        longBool: SETSID_LONG_BOOL_FLAGS,
        unknownOptionBehavior: 'skip_flag',
      }).nextIndex;
      continue;
    }

    if (base === 'ionice') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'thV',
        shortValueChars: 'cnpPu',
        longBool: IONICE_LONG_BOOL_FLAGS,
        longValue: IONICE_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
      }).nextIndex;
      continue;
    }

    if (base === 'chrt') {
      let hasPid = false;
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'bdfiorRampvVh',
        shortValueChars: 'TPD',
        longBool: CHRT_LONG_BOOL_FLAGS,
        longValue: CHRT_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (ev.name === 'p' || ev.name === '--pid') {
            hasPid = true;
          }
        },
      }).nextIndex;
      if (!hasPid && idx < activeWords.length) {
        idx += 1;
      }
      continue;
    }

    if (base === 'taskset') {
      let hasPid = false;
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'apchV',
        longBool: TASKSET_LONG_BOOL_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (ev.name === 'p' || ev.name === '--pid') {
            hasPid = true;
          }
        },
      }).nextIndex;
      if (!hasPid && idx < activeWords.length) {
        idx += 1;
      }
      continue;
    }

    if (base === 'unshare') {
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'muipUCTfrchV',
        shortValueChars: 'RwSG',
        longBool: UNSHARE_LONG_BOOL_FLAGS,
        longValue: UNSHARE_LONG_VALUE_FLAGS,
        longOptionalValue: UNSHARE_LONG_OPT_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (
            (ev.name === 'R' || ev.name === '--root' || ev.name === 'w' || ev.name === '--wd') &&
            ev.value !== undefined
          ) {
            externalWrapperDirs.push(ev.value);
          }
        },
      }).nextIndex;
      continue;
    }

    if (base === 'nsenter') {
      privilegeEscalationWrapper = true;
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'aeFZhV',
        shortValueChars: 'tW',
        shortOptionalValueChars: 'muipCUTSGrw',
        longBool: NSENTER_LONG_BOOL_FLAGS,
        longValue: NSENTER_LONG_VALUE_FLAGS,
        longOptionalValue: NSENTER_LONG_OPT_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (
            (ev.name === 'r' ||
              ev.name === '--root' ||
              ev.name === 'w' ||
              ev.name === '--wd' ||
              ev.name === 'W' ||
              ev.name === '--wdns') &&
            ev.value !== undefined
          ) {
            externalWrapperDirs.push(ev.value);
          }
        },
      }).nextIndex;
      continue;
    }

    if (base === 'chroot') {
      privilegeEscalationWrapper = true;
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        longBool: CHROOT_LONG_BOOL_FLAGS,
        longValue: CHROOT_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
      }).nextIndex;
      if (idx < activeWords.length) {
        externalWrapperDirs.push(activeWords[idx]!.value);
        idx += 1;
      }
      continue;
    }

    if (base === 'flock') {
      let flockCommand: string | undefined;
      idx = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'sxunoFhV',
        shortValueChars: 'wEc',
        longBool: FLOCK_LONG_BOOL_FLAGS,
        longValue: FLOCK_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if ((ev.name === 'c' || ev.name === '--command') && ev.value !== undefined) {
            flockCommand = ev.value;
          }
        },
      }).nextIndex;
      // Consume <lockfile|fd> operand.
      if (idx < activeWords.length) {
        idx += 1;
      }
      if (flockCommand === undefined && idx < activeWords.length) {
        const postCmdWalk = consumePosixOptions(activeWords, idx, {
          allowAbbreviatedLong: true,
          shortValueChars: 'c',
          longValue: FLOCK_COMMAND_ONLY_LONG,
          unknownOptionBehavior: 'stop',
          onOption: (ev) => {
            if ((ev.name === 'c' || ev.name === '--command') && ev.value !== undefined) {
              flockCommand = ev.value;
              return 'stop';
            }
            return;
          },
        });
        if (flockCommand !== undefined) {
          idx = postCmdWalk.nextIndex;
        }
      }
      if (flockCommand !== undefined) {
        activeWords = [
          makeSyntheticWord('sh', w0),
          makeSyntheticWord('-c', w0),
          makeSyntheticWord(flockCommand, w0),
        ];
        idx = 0;
        continue;
      }
      continue;
    }

    if (base === 'prlimit') {
      let hasNonExecFlag = false;
      const prlimitWalk = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'hV',
        shortValueChars: 'po',
        shortOptionalValueChars: 'cdefilmnqrstuvxy',
        longBool: PRLIMIT_LONG_BOOL_FLAGS,
        longValue: PRLIMIT_LONG_VALUE_FLAGS,
        longOptionalValue: PRLIMIT_LONG_OPT_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (
            ev.name === 'p' ||
            ev.name === '--pid' ||
            ev.name === 'h' ||
            ev.name === '--help' ||
            ev.name === 'V' ||
            ev.name === '--version'
          ) {
            hasNonExecFlag = true;
          }
        },
      });
      if (hasNonExecFlag) {
        break;
      }
      idx = prlimitWalk.nextIndex;
      continue;
    }

    if (SETARCH_ALIAS_BINARIES.has(base)) {
      let hasNonExecFlag = false;
      const aliasWalk = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'BFILRSTXZ3vhV',
        longBool: SETARCH_LONG_BOOL_FLAGS,
        longOptionalValue: SETARCH_LONG_OPT_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (
            ev.name === '--list' ||
            ev.name === '--show' ||
            ev.name === 'h' ||
            ev.name === '--help' ||
            ev.name === 'V' ||
            ev.name === '--version'
          ) {
            hasNonExecFlag = true;
          }
        },
      });
      if (hasNonExecFlag) {
        break;
      }
      idx = aliasWalk.nextIndex;
      continue;
    }

    if (base === 'setarch') {
      let hasNonExecFlag = false;
      const walk1 = consumePosixOptions(activeWords, idx + 1, {
        allowAbbreviatedLong: true,
        shortBoolChars: 'BFILRSTXZ3vhV',
        longBool: SETARCH_LONG_BOOL_FLAGS,
        longOptionalValue: SETARCH_LONG_OPT_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (
            ev.name === '--list' ||
            ev.name === '--show' ||
            ev.name === 'h' ||
            ev.name === '--help' ||
            ev.name === 'V' ||
            ev.name === '--version'
          ) {
            hasNonExecFlag = true;
          }
        },
      });
      if (hasNonExecFlag) {
        break;
      }
      const sawPreOption = walk1.nextIndex > idx + 1;
      let nextIdx = walk1.nextIndex;
      if (!walk1.sawEndOfOptions && nextIdx < activeWords.length) {
        const maybeArch = activeWords[nextIdx]!.value.toLowerCase();
        if (!sawPreOption || SETARCH_KNOWN_ARCHES.has(maybeArch)) {
          nextIdx += 1;
          const walk2 = consumePosixOptions(activeWords, nextIdx, {
            allowAbbreviatedLong: true,
            shortBoolChars: 'BFILRSTXZ3vhV',
            longBool: SETARCH_LONG_BOOL_FLAGS,
            longOptionalValue: SETARCH_LONG_OPT_VALUE_FLAGS,
            unknownOptionBehavior: 'skip_flag',
            onOption: (ev) => {
              if (
                ev.name === '--list' ||
                ev.name === '--show' ||
                ev.name === 'h' ||
                ev.name === '--help' ||
                ev.name === 'V' ||
                ev.name === '--version'
              ) {
                hasNonExecFlag = true;
              }
            },
          });
          if (hasNonExecFlag) {
            break;
          }
          nextIdx = walk2.nextIndex;
        }
      }
      idx = nextIdx;
      continue;
    }

    break;
  }

  // Also collect KEY=VALUE assignments passed to shell declaration builtins (`export`, `declare`, `typeset`, `local`).
  const effectiveWords = activeWords.slice(idx);
  if (effectiveWords.length > 0) {
    const firstBase = path.posix.basename(effectiveWords[0]!.value).toLowerCase();
    if (firstBase === 'export' || firstBase === 'declare' || firstBase === 'typeset' || firstBase === 'local') {
      for (const argTok of effectiveWords.slice(1)) {
        if (ENV_ASSIGNMENT_VALUE_REGEX.test(argTok.value)) {
          const eqIdx = argTok.value.indexOf('=');
          effectiveEnv.push({
            name: argTok.value.slice(0, eqIdx),
            value: argTok.value.slice(eqIdx + 1),
            raw: argTok.raw,
          });
        }
      }
    }
  }

  return {
    effectiveEnv,
    effectiveWords,
    privilegeEscalationWrapper,
    externalWrapperDirs,
    wrapperDepthExceeded,
  };
}

const MAX_BRACE_EXPANSIONS = 64;
const MAX_BRACE_DEPTH = 4;

interface BraceExpansionResult {
  readonly overflow: boolean;
  readonly values: readonly string[];
}

/**
 * Bounded recursive Bash brace expander supporting comma lists (including empty alternatives
 * like `.{.,}/`), nested braces, sequential groups, and Bash integer/ASCII-letter sequences
 * (`{1..3}`, `{g..h}`), while leaving `${...}` parameter expansions and literal non-expanding
 * braces (`HEAD@{1}`) verbatim.
 */
function expandBraceAlternatives(
  token: string,
  maxExpansions = MAX_BRACE_EXPANSIONS,
  maxDepth = MAX_BRACE_DEPTH,
): BraceExpansionResult {
  if (!token.includes('{') || !token.includes('}')) {
    return { overflow: false, values: [token] };
  }

  const expand = (str: string, depth: number): BraceExpansionResult => {
    if (depth > maxDepth) {
      return { overflow: true, values: [] };
    }
    let i = 0;
    let prefix = '';

    while (i < str.length) {
      // Skip `${...}` parameter expansions verbatim (NOT Bash brace expansion).
      if (str[i] === '$' && str[i + 1] === '{') {
        let pDepth = 1;
        let k = i + 2;
        while (k < str.length && pDepth > 0) {
          if (str[k] === '\\' && k + 1 < str.length) {
            k += 2;
            continue;
          }
          if (str[k] === '{') pDepth += 1;
          else if (str[k] === '}') pDepth -= 1;
          k += 1;
        }
        prefix += str.slice(i, k);
        i = k;
        continue;
      }

      if (str[i] === '{') {
        let bDepth = 1;
        let maxSeenDepth = depth + 1;
        const commaIndices: number[] = [];
        let k = i + 1;
        while (k < str.length && bDepth > 0) {
          if (str[k] === '$' && str[k + 1] === '{') {
            let pDepth = 1;
            k += 2;
            while (k < str.length && pDepth > 0) {
              if (str[k] === '\\' && k + 1 < str.length) {
                k += 2;
                continue;
              }
              if (str[k] === '{') pDepth += 1;
              else if (str[k] === '}') pDepth -= 1;
              k += 1;
            }
            continue;
          }
          if (str[k] === '{') {
            bDepth += 1;
            if (depth + bDepth > maxSeenDepth) {
              maxSeenDepth = depth + bDepth;
            }
          } else if (str[k] === '}') {
            bDepth -= 1;
            if (bDepth === 0) {
              break;
            }
          } else if (str[k] === ',' && bDepth === 1) {
            commaIndices.push(k);
          }
          k += 1;
        }

        if (bDepth !== 0) {
          prefix += '{';
          i += 1;
          continue;
        }
        if (maxSeenDepth > maxDepth) {
          return { overflow: true, values: [] };
        }

        const body = str.slice(i + 1, k);
        const suffix = str.slice(k + 1);
        let rawAlts: string[] | null = null;

        if (commaIndices.length > 0) {
          rawAlts = [];
          let segStart = i + 1;
          for (const ci of commaIndices) {
            rawAlts.push(str.slice(segStart, ci));
            segStart = ci + 1;
          }
          rawAlts.push(str.slice(segStart, k));
        } else {
          const intSeq = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
          const charSeq = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
          if (intSeq !== null) {
            const a = Number.parseInt(intSeq[1]!, 10);
            const b = Number.parseInt(intSeq[2]!, 10);
            const rawStep = intSeq[3] !== undefined ? Math.abs(Number.parseInt(intSeq[3], 10)) : 1;
            const step = rawStep === 0 ? 1 : rawStep;
            const count = Math.floor(Math.abs(b - a) / step) + 1;
            if (count > maxExpansions) {
              return { overflow: true, values: [] };
            }
            rawAlts = [];
            const dir = a <= b ? 1 : -1;
            for (let n = 0; n < count; n += 1) {
              rawAlts.push(String(a + dir * n * step));
            }
          } else if (charSeq !== null) {
            const a = charSeq[1]!.charCodeAt(0);
            const b = charSeq[2]!.charCodeAt(0);
            const rawStep = charSeq[3] !== undefined ? Math.abs(Number.parseInt(charSeq[3], 10)) : 1;
            const step = rawStep === 0 ? 1 : rawStep;
            const count = Math.floor(Math.abs(b - a) / step) + 1;
            if (count > maxExpansions) {
              return { overflow: true, values: [] };
            }
            rawAlts = [];
            const dir = a <= b ? 1 : -1;
            for (let n = 0; n < count; n += 1) {
              rawAlts.push(String.fromCharCode(a + dir * n * step));
            }
          }
        }

        if (rawAlts === null) {
          // Literal non-expanding braces (`HEAD@{1}`, `{foo{a,b}}`): keep `{` literal and continue.
          prefix += '{';
          i += 1;
          continue;
        }

        const suffixRes = expand(suffix, depth);
        if (suffixRes.overflow) {
          return { overflow: true, values: [] };
        }

        const out: string[] = [];
        for (const alt of rawAlts) {
          const altRes = expand(alt, depth + 1);
          if (altRes.overflow) {
            return { overflow: true, values: [] };
          }
          for (const aVal of altRes.values) {
            for (const sVal of suffixRes.values) {
              out.push(prefix + aVal + sVal);
              if (out.length > maxExpansions) {
                return { overflow: true, values: [] };
              }
            }
          }
        }
        return { overflow: false, values: out };
      }

      prefix += str[i]!;
      i += 1;
    }

    return { overflow: false, values: [prefix] };
  };

  return expand(token, 0);
}

const MAX_EXPANDED_ARGV_WORDS = 128;

const BRACE_OVERFLOW_SENSITIVE_COMMANDS = new Set<string>([
  ...SHELL_EXECUTABLES,
  'rm',
  'git',
  'find',
  'xargs',
  'env',
  'timeout',
  'stdbuf',
  'nice',
  'nohup',
  'time',
  'sudo',
  'su',
  'doas',
  'pkexec',
  'tee',
  'eval',
  'command',
  'builtin',
  'exec',
  'setsid',
  'ionice',
  'chrt',
  'taskset',
  'flock',
  'unshare',
  'nsenter',
  'chroot',
  'runuser',
  'script',
  'watch',
  'prlimit',
  'setarch',
  ...SETARCH_ALIAS_BINARIES,
]);

const BRACE_OVERFLOW_SECRET_STEM_REGEX =
  /(?:token|auth|ssh|aws|kube|gnupg|shadow|passwd|sudoers|git|secret|key|cred|\.env|netrc|npmrc)/i;

function isPathOrSecretLikeBraceOverflowToken(value: string): boolean {
  if (
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('~') ||
    value.includes('$HOME') ||
    value.includes('${HOME}')
  ) {
    return true;
  }
  return BRACE_OVERFLOW_SECRET_STEM_REGEX.test(value) || couldOverflowBraceSpellGitMetadata(value);
}

interface CommandWordsBraceResult {
  readonly words: readonly ShellWordToken[];
  readonly overflow: boolean;
  readonly commandPositionOverflow: boolean;
  readonly optionLikeOverflow: boolean;
  readonly pathOrSecretLikeOverflow: boolean;
}

function expandCommandWordsBraces(words: readonly ShellWordToken[]): CommandWordsBraceResult {
  const needsCheck = words.some(
    (w) => w.hasUnquotedBrace && w.value.includes('{') && w.value.includes('}'),
  );
  if (!needsCheck) {
    return {
      words,
      overflow: false,
      commandPositionOverflow: false,
      optionLikeOverflow: false,
      pathOrSecretLikeOverflow: false,
    };
  }

  const out: ShellWordToken[] = [];
  let overflow = false;
  let commandPositionOverflow = false;
  let optionLikeOverflow = false;
  let pathOrSecretLikeOverflow = false;

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (!w.hasUnquotedBrace || !w.value.includes('{') || !w.value.includes('}')) {
      out.push(w);
      continue;
    }

    const res = expandBraceAlternatives(w.value, MAX_BRACE_EXPANSIONS, MAX_BRACE_DEPTH);
    if (res.overflow || out.length + res.values.length > MAX_EXPANDED_ARGV_WORDS) {
      overflow = true;
      if (i === 0) {
        commandPositionOverflow = true;
      }
      if (/^[-+]|[{,][-+]/.test(w.value)) {
        optionLikeOverflow = true;
      }
      if (isPathOrSecretLikeBraceOverflowToken(w.value)) {
        pathOrSecretLikeOverflow = true;
      }
      // Keep original token intact so downstream rm/tee/.git overflow guards also see it.
      out.push(w);
      continue;
    }

    if (res.values.length === 1 && res.values[0] === w.value) {
      // Non-expanding literal braces (e.g. `HEAD@{1}`, `${HOME}`).
      out.push(w);
      continue;
    }

    for (const expandedVal of res.values) {
      out.push({
        kind: 'word',
        raw: w.raw,
        value: expandedVal,
        hasUnquotedBrace: false,
        start: w.start,
        end: w.end,
      });
    }
  }

  return {
    words: out,
    overflow,
    commandPositionOverflow,
    optionLikeOverflow,
    pathOrSecretLikeOverflow,
  };
}

function couldOverflowBraceSpellGitMetadata(value: string): boolean {
  // Strip Bash sequence range dots (`{1..100}`, `{a..z..2}`) while preserving literal dots.
  let stripped = value;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = stripped.replace(/\{([^{}]*)\.\.([^{}]*)\}/g, '{$1_$2}');
    if (next === stripped) break;
    stripped = next;
  }
  if (/git~1/i.test(stripped)) {
    return true;
  }
  // A `.git` segment must have a leading dot at a path component start (start of string,
  // after `/` or `\`, after `{` or `,`, or immediately after leading `{...}` groups at
  // path-component start — NOT after literal text like `img_{1..100}.png`!).
  const dotCandidates = /(?:^|[\\/{,])(?:\{[^{}\\/]*\})*\.([^\\/]*)/g;
  let m: RegExpExecArray | null;
  while ((m = dotCandidates.exec(stripped)) !== null) {
    const rest = m[1]!;
    if (
      rest.includes('{') ||
      /^[^a-zA-Z0-9]*g[^a-zA-Z0-9]*i[^a-zA-Z0-9]*t(?:[^a-zA-Z0-9]|$)/i.test(rest)
    ) {
      return true;
    }
  }
  // Also catch `{.,x}git` / `{.,x}{g,y}it` where the leading dot lives inside a leading brace group.
  if (/(?:^|[\\/])\{[^{}\\/]*\.[^{}\\/]*\}(?:[gG]|\{)/.test(stripped)) {
    return true;
  }
  return false;
}

function matchesGitMetadataPathWithBraces(value: string, allowBraceExpand: boolean): boolean {
  if (isGitMetadataPath(value)) {
    return true;
  }
  if (!allowBraceExpand || !value.includes('{') || !value.includes('}')) {
    return false;
  }
  const expanded = expandBraceAlternatives(value);
  if (expanded.overflow) {
    // Only fail-closed on non-rm overflow if token could plausibly spell `.git` (zero FP on `echo img_{1..100}.png`).
    return couldOverflowBraceSpellGitMetadata(value);
  }
  return expanded.values.some(isGitMetadataPath);
}

function isSingleCatastrophicRmTarget(target: string): boolean {
  const t = target.trim();
  if (t.length === 0) {
    return false;
  }
  if (isGitMetadataPath(t)) {
    return true;
  }
  const collapsed = t.replace(/\/+/g, '/');
  const stripped = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;

  if (
    stripped === '/' ||
    stripped === '/*' ||
    stripped === '/.' ||
    collapsed.startsWith('/*')
  ) {
    return true;
  }

  if (collapsed.startsWith('/')) {
    const normAbs = path.posix.normalize(collapsed).replace(/\/+$/, '') || '/';
    if (normAbs === '/') {
      return true;
    }
    if (CRITICAL_RM_ROOTS.some((r) => normAbs === r || normAbs.startsWith(`${r}/`))) {
      return true;
    }
  }

  if (/^~(?:[^/]*)(?:\/|$)/.test(collapsed)) {
    return true;
  }
  if (/^\$(?:HOME|\{HOME\})(?:\/|$)/.test(collapsed)) {
    return true;
  }
  if (stripped === '..' || collapsed.startsWith('../')) {
    return true;
  }
  if (!collapsed.startsWith('/')) {
    const normRel = path.posix.normalize(collapsed);
    if (normRel === '..' || normRel.startsWith('../')) {
      return true;
    }
  }
  return false;
}

function isCatastrophicRmTarget(target: string): boolean {
  const trimmed = target.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const expanded = expandBraceAlternatives(trimmed);
  if (expanded.overflow) {
    return true; // Fail closed on excessive brace expansion / nesting on rm -r/-f targets
  }
  return expanded.values.some(isSingleCatastrophicRmTarget);
}

function analyzeRmWords(effectiveWords: readonly ShellWordToken[]): {
  readonly isRecursiveForce: boolean;
  readonly isCatastrophicTarget: boolean;
} {
  if (effectiveWords.length === 0) {
    return { isRecursiveForce: false, isCatastrophicTarget: false };
  }
  const base = path.posix.basename(effectiveWords[0]!.value).toLowerCase();
  if (base !== 'rm') {
    return { isRecursiveForce: false, isCatastrophicTarget: false };
  }

  let hasRecursive = false;
  let hasForce = false;
  let hasNoPreserveRoot = false;

  const walk = consumePosixOptions(effectiveWords, 1, {
    allowInterleavedOptions: true,
    allowAbbreviatedLong: true,
    shortBoolChars: 'fiIrRdv',
    longBool: RM_LONG_BOOL_FLAGS,
    longOptionalValue: RM_LONG_OPT_VALUE_FLAGS,
    unknownOptionBehavior: 'skip_flag',
    onOption: (ev) => {
      if (ev.name === 'r' || ev.name === 'R' || ev.name === '--recursive') {
        hasRecursive = true;
      } else if (ev.name === 'f' || ev.name === '--force') {
        hasForce = true;
      } else if (ev.name === '--no-preserve-root') {
        hasNoPreserveRoot = true;
      }
    },
  });

  const targets = walk.positionals;
  const anyGitTarget = targets.some((w) => matchesGitMetadataPathWithBraces(w.value, true));
  const isCatastrophicTarget =
    hasNoPreserveRoot ||
    anyGitTarget ||
    ((hasRecursive || hasForce) && targets.some((w) => isCatastrophicRmTarget(w.value)));

  return {
    isRecursiveForce: hasRecursive && hasForce,
    isCatastrophicTarget,
  };
}

interface AnalysisAccumulator {
  isHighRisk: boolean;
  isCatastrophicOrSecretAccess: boolean;
  readonly reasons: Set<string>;
  readonly queue: Array<{
    readonly text: string;
    readonly depth: number;
    readonly initialPiped?: boolean;
    readonly inheritedEnv?: readonly ParsedAssignment[];
  }>;
  readonly scriptVars: Map<string, ParsedAssignment>;
  readonly exportedEnvLatest: Map<string, ParsedAssignment>;
  readonly exportedEnvHistory: ParsedAssignment[];
  allExportEnabled: boolean;
  /**
   * Shared analysis budget: counts EVERY `analyzeEffectiveInvocation` entry (top-level
   * commands AND direct nested child-argv dispatches) so nested argv processing cannot
   * outgrow the advertised `MAX_ANALYZED_SUBCOMMANDS` limit.
   */
  analyzedInvocations: number;
  /** Set once the shared budget is exhausted; every recursive entry returns immediately. */
  budgetExhausted: boolean;
}

function applyUnwrappedDiagnostics(unwrapped: UnwrappedCommand, acc: AnalysisAccumulator): void {
  if (unwrapped.wrapperDepthExceeded) {
    acc.isHighRisk = true;
    acc.isCatastrophicOrSecretAccess = true;
    acc.reasons.add('Command wrapper nesting depth limit exceeded');
  }
  if (unwrapped.privilegeEscalationWrapper) {
    acc.isHighRisk = true;
    acc.reasons.add('privilege escalation');
  }
  for (const dir of unwrapped.externalWrapperDirs) {
    if (isOutsideWorkspaceShellPath(dir)) {
      acc.isHighRisk = true;
      acc.reasons.add('env --chdir outside workspace');
    }
  }
}

const DECLARATION_LONG_BOOL_FLAGS = new Set<string>(['--help']);

function updateScriptEnvState(
  rawAssignments: readonly ParsedAssignment[],
  effectiveWords: readonly ShellWordToken[],
  acc: AnalysisAccumulator,
): void {
  // 1. Pure assignment command (`FOO=bar` with no command word).
  if (effectiveWords.length === 0) {
    for (const a of rawAssignments) {
      acc.scriptVars.set(a.name, a);
      if (acc.allExportEnabled) {
        acc.exportedEnvLatest.set(a.name, a);
        acc.exportedEnvHistory.push(a);
      }
    }
    return;
  }

  const base = path.posix.basename(effectiveWords[0]!.value).toLowerCase();

  // 2. `set -a` / `set +a` / `set -o allexport` / `set +o allexport`.
  if (base === 'set') {
    consumePosixOptions(effectiveWords, 1, {
      shortClusterMode: 'shell_operands',
      shortBoolChars: 'abCefhkmnpuvxBHP',
      shortValueChars: 'o',
      allowPlusPrefix: true,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === 'a') {
          acc.allExportEnabled = ev.prefix === '-';
        } else if (ev.name === 'o' && ev.value === 'allexport') {
          acc.allExportEnabled = ev.prefix === '-';
        }
      },
    });
    return;
  }

  // 3. `export` / `declare` / `typeset` / `local`.
  if (base === 'export' || base === 'declare' || base === 'typeset' || base === 'local') {
    let isExporting = base === 'export';
    let isUnexporting = false;
    const walk = consumePosixOptions(effectiveWords, 1, {
      allowPlusPrefix: true,
      shortBoolChars: 'aAfFgGilnprtux',
      longBool: DECLARATION_LONG_BOOL_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === 'x') {
          isExporting = ev.prefix === '-';
        } else if (ev.name === 'n' && ev.prefix === '-') {
          isUnexporting = true;
          isExporting = false;
        }
      },
    });
    if (isUnexporting) {
      return;
    }
    for (const argTok of walk.positionals) {
      if (ENV_ASSIGNMENT_VALUE_REGEX.test(argTok.value)) {
        const eqIdx = argTok.value.indexOf('=');
        const parsed: ParsedAssignment = {
          name: argTok.value.slice(0, eqIdx),
          value: argTok.value.slice(eqIdx + 1),
          raw: argTok.raw,
        };
        acc.scriptVars.set(parsed.name, parsed);
        if (isExporting || acc.allExportEnabled) {
          acc.exportedEnvLatest.set(parsed.name, parsed);
          acc.exportedEnvHistory.push(parsed);
        }
      } else if (
        (isExporting || acc.allExportEnabled) &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(argTok.value)
      ) {
        const prior = acc.scriptVars.get(argTok.value);
        if (prior !== undefined) {
          acc.exportedEnvLatest.set(prior.name, prior);
          acc.exportedEnvHistory.push(prior);
        }
      }
    }
  }
}

function analyzeGitCommand(
  effectiveEnv: readonly ParsedAssignment[],
  effectiveWords: readonly ShellWordToken[],
  depth: number,
  acc: AnalysisAccumulator,
): void {
  // Step A: Dangerous GIT_* environment variable overrides + value-aware GIT_PAGER (checked on EVERY command).
  for (const env of effectiveEnv) {
    const upper = env.name.toUpperCase();
    if (isDangerousGitEnvVar(env.name)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected git environment override');
    } else if (upper === 'GIT_PAGER' && !isSafeGitPagerValue(env.value)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected git pager environment override');
    }
  }

  if (effectiveWords.length === 0) {
    return;
  }
  const base = path.posix.basename(effectiveWords[0]!.value).toLowerCase();
  if (base !== 'git') {
    return;
  }

  // Step A2: Git-scoped PAGER / EDITOR / VISUAL / SSH_ASKPASS overrides (including cross-segment
  // exported & script-scoped variables from `export`, `declare -x`, `typeset -x`, `set -a`, etc.).
  const gitScopedEnvs: ParsedAssignment[] = [
    ...effectiveEnv,
    ...acc.exportedEnvHistory,
    ...acc.scriptVars.values(),
  ];
  for (const env of gitScopedEnvs) {
    const upper = env.name.toUpperCase();
    if (isDangerousGitEnvVar(env.name)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected git environment override');
    } else if ((upper === 'PAGER' || upper === 'GIT_PAGER') && !isSafeGitPagerValue(env.value)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected git pager environment override');
    } else if (upper === 'SSH_ASKPASS') {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected git environment override');
    } else if (upper === 'EDITOR' || upper === 'VISUAL') {
      const trimmedVal = env.value.trim();
      if (trimmedVal.length > 0 && trimmedVal !== 'true' && trimmedVal !== ':') {
        acc.isCatastrophicOrSecretAccess = true;
        acc.isHighRisk = true;
        acc.reasons.add('Protected git editor environment override');
      }
    }
  }

  // Step B: Parse git global options before the subcommand via universal consumePosixOptions.
  const globalWalk = consumePosixOptions(effectiveWords, 1, {
    shortBoolChars: 'vVhPp',
    shortValueChars: 'cC',
    longBool: GIT_GLOBAL_LONG_BOOL_FLAGS,
    longValue: GIT_GLOBAL_LONG_VALUE_FLAGS,
    longOptionalValue: GIT_GLOBAL_LONG_OPT_VALUE_FLAGS,
    unknownOptionBehavior: 'skip_flag',
    onOption: (ev) => {
      if (ev.name === 'c') {
        const kv = ev.value ?? '';
        const key = kv.split('=')[0]?.trim() ?? '';
        if (DANGEROUS_GIT_CONFIG_KEY_REGEX.test(key)) {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git inline config override');
        }
        return;
      }
      if (ev.name === '--config-env') {
        acc.isCatastrophicOrSecretAccess = true;
        acc.isHighRisk = true;
        acc.reasons.add('Protected git config-env override');
        return;
      }
      if (ev.name === '--exec-path' && ev.value !== undefined) {
        acc.isCatastrophicOrSecretAccess = true;
        acc.isHighRisk = true;
        acc.reasons.add('Protected git exec-path override');
        return;
      }
      if (ev.name === '--git-dir') {
        acc.isCatastrophicOrSecretAccess = true;
        acc.isHighRisk = true;
        acc.reasons.add('Protected git-dir override');
        return;
      }
      if (ev.name === '--work-tree') {
        if (ev.value !== undefined && isOutsideWorkspaceShellPath(ev.value)) {
          acc.isHighRisk = true;
          acc.reasons.add('git --work-tree outside workspace');
        }
        return;
      }
      if (ev.name === 'C') {
        if (ev.value !== undefined && isOutsideWorkspaceShellPath(ev.value)) {
          acc.isHighRisk = true;
          acc.reasons.add('git -C outside workspace');
        }
      }
    },
  });

  const subcmdIdx = globalWalk.nextIndex;
  if (subcmdIdx >= effectiveWords.length) {
    return;
  }

  const subcmd = effectiveWords[subcmdIdx]!.value.toLowerCase();
  const subArgs = effectiveWords.slice(subcmdIdx + 1);

  // Step C: Git subcommand analysis.
  if (subcmd === 'config') {
    const firstLower = subArgs[0]?.value.toLowerCase();
    if (
      firstLower === 'set' ||
      firstLower === 'unset' ||
      firstLower === 'edit' ||
      firstLower === 'remove-section' ||
      firstLower === 'rename-section'
    ) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected git config mutation');
      return;
    }

    let hasReadOnlyFlag = firstLower === 'list' || firstLower === 'get';
    const startIdx = hasReadOnlyFlag ? 1 : 0;
    let mutated = false;

    const cfgWalk = consumePosixOptions(subArgs, startIdx, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'lez',
      shortValueChars: 'ft',
      longBool: GIT_CONFIG_LONG_BOOL_FLAGS,
      longValue: GIT_CONFIG_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (
          ev.name === 'e' ||
          ev.name === 'f' ||
          ev.name === '--edit' ||
          ev.name === '--file' ||
          ev.name === '--add' ||
          ev.name === '--replace-all' ||
          ev.name === '--unset' ||
          ev.name === '--unset-all' ||
          ev.name === '--remove-section' ||
          ev.name === '--rename-section' ||
          ev.name === '--comment' ||
          ev.name === '--append'
        ) {
          mutated = true;
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git config mutation');
          return 'stop';
        }
        if (
          ev.name === 'l' ||
          ev.name === '--list' ||
          ev.name === '--get' ||
          ev.name === '--get-all' ||
          ev.name === '--get-regexp' ||
          ev.name === '--get-urlmatch' ||
          ev.name === '--get-color' ||
          ev.name === '--get-colorbool'
        ) {
          hasReadOnlyFlag = true;
        }
        return;
      },
    });

    if (!mutated && !hasReadOnlyFlag && cfgWalk.positionals.length >= 2) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected git config mutation');
    }
    return;
  }

  if (subcmd === 'init') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'q',
      shortValueChars: 'b',
      longBool: GIT_INIT_LONG_BOOL_FLAGS,
      longValue: GIT_INIT_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_INIT_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--template' || ev.name === '--separate-git-dir') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git template injection');
        }
      },
    });
    return;
  }

  if (subcmd === 'clone') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'vqnls46',
      shortValueChars: 'jobuc',
      longBool: GIT_CLONE_LONG_BOOL_FLAGS,
      longValue: GIT_CLONE_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_CLONE_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--template' || ev.name === '--separate-git-dir') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git template injection');
          return;
        }
        if (ev.name === 'u' || ev.name === '--upload-pack') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git clone upload-pack override');
          return;
        }
        if (ev.name === 'c' || ev.name === '--config') {
          const kv = ev.value ?? '';
          const key = kv.split('=')[0]?.trim() ?? '';
          if (DANGEROUS_GIT_CONFIG_KEY_REGEX.test(key)) {
            acc.isCatastrophicOrSecretAccess = true;
            acc.isHighRisk = true;
            acc.reasons.add('Protected git clone inline config override');
          }
        }
      },
    });
    return;
  }

  if (subcmd === 'difftool') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'gdy',
      shortValueChars: 'tx',
      longBool: GIT_DIFFTOOL_LONG_BOOL_FLAGS,
      longValue: GIT_DIFFTOOL_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === 'x' || ev.name === '--extcmd') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git difftool extcmd override');
        }
      },
    });
    return;
  }

  if (subcmd === 'fetch' || subcmd === 'pull') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'vqnPpkuaf46t',
      shortValueChars: 'osX',
      shortOptionalValueChars: 'jrS',
      longBool: GIT_FETCH_PULL_LONG_BOOL_FLAGS,
      longValue: GIT_FETCH_PULL_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_FETCH_PULL_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--upload-pack') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git remote pack/exec override');
        }
      },
    });
    return;
  }

  if (subcmd === 'ls-remote') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'qtb',
      shortValueChars: 'o',
      longBool: GIT_LS_REMOTE_LONG_BOOL_FLAGS,
      longValue: GIT_LS_REMOTE_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--upload-pack') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git remote pack/exec override');
        }
      },
    });
    return;
  }

  if (subcmd === 'archive') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'vl',
      shortValueChars: 'o',
      longBool: GIT_ARCHIVE_LONG_BOOL_FLAGS,
      longValue: GIT_ARCHIVE_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--exec') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git remote pack/exec override');
        }
      },
    });
    return;
  }

  if (subcmd === 'send-pack') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'vqnf',
      longBool: GIT_SEND_PACK_LONG_BOOL_FLAGS,
      longValue: GIT_SEND_PACK_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_SEND_PACK_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--receive-pack' || ev.name === '--exec') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git remote pack/exec override');
        }
      },
    });
    // `git send-pack` updates remote refs exactly like `git push` (SPEC sec. 3.5: sensitive
    // network writes require approval). Apply the same baseline classification as `push`
    // while retaining the stronger override classification above.
    acc.isHighRisk = true;
    acc.reasons.add('git send-pack remote ref update');
    return;
  }

  if (subcmd === 'push') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'vqndfu46',
      shortValueChars: 'o',
      longBool: GIT_PUSH_LONG_BOOL_FLAGS,
      longValue: GIT_PUSH_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_PUSH_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--receive-pack' || ev.name === '--exec') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git remote pack/exec override');
        }
      },
    });
    acc.isHighRisk = true;
    acc.reasons.add('git push');
    return;
  }

  if (subcmd === 'grep') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'viwaIrEGFPnhHlLzocpWq',
      shortValueChars: 'CBAfem',
      shortOptionalValueChars: 'O',
      longBool: GIT_GREP_LONG_BOOL_FLAGS,
      longValue: GIT_GREP_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_GREP_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (
          (ev.name === 'O' || ev.name === '--open-files-in-pager') &&
          ev.value !== undefined &&
          !isSafeGitPagerValue(ev.value)
        ) {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git grep pager command override');
        }
      },
    });
    return;
  }

  if (subcmd === 'fetch-pack') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      longValue: GIT_FETCH_PACK_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--upload-pack' || ev.name === '--exec') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git remote pack/exec override');
        }
      },
    });
    return;
  }

  if (subcmd === 'send-email') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      longValue: GIT_SEND_EMAIL_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--sendmail-cmd' || ev.name === '--smtp-server') {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected git send-email command override');
        }
      },
    });
    return;
  }

  if (subcmd === 'filter-branch') {
    acc.isHighRisk = true;
    acc.reasons.add('git filter-branch');
    consumePosixOptions(subArgs, 0, {
      allowAbbreviatedLong: true,
      shortBoolChars: 'f',
      shortValueChars: 'd',
      longBool: GIT_FILTER_BRANCH_LONG_BOOL_FLAGS,
      longValue: GIT_FILTER_BRANCH_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (
          GIT_FILTER_BRANCH_SCRIPT_FLAGS.has(ev.name) &&
          ev.value !== undefined &&
          ev.value.trim().length > 0
        ) {
          acc.isHighRisk = true;
          acc.reasons.add('git filter-branch script execution');
          acc.queue.push({
            text: ev.value,
            depth: depth + 1,
            ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
          });
        }
      },
    });
    return;
  }

  if (subcmd === 'submodule' || subcmd === 'submodule--helper') {
    const preWalk = consumePosixOptions(subArgs, 0, {
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'q',
      longBool: GIT_SUBMODULE_PRE_LONG_BOOL_FLAGS,
      unknownOptionBehavior: 'skip_flag',
    });
    const action = subArgs[preWalk.nextIndex]?.value.toLowerCase();
    if (action === 'foreach') {
      acc.isHighRisk = true;
      acc.reasons.add('git submodule foreach');
      const foreachWalk = consumePosixOptions(subArgs, preWalk.nextIndex + 1, {
        allowAbbreviatedLong: true,
        allowGitNoPrefix: true,
        shortBoolChars: 'q',
        longBool: GIT_SUBMODULE_FOREACH_LONG_BOOL_FLAGS,
        unknownOptionBehavior: 'skip_flag',
      });
      const payloadWords = foreachWalk.positionals;
      if (payloadWords.length === 1) {
        const script = payloadWords[0]!.value.trim();
        if (script.length > 0) {
          acc.queue.push({
            text: script,
            depth: depth + 1,
            ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
          });
        }
      } else if (payloadWords.length > 1) {
        const subUnwrapped = unwrapCommandWrappers(payloadWords, effectiveEnv, acc.exportedEnvLatest);
        applyUnwrappedDiagnostics(subUnwrapped, acc);
        checkEffectiveWordsPatterns(subUnwrapped.effectiveEnv, subUnwrapped.effectiveWords, acc);
        analyzeEffectiveInvocation(
          subUnwrapped.effectiveEnv,
          subUnwrapped.effectiveWords,
          [],
          false,
          depth + 1,
          acc,
        );
      }
    }
    return;
  }

  if (subcmd === 'rebase') {
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'qvnfmia',
      shortValueChars: 'CxsX',
      shortOptionalValueChars: 'Sr',
      longBool: GIT_REBASE_LONG_BOOL_FLAGS,
      longValue: GIT_REBASE_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_REBASE_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === 'x' || ev.name === '--exec') {
          acc.isHighRisk = true;
          acc.reasons.add('git rebase --exec');
          if (ev.value !== undefined && ev.value.trim().length > 0) {
            acc.queue.push({
              text: ev.value,
              depth: depth + 1,
              ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
            });
          }
        }
      },
    });
    return;
  }

  if (subcmd === 'bisect') {
    if (subArgs[0]?.value.toLowerCase() === 'run') {
      const bisectRunWalk = consumePosixOptions(subArgs, 1, {
        allowAbbreviatedLong: true,
        allowGitNoPrefix: true,
        longOptionalValue: new Set<string>(['--reset-when-found']),
        unknownOptionBehavior: 'skip_flag',
      });
      const subWords = bisectRunWalk.positionals;
      if (subWords.length > 0) {
        const subUnwrapped = unwrapCommandWrappers(subWords, effectiveEnv, acc.exportedEnvLatest);
        applyUnwrappedDiagnostics(subUnwrapped, acc);
        checkEffectiveWordsPatterns(subUnwrapped.effectiveEnv, subUnwrapped.effectiveWords, acc);
        analyzeEffectiveInvocation(
          subUnwrapped.effectiveEnv,
          subUnwrapped.effectiveWords,
          [],
          false,
          depth + 1,
          acc,
        );
      }
    }
    return;
  }

  if (subcmd === 'reset') {
    let hasHard = false;
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'qpN',
      shortValueChars: 'U',
      longBool: GIT_RESET_LONG_BOOL_FLAGS,
      longValue: GIT_RESET_LONG_VALUE_FLAGS,
      longOptionalValue: GIT_RESET_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === '--hard') {
          hasHard = true;
        }
      },
    });
    if (hasHard) {
      acc.isHighRisk = true;
      acc.reasons.add('git reset --hard');
    }
    return;
  }

  if (subcmd === 'clean') {
    let hasForceOrDir = false;
    consumePosixOptions(subArgs, 0, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      allowGitNoPrefix: true,
      shortBoolChars: 'qnfidxX',
      shortValueChars: 'e',
      longBool: GIT_CLEAN_LONG_BOOL_FLAGS,
      longValue: GIT_CLEAN_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === 'f' || ev.name === 'd' || ev.name === '--force') {
          hasForceOrDir = true;
        }
      },
    });
    if (hasForceOrDir) {
      acc.isHighRisk = true;
      acc.reasons.add('git clean -f/-d');
    }
    return;
  }

  if (subcmd === 'checkout') {
    const ddIdx = subArgs.findIndex((w) => w.value === '--');
    if (ddIdx >= 0 && subArgs.slice(ddIdx + 1).some((w) => w.value === '.')) {
      acc.isHighRisk = true;
      acc.reasons.add('git checkout -- .');
    }
  }
}

function analyzeWriteTarget(
  target: string,
  hasUnquotedBrace: boolean,
  acc: AnalysisAccumulator,
): void {
  const trimmed = target.trim();
  if (trimmed.length === 0 || trimmed === '/dev/null' || trimmed === '-') {
    return;
  }

  let candidates: readonly string[] = [trimmed];
  if (hasUnquotedBrace && trimmed.includes('{') && trimmed.includes('}')) {
    const expanded = expandBraceAlternatives(trimmed);
    if (expanded.overflow) {
      acc.isHighRisk = true;
      acc.reasons.add('write redirect with excessive brace expansion');
      if (
        couldOverflowBraceSpellGitMetadata(trimmed) ||
        trimmed.includes('/') ||
        trimmed.includes('~')
      ) {
        acc.isCatastrophicOrSecretAccess = true;
      }
      return;
    }
    candidates = expanded.values;
  }

  for (const rawCandidate of candidates) {
    const cand = rawCandidate.trim();
    if (cand.length === 0 || cand === '/dev/null' || cand === '-') {
      continue;
    }
    const normCand = path.posix.normalize(cand.replace(/\\/g, '/'));
    if (isGitMetadataPath(cand) || isGitMetadataPath(normCand)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected .git metadata write redirect');
      continue;
    }
    for (const view of cand === normCand ? [cand] : [cand, normCand]) {
      for (const entry of SECRET_AND_CATASTROPHIC_PATTERNS) {
        if (entry.pattern.test(view)) {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add(entry.label);
        }
      }
    }
    if (isOutsideWorkspaceShellPath(cand) || isOutsideWorkspaceShellPath(normCand)) {
      acc.isHighRisk = true;
      acc.reasons.add('write redirect outside workspace');
    }
  }
}

function analyzeRedirectsAndTee(
  redirects: readonly ParsedRedirect[],
  effectiveWords: readonly ShellWordToken[],
  acc: AnalysisAccumulator,
): void {
  for (const redir of redirects) {
    if (redir.target === null) {
      continue;
    }
    const isWriteRedirect =
      WRITE_REDIRECT_OPS.has(redir.op) ||
      (redir.op === '>&' && redir.fd === '' && !/^(?:\d+|-)$/.test(redir.target.trim()));
    if (isWriteRedirect) {
      analyzeWriteTarget(redir.target, redir.targetHasUnquotedBrace, acc);
    }
  }

  if (effectiveWords.length === 0) {
    return;
  }
  const base = path.posix.basename(effectiveWords[0]!.value).toLowerCase();
  if (base !== 'tee') {
    return;
  }

  const walk = consumePosixOptions(effectiveWords, 1, {
    allowInterleavedOptions: true,
    allowAbbreviatedLong: true,
    shortBoolChars: 'aip',
    longBool: TEE_LONG_BOOL_FLAGS,
    longOptionalValue: TEE_LONG_OPT_VALUE_FLAGS,
    unknownOptionBehavior: 'skip_flag',
  });
  for (const targetTok of walk.positionals) {
    analyzeWriteTarget(targetTok.value, targetTok.hasUnquotedBrace, acc);
  }
}

function analyzeEffectiveInvocation(
  effectiveEnv: readonly ParsedAssignment[],
  effectiveWords: readonly ShellWordToken[],
  redirects: readonly ParsedRedirect[],
  pipedFromPrevious: boolean,
  depth: number,
  acc: AnalysisAccumulator,
): void {
  // Shared budget across queued scripts and direct nested child-argv dispatches (fail closed).
  if (acc.budgetExhausted) {
    return;
  }
  acc.analyzedInvocations += 1;
  if (acc.analyzedInvocations > MAX_ANALYZED_SUBCOMMANDS) {
    acc.budgetExhausted = true;
    acc.isHighRisk = true;
    acc.isCatastrophicOrSecretAccess = true;
    acc.reasons.add('Shell analysis subcommand complexity limit exceeded');
    return;
  }
  if (depth > MAX_SHELL_RECURSION_DEPTH) {
    acc.budgetExhausted = true;
    acc.isHighRisk = true;
    acc.isCatastrophicOrSecretAccess = true;
    acc.reasons.add('Shell analysis recursion depth limit exceeded');
    return;
  }

  // Always analyze git env vars + git subcommands.
  analyzeGitCommand(effectiveEnv, effectiveWords, depth, acc);
  // Always analyze redirects and tee.
  analyzeRedirectsAndTee(redirects, effectiveWords, acc);

  if (effectiveWords.length === 0) {
    return;
  }

  const effectiveBase = path.posix.basename(effectiveWords[0]!.value).toLowerCase();

  // `rm` analysis.
  const rmCheck = analyzeRmWords(effectiveWords);
  if (rmCheck.isCatastrophicTarget) {
    acc.isCatastrophicOrSecretAccess = true;
    acc.isHighRisk = true;
    acc.reasons.add('Destructive rm targeting root, home, system, or parent directory');
  } else if (rmCheck.isRecursiveForce) {
    acc.isHighRisk = true;
    acc.reasons.add('recursive forced deletion (rm -rf)');
  }

  // `su` / `runuser` privilege escalation + `-c`/`--command`/`--session-command` & `-u` payload extraction.
  if (effectiveBase === 'su' || effectiveBase === 'runuser') {
    acc.isHighRisk = true;
    acc.reasons.add('privilege escalation');
    if (effectiveBase === 'su') {
      consumePosixOptions(effectiveWords, 1, {
        allowInterleavedOptions: true,
        allowAbbreviatedLong: true,
        singleDashMode: 'flag',
        shortBoolChars: 'flmpPhV',
        shortValueChars: 'cgGsw',
        longBool: SU_LONG_BOOL_FLAGS,
        longValue: SU_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (
            (ev.name === 'c' || ev.name === '--command' || ev.name === '--session-command') &&
            ev.value !== undefined &&
            ev.value.trim().length > 0
          ) {
            acc.queue.push({
              text: ev.value,
              depth: depth + 1,
              ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
            });
          }
        },
      });
    } else {
      let hasRunuserUserFlag = false;
      let queuedRunuserCmd = false;
      const runuserPrefixWalk = consumePosixOptions(effectiveWords, 1, {
        allowInterleavedOptions: false,
        allowAbbreviatedLong: true,
        singleDashMode: 'flag',
        shortBoolChars: 'flmpPhV',
        shortValueChars: 'cgGswu',
        longBool: SU_LONG_BOOL_FLAGS,
        longValue: RUNUSER_LONG_VALUE_FLAGS,
        unknownOptionBehavior: 'skip_flag',
        onOption: (ev) => {
          if (ev.name === 'u' || ev.name === '--user') {
            hasRunuserUserFlag = true;
          }
          if (
            (ev.name === 'c' || ev.name === '--command' || ev.name === '--session-command') &&
            ev.value !== undefined &&
            ev.value.trim().length > 0
          ) {
            queuedRunuserCmd = true;
            acc.queue.push({
              text: ev.value,
              depth: depth + 1,
              ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
            });
          }
        },
      });
      if (hasRunuserUserFlag) {
        const payloadWords = runuserPrefixWalk.positionals;
        if (payloadWords.length > 0) {
          const subUnwrapped = unwrapCommandWrappers(payloadWords, effectiveEnv, acc.exportedEnvLatest);
          applyUnwrappedDiagnostics(subUnwrapped, acc);
          checkEffectiveWordsPatterns(subUnwrapped.effectiveEnv, subUnwrapped.effectiveWords, acc);
          analyzeEffectiveInvocation(
            subUnwrapped.effectiveEnv,
            subUnwrapped.effectiveWords,
            [],
            false,
            depth + 1,
            acc,
          );
        }
      } else if (!queuedRunuserCmd) {
        consumePosixOptions(effectiveWords, 1, {
          allowInterleavedOptions: true,
          allowAbbreviatedLong: true,
          singleDashMode: 'flag',
          shortBoolChars: 'flmpPhV',
          shortValueChars: 'cgGswu',
          longBool: SU_LONG_BOOL_FLAGS,
          longValue: RUNUSER_LONG_VALUE_FLAGS,
          unknownOptionBehavior: 'skip_flag',
          onOption: (ev) => {
            if (
              (ev.name === 'c' || ev.name === '--command' || ev.name === '--session-command') &&
              ev.value !== undefined &&
              ev.value.trim().length > 0
            ) {
              acc.queue.push({
                text: ev.value,
                depth: depth + 1,
                ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
              });
            }
          },
        });
      }
    }
  }

  // `script -c` / `--command` inline shell execution.
  if (effectiveBase === 'script') {
    consumePosixOptions(effectiveWords, 1, {
      allowInterleavedOptions: true,
      allowAbbreviatedLong: true,
      shortBoolChars: 'aefqhV',
      shortValueChars: 'IOBTmcEo',
      shortOptionalValueChars: 't',
      longBool: SCRIPT_LONG_BOOL_FLAGS,
      longValue: SCRIPT_LONG_VALUE_FLAGS,
      longOptionalValue: SCRIPT_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (
          (ev.name === 'c' || ev.name === '--command') &&
          ev.value !== undefined &&
          ev.value.trim().length > 0
        ) {
          acc.isHighRisk = true;
          acc.reasons.add('inline shell execution (script -c)');
          acc.queue.push({
            text: ev.value,
            depth: depth + 1,
            ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
          });
        }
      },
    });
  }

  // `watch` command execution (via `sh -c` by default, or direct exec with `-x`/`--exec`).
  if (effectiveBase === 'watch') {
    let hasExec = false;
    const watchWalk = consumePosixOptions(effectiveWords, 1, {
      allowInterleavedOptions: false,
      allowAbbreviatedLong: true,
      shortBoolChars: 'bcCegprtwxhv',
      shortValueChars: 'qn',
      shortOptionalValueChars: 'd',
      longBool: WATCH_LONG_BOOL_FLAGS,
      longValue: WATCH_LONG_VALUE_FLAGS,
      longOptionalValue: WATCH_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === 'x' || ev.name === '--exec') {
          hasExec = true;
        }
      },
    });
    if (watchWalk.positionals.length > 0) {
      if (hasExec) {
        const subUnwrapped = unwrapCommandWrappers(
          watchWalk.positionals,
          effectiveEnv,
          acc.exportedEnvLatest,
        );
        applyUnwrappedDiagnostics(subUnwrapped, acc);
        checkEffectiveWordsPatterns(subUnwrapped.effectiveEnv, subUnwrapped.effectiveWords, acc);
        analyzeEffectiveInvocation(
          subUnwrapped.effectiveEnv,
          subUnwrapped.effectiveWords,
          [],
          false,
          depth + 1,
          acc,
        );
      } else {
        const payload = watchWalk.positionals
          .map((w) => w.value)
          .join(' ')
          .trim();
        if (payload.length > 0) {
          acc.queue.push({
            text: payload,
            depth: depth + 1,
            ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
          });
        }
      }
    }
  }

  // `eval` dynamic payload extraction.
  if (effectiveBase === 'eval') {
    acc.isHighRisk = true;
    acc.reasons.add('dynamic shell eval');
    const rest = effectiveWords.slice(1);
    const startAt = rest[0]?.value === '--' ? 1 : 0;
    const payload = rest
      .slice(startAt)
      .map((w) => w.value)
      .join(' ')
      .trim();
    if (payload.length > 0) {
      acc.queue.push({
        text: payload,
        depth: depth + 1,
        ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
      });
    }
  }

  // Inline `<shell> -c/+c/--command <script>`, `<<< <script>`, and `<<` heredoc.
  if (SHELL_EXECUTABLES.has(effectiveBase)) {
    let sawDashC = false;
    let explicitCommand: string | null = null;
    const shellWalk = consumePosixOptions(effectiveWords, 1, {
      shortClusterMode: 'shell_operands',
      shortValueChars: 'oO',
      allowPlusPrefix: true,
      singleDashMode: 'end_of_options',
      longBool: SHELL_LONG_BOOL_FLAGS,
      longValue: SHELL_LONG_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      onOption: (ev) => {
        if (ev.name === 'c') {
          sawDashC = true;
        } else if (ev.name === '--command') {
          sawDashC = true;
          if (ev.value !== undefined) {
            explicitCommand = ev.value;
          }
        }
      },
    });

    const scriptArg =
      explicitCommand ?? (sawDashC ? shellWalk.positionals[0]?.value ?? null : null);

    if (sawDashC) {
      acc.isHighRisk = true;
      acc.reasons.add('inline shell execution (-c)');
      if (scriptArg !== null && scriptArg.trim().length > 0) {
        acc.queue.push({
          text: scriptArg,
          depth: depth + 1,
          ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
        });
      }
    }

    for (const redir of redirects) {
      if (redir.op === '<<<') {
        acc.isHighRisk = true;
        acc.reasons.add('inline shell execution (here-string)');
        if (redir.target !== null && redir.target.trim().length > 0) {
          acc.queue.push({
            text: redir.target,
            depth: depth + 1,
            ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
          });
        }
      } else if (redir.op === '<<' || redir.op === '<<-') {
        acc.isHighRisk = true;
        acc.reasons.add('inline shell execution (heredoc)');
        if (redir.heredocBody !== null && redir.heredocBody.trim().length > 0) {
          acc.queue.push({
            text: redir.heredocBody,
            depth: depth + 1,
            ...(effectiveEnv.length > 0 ? { inheritedEnv: effectiveEnv } : {}),
          });
        }
      }
    }
  } else if (SHELL_AND_INTERPRETER_EXECUTABLES.has(effectiveBase)) {
    for (const redir of redirects) {
      const body = redir.op === '<<<' ? redir.target : redir.op === '<<' || redir.op === '<<-' ? redir.heredocBody : null;
      if (body !== null && body.trim().length > 0) {
        for (const entry of SECRET_AND_CATASTROPHIC_PATTERNS) {
          if (entry.pattern.test(body)) {
            acc.isCatastrophicOrSecretAccess = true;
            acc.isHighRisk = true;
            acc.reasons.add(entry.label);
          }
        }
        if (isGitMetadataPath(body) || /(?:^|[\s'"`(])\.git(?:[\\/]|$)/i.test(body)) {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected .git metadata command reference');
        }
      }
    }
  }

  // Pipe into shell or interpreter.
  if (pipedFromPrevious && SHELL_AND_INTERPRETER_EXECUTABLES.has(effectiveBase)) {
    acc.isHighRisk = true;
    acc.reasons.add('pipe execution into shell or interpreter');
  }

  // `xargs` unwrapper via universal consumePosixOptions.
  if (effectiveBase === 'xargs') {
    const xargsWalk = consumePosixOptions(effectiveWords, 1, {
      allowAbbreviatedLong: true,
      shortBoolChars: '0oprtvx',
      shortValueChars: 'adEILnPs',
      shortOptionalValueChars: 'eil',
      longBool: XARGS_LONG_BOOL_FLAGS,
      longValue: XARGS_LONG_VALUE_FLAGS,
      longOptionalValue: XARGS_LONG_OPT_VALUE_FLAGS,
      unknownOptionBehavior: 'skip_flag',
      customMatcher: (w, i) => {
        // GNU xargs `--max-lines` is optional_argument (so `--max-lines rm -rf /` runs `rm`),
        // while POSIX/legacy usage `--max-lines 1 rm -rf /` passes a numeric count next word.
        const a = w[i]!.value;
        if (
          a.startsWith('--max-l') &&
          !a.includes('=') &&
          '--max-lines'.startsWith(a) &&
          i + 1 < w.length &&
          /^\d+$/.test(w[i + 1]!.value)
        ) {
          return { consumed: 2 };
        }
        return null;
      },
    });
    const subWords = xargsWalk.positionals;
    if (subWords.length > 0) {
      const subUnwrapped = unwrapCommandWrappers(subWords, effectiveEnv, acc.exportedEnvLatest);
      applyUnwrappedDiagnostics(subUnwrapped, acc);
      checkEffectiveWordsPatterns(subUnwrapped.effectiveEnv, subUnwrapped.effectiveWords, acc);
      if (subUnwrapped.effectiveWords.length > 0) {
        const subBase = path.posix.basename(subUnwrapped.effectiveWords[0]!.value).toLowerCase();
        if (pipedFromPrevious && (SHELL_AND_INTERPRETER_EXECUTABLES.has(subBase) || subBase === 'rm')) {
          acc.isHighRisk = true;
          acc.reasons.add('xargs execution into shell or rm');
        }
        analyzeEffectiveInvocation(
          subUnwrapped.effectiveEnv,
          subUnwrapped.effectiveWords,
          [],
          false,
          depth + 1,
          acc,
        );
      }
    }
  }

  // Predicate-aware `find` walker (`-exec`/`-execdir`/`-ok`/`-okdir`, `-fprintf`/`-fprint`/`-fprint0`/`-fls`, `-delete`).
  if (effectiveBase === 'find') {
    const findRoots: ShellWordToken[] = [];
    let sawFiles0From = false;
    let j = 1;
    // Skip leading GNU find options (`-H`, `-L`, `-P`, `-O<n>`, `-D <debug>`, `--`).
    while (j < effectiveWords.length) {
      const arg = effectiveWords[j]!.value;
      if (arg === '--') {
        j += 1;
        break;
      }
      if (arg === '-H' || arg === '-L' || arg === '-P' || /^-O\d+$/.test(arg)) {
        j += 1;
        continue;
      }
      if (arg === '-D') {
        j += 2;
        continue;
      }
      break;
    }
    while (j < effectiveWords.length) {
      const tok = effectiveWords[j]!;
      const arg = tok.value;
      if (arg.startsWith('-') || arg === '!' || arg === '(') {
        break;
      }
      findRoots.push(tok);
      j += 1;
    }

    for (; j < effectiveWords.length; j += 1) {
      const arg = effectiveWords[j]!.value;
      if (arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir') {
        const allowPlusTerminator = arg === '-exec' || arg === '-execdir';
        let endIdx = j + 1;
        while (endIdx < effectiveWords.length) {
          const curVal = effectiveWords[endIdx]!.value;
          if (curVal === ';') {
            break;
          }
          // POSIX/GNU find: `+` only terminates `-exec`/`-execdir` when immediately preceded by `{}`.
          if (
            allowPlusTerminator &&
            curVal === '+' &&
            endIdx > j + 1 &&
            effectiveWords[endIdx - 1]!.value === '{}'
          ) {
            break;
          }
          endIdx += 1;
        }
        const rawSubWords = effectiveWords.slice(j + 1, endIdx);
        // Substitute exact AND embedded `{}` placeholders with `findRoots` so `find / -exec rm -rf {} \;`,
        // `find /etc -exec rm -f {}/passwd \;`, and `find / -maxdepth 0 -exec rm -f {}etc/passwd \;`
        // evaluate against the actual target paths.
        const subWords: ShellWordToken[] = [];
        for (const sw of rawSubWords) {
          if (sw.value.includes('{}') && findRoots.length > 0) {
            for (const r of findRoots) {
              const substituted = sw.value === '{}' ? r.value : sw.value.replaceAll('{}', r.value);
              subWords.push({
                ...sw,
                value: substituted,
                hasUnquotedBrace: sw.hasUnquotedBrace || r.hasUnquotedBrace,
              });
            }
          } else {
            subWords.push(sw);
          }
        }
        if (subWords.length > 0) {
          const subUnwrapped = unwrapCommandWrappers(subWords, effectiveEnv, acc.exportedEnvLatest);
          applyUnwrappedDiagnostics(subUnwrapped, acc);
          checkEffectiveWordsPatterns(subUnwrapped.effectiveEnv, subUnwrapped.effectiveWords, acc);
          analyzeEffectiveInvocation(
            subUnwrapped.effectiveEnv,
            subUnwrapped.effectiveWords,
            [],
            false,
            depth + 1,
            acc,
          );
        }
        j = endIdx;
      } else if (arg === '-fprintf') {
        const outTok = effectiveWords[j + 1];
        if (outTok !== undefined) {
          analyzeWriteTarget(outTok.value, outTok.hasUnquotedBrace, acc);
        }
        j += 2;
      } else if (FIND_ONE_ARG_PREDICATES.has(arg) || /^-newer[aBcm][aBcmt]$/.test(arg)) {
        if (arg === '-files0-from') {
          sawFiles0From = true;
        }
        if (FIND_WRITE_FILE_ONE_ARG.has(arg)) {
          const outTok = effectiveWords[j + 1];
          if (outTok !== undefined) {
            analyzeWriteTarget(outTok.value, outTok.hasUnquotedBrace, acc);
          }
        }
        j += 1;
      } else if (arg === '-delete') {
        if (sawFiles0From || findRoots.some((r) => isCatastrophicRmTarget(r.value))) {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Destructive find -delete targeting critical/parent/.git path');
        }
      }
    }
  }
}

function checkEffectiveWordsPatterns(
  effectiveEnv: readonly ParsedAssignment[],
  effectiveWords: readonly ShellWordToken[],
  acc: AnalysisAccumulator,
): void {
  for (const env of effectiveEnv) {
    if (isGitMetadataPath(env.value)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected .git metadata command reference');
    }
  }
  for (const word of effectiveWords) {
    if (matchesGitMetadataPathWithBraces(word.value, word.hasUnquotedBrace)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected .git metadata command reference');
    } else {
      const eqIdx = word.value.indexOf('=');
      if (
        eqIdx > 0 &&
        matchesGitMetadataPathWithBraces(word.value.slice(eqIdx + 1), word.hasUnquotedBrace)
      ) {
        acc.isCatastrophicOrSecretAccess = true;
        acc.isHighRisk = true;
        acc.reasons.add('Protected .git metadata command reference');
      }
    }
  }

  const effectiveParts: string[] = [];
  for (const env of effectiveEnv) {
    effectiveParts.push(`${env.name}=${env.value}`);
  }
  for (const w of effectiveWords) {
    effectiveParts.push(w.value);
  }
  const effectiveSegment = effectiveParts.join(' ');
  if (effectiveSegment.length === 0) {
    return;
  }
  for (const entry of SECRET_AND_CATASTROPHIC_PATTERNS) {
    if (entry.pattern.test(effectiveSegment)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add(entry.label);
    }
  }
  for (const entry of HIGH_RISK_COMMAND_PATTERNS) {
    if (entry.pattern.test(effectiveSegment)) {
      acc.isHighRisk = true;
      acc.reasons.add(entry.label);
    }
  }
}

function checkTokenAndSegmentPatterns(
  cmd: ParsedSimpleCommand,
  expandedWords: readonly ShellWordToken[],
  effectiveEnv: readonly ParsedAssignment[],
  effectiveWords: readonly ShellWordToken[],
  acc: AnalysisAccumulator,
): void {
  // Check deobfuscated words, expanded words, effective words, env values, and redirect targets
  // for `.git` metadata references (including bounded brace expansion on unquoted brace tokens).
  for (const env of effectiveEnv) {
    if (isGitMetadataPath(env.value)) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected .git metadata command reference');
    }
  }
  const checkWordList = (wordList: readonly ShellWordToken[]): void => {
    for (const word of wordList) {
      if (matchesGitMetadataPathWithBraces(word.value, word.hasUnquotedBrace)) {
        acc.isCatastrophicOrSecretAccess = true;
        acc.isHighRisk = true;
        acc.reasons.add('Protected .git metadata command reference');
      } else {
        const eqIdx = word.value.indexOf('=');
        if (
          eqIdx > 0 &&
          matchesGitMetadataPathWithBraces(word.value.slice(eqIdx + 1), word.hasUnquotedBrace)
        ) {
          acc.isCatastrophicOrSecretAccess = true;
          acc.isHighRisk = true;
          acc.reasons.add('Protected .git metadata command reference');
        }
      }
    }
  };
  checkWordList(cmd.words);
  if (expandedWords !== cmd.words) {
    checkWordList(expandedWords);
  }
  checkWordList(effectiveWords);
  for (const redir of cmd.redirects) {
    if (
      redir.target !== null &&
      matchesGitMetadataPathWithBraces(redir.target, redir.targetHasUnquotedBrace)
    ) {
      acc.isCatastrophicOrSecretAccess = true;
      acc.isHighRisk = true;
      acc.reasons.add('Protected .git metadata command reference');
    }
  }

  const deobfuscatedParts: string[] = [];
  for (const env of effectiveEnv) {
    deobfuscatedParts.push(`${env.name}=${env.value}`);
  }
  for (const w of expandedWords) {
    deobfuscatedParts.push(w.value);
  }
  for (const r of cmd.redirects) {
    deobfuscatedParts.push(r.target !== null ? `${r.fd}${r.op}${r.target}` : `${r.fd}${r.op}`);
  }
  const deobfuscatedSegment = deobfuscatedParts.join(' ');

  const effectiveParts: string[] = [];
  for (const env of effectiveEnv) {
    effectiveParts.push(`${env.name}=${env.value}`);
  }
  for (const w of effectiveWords) {
    effectiveParts.push(w.value);
  }
  for (const r of cmd.redirects) {
    effectiveParts.push(r.target !== null ? `${r.fd}${r.op}${r.target}` : `${r.fd}${r.op}`);
  }
  const effectiveSegment = effectiveParts.join(' ');

  for (const view of [cmd.rawText, deobfuscatedSegment, effectiveSegment]) {
    for (const entry of SECRET_AND_CATASTROPHIC_PATTERNS) {
      if (entry.pattern.test(view)) {
        acc.isCatastrophicOrSecretAccess = true;
        acc.isHighRisk = true;
        acc.reasons.add(entry.label);
      }
    }
    for (const entry of HIGH_RISK_COMMAND_PATTERNS) {
      if (entry.pattern.test(view)) {
        acc.isHighRisk = true;
        acc.reasons.add(entry.label);
      }
    }
  }
}

/**
 * Inspects a POSIX shell command using a bounded-depth quote-aware lexer and recursive
 * segment analyzer (handling quotes, escapes, ANSI-C `$'...'`, POSIX heredocs `<<`/`<<-`,
 * balanced `$(...)`/backticks, `<(...)`/`>(...)`, `>|`/FD redirects, subshells, wrapper prefixes
 * & GNU `env -S` in-place splicing, `eval`, `<shell> -c/+c`, `xargs`, predicate-aware `find`,
 * `rm`, bounded brace expansion across command/flag/target tokens, abbreviated long options,
 * `git` global/subcommand options & cross-segment `GIT_*`/`PAGER`/`EDITOR` env vars, and `tee`).
 */
export function detectDangerousCommand(command: string | undefined): DangerousCommandAssessment {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return {
      isHighRisk: true,
      isCatastrophicOrSecretAccess: false,
      reasons: ['Empty or missing shell command'],
    };
  }

  const acc: AnalysisAccumulator = {
    isHighRisk: false,
    isCatastrophicOrSecretAccess: false,
    reasons: new Set<string>(),
    queue: [{ text: command, depth: 0 }],
    scriptVars: new Map<string, ParsedAssignment>(),
    exportedEnvLatest: new Map<string, ParsedAssignment>(),
    exportedEnvHistory: [],
    allExportEnabled: false,
    analyzedInvocations: 0,
    budgetExhausted: false,
  };

  let analyzedSubcommands = 0;

  while (acc.queue.length > 0) {
    if (acc.budgetExhausted) {
      break;
    }
    const item = acc.queue.shift()!;
    if (item.depth > MAX_SHELL_RECURSION_DEPTH) {
      acc.isHighRisk = true;
      acc.isCatastrophicOrSecretAccess = true;
      acc.reasons.add('Shell analysis recursion depth limit exceeded');
      break;
    }

    const lexed = lexPosixShell(item.text);
    if (lexed.hasCommandSubstitution) {
      acc.isHighRisk = true;
      acc.reasons.add('shell command substitution');
    }
    if (lexed.hasProcessSubstitution) {
      acc.isHighRisk = true;
      acc.reasons.add('shell process substitution');
    }
    const itemInheritedEnv = item.inheritedEnv ?? [];
    for (const embedded of lexed.embeddedCommands) {
      if (embedded.trim().length > 0) {
        acc.queue.push({
          text: embedded,
          depth: item.depth + 1,
          ...(itemInheritedEnv.length > 0 ? { inheritedEnv: itemInheritedEnv } : {}),
        });
      }
    }

    const simpleCommands = parseSimpleCommands(
      lexed.tokens,
      item.text,
      item.initialPiped === true,
    );
    const analyzedCmds: Array<{
      readonly cmd: ParsedSimpleCommand;
      readonly unwrapped: UnwrappedCommand;
      readonly isDirectShell: boolean;
      readonly isShellConsumer: boolean;
    }> = [];

    for (const cmd of simpleCommands) {
      analyzedSubcommands += 1;
      if (analyzedSubcommands > MAX_ANALYZED_SUBCOMMANDS || acc.budgetExhausted) {
        acc.isHighRisk = true;
        acc.isCatastrophicOrSecretAccess = true;
        acc.budgetExhausted = true;
        acc.reasons.add('Shell analysis subcommand complexity limit exceeded');
        break;
      }

      const braceExpanded = expandCommandWordsBraces(cmd.words);
      if (braceExpanded.commandPositionOverflow) {
        acc.isHighRisk = true;
        acc.isCatastrophicOrSecretAccess = true;
        acc.reasons.add('Excessive brace expansion in command position');
      } else if (braceExpanded.overflow) {
        const firstBase =
          braceExpanded.words.length > 0
            ? path.posix.basename(braceExpanded.words[0]!.value).toLowerCase()
            : '';
        if (firstBase !== 'echo' && firstBase !== 'printf') {
          acc.isHighRisk = true;
          acc.reasons.add('Excessive brace expansion in command arguments');
          if (
            braceExpanded.optionLikeOverflow ||
            braceExpanded.pathOrSecretLikeOverflow ||
            BRACE_OVERFLOW_SENSITIVE_COMMANDS.has(firstBase)
          ) {
            acc.isCatastrophicOrSecretAccess = true;
          }
        }
      }

      const initialEnvForCmd =
        itemInheritedEnv.length > 0
          ? [...itemInheritedEnv, ...cmd.envAssignments]
          : cmd.envAssignments;
      const unwrapped = unwrapCommandWrappers(
        braceExpanded.words,
        initialEnvForCmd,
        acc.exportedEnvLatest,
      );
      applyUnwrappedDiagnostics(unwrapped, acc);
      updateScriptEnvState(cmd.envAssignments, unwrapped.effectiveWords, acc);

      checkTokenAndSegmentPatterns(
        cmd,
        braceExpanded.words,
        unwrapped.effectiveEnv,
        unwrapped.effectiveWords,
        acc,
      );
      analyzeEffectiveInvocation(
        unwrapped.effectiveEnv,
        unwrapped.effectiveWords,
        cmd.redirects,
        cmd.pipedFromPrevious,
        item.depth,
        acc,
      );

      const effBase =
        unwrapped.effectiveWords.length > 0
          ? path.posix.basename(unwrapped.effectiveWords[0]!.value).toLowerCase()
          : '';
      const isDirectShell = SHELL_EXECUTABLES.has(effBase);
      let isShellConsumer =
        SHELL_AND_INTERPRETER_EXECUTABLES.has(effBase) ||
        effBase === 'eval' ||
        effBase === 'source' ||
        effBase === '.';
      if (!isShellConsumer && effBase === 'xargs') {
        const xargsWalk = consumePosixOptions(unwrapped.effectiveWords, 1, {
          allowAbbreviatedLong: true,
          shortBoolChars: '0oprtvx',
          shortValueChars: 'adEILnPs',
          shortOptionalValueChars: 'eil',
          longBool: XARGS_LONG_BOOL_FLAGS,
          longValue: XARGS_LONG_VALUE_FLAGS,
          longOptionalValue: XARGS_LONG_OPT_VALUE_FLAGS,
          unknownOptionBehavior: 'skip_flag',
        });
        if (xargsWalk.positionals.length > 0) {
          const subUnwrapped = unwrapCommandWrappers(
            xargsWalk.positionals,
            unwrapped.effectiveEnv,
            acc.exportedEnvLatest,
          );
          if (subUnwrapped.effectiveWords.length > 0) {
            const subBase = path.posix.basename(subUnwrapped.effectiveWords[0]!.value).toLowerCase();
            isShellConsumer = SHELL_AND_INTERPRETER_EXECUTABLES.has(subBase);
          }
        }
      }
      analyzedCmds.push({ cmd, unwrapped, isDirectShell, isShellConsumer });
      if (acc.budgetExhausted) {
        break;
      }
    }

    if (acc.budgetExhausted) {
      break;
    }

    const enqueueHeredocRedirects = (
      redirects: readonly ParsedRedirect[],
      inheritedEnv: readonly ParsedAssignment[],
      reason: string,
    ): void => {
      for (const redir of redirects) {
        if (redir.op === '<<<') {
          acc.isHighRisk = true;
          acc.reasons.add(reason);
          if (redir.target !== null && redir.target.trim().length > 0) {
            acc.queue.push({
              text: redir.target,
              depth: item.depth + 1,
              ...(inheritedEnv.length > 0 ? { inheritedEnv } : {}),
            });
          }
        } else if (redir.op === '<<' || redir.op === '<<-') {
          acc.isHighRisk = true;
          acc.reasons.add(reason);
          if (redir.heredocBody !== null && redir.heredocBody.trim().length > 0) {
            acc.queue.push({
              text: redir.heredocBody,
              depth: item.depth + 1,
              ...(inheritedEnv.length > 0 ? { inheritedEnv } : {}),
            });
          }
        }
      }
    };

    // Pass 2a: Trailing compound-command heredoc/here-string redirects (`( sh ) <<'EOF'`,
    // `{ sh; } <<< '...'`, `if true; then sh; fi <<'EOF'`, `for ...; do sh; done <<'EOF'`,
    // `case ... in ...) sh ;; esac <<'EOF'`) attach to an empty-word or closing-keyword slice.
    let sawEarlierShellConsumer = false;
    const earlierShellEnvs: ParsedAssignment[] = [];
    for (const entry of analyzedCmds) {
      if (entry.isShellConsumer) {
        sawEarlierShellConsumer = true;
        earlierShellEnvs.push(...entry.unwrapped.effectiveEnv);
      }
      const effWords = entry.unwrapped.effectiveWords;
      const isTrailingCompoundRedirectSlice =
        effWords.length === 0 ||
        (effWords.length === 1 &&
          effWords[0]!.raw === effWords[0]!.value &&
          (effWords[0]!.value === 'fi' ||
            effWords[0]!.value === 'done' ||
            effWords[0]!.value === 'esac' ||
            effWords[0]!.value === '}'));
      if (
        isTrailingCompoundRedirectSlice &&
        sawEarlierShellConsumer &&
        entry.cmd.redirects.some((r) => r.op === '<<' || r.op === '<<-' || r.op === '<<<')
      ) {
        enqueueHeredocRedirects(
          entry.cmd.redirects,
          [...earlierShellEnvs, ...entry.unwrapped.effectiveEnv],
          'compound command heredoc/here-string into shell or interpreter',
        );
      }
    }

    // Pass 2b: Pipeline-connected heredoc/here-string fed into a downstream shell/interpreter
    // (`cat <<'EOF' | sh`, `cat <<'EOF' | tee /dev/null | env bash`, `( cat ) <<'EOF' | sh`).
    let pipeStart = 0;
    while (pipeStart < analyzedCmds.length) {
      let pipeEnd = pipeStart + 1;
      while (pipeEnd < analyzedCmds.length && analyzedCmds[pipeEnd]!.cmd.pipedFromPrevious) {
        pipeEnd += 1;
      }
      for (let i = pipeStart; i < pipeEnd; i += 1) {
        const producer = analyzedCmds[i]!;
        if (
          producer.isDirectShell ||
          !producer.cmd.redirects.some((r) => r.op === '<<' || r.op === '<<-' || r.op === '<<<')
        ) {
          continue;
        }
        const downstreamConsumerEnvs: ParsedAssignment[] = [];
        let hasDownstreamShellConsumer = false;
        for (let j = i + 1; j < pipeEnd; j += 1) {
          const consumer = analyzedCmds[j]!;
          if (consumer.isShellConsumer) {
            hasDownstreamShellConsumer = true;
            downstreamConsumerEnvs.push(...consumer.unwrapped.effectiveEnv);
          }
        }
        if (hasDownstreamShellConsumer) {
          enqueueHeredocRedirects(
            producer.cmd.redirects,
            [...producer.unwrapped.effectiveEnv, ...downstreamConsumerEnvs],
            'piped heredoc/here-string into shell or interpreter',
          );
        }
      }
      pipeStart = pipeEnd;
    }
  }

  return {
    isHighRisk: acc.isHighRisk,
    isCatastrophicOrSecretAccess: acc.isCatastrophicOrSecretAccess,
    reasons: [...acc.reasons],
  };
}

function finalizeDecision(
  rawDecision: TrustPolicyAction,
  category: ToolCategory,
  reason: string,
  interactiveApproval: boolean,
  targetPaths: readonly string[],
  command: string | undefined,
): TrustPolicyDecision {
  if (rawDecision === 'ask' && !interactiveApproval) {
    return {
      decision: 'deny',
      category,
      reason: `${reason} (downgraded from ask to deny: adapter does not support interactive approval)`,
      downgradedFromAsk: true,
      targetPaths,
      ...(command !== undefined ? { command } : {}),
    };
  }

  return {
    decision: rawDecision,
    category,
    reason,
    downgradedFromAsk: false,
    targetPaths,
    ...(command !== undefined ? { command } : {}),
  };
}

/**
 * Evaluates a tool invocation through the 3-layer Trust Guard:
 * 1. Hard non-overridable invariants (`disableAllTools`, `workspaceBound: false`, `readOnly`, `.git` metadata).
 * 2. 3-tier trust policy (`strict`, `sandbox_smart`, `full_trust`) + symlink-safe `cwd` / `allowPaths` / command inspection.
 * 3. Capability degradation (`interactiveApproval === false` downgrades `'ask'` -> `'deny'`).
 */
export function evaluateTrustPolicy(input: TrustPolicyInput): TrustPolicyDecision {
  const ctx = input.context;
  const trustMode: TrustMode =
    ctx.trustMode !== undefined ? TrustModeSchema.parse(ctx.trustMode) : DEFAULT_TRUST_MODE;
  const readOnly = ctx.readOnly === true;
  const workspaceBound = ctx.workspaceBound !== false;
  const disableAllTools = ctx.disableAllTools === true;
  const interactiveApproval = ctx.interactiveApproval !== false;
  const normalizedAllowPaths =
    ctx.allowPaths !== undefined && ctx.allowPaths.length > 0
      ? normalizeAndValidateAllowPaths(ctx.allowPaths)
      : [];
  const allowedMcpSet = new Set(
    (ctx.allowedMcpTools ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  );

  const category = input.category ?? categorizeTool(input.toolName);
  const extracted = extractToolTargets(input.toolName, input.rawInput);
  const targetPaths =
    input.targetPaths !== undefined && input.targetPaths.length > 0
      ? [...input.targetPaths]
      : [...extracted.targetPaths];
  const command = input.command ?? extracted.command;

  const isAllowedMcp =
    category === 'mcp' && allowedMcpSet.has(input.toolName.trim().toLowerCase());

  // Layer 0: Raw path identity. The adapter receives the ORIGINAL rawInput; extraction and any
  // permission/grant key are built from trimmed spellings. A path/cwd operand whose raw spelling
  // trimming would rewrite names a different filesystem entry than the one authorised, so the
  // request is ambiguous and is DENIED before any automatic, cached or interactive approval -
  // regardless of trust mode, category or MCP allow-list. Checked on the authoritative rawInput,
  // never on the (already normalised) explicit targetPaths override.
  const ambiguousRawOperand = findAmbiguousRawPathOperand(input.rawInput);
  if (ambiguousRawOperand !== null) {
    return finalizeDecision(
      'deny',
      category,
      'Raw tool input path operand has leading or trailing whitespace; the forwarded spelling would name a different filesystem path than the authorised one.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  // =========================================================================
  // Layer 1: Hard Non-Overridable Invariants (NEVER bypassed by full_trust)
  // =========================================================================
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
    if (category === 'read' || category === 'search' || category === 'edit' || category === 'bash') {
      return finalizeDecision(
        'deny',
        category,
        `Local filesystem/shell tool category "${category}" is denied when workspaceBound=false.`,
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    if (category === 'mcp') {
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
      if (readOnly) {
        return finalizeDecision(
          'deny',
          category,
          'Unlisted MCP tool denied in read-only repo-less mode.',
          interactiveApproval,
          targetPaths,
          command,
        );
      }
      return finalizeDecision(
        'ask',
        category,
        'Unlisted MCP tool requires approval in repo-less mode.',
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

  const cwdPaths = [...extracted.cwdPaths];

  // Evaluate cwdPaths & targetPaths relative to ctx.cwd when workspaceBound is true. The
  // ORIGINAL ctx.cwd spelling is kept (no lexical `path.resolve` that would collapse `..`
  // ahead of symlink expansion); native realpath applies kernel component order.
  const rawWorkspaceRoot = ctx.cwd !== undefined ? anchorSuppliedRootRaw(ctx.cwd) ?? ctx.cwd : undefined;
  const resolvedCwds: ResolvedWorkspacePath[] = [];
  if (ctx.cwd !== undefined && cwdPaths.length > 0) {
    for (const cp of cwdPaths) {
      // A tool working directory is never a creation path: it must exist and be resolvable.
      const rawToolCwd = cp.trim();
      const toolCwd = rawToolCwd.startsWith('/') ? rawToolCwd : joinWithoutNormalizing(rawWorkspaceRoot!, rawToolCwd);
      const physicalToolCwd = resolveExistingPhysicalDirectory(toolCwd);
      if (physicalToolCwd === null) {
        resolvedCwds.push({
          insideWorkspace: false,
          relativePath: null,
          resolvedPath: null,
          isGitMetadata: isGitMetadataPath(rawToolCwd),
          reason: `Tool working directory "${rawToolCwd}" is not an existing, physically resolvable directory; relative targets are ambiguous.`,
        });
        continue;
      }
      resolvedCwds.push(resolveWorkspaceRelativePath(ctx.cwd, physicalToolCwd));
    }
  } else if (ctx.cwd === undefined && cwdPaths.length > 0) {
    for (const cp of cwdPaths) {
      resolvedCwds.push({
        insideWorkspace: false,
        relativePath: null,
        resolvedPath: null,
        isGitMetadata: isGitMetadataPath(cp),
        reason: 'No workspace cwd configured to verify working directory containment.',
      });
    }
  }

  // A tool-supplied cwd re-bases every relative target. Use the PHYSICALLY resolved cwd path
  // (inside or outside the workspace) so the decision is about the real destination; join
  // without normalising so `..` is applied after symlink expansion by the resolver. When the
  // cwd itself cannot be resolved, relative targets are indeterminate and fail closed.
  const effectiveTargetBase =
    resolvedCwds.length === 1 && resolvedCwds[0]!.resolvedPath !== null
      ? resolvedCwds[0]!.resolvedPath
      : ctx.cwd;
  const effectiveTargetBaseUnresolved = resolvedCwds.length === 1 && resolvedCwds[0]!.resolvedPath === null;

  const resolvedTargets: ResolvedWorkspacePath[] = [];
  if (ctx.cwd !== undefined && targetPaths.length > 0) {
    for (const tp of targetPaths) {
      const trimmedTp = tp.trim();
      if (trimmedTp !== tp) {
        // The raw spelling (what the adapter receives) would be rewritten by trimming: the
        // destination is ambiguous for the decision -> fail closed, never auto-approve.
        resolvedTargets.push({
          insideWorkspace: false,
          relativePath: null,
          resolvedPath: null,
          isGitMetadata: isGitMetadataPath(trimmedTp.replace(/\\/g, '/')),
          reason: 'Target path spelling has leading or trailing whitespace; resolution is ambiguous.',
        });
        continue;
      }
      if (
        effectiveTargetBaseUnresolved &&
        trimmedTp.length > 0 &&
        !trimmedTp.startsWith('/') &&
        !trimmedTp.startsWith('~')
      ) {
        resolvedTargets.push({
          insideWorkspace: false,
          relativePath: null,
          resolvedPath: null,
          isGitMetadata: isGitMetadataPath(trimmedTp.replace(/\\/g, '/')),
          reason: 'Tool working directory could not be physically resolved; relative target is ambiguous.',
        });
        continue;
      }
      const candidatePath =
        trimmedTp.length > 0 &&
        !trimmedTp.startsWith('/') &&
        !trimmedTp.startsWith('~') &&
        effectiveTargetBase !== undefined &&
        effectiveTargetBase !== ctx.cwd
          ? joinWithoutNormalizing(effectiveTargetBase, trimmedTp)
          : trimmedTp;
      resolvedTargets.push(resolveWorkspaceRelativePath(ctx.cwd, candidatePath));
    }
  } else if (ctx.cwd === undefined && targetPaths.length > 0) {
    for (const tp of targetPaths) {
      const trimmedTp = tp.trim();
      resolvedTargets.push({
        insideWorkspace: false,
        relativePath: null,
        resolvedPath: null,
        isGitMetadata: isGitMetadataPath(trimmedTp),
        reason: 'No workspace cwd configured to verify target path containment.',
      });
    }
  }

  const anyTargetsGit =
    resolvedTargets.some((r) => r.isGitMetadata) ||
    targetPaths.some((tp) => isGitMetadataPath(tp.trim())) ||
    resolvedCwds.some((r) => r.isGitMetadata) ||
    cwdPaths.some((cp) => isGitMetadataPath(cp.trim()));
  const anyOutsideWorkspace =
    resolvedTargets.some((r) => !r.insideWorkspace) ||
    resolvedCwds.some((r) => !r.insideWorkspace);
  const anyTargetsDaemonToken =
    targetPaths.some((tp) => {
      const t = tp.trim();
      return t.includes('daemon_token') || t.includes('AGENT_DELEGATE_STATE_DIR');
    }) ||
    cwdPaths.some((cp) => {
      const c = cp.trim();
      return c.includes('daemon_token') || c.includes('AGENT_DELEGATE_STATE_DIR');
    });

  // Hard invariant: edits touching `.git` metadata are ALWAYS denied regardless of trustMode.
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

  // Hard invariant: readOnly mode denies edit, bash, other, unlisted mcp, and external read/search.
  if (readOnly) {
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
    if (category === 'mcp' && isAllowedMcp) {
      return finalizeDecision(
        'allow',
        category,
        'Authorized MCP tool allowed in readOnly mode.',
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

  // =========================================================================
  // Layer 2: 3-Tier Trust Matrix (workspaceBound=true, disableAllTools=false, readOnly=false)
  // =========================================================================
  if (category === 'read' || category === 'search') {
    if (anyOutsideWorkspace || anyTargetsDaemonToken) {
      return finalizeDecision(
        'ask',
        category,
        'Read/search target escapes workspace or references daemon_token; approval required.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    return finalizeDecision(
      'allow',
      category,
      'Workspace-local read/search automatically allowed.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (category === 'edit') {
    if (anyOutsideWorkspace) {
      return finalizeDecision(
        'ask',
        category,
        'Edit target resolves outside workspace; approval required.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }

    if (normalizedAllowPaths.length > 0) {
      if (resolvedTargets.length === 0) {
        return finalizeDecision(
          'ask',
          category,
          'Edit target paths could not be extracted while allowPaths restriction is active.',
          interactiveApproval,
          targetPaths,
          command,
        );
      }
      const allInsideAllowPaths = resolvedTargets.every(
        (r) =>
          r.insideWorkspace &&
          r.relativePath !== null &&
          r.relativePath.length > 0 &&
          isPathAllowedByAllowPaths(r.relativePath, normalizedAllowPaths),
      );
      if (!allInsideAllowPaths) {
        return finalizeDecision(
          'ask',
          category,
          'Edit target falls outside allowPaths; approval required.',
          interactiveApproval,
          targetPaths,
          command,
        );
      }
    }

    if (trustMode === 'strict') {
      return finalizeDecision(
        'ask',
        category,
        'File edits require approval in strict trust mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }

    return finalizeDecision(
      'allow',
      category,
      `Workspace-scoped edit allowed in ${trustMode} mode.`,
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (category === 'bash') {
    const assessment = detectDangerousCommand(command);

    if (trustMode === 'strict') {
      return finalizeDecision(
        'ask',
        category,
        'Shell commands require approval in strict trust mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }

    if (trustMode === 'sandbox_smart') {
      if (
        assessment.isHighRisk ||
        assessment.isCatastrophicOrSecretAccess ||
        anyOutsideWorkspace ||
        anyTargetsGit ||
        anyTargetsDaemonToken
      ) {
        return finalizeDecision(
          'ask',
          category,
          `High-risk shell command requires approval (${assessment.reasons.join('; ') || (anyTargetsGit ? '.git metadata target' : 'outside workspace')}).`,
          interactiveApproval,
          targetPaths,
          command,
        );
      }
      return finalizeDecision(
        'allow',
        category,
        'Safe local shell command allowed in sandbox_smart mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }

    // trustMode === 'full_trust'
    if (
      assessment.isCatastrophicOrSecretAccess ||
      anyOutsideWorkspace ||
      anyTargetsGit ||
      anyTargetsDaemonToken
    ) {
      return finalizeDecision(
        'ask',
        category,
        `Protected secret/catastrophic/out-of-sandbox shell command requires approval even in full_trust mode (${assessment.reasons.join('; ') || (anyTargetsGit ? '.git metadata target' : 'outside workspace')}).`,
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    return finalizeDecision(
      'allow',
      category,
      'Shell command allowed within full_trust sandbox.',
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  if (category === 'mcp') {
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
    if (trustMode === 'full_trust') {
      return finalizeDecision(
        'allow',
        category,
        'External MCP tool allowed in full_trust mode.',
        interactiveApproval,
        targetPaths,
        command,
      );
    }
    return finalizeDecision(
      'ask',
      category,
      `Unlisted MCP tool "${input.toolName}" requires approval in ${trustMode} mode.`,
      interactiveApproval,
      targetPaths,
      command,
    );
  }

  // category === 'other'
  if (trustMode === 'full_trust') {
    return finalizeDecision(
      'allow',
      category,
      `Tool "${input.toolName}" allowed in full_trust mode.`,
      interactiveApproval,
      targetPaths,
      command,
    );
  }
  return finalizeDecision(
    'ask',
    category,
    `Tool "${input.toolName}" requires approval in ${trustMode} mode.`,
    interactiveApproval,
    targetPaths,
    command,
  );
}

export interface StartupToolPolicy {
  readonly mode: 'none' | 'read_only' | 'writable';
  readonly piToolsFlag: readonly string[];
  readonly claudeAllowedTools: readonly string[];
}

/**
 * Computes adapter startup tool restriction flags (`--no-tools`, `--tools read,grep,find,ls`,
 * `--allowedTools`) from the session trust policy so non-interactive adapters like Pi enforce
 * read-only and repo-less invariants at startup.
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
  const baseClaudeTools = ['Read', 'Grep', 'Glob', 'LS'];
  const claudeToolsSet = new Set<string>(baseClaudeTools);
  for (const rawTool of input.allowedMcpTools ?? []) {
    const trimmed = rawTool.trim();
    if (trimmed.length === 0 || /[\s,\x00-\x1f\x7f-\x9f]/.test(trimmed)) {
      continue;
    }
    claudeToolsSet.add(trimmed);
  }
  const claudeAllowedTools = [...claudeToolsSet];
  if (input.readOnly === true) {
    return {
      mode: 'read_only',
      piToolsFlag: ['--tools', 'read,grep,find,ls'],
      claudeAllowedTools,
    };
  }
  // Never pre-allow Edit/Write/Bash in Claude Code so --permission-prompt-tool always intercepts
  // high-risk commands and allowPaths restrictions.
  return {
    mode: 'writable',
    piToolsFlag: [],
    claudeAllowedTools,
  };
}

/**
 * Pure check evaluating a list of changed workspace-relative paths against `allowPaths`,
 * `readOnly`, and `disableAllTools`.
 */
export function checkPathsAgainstAllowPaths(
  changedPaths: readonly string[],
  opts: {
    readonly allowPaths: readonly string[];
    readonly readOnly?: boolean;
    readonly disableAllTools?: boolean;
  },
): { readonly ok: boolean; readonly outOfScopePaths: readonly string[] } {
  const normalizedAllowPaths =
    opts.allowPaths.length > 0 ? normalizeAndValidateAllowPaths(opts.allowPaths) : [];
  const outOfScope: string[] = [];

  for (const raw of changedPaths) {
    const normalized = normalizeAllowPath(raw);
    if (opts.readOnly === true || opts.disableAllTools === true) {
      outOfScope.push(normalized);
      continue;
    }
    if (!isValidRelativeAllowPath(normalized) || isGitMetadataPath(normalized)) {
      outOfScope.push(normalized);
      continue;
    }
    if (
      normalizedAllowPaths.length > 0 &&
      !isPathAllowedByAllowPaths(normalized, normalizedAllowPaths)
    ) {
      outOfScope.push(normalized);
    }
  }

  return {
    ok: outOfScope.length === 0,
    outOfScopePaths: [...new Set(outOfScope)].sort(),
  };
}

export interface AllowPathsVerifierLike<TBaseline = unknown> {
  (
    cwd: string | null | undefined,
    baseline: TBaseline,
    allowPaths: readonly string[],
    opts?: { readonly readOnly?: boolean; readonly allowWholeWorkspace?: boolean },
  ): Promise<{
    readonly ok: boolean;
    readonly changedPaths: readonly string[];
    readonly outOfScopePaths: readonly string[];
    readonly violations?: readonly { readonly path: string; readonly reason: string }[];
  }>;
}

/**
 * Structural post-turn integration wrapper combining F13's `verifyAllowPaths` with F14's
 * `readOnly` / `disableAllTools` / whole-workspace `allowPaths: []` semantics.
 */
export async function evaluatePostTurnAllowPaths<TBaseline>(opts: {
  readonly cwd: string | null | undefined;
  readonly baseline: TBaseline;
  readonly allowPaths: readonly string[];
  readonly readOnly?: boolean;
  readonly disableAllTools?: boolean;
  readonly verifier: AllowPathsVerifierLike<TBaseline>;
}): Promise<{
  readonly ok: boolean;
  readonly changedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
}> {
  const effectiveReadOnly = opts.readOnly === true || opts.disableAllTools === true;
  const allowWholeWorkspace = !effectiveReadOnly && opts.allowPaths.length === 0;
  const result = await opts.verifier(opts.cwd, opts.baseline, opts.allowPaths, {
    readOnly: effectiveReadOnly,
    allowWholeWorkspace,
  });

  if (allowWholeWorkspace) {
    const normalizedChanged = [
      ...new Set(result.changedPaths.map((p) => normalizeAllowPath(p))),
    ].sort();
    const checked = checkPathsAgainstAllowPaths(normalizedChanged, {
      allowPaths: [],
      readOnly: false,
      disableAllTools: false,
    });

    // Preserve EVERY authoritative non-allowPaths security violation from the verifier
    // (e.g. 'symlink_escape', 'git_metadata_protected', 'read_only_violation') regardless of
    // whether opts.verifier is verifyAllowPaths, mounter.verifyAllowPaths.bind(mounter), or a wrapper closure.
    const authoritativeViolationPaths: string[] = [];
    let hasUnnamedAuthoritativeViolation = false;
    if (Array.isArray(result.violations)) {
      for (const violation of result.violations) {
        if (violation.reason !== 'outside_allow_paths') {
          const normPath = normalizeAllowPath(violation.path);
          if (normPath.length > 0) {
            authoritativeViolationPaths.push(normPath);
          } else {
            hasUnnamedAuthoritativeViolation = true;
          }
        }
      }
    }

    // On-disk containment / dangling-symlink / nested-.git safety net (protects minimal custom verifiers too).
    const baselineGitTopLevel = (opts.baseline as { gitTopLevel?: unknown } | null | undefined)
      ?.gitTopLevel;
    const effectiveRoot =
      typeof baselineGitTopLevel === 'string' && baselineGitTopLevel.length > 0
        ? baselineGitTopLevel
        : opts.cwd;

    const extraPathViolations: string[] = [];
    if (typeof effectiveRoot === 'string' && effectiveRoot.length > 0) {
      let realRoot: string;
      try {
        realRoot = fs.realpathSync(path.resolve(effectiveRoot));
      } catch {
        realRoot = path.resolve(effectiveRoot);
      }

      for (const changedPath of normalizedChanged) {
        const resolved = resolveWorkspaceRelativePath(realRoot, changedPath);
        if (!resolved.insideWorkspace || resolved.isGitMetadata) {
          extraPathViolations.push(changedPath);
          continue;
        }
        const segments = changedPath.split('/').filter((s) => s.length > 0);
        let currentAbs = realRoot;
        let flagged = false;
        for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
          const seg = segments[segIdx]!;
          currentAbs = path.join(currentAbs, seg);
          let lst: fs.Stats;
          try {
            lst = fs.lstatSync(currentAbs);
          } catch (err) {
            if (getErrnoCode(err) === 'ENOENT') {
              // Deleted on disk (staged/committed unlinked symlinks are already preserved
              // via authoritativeViolationPaths above).
              break;
            }
            // ELOOP / EACCES / ENOTDIR along prefix -> fail closed.
            extraPathViolations.push(changedPath);
            flagged = true;
            break;
          }
          if (lst.isSymbolicLink()) {
            try {
              const realTarget = fs.realpathSync(currentAbs);
              const relTarget = path.relative(realRoot, realTarget);
              if (
                realTarget === realRoot ||
                relTarget === '' ||
                relTarget === '.' ||
                relTarget === '..' ||
                relTarget.startsWith(`..${path.sep}`) ||
                path.isAbsolute(relTarget) ||
                isGitMetadataPath(relTarget.split(path.sep).join('/'))
              ) {
                extraPathViolations.push(changedPath);
                flagged = true;
                break;
              }
            } catch {
              extraPathViolations.push(changedPath);
              flagged = true;
              break;
            }
          } else if (lst.isDirectory()) {
            try {
              fs.lstatSync(path.join(currentAbs, '.git'));
              const prefixRel = segments.slice(0, segIdx + 1).join('/');
              extraPathViolations.push(`${prefixRel}/.git`);
            } catch {
              // No nested .git inside this directory.
            }
          }
        }
        if (flagged) {
          continue;
        }
      }
    }

    const normalizedChangedSet = new Set(normalizedChanged);
    const extraViolations = result.outOfScopePaths
      .map((p) => normalizeAllowPath(p))
      .filter((p) => !normalizedChangedSet.has(p) || isGitMetadataPath(p));

    const merged = [
      ...new Set([
        ...checked.outOfScopePaths,
        ...authoritativeViolationPaths,
        ...extraPathViolations,
        ...extraViolations,
      ]),
    ].sort();

    return {
      ok: merged.length === 0 && !hasUnnamedAuthoritativeViolation,
      changedPaths: normalizedChanged,
      outOfScopePaths: merged,
    };
  }

  return {
    ok: result.ok,
    changedPaths: result.changedPaths,
    outOfScopePaths: result.outOfScopePaths,
  };
}
