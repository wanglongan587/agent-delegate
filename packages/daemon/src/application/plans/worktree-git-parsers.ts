import fs from 'node:fs';
import path from 'node:path';
import { type DiffFileStatus, EntityIdSchema, normalizeAllowPath } from '@agent-delegate/contracts';
import { getErrnoCode } from '../../config/index.js';
import { WorktreeManagerError, type WorktreeManagerErrorCode } from '../../ports/workspace-vcs.js';
import {
  type GitWorktreeEntry,
  MAX_CAPTURE_OUTPUT_BYTES,
  OUTPUT_TAIL_CHARS,
  type ParsedNameStatusEntry,
  type ParsedStatusRecord,
  WORKTREE_INCLUDE_PATTERN_MAX_BYTES,
} from './worktree-types.js';

const WORKTREE_INCLUDE_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f-\x9f]/;
const PR_ERROR_OUTPUT_MAX_CHARS = 4096;
const WINDOWS_NTSTATUS_MIN = 0xc0000000;

const GIT_OVERRIDE_ENV_KEYS = new Set<string>([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
]);

const SENSITIVE_TOKEN_ENV_KEYS = new Set<string>(['DAEMON_TOKEN', 'SESSION_MCP_TOKEN']);

const MSYS_SHELL_ENV_KEYS = new Set<string>(['MSYSTEM']);

export function buildScrubbedEnv(
  explicitOverrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (key.length === 0 || key.includes('=') || key.includes('\0') || value.includes('\0')) {
      continue;
    }
    const upperKey = key.toUpperCase();
    if (upperKey.startsWith('AGENT_DELEGATE_')) {
      continue;
    }
    if (SENSITIVE_TOKEN_ENV_KEYS.has(upperKey)) {
      continue;
    }
    if (GIT_OVERRIDE_ENV_KEYS.has(upperKey)) {
      continue;
    }
    if (MSYS_SHELL_ENV_KEYS.has(upperKey)) {
      continue;
    }
    cleanEnv[key] = value;
  }

  cleanEnv['GIT_TERMINAL_PROMPT'] = '0';

  if (explicitOverrides !== undefined) {
    for (const [key, value] of Object.entries(explicitOverrides)) {
      if (value === undefined) {
        delete cleanEnv[key];
      } else if (!key.includes('=') && !key.includes('\0') && !value.includes('\0')) {
        cleanEnv[key] = value;
      }
    }
  }

  return cleanEnv;
}

function redactUrlUserinfo(text: string): string {
  return text.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/)([^\s"'/]+)@/gi,
    (_match, scheme: string) => `${scheme}[REDACTED]@`,
  );
}

export function sanitizePrCommandOutput(text: string): string {
  const redacted = redactUrlUserinfo(text).trim();
  return redacted.length > PR_ERROR_OUTPUT_MAX_CHARS
    ? `${redacted.slice(0, PR_ERROR_OUTPUT_MAX_CHARS)}…`
    : redacted;
}

