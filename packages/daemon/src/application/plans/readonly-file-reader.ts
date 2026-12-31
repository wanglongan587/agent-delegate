import path from 'node:path';
import {
  READ_REVIEW_FILE_DEFAULT_LINES,
  READ_REVIEW_FILE_MAX_LINES,
  READ_REVIEW_FILE_MAX_OUTPUT_CHARS,
  type ReadReviewFileInput,
  type ReadReviewFileOutput,
  type SearchWorkspaceReadonlyInput,
  type SearchWorkspaceReadonlyOutput,
} from '@agent-delegate/contracts';
import { assertPathContained } from '../../domain/paths/state-paths-policy.js';
import {
  type BoundedFileSnapshot,
  sliceBoundedFileSnapshot,
  splitNormalizedLines,
} from '../../domain/plans/review-budget-policy.js';
import { redactSecrets } from '../../domain/security/log-redaction.js';
import {
  isForbiddenReadonlyPath,
  normalizeRelativeReadonlyPath,
  READONLY_SEARCH_SKIP_DIRS,
} from '../../domain/security/readonly-path-policy.js';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import { changeDigest } from './delegation-record.js';

const MAX_READABLE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_FILES_SCANNED = 500;
const MAX_SEARCH_DEPTH = 10;
const BINARY_SNIFF_BYTES = 8192;

export interface ReadonlyFileReadAuditEntry {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: string;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly tool: 'read_review_file' | 'search_workspace_readonly';
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
  readonly isVerificationTurn: boolean;
  readonly reviewDigestVerified?: boolean;
  readonly status: 'allowed' | 'denied';
  readonly reason?: string;
}

interface ReadonlyFileReaderDeps {
  readonly localFs: LocalFsPort;
  readonly onAudit?: (entry: ReadonlyFileReadAuditEntry) => void;
  readonly getExtraSecrets?: () => readonly (string | undefined)[];
}

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.subarray(0, Math.min(buf.byteLength, BINARY_SNIFF_BYTES)).includes(0);
}

function isSessionReadonlyEligible(session: ActiveMcpSessionPort): string {
  if (session.abortController.signal.aborted) {
    throw new Error('Session MCP token has been revoked.');
  }
  const tc = session.trustContext;
  if (tc?.readOnly !== true || tc.workspaceBound === false || tc.disableAllTools === true) {
    throw new Error('Read-only MCP file tool is only available in read-only workspace sessions.');
  }
  if (typeof tc.cwd !== 'string' || tc.cwd.trim().length === 0) {
    throw new Error('Read-only MCP file tool requires a bound workspace directory.');
  }
  return tc.cwd;
}

function assertContainedWorkspaceRoot(localFs: LocalFsPort, cwd: string): string {
  const realRoot = localFs.realpath(cwd);
  if (!localFs.stat(realRoot).isDirectory) {
    throw new Error('Workspace root is not a directory.');
  }
  return realRoot;
}

function resolveContainedReadonlyFile(
  localFs: LocalFsPort,
  realRoot: string,
  rawPath: string,
): { readonly relPath: string; readonly realPath: string } {
  const relPath = normalizeRelativeReadonlyPath(rawPath);
  if (relPath === null) {
    throw new Error(`Rejected invalid or escaping relative path: ${rawPath}`);
  }
  if (isForbiddenReadonlyPath(relPath)) {
    throw new Error(`Access denied to sensitive or protected path: ${relPath}`);
  }
  const absPath = path.resolve(realRoot, relPath);
  assertPathContained(realRoot, absPath);
  const realPath = localFs.realpath(absPath);
  assertPathContained(realRoot, realPath);
  const realRel = path.relative(realRoot, realPath).replace(/\\/g, '/');
  if (realRel.length === 0 || isForbiddenReadonlyPath(realRel)) {
    throw new Error(`Access denied to sensitive or protected target: ${relPath}`);
  }
  if (!localFs.stat(realPath).isFile) {
    throw new Error(`Path is not a regular file: ${relPath}`);
  }
  return { relPath, realPath };
}

