import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import {
  IsoTimestampSchema,
  type NativeAgentSource,
  type NativeSessionEndReason,
  type NativeSessionScanDiagnostic,
  type NormalizedSessionNode,
  SafeNativeSessionIdSchema,
} from '@agent-delegate/shared';
import { getErrnoCode } from '../../config/fs-security.js';
import { ByteOffsetLineFramer } from '../../supervisor/byte-offset-streamer.js';

export const MAX_ZSTD_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_HEAD_TAIL_SLICE_BYTES = 16 * 1024; // 16 KiB
export const DEFAULT_EXCERPT_MAX_BYTES = 16 * 1024; // 16 KiB

export const ZDR_REDACTED_TEXT = '[ZDR 加密推理块（只读跳过）]';
export const CURSOR_RESUME_DISABLED_REASON =
  'Cursor IDE 会话为封闭存储，禁止外部 CLI --resume；请使用「生成简报转交」无损接力。';
export const ANTIGRAVITY_NO_BIN_REASON =
  '本机未检测到 agy CLI 可执行文件，仅支持「生成简报转交」接力。';

/**
 * Checks whether a path targets a Windows WSL UNC share (`\\wsl$\...` or `\\wsl.localhost\...`).
 */
export function isWslUncPath(targetPath: string): boolean {
  const trimmed = targetPath.trim();
  return (
    /^\\\\wsl(?:\$|\.localhost)(?:\\|$)/i.test(trimmed) ||
    /^\/\/wsl(?:\$|\.localhost)(?:\/|$)/i.test(trimmed)
  );
}

/**
 * Deterministic SQLite primary key for `(source, nativeSessionId)` satisfying `EntityIdSchema`.
 */
export function makeNativeSessionPk(source: NativeAgentSource, nativeSessionId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${source}\0${nativeSessionId}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `ns_${digest}`;
}

/**
 * Ensures any discovered external session ID is safe for `SafeNativeSessionIdSchema`
 * without CLI option injection, traversal, or control characters.
 */
export function normalizeSafeNativeSessionId(rawId: unknown, fallbackSeed: string): string {
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (SafeNativeSessionIdSchema.safeParse(trimmed).success) {
      return trimmed;
    }
    const sanitized = trimmed
      .replace(/[\s/\\\x00-\x1f\x7f-\x9f]+/g, '_')
      .replace(/\.\.+/g, '_')
      .replace(/^-+/, 's_')
      .slice(0, 256);
    if (sanitized.length > 0 && sanitized !== '.' && SafeNativeSessionIdSchema.safeParse(sanitized).success) {
      return sanitized;
    }
  }
  const digest = crypto.createHash('sha256').update(fallbackSeed, 'utf8').digest('hex').slice(0, 24);
  return `ext_${digest}`;
}

export function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const iso = new Date(ms).toISOString();
    return IsoTimestampSchema.safeParse(iso).success ? iso : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (IsoTimestampSchema.safeParse(trimmed).success) {
      return trimmed;
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        const ms = num < 1e11 ? num * 1000 : num;
        const iso = new Date(ms).toISOString();
        return IsoTimestampSchema.safeParse(iso).success ? iso : null;
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      const iso = new Date(parsed).toISOString();
      return IsoTimestampSchema.safeParse(iso).success ? iso : null;
    }
  }
  return null;
}

/**
 * Slices `text` strictly on Unicode codepoint boundaries so the resulting UTF-8 byte length is `<= maxBytes`
 * and multi-byte CJK/emoji sequences are never split into `\uFFFD`.
 */
export function sliceUtf8ByByteLimit(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return '';
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  let usedBytes = 0;
  let result = '';
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    result += ch;
    usedBytes += chBytes;
  }
  return result;
}

/**
 * Strips NUL bytes, base64 data URIs, and trims cleanly on UTF-8 codepoint boundaries.
 */
export function sanitizeExcerpt(text: string, maxBytes = DEFAULT_EXCERPT_MAX_BYTES): string {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  const cleaned = text
    .replace(/\0/g, '')
    .replace(/data:[A-Za-z0-9/+.-]+;base64,[A-Za-z0-9+/=]+/g, '[base64-omitted]')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return sliceUtf8ByByteLimit(cleaned, maxBytes);
}