export function ntStatusHex(exitCode: number): string | null {
  if (exitCode >= WINDOWS_NTSTATUS_MIN && exitCode <= 0xffffffff) {
    return `0x${(exitCode >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
  }
  return null;
}

export function formatPrExitCode(exitCode: number): string {
  const hex = ntStatusHex(exitCode);
  return hex === null ? String(exitCode) : `${exitCode} (${hex})`;
}

export function validateSafeEntityId(rawId: string, label: string): string {
  const parsed = EntityIdSchema.safeParse(rawId);
  if (!parsed.success) {
    throw new WorktreeManagerError(
      400,
      'INVALID_PATH',
      `Invalid ${label}: ${parsed.error.issues[0]?.message ?? 'validation failed.'}`,
      { label, value: rawId },
    );
  }
  return parsed.data;
}

export function validateGitRefComponent(
  value: string,
  label: string,
  code: WorktreeManagerErrorCode,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim().length === 0 ||
    value.includes('\0') ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('@{') ||
    value.includes('//') ||
    /[\x00-\x20\x7f~^:?*[\\]/.test(value)
  ) {
    throw new WorktreeManagerError(400, code, `Invalid Git ${label}: "${String(value)}".`, {
      label,
      value,
    });
  }
  return value;
}

export function validateGitBranchName(
  branchName: string,
  label: string,
  code: WorktreeManagerErrorCode,
): string {
  validateGitRefComponent(branchName, label, code);
  const segments = branchName.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg.startsWith('.') || seg.endsWith('.lock')) {
      throw new WorktreeManagerError(400, code, `Invalid Git ${label}: "${branchName}".`, {
        label,
        value: branchName,
      });
    }
  }
  return branchName;
}

export function assertExistingDirectory(
  rawPath: string,
  code: WorktreeManagerErrorCode,
  label: string,
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    throw new WorktreeManagerError(400, code, `${label} must be a non-empty valid path.`);
  }
  const resolved = path.resolve(rawPath);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch (err) {
    throw new WorktreeManagerError(
      400,
      code,
      `${label} does not exist or cannot be accessed: ${resolved}`,
      { path: resolved },
      { cause: err },
    );
  }
  if (!st.isDirectory()) {
    throw new WorktreeManagerError(400, code, `${label} is not a directory: ${resolved}`, {
      path: resolved,
    });
  }
  return resolved;
}

export function parsePorcelainStatusZ(stdout: string): ParsedStatusRecord[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const records: ParsedStatusRecord[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) {
      if (i === tokens.length - 1) {
        break;
      }
      throw new WorktreeManagerError(
        500,
        'GIT_COMMAND_FAILED',
        'Unexpected empty NUL token in git status --porcelain=v1 -z output.',
      );
    }
    if (token.length < 4 || token[2] !== ' ') {
      throw new WorktreeManagerError(
        500,
        'GIT_COMMAND_FAILED',
        `Malformed git status --porcelain=v1 -z token: ${JSON.stringify(token.slice(0, 32))}`,
      );
    }

    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    const xy = `${x}${y}`;
    const rawPath = token.slice(3);
    const normalizedPath = normalizeAllowPath(rawPath);

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origRaw = tokens[i + 1];
      if (origRaw === undefined || origRaw.length === 0) {
        throw new WorktreeManagerError(
          500,
          'GIT_COMMAND_FAILED',
          `Missing original path token after rename/copy entry "${rawPath}".`,
        );
      }
      i += 1;
      records.push({
        path: normalizedPath,
        origPath: normalizeAllowPath(origRaw),
        xy,
        rawPath,
      });
    } else {
      records.push({ path: normalizedPath, xy, rawPath });
    }
  }

  return records;
}

export function parseNullDelimitedStrings(stdout: string): string[] {
  if (stdout.length === 0) {
    return [];
  }
  return stdout.split('\0').filter((s) => s.length > 0);
}

function mapGitDiffStatusCode(code: string): DiffFileStatus {
  const letter = code[0];
  switch (letter) {
    case 'A':
      return 'added';
    case 'M':
    case 'T':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    default:
      return 'unknown';
  }
}

export function parseDiffNameStatusZ(stdout: string): ParsedNameStatusEntry[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const entries: ParsedNameStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const codeToken = tokens[i];
    if (codeToken === undefined || codeToken.length === 0) {
      continue;
    }
    const status = mapGitDiffStatusCode(codeToken);
    if (codeToken.startsWith('R') || codeToken.startsWith('C')) {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      if (newPath.length > 0) {
        entries.push({
          path: normalizeAllowPath(newPath),
          previousPath: oldPath.length > 0 ? normalizeAllowPath(oldPath) : null,
          status,
        });
      }
    } else {
      const filePath = tokens[i + 1] ?? '';
      i += 1;
      if (filePath.length > 0) {
        entries.push({
          path: normalizeAllowPath(filePath),
          previousPath: null,
          status,
        });
      }
    }
  }
  return entries;
}

export function parseDiffNumstatZ(
  stdout: string,
): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  if (stdout.length === 0) {
    return stats;
  }
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) {
      continue;
    }
    const firstTab = token.indexOf('\t');
    const secondTab = firstTab >= 0 ? token.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      continue;
    }
    const addRaw = token.slice(0, firstTab);
    const delRaw = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0;

    if (rest.length === 0) {
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      if (newPath.length > 0) {
        stats.set(normalizeAllowPath(newPath), { additions, deletions });
      }
    } else {
      stats.set(normalizeAllowPath(rest), { additions, deletions });
    }
  }
  return stats;
}

export function parseWorktreeListPorcelain(stdout: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  const blocks = stdout.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length === 0) {
      continue;
    }
    let worktreePath: string | null = null;
    let branchRef: string | null = null;
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch ')) {
        branchRef = line.slice('branch '.length).trim();
      }
    }
    if (worktreePath !== null && worktreePath.length > 0) {
      entries.push({ worktreePath, branchRef });
    }
  }
  return entries;
}

export function truncateUtf8ToMaxBytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  if (end > 0 && (buf[end]! & 0b1100_0000) === 0b1100_0000) {
    const lead = buf[end]!;
    const seqLen =
      (lead & 0b1110_0000) === 0b1100_0000 ? 2 : (lead & 0b1111_0000) === 0b1110_0000 ? 3 : 4;
    if (end + seqLen <= maxBytes) {
      end += seqLen;
    }
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

export function isSameOrInsideDir(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (resolvedParent === resolvedCandidate) {
    return true;
  }
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function appendBoundedOutput(
  chunks: Buffer[],
  totalRef: { bytes: number },
  chunk: Buffer,
): void {
  if (totalRef.bytes >= MAX_CAPTURE_OUTPUT_BYTES) {
    chunks.push(chunk);
    totalRef.bytes += chunk.byteLength;
    while (
      chunks.length > 1 &&
      totalRef.bytes - chunks[0]!.byteLength >= MAX_CAPTURE_OUTPUT_BYTES
    ) {
      const removed = chunks.shift()!;
      totalRef.bytes -= removed.byteLength;
    }
    return;
  }
  chunks.push(chunk);
  totalRef.bytes += chunk.byteLength;
}

export function formatTailOutput(chunks: readonly Buffer[]): string {
  const full = Buffer.concat(chunks).toString('utf8').trim();
  if (full.length <= OUTPUT_TAIL_CHARS) {
    return full;
  }
  return full.slice(-OUTPUT_TAIL_CHARS);
}

function validateAndNormalizeWorktreeIncludePattern(rawPattern: string): string {
  const trimmed = rawPattern.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes('\0') ||
    WORKTREE_INCLUDE_CONTROL_CHAR_REGEX.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new WorktreeManagerError(
      400,
      'INVALID_PATH',
      `Invalid .worktreeinclude pattern: ${JSON.stringify(rawPattern)}`,
    );
  }
  const slashNormalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = slashNormalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes('..') || segments.includes('.')) {
    throw new WorktreeManagerError(
      400,
      'INVALID_PATH',
      `Invalid .worktreeinclude pattern: ${JSON.stringify(rawPattern)}`,
    );
  }
  if (segments[0] === '.git') {
    throw new WorktreeManagerError(
      400,
      'INVALID_PATH',
      `Refusing .git pattern in .worktreeinclude: ${JSON.stringify(rawPattern)}`,
    );
  }
  return slashNormalized;
}

function escapeRegexChars(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

export function compileIncludePatternMatcher(rawPattern: string): {
  readonly normalized: string;
  readonly isExplicitNodeModules: boolean;
  readonly match: (relPosixPath: string) => boolean;
} {
  const normalized = validateAndNormalizeWorktreeIncludePattern(rawPattern);
  const isDirPrefix = normalized.endsWith('/');
  const body = isDirPrefix ? normalized.slice(0, -1) : normalized;
  const isExplicitNodeModules = body === 'node_modules' || body.startsWith('node_modules/');

  const bodyRegexParts: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] === '*' && body[i + 1] === '*') {
      if (body[i + 2] === '/') {
        bodyRegexParts.push('(?:.*/)?');
        i += 3;
      } else {
        bodyRegexParts.push('.*');
        i += 2;
      }
    } else if (body[i] === '*') {
      bodyRegexParts.push('[^/]*');
      i += 1;
    } else {
      bodyRegexParts.push(escapeRegexChars(body[i]!));
      i += 1;
    }
  }
  const bodyPattern = bodyRegexParts.join('');
  const regex = isDirPrefix
    ? new RegExp(`^${bodyPattern}/.+$`)
    : new RegExp(`^${bodyPattern}(?:/.*)?$`);

  return {
    normalized,
    isExplicitNodeModules,
    match: (relPosixPath: string) => regex.test(relPosixPath),
  };
}

export function parseRepoWorktreeIncludeFile(realRepoRoot: string): string[] {
  const includePath = path.join(realRepoRoot, '.worktreeinclude');
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(includePath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return [];
    }
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > WORKTREE_INCLUDE_PATTERN_MAX_BYTES) {
    return [];
  }
  const raw = fs.readFileSync(includePath, 'utf8').replace(/\r\n/g, '\n');
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    out.push(trimmed);
  }
  return out;
}

export function extractPlanIdFromIntegrationBranch(
  integrationBranch?: string | null,
): string | null {
  if (!integrationBranch || !integrationBranch.startsWith('integration/')) {
    return null;
  }
  const candidate = integrationBranch.slice('integration/'.length);
  const parsed = EntityIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function extractSubtaskIdentityFromBranch(
  subtaskBranch?: string | null,
): { readonly planId: string; readonly subtaskId: string } | null {
  if (!subtaskBranch || !subtaskBranch.startsWith('subtask/')) {
    return null;
  }
  const parts = subtaskBranch.split('/');
  if (parts.length !== 3) {
    return null;
  }
  const p = EntityIdSchema.safeParse(parts[1]);
  const s = EntityIdSchema.safeParse(parts[2]);
  if (!p.success || !s.success) {
    return null;
  }
  return { planId: p.data, subtaskId: s.data };
}