function verifySessionReviewDigest(
  localFs: LocalFsPort,
  cwd: string,
  session: ActiveMcpSessionPort,
): boolean | undefined {
  const reviewCtx = session.reviewContext;
  if (!reviewCtx?.isVerificationTurn) {
    return undefined;
  }
  if (!reviewCtx.expectedChangeDigest) {
    return false;
  }
  const actual = changeDigest(localFs, cwd, reviewCtx.changedFiles);
  return actual === reviewCtx.expectedChangeDigest;
}

function collectSecrets(
  session: ActiveMcpSessionPort,
  getExtraSecrets?: () => readonly (string | undefined)[],
): readonly (string | undefined)[] {
  return [session.token, ...(getExtraSecrets?.() ?? [])];
}

export function readBoundedFileSnapshot(
  localFs: LocalFsPort,
  rootDir: string,
  rawRelPath: string,
  maxChars: number,
  secrets?: readonly (string | undefined)[],
): BoundedFileSnapshot | null {
  try {
    const realRoot = assertContainedWorkspaceRoot(localFs, rootDir);
    const { relPath, realPath } = resolveContainedReadonlyFile(localFs, realRoot, rawRelPath);
    const buf = localFs.readFileBuffer(realPath);
    if (buf.byteLength > MAX_READABLE_FILE_BYTES || isBinaryBuffer(buf)) {
      return null;
    }
    const rawUtf8 = buf.toString('utf8');
    const redacted = redactSecrets(rawUtf8, {
      ...(secrets !== undefined ? { secrets } : {}),
      maxLength: Math.max(rawUtf8.length * 2 + 1024, maxChars + 1024),
    });
    return sliceBoundedFileSnapshot(relPath, redacted, buf.byteLength, maxChars);
  } catch {
    return null;
  }
}