/**
 * Normalizes a local working directory path; resolves `realpathSync.native` only if it exists locally.
 */
export function normalizeRealCwd(rawCwd: unknown): string | null {
  if (typeof rawCwd !== 'string') {
    return null;
  }
  const trimmed = rawCwd.replace(/\0/g, '').trim();
  if (trimmed.length === 0) {
    return null;
  }
  let normalized = trimmed;
  if (normalized.startsWith('file://')) {
    try {
      const url = new URL(normalized);
      let decoded = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/.test(decoded)) {
        decoded = decoded.slice(1);
      }
      normalized = decoded;
    } catch {
      // Keep original string if URL parsing fails.
    }
  }
  try {
    if (fs.existsSync(normalized)) {
      return fs.realpathSync.native(normalized);
    }
  } catch {
    // Non-fatal: preserve normalized string when path is inaccessible.
  }
  return path.normalize(normalized);
}

export function deriveProjectNameFromCwd(cwd: string | null): string | null {
  if (cwd === null || cwd.trim().length === 0) {
    return null;
  }
  const clean = cwd.replace(/[\\/]+$/, '');
  const base = path.basename(clean);
  return base.length > 0 ? base : clean;
}

export function deriveSessionTitle(
  explicitTitle: unknown,
  nodes: readonly NormalizedSessionNode[],
  fallbackId: string,
): string {
  if (typeof explicitTitle === 'string') {
    const cleaned = explicitTitle.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
    if (cleaned.length > 0) {
      return sliceUtf8ByByteLimit(cleaned, 160);
    }
  }
  for (const node of nodes) {
    if (node.role === 'user') {
      const line = node.text.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
      if (line.length > 0) {
        return sliceUtf8ByByteLimit(line, 120);
      }
    }
  }
  for (const node of nodes) {
    if (node.role === 'assistant') {
      const line = node.text.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
      if (line.length > 0) {
        return sliceUtf8ByByteLimit(line, 120);
      }
    }
  }
  return fallbackId;
}

export function buildExcerptFromNodes(
  nodes: readonly NormalizedSessionNode[],
  maxBytes = DEFAULT_EXCERPT_MAX_BYTES,
): string {
  const parts: string[] = [];
  let accBytes = 0;
  for (const node of nodes) {
    if (node.redactedZdr) {
      continue;
    }
    const text = node.text.trim();
    if (text.length === 0) {
      continue;
    }
    const prefix =
      node.role === 'user'
        ? 'U: '
        : node.role === 'assistant'
          ? 'A: '
          : node.role === 'tool'
            ? `T(${node.toolName ?? 'tool'}): `
            : 'S: ';
    const snippet = sanitizeExcerpt(prefix + text, 1024);
    if (snippet.length === 0) {
      continue;
    }
    const nextBytes = Buffer.byteLength(snippet, 'utf8') + 1;
    if (accBytes + nextBytes > maxBytes) {
      const remaining = maxBytes - accBytes;
      if (remaining > 32) {
        parts.push(sliceUtf8ByByteLimit(snippet, remaining));
      }
      break;
    }
    parts.push(snippet);
    accBytes += nextBytes;
  }
  return sanitizeExcerpt(parts.join('\n'), maxBytes);
}

/**
 * Classifies session termination state deterministically from normalized nodes and optional trailing metadata.
 */
