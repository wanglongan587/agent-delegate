import path from 'node:path';
import {
  READ_REVIEW_FILE_DEFAULT_LINES,
  READ_REVIEW_FILE_MAX_LINES,
  READ_REVIEW_FILE_MAX_OUTPUT_CHARS,
  type ReadReviewFileInput,
  type ReadReviewFileOutput,
} from '@agent-delegate/contracts';
import { assertPathContained } from '../../domain/paths/state-paths-policy.js';
import { redactSecrets } from '../../domain/security/log-redaction.js';
import {
  isForbiddenReadonlyPath,
  normalizeRelativeReadonlyPath,
} from '../../domain/security/readonly-path-policy.js';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import { changeDigest } from './delegation-record.js';

const MAX_READABLE_FILE_BYTES = 5 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8192;

export interface ReadonlyFileReadAuditEntry {
  readonly sessionId: string;
  readonly runId: string;
  readonly adapterId: string;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly tool: 'read_review_file';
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

function splitNormalizedLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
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

function resolveContainedReadonlyFile(
  localFs: LocalFsPort,
  cwd: string,
  rawPath: string,
): { readonly relPath: string; readonly realPath: string } {
  const realRoot = localFs.realpath(cwd);
  if (!localFs.stat(realRoot).isDirectory) {
    throw new Error('Workspace root is not a directory.');
  }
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
  if (!reviewCtx?.isVerificationTurn) return undefined;
  if (!reviewCtx.expectedChangeDigest) return false;
  return changeDigest(localFs, cwd, reviewCtx.changedFiles) === reviewCtx.expectedChangeDigest;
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
    resolved = resolveContainedReadonlyFile(deps.localFs, cwd, input.path);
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
    secrets: [session.token, ...(deps.getExtraSecrets?.() ?? [])],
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