export function readReviewFile(
  deps: ReadonlyFileReaderDeps,
  input: ReadReviewFileInput,
  session: ActiveMcpSessionPort,
): ReadReviewFileOutput {
  const isVerificationTurn = session.reviewContext?.isVerificationTurn === true;
  const emitAudit = (
    status: 'allowed' | 'denied',
    extra?: {
      readonly path?: string;
      readonly startLine?: number;
      readonly endLine?: number;
      readonly totalLines?: number;
      readonly reviewDigestVerified?: boolean;
      readonly reason?: string;
    },
  ): void => {
    deps.onAudit?.({
      sessionId: session.sessionId,
      runId: session.runId,
      adapterId: session.adapterId,
      workspaceId: session.workspaceId,
      channelId: session.channelId,
      tool: 'read_review_file',
      path: extra?.path ?? input.path,
      isVerificationTurn,
      status,
      ...(extra?.startLine !== undefined ? { startLine: extra.startLine } : {}),
      ...(extra?.endLine !== undefined ? { endLine: extra.endLine } : {}),
      ...(extra?.totalLines !== undefined ? { totalLines: extra.totalLines } : {}),
      ...(extra?.reviewDigestVerified !== undefined
        ? { reviewDigestVerified: extra.reviewDigestVerified }
        : {}),
      ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
    });
  };

  let cwd: string;
  try {
    cwd = isSessionReadonlyEligible(session);
  } catch (err) {
    emitAudit('denied', { reason: err instanceof Error ? err.message : String(err) });
    throw err;
  }

  let resolved: { readonly relPath: string; readonly realPath: string };
  try {
    const realRoot = assertContainedWorkspaceRoot(deps.localFs, cwd);
    resolved = resolveContainedReadonlyFile(deps.localFs, realRoot, input.path);
  } catch (err) {
    emitAudit('denied', { reason: err instanceof Error ? err.message : String(err) });
    throw err;
  }

  const preDigest = verifySessionReviewDigest(deps.localFs, cwd, session);
  if (preDigest === false) {
    emitAudit('denied', {
      path: resolved.relPath,
      reviewDigestVerified: false,
      reason: 'change_digest_drift',
    });
    throw new Error(
      'Review baseline drift detected: workspace files no longer match receipt.changeDigest.',
    );
  }

  const buf = deps.localFs.readFileBuffer(resolved.realPath);
  if (buf.byteLength > MAX_READABLE_FILE_BYTES) {
    emitAudit('denied', { path: resolved.relPath, reason: 'file_too_large' });
    throw new Error(`File exceeds maximum readable size (${MAX_READABLE_FILE_BYTES} bytes).`);
  }
  if (isBinaryBuffer(buf)) {
    emitAudit('denied', { path: resolved.relPath, reason: 'binary_file' });
    throw new Error(`Refusing to read binary file: ${resolved.relPath}`);
  }

  const postDigest = verifySessionReviewDigest(deps.localFs, cwd, session);
  if (postDigest === false) {
    emitAudit('denied', {
      path: resolved.relPath,
      reviewDigestVerified: false,
      reason: 'change_digest_drift',
    });
    throw new Error(
      'Review baseline drift detected: workspace files changed during read (receipt.changeDigest mismatch).',
    );
  }

  const allLines = splitNormalizedLines(buf.toString('utf8'));
  const totalLines = allLines.length;
  const startLine = input.startLine ?? 1;
  const requestedEnd =
    input.endLine !== undefined
      ? Math.max(startLine, input.endLine)
      : startLine + READ_REVIEW_FILE_DEFAULT_LINES - 1;
  const cappedEnd = Math.min(requestedEnd, startLine + READ_REVIEW_FILE_MAX_LINES - 1);

  if (totalLines === 0 || startLine > totalLines) {
    emitAudit('allowed', {
      path: resolved.relPath,
      startLine,
      endLine: totalLines,
      totalLines,
      ...(postDigest !== undefined ? { reviewDigestVerified: postDigest } : {}),
    });
    return {
      path: resolved.relPath,
      startLine,
      endLine: totalLines,
      totalLines,
      totalBytes: buf.byteLength,
      hasMore: false,
      truncatedByCharBudget: false,
      content: '',
      ...(postDigest !== undefined ? { reviewDigestVerified: postDigest } : {}),
    };
  }

  const sliceEnd = Math.min(totalLines, cappedEnd);
  const numberedSlice = allLines
    .slice(startLine - 1, sliceEnd)
    .map((line, idx) => `${startLine + idx}| ${line}`)
    .join('\n');
  const redactedSlice = redactSecrets(numberedSlice, {
    secrets: collectSecrets(session, deps.getExtraSecrets),
    maxLength: numberedSlice.length * 2 + 1024,
  });

  const redactedLines = redactedSlice.split('\n');
  const outputLines: string[] = [];
  let usedChars = 0;
  let truncatedByCharBudget = false;
  let finalEndLine = startLine - 1;

  for (let i = 0; i < redactedLines.length; i += 1) {
    const line = redactedLines[i]!;
    const added = (outputLines.length > 0 ? 1 : 0) + line.length;
    if (usedChars + added > READ_REVIEW_FILE_MAX_OUTPUT_CHARS) {
      if (outputLines.length === 0) {
        outputLines.push(line.slice(0, READ_REVIEW_FILE_MAX_OUTPUT_CHARS));
        finalEndLine = startLine;
      }
      truncatedByCharBudget = true;
      break;
    }
    outputLines.push(line);
    usedChars += added;
    finalEndLine = startLine + i;
  }

  const hasMore = truncatedByCharBudget || finalEndLine < totalLines;
  emitAudit('allowed', {
    path: resolved.relPath,
    startLine,
    endLine: finalEndLine,
    totalLines,
    ...(postDigest !== undefined ? { reviewDigestVerified: postDigest } : {}),
  });

  return {
    path: resolved.relPath,
    startLine,
    endLine: finalEndLine,
    totalLines,
    totalBytes: buf.byteLength,
    hasMore,
    truncatedByCharBudget,
    content: outputLines.join('\n'),
    ...(postDigest !== undefined ? { reviewDigestVerified: postDigest } : {}),
  };
}