export function inferEndReason(
  nodes: readonly NormalizedSessionNode[],
  lastRawMeta?: {
    readonly explicitStopReason?: string | null;
    readonly interrupted?: boolean;
    readonly errorCountHint?: number;
  },
): NativeSessionEndReason {
  if (nodes.length === 0) {
    return lastRawMeta?.interrupted ? 'interrupted' : 'completed';
  }

  let hasUser = false;
  let hasAssistant = false;
  let consecutiveErrors = 0;
  let maxConsecutiveErrors = 0;
  let trailingUnrecoveredError = false;

  for (const node of nodes) {
    if (node.role === 'user') {
      hasUser = true;
      consecutiveErrors = 0;
      trailingUnrecoveredError = false;
    } else if (node.role === 'assistant') {
      hasAssistant = true;
      if (node.interrupted) {
        trailingUnrecoveredError = false;
      } else {
        consecutiveErrors = 0;
        trailingUnrecoveredError = false;
      }
    } else if (node.role === 'tool') {
      const textLower = node.text.toLowerCase();
      const isErr =
        node.interrupted === true ||
        /\b(error|failed|exception|errno|enoent|eacces|timed out)\b/i.test(textLower);
      if (isErr && node.interrupted !== true) {
        consecutiveErrors += 1;
        if (consecutiveErrors > maxConsecutiveErrors) {
          maxConsecutiveErrors = consecutiveErrors;
        }
        trailingUnrecoveredError = true;
      } else if (!node.interrupted) {
        consecutiveErrors = 0;
        trailingUnrecoveredError = false;
      }
    } else if (node.role === 'system') {
      const textLower = node.text.toLowerCase();
      if (/\b(error|failed|exception|fatal)\b/i.test(textLower)) {
        consecutiveErrors += 1;
        if (consecutiveErrors > maxConsecutiveErrors) {
          maxConsecutiveErrors = consecutiveErrors;
        }
        trailingUnrecoveredError = true;
      }
    }
  }

  if (maxConsecutiveErrors >= 2 || (trailingUnrecoveredError && consecutiveErrors >= 1 && (lastRawMeta?.errorCountHint ?? 0) >= 2)) {
    return 'error_cascade';
  }

  const lastNode = nodes[nodes.length - 1]!;
  if (
    lastRawMeta?.interrupted === true ||
    lastNode.interrupted === true ||
    /^(abort|aborted|cancel|cancelled|canceled|interrupt|interrupted|sigint|sigterm)$/i.test(
      (lastRawMeta?.explicitStopReason ?? '').trim(),
    )
  ) {
    return 'interrupted';
  }

  if (trailingUnrecoveredError && consecutiveErrors >= 2) {
    return 'error_cascade';
  }

  if (hasUser && !hasAssistant) {
    return 'abandoned';
  }

  return 'completed';
}

/**
 * Strictly read-only head+tail slice reader using `O_RDONLY`, rejecting symlinks/non-regular files,
 * and closing the FD in `finally`.
 */
export function readHeadAndTailSlice(
  filePath: string,
  sliceBytes = DEFAULT_HEAD_TAIL_SLICE_BYTES,
): { readonly head: string; readonly tail: string; readonly sizeBytes: number; readonly mtimeMs: number } {
  const lst = fs.lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing non-regular or symlinked session file: ${filePath}`);
  }
  const sizeBytes = lst.size;
  const mtimeMs = Math.trunc(lst.mtimeMs);
  if (sizeBytes === 0) {
    return { head: '', tail: '', sizeBytes: 0, mtimeMs };
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const headLen = Math.min(sizeBytes, sliceBytes);
    const headBuf = Buffer.allocUnsafe(headLen);
    let headRead = 0;
    while (headRead < headLen) {
      const n = fs.readSync(fd, headBuf, headRead, headLen - headRead, headRead);
      if (n === 0) break;
      headRead += n;
    }
    const head = headBuf.subarray(0, headRead).toString('utf8');

    if (sizeBytes <= sliceBytes) {
      return { head, tail: head, sizeBytes, mtimeMs };
    }

    const tailLen = Math.min(sizeBytes, sliceBytes);
    const tailOffset = Math.max(0, sizeBytes - tailLen);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    let tailRead = 0;
    while (tailRead < tailLen) {
      const n = fs.readSync(fd, tailBuf, tailRead, tailLen - tailRead, tailOffset + tailRead);
      if (n === 0) break;
      tailRead += n;
    }
    const tail = tailBuf.subarray(0, tailRead).toString('utf8');
    return { head, tail, sizeBytes, mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

export class ZstdDecompressionLimitError extends Error {
  readonly code = 'ZSTD_LIMIT_EXCEEDED' as const;
  readonly limitBytes: number;

  constructor(filePath: string, limitBytes: number) {
    super(`Decompressed output exceeded ${limitBytes} bytes for ${filePath}`);
    this.name = 'ZstdDecompressionLimitError';
    this.limitBytes = limitBytes;
  }
}

/**
 * Decompresses a `.zst` file in memory strictly bounded by `maxBytes` (`MAX_ZSTD_DECOMPRESSED_BYTES`).
 */
export function readZstdFileBoundedSync(
  filePath: string,
  maxBytes = MAX_ZSTD_DECOMPRESSED_BYTES,
): { readonly content: Buffer; readonly sizeBytes: number; readonly mtimeMs: number } {
  const lst = fs.lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing non-regular or symlinked zst file: ${filePath}`);
  }
  const compressed = fs.readFileSync(filePath);
  const decompressed = zlib.zstdDecompressSync(compressed, { maxOutputLength: maxBytes });
  return {
    content: decompressed,
    sizeBytes: lst.size,
    mtimeMs: Math.trunc(lst.mtimeMs),
  };
}