export function searchWorkspaceReadonly(
  deps: ReadonlyFileReaderDeps,
  input: SearchWorkspaceReadonlyInput,
  session: ActiveMcpSessionPort,
): SearchWorkspaceReadonlyOutput {
  const isVerificationTurn = session.reviewContext?.isVerificationTurn === true;
  const cwd = isSessionReadonlyEligible(session);
  const realRoot = assertContainedWorkspaceRoot(deps.localFs, cwd);
  const preDigest = verifySessionReviewDigest(deps.localFs, cwd, session);
  if (preDigest === false) {
    throw new Error(
      'Review baseline drift detected: workspace files no longer match receipt.changeDigest.',
    );
  }
  const readDirEntries = deps.localFs.readDirEntries;
  if (!readDirEntries) {
    throw new Error('Directory listing is unavailable on this LocalFsPort.');
  }

  const relSub = input.subPath
    ? normalizeRelativeReadonlyPath(input.subPath, { allowDot: true })
    : '.';
  if (relSub === null || (relSub !== '.' && isForbiddenReadonlyPath(relSub))) {
    throw new Error(`Rejected search subPath: ${input.subPath ?? '.'}`);
  }
  const startDir = relSub === '.' ? realRoot : path.resolve(realRoot, relSub);
  if (relSub !== '.') {
    assertPathContained(realRoot, startDir);
  }
  const realStart = deps.localFs.realpath(startDir);
  if (realStart !== realRoot) {
    assertPathContained(realRoot, realStart);
  }

  const needle = input.caseSensitive ? input.query : input.query.toLowerCase();
  const maxResults = input.maxResults ?? 30;
  const secrets = collectSecrets(session, deps.getExtraSecrets);
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let scannedFiles = 0;
  let truncated = false;

  const walk = (dir: string, depth: number): void => {
    if (truncated || depth > MAX_SEARCH_DEPTH) {
      return;
    }
    let entries;
    try {
      entries = readDirEntries(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) {
        return;
      }
      if (entry.isSymbolicLink) {
        continue;
      }
      const absEntry = path.join(dir, entry.name);
      let relEntry: string;
      try {
        assertPathContained(realRoot, absEntry);
        relEntry = path.relative(realRoot, absEntry).replace(/\\/g, '/');
      } catch {
        continue;
      }
      if (isForbiddenReadonlyPath(relEntry)) {
        continue;
      }
      if (entry.isDirectory) {
        if (READONLY_SEARCH_SKIP_DIRS.has(entry.name)) {
          continue;
        }
        walk(absEntry, depth + 1);
        continue;
      }
      if (!entry.isFile) {
        continue;
      }
      scannedFiles += 1;
      if (scannedFiles > MAX_SEARCH_FILES_SCANNED) {
        truncated = true;
        return;
      }
      let buf: Buffer;
      try {
        buf = deps.localFs.readFileBuffer(absEntry);
      } catch {
        continue;
      }
      if (buf.byteLength > MAX_SEARCH_FILE_BYTES || isBinaryBuffer(buf)) {
        continue;
      }
      const lines = splitNormalizedLines(buf.toString('utf8'));
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i]!;
        const haystack = input.caseSensitive ? lineText : lineText.toLowerCase();
        if (!haystack.includes(needle)) {
          continue;
        }
        matches.push({
          path: relEntry,
          line: i + 1,
          text: redactSecrets(lineText.trim(), { secrets, maxLength: 300 }),
        });
        if (matches.length >= maxResults) {
          truncated = true;
          return;
        }
      }
    }
  };

  walk(realStart, 0);
  deps.onAudit?.({
    sessionId: session.sessionId,
    runId: session.runId,
    adapterId: session.adapterId,
    workspaceId: session.workspaceId,
    channelId: session.channelId,
    tool: 'search_workspace_readonly',
    path: relSub,
    isVerificationTurn,
    ...(preDigest !== undefined ? { reviewDigestVerified: preDigest } : {}),
    status: 'allowed',
  });
  return { query: input.query, matches, truncated };
}