/**
 * Streams a plain `.jsonl` or Zstd-compressed `.jsonl.zst` file through `ByteOffsetLineFramer`
 * using `stream/promises` `pipeline()`, a byte-counting `Transform` enforcing `maxDecompressedBytes`,
 * an `AbortController`, and guaranteed stream cleanup in `finally` (zero Windows FD leaks).
 */
export async function streamLinesBounded(options: {
  readonly filePath: string;
  readonly isZstd: boolean;
  readonly maxDecompressedBytes?: number;
  readonly signal?: AbortSignal;
  readonly onLine: (line: string) => void;
}): Promise<{ readonly truncatedByLimit: boolean; readonly decompressedBytes: number }> {
  const maxBytes = options.maxDecompressedBytes ?? MAX_ZSTD_DECOMPRESSED_BYTES;
  const lst = fs.lstatSync(options.filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing non-regular or symlinked session file: ${options.filePath}`);
  }

  const abortCtl = new AbortController();
  const onExternalAbort = (): void => {
    abortCtl.abort(options.signal?.reason);
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      abortCtl.abort(options.signal.reason);
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let decompressedBytes = 0;
  let truncatedByLimit = false;
  const framer = new ByteOffsetLineFramer({
    filePath: options.filePath,
    onLine: (frame) => {
      options.onLine(frame.line);
    },
    onOversizedLine: () => {
      // Skip pathological multi-megabyte single JSON lines safely while continuing offsets.
    },
  });

  const readStream = fs.createReadStream(options.filePath, { highWaterMark: 64 * 1024 });
  const zstdStream = options.isZstd ? zlib.createZstdDecompress() : null;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      decompressedBytes += chunk.byteLength;
      if (decompressedBytes > maxBytes) {
        truncatedByLimit = true;
        callback(new ZstdDecompressionLimitError(options.filePath, maxBytes));
        return;
      }
      framer.push(chunk);
      callback();
    },
    flush(callback) {
      framer.flush();
      callback();
    },
  });

  try {
    if (zstdStream !== null) {
      await pipeline(readStream, zstdStream, limiter, { signal: abortCtl.signal });
    } else {
      await pipeline(readStream, limiter, { signal: abortCtl.signal });
    }
    return { truncatedByLimit, decompressedBytes };
  } catch (err) {
    if (err instanceof ZstdDecompressionLimitError || truncatedByLimit) {
      framer.flush();
      return { truncatedByLimit: true, decompressedBytes };
    }
    throw err;
  } finally {
    if (options.signal !== undefined) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
    readStream.destroy();
    zstdStream?.destroy();
    limiter.destroy();
  }
}

export type SqliteReadOnlyResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly diagnostic: NativeSessionScanDiagnostic };

export function classifySqliteError(err: unknown): { code: string; message: string } {
  const errMsg = err instanceof Error ? err.message : String(err);
  const errCode =
    typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
      ? err.code
      : '';
  const combined = `${errCode} ${errMsg}`.toUpperCase();
  if (combined.includes('SQLITE_BUSY') || combined.includes('DATABASE IS LOCKED')) {
    return { code: 'SQLITE_BUSY', message: errMsg };
  }
  if (combined.includes('SQLITE_CANTOPEN') || combined.includes('CANNOT OPEN')) {
    return { code: 'SQLITE_CANTOPEN', message: errMsg };
  }
  if (combined.includes('SQLITE_CORRUPT') || combined.includes('MALFORMED')) {
    return { code: 'SQLITE_CORRUPT', message: errMsg };
  }
  if (combined.includes('SQLITE_NOTADB') || combined.includes('NOT A DATABASE')) {
    return { code: 'SQLITE_NOTADB', message: errMsg };
  }
  const errno = getErrnoCode(err);
  if (errno) {
    return { code: errno, message: errMsg };
  }
  return { code: errCode || 'SQLITE_READ_ERROR', message: errMsg };
}

/**
 * Strictly opens an external SQLite database via `new DatabaseSync(dbPath, { readOnly: true })`
 * after checking `lstatSync` (rejecting symlinks & non-regular files) and guarantees `db.close()` in `finally`.
 */
export function withSqliteReadOnly<T>(
  source: NativeAgentSource,
  dbPath: string,
  fn: (db: DatabaseSync) => T,
): SqliteReadOnlyResult<T> {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(dbPath);
  } catch (err) {
    const code = getErrnoCode(err) ?? 'ENOENT';
    return {
      ok: false,
      diagnostic: {
        source,
        level: 'warning',
        path: dbPath,
        code,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return {
      ok: false,
      diagnostic: {
        source,
        level: 'warning',
        path: dbPath,
        code: lst.isSymbolicLink() ? 'SYMLINK_SKIPPED' : 'NOT_A_REGULAR_FILE',
        message: `Skipped non-regular or symlinked SQLite file: ${dbPath}`,
      },
    };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const value = fn(db);
    return { ok: true, value };
  } catch (err) {
    const classified = classifySqliteError(err);
    return {
      ok: false,
      diagnostic: {
        source,
        level: 'warning',
        path: dbPath,
        code: classified.code,
        message: classified.message,
      },
    };
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore secondary close failure.
      }
    }
  }
}

export function getSqliteTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const safeTable = tableName.replace(/[^A-Za-z0-9_]/g, '');
  if (safeTable.length === 0) {
    return new Set();
  }
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(safeTable);
  if (!exists) {
    return new Set();
  }
  const rows = db.prepare(`PRAGMA table_info(${safeTable})`).all() as Array<{ name?: unknown }>;
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string') {
      cols.add(row.name);
    }
  }
  return cols;
}

export function safeJsonParse(raw: unknown): unknown {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function formatToolInputCommand(rawInput: unknown): string | null {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    return trimmed.length > 0 ? sliceUtf8ByByteLimit(trimmed, 512) : null;
  }
  if (typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const key of ['command', 'cmd', 'script', 'shell_command', 'shellCommand']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return sliceUtf8ByByteLimit(val.trim(), 512);
      }
      if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        const joined = (val as string[]).join(' ').trim();
        if (joined.length > 0) {
          return sliceUtf8ByByteLimit(joined, 512);
        }
      }
    }
    for (const key of ['file_path', 'filePath', 'path', 'pattern', 'query', 'url']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return sliceUtf8ByByteLimit(val.trim(), 512);
      }
    }
  }
  return null;
}

/**
 * Safely walks a directory tree without following cyclic directory symlinks.
 */
export function walkRegularFilesSafe(
  rootDir: string,
  options?: {
    readonly maxDepth?: number;
    readonly skipDirNames?: ReadonlySet<string>;
    readonly filterFile?: (fullPath: string, name: string) => boolean;
    readonly onError?: (targetPath: string, code: string, err: unknown) => void;
  },
): Array<{ readonly filePath: string; readonly mtimeMs: number; readonly sizeBytes: number }> {
  const results: Array<{ readonly filePath: string; readonly mtimeMs: number; readonly sizeBytes: number }> = [];
  const visitedRealDirs = new Set<string>();
  const maxDepth = options?.maxDepth ?? 16;

  function visit(dir: string, depth: number): void {
    if (depth > maxDepth) {
      return;
    }
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(dir);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code && code !== 'ENOENT') {
        options?.onError?.(dir, code, err);
      }
      return;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return;
    }
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code && code !== 'ENOENT') {
        options?.onError?.(dir, code, err);
      }
      return;
    }
    if (visitedRealDirs.has(realDir)) {
      return;
    }
    visitedRealDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true });
    } catch (err) {
      const code = getErrnoCode(err) ?? 'EACCES';
      options?.onError?.(realDir, code, err);
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(realDir, entry.name);
      if (entry.isDirectory()) {
        if (options?.skipDirNames?.has(entry.name)) {
          continue;
        }
        visit(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (options?.filterFile && !options.filterFile(fullPath, entry.name)) {
          continue;
        }
        try {
          const st = fs.lstatSync(fullPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            results.push({
              filePath: fullPath,
              mtimeMs: Math.trunc(st.mtimeMs),
              sizeBytes: st.size,
            });
          }
        } catch (err) {
          const code = getErrnoCode(err);
          if (code && code !== 'ENOENT') {
            options?.onError?.(fullPath, code, err);
          }
        }
      }
    }
  }

  visit(rootDir, 0);
  return results;
}

function assertDirectoryReadableSync(dirPath: string): void {
  fs.accessSync(dirPath, fs.constants.R_OK);
  // Windows ACL denials (e.g. icacls /deny) pass fs.accessSync(R_OK) but fail directory enumeration.
  const dir = fs.opendirSync(dirPath);
  try {
    dir.readSync();
  } finally {
    dir.closeSync();
  }
}

export function checkRootAccessible(
  source: NativeAgentSource,
  rootPath: string,
  options?: { readonly explicit?: boolean },
): { readonly accessible: boolean; readonly diagnostic?: NativeSessionScanDiagnostic } {
  try {
    const lst = fs.lstatSync(rootPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return {
        accessible: false,
        diagnostic: {
          source,
          level: 'warning',
          path: rootPath,
          code: lst.isSymbolicLink() ? 'SYMLINK_ROOT_SKIPPED' : 'NOT_A_DIRECTORY',
          message: `Skipped non-directory or symlink root: ${rootPath}`,
        },
      };
    }
    assertDirectoryReadableSync(rootPath);
    return { accessible: true };
  } catch (err) {
    const code = getErrnoCode(err) ?? 'ENOENT';
    const shouldReport = code !== 'ENOENT' || options?.explicit === true;
    return {
      accessible: false,
      ...(shouldReport
        ? {
            diagnostic: {
              source,
              level: 'warning' as const,
              path: rootPath,
              code,
              message: err instanceof Error ? err.message : String(err),
            },
          }
        : {}),
    };
  }
}

export function checkExplicitExtraRootAccessible(
  source: NativeAgentSource,
  rootPath: string,
): NativeSessionScanDiagnostic | null {
  try {
    const lst = fs.lstatSync(rootPath);
    if (lst.isSymbolicLink()) {
      return {
        source,
        level: 'warning',
        path: rootPath,
        code: 'SYMLINK_ROOT_SKIPPED',
        message: `Skipped symlink scan root: ${rootPath}`,
      };
    }
    if (lst.isDirectory()) {
      assertDirectoryReadableSync(rootPath);
      return null;
    }
    if (lst.isFile() && /\.(?:db|sqlite|vscdb)$/i.test(rootPath)) {
      const fd = fs.openSync(rootPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      fs.closeSync(fd);
      return null;
    }
    return {
      source,
      level: 'warning',
      path: rootPath,
      code: 'NOT_A_DIRECTORY',
      message: `Skipped non-directory scan root: ${rootPath}`,
    };
  } catch (err) {
    const code = getErrnoCode(err) ?? 'ENOENT';
    return {
      source,
      level: 'warning',
      path: rootPath,
      code,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
