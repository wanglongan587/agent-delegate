import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EntityIdSchema,
  PositiveSafeIntSchema,
  type RawLogPointer,
  RawLogPointerSchema,
} from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  isPosixPlatform,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
  writeAllSync,
} from '../config/fs-security.js';

export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024; // 4 MiB
export const RAW_LOG_POINTER_HEADER_MAX_BYTES = 256;

export class LogPointerMismatchError extends RangeError {
  readonly code = 'LOG_POINTER_MISMATCH' as const;

  constructor(message: string) {
    super(message);
    this.name = 'LogPointerMismatchError';
  }
}

function readExactSliceFromFd(fd: number, offset: number, length: number): Buffer {
  if (length === 0) {
    return Buffer.alloc(0);
  }
  const out = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, out, totalRead, length - totalRead, offset + totalRead);
    if (n === 0) {
      return out.subarray(0, totalRead);
    }
    totalRead += n;
  }
  return out;
}

function computeFileSha256PrefixFromFd(fd: number, byteLength: number): string {
  if (byteLength <= 0) {
    return crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  }
  const slice = readExactSliceFromFd(fd, 0, byteLength);
  if (slice.byteLength < byteLength) {
    throw new LogPointerMismatchError(
      `Unexpected EOF reading ${byteLength}-byte RawLogPointer header prefix (read ${slice.byteLength} bytes).`,
    );
  }
  return crypto.createHash('sha256').update(slice).digest('hex');
}

export type LineTerminatorKind = 'lf' | 'crlf' | 'eof';

export interface StdoutLineFrame extends RawLogPointer {
  readonly line: string;
  readonly terminatedBy: LineTerminatorKind;
}

export interface OversizedLineInfo extends RawLogPointer {
  readonly maxLineBytes: number;
  readonly terminatedBy: LineTerminatorKind;
}

export interface ByteOffsetLineFramerOptions {
  filePath: string;
  maxLineBytes?: number;
  onLine: (frame: StdoutLineFrame) => void;
  onOversizedLine?: (info: OversizedLineInfo) => void;
}

/**
 * Raw `Buffer` (`0x0a`) line framer emitting exact payload-only `{ filePath, byteOffset, byteLength }`
 * pointers across arbitrary chunk splits of multi-byte UTF-8, CRLF boundaries, empty lines,
 * invalid UTF-8 bytes, and oversized lines without holding giant lines in RAM.
 */
export class ByteOffsetLineFramer {
  readonly filePath: string;
  readonly maxLineBytes: number;

  private readonly resolvedFilePath: string;
  private readonly onLine: (frame: StdoutLineFrame) => void;
  private readonly onOversizedLine?: (info: OversizedLineInfo) => void;

  private totalBytesProcessed = 0;
  private lineStartOffset = 0;
  private currentLineRawBytes = 0;
  private pendingChunks: Buffer[] = [];
  private lastByteWasCR = false;
  private oversized = false;
  private emittedLines = 0;
  private emittedOversizedLines = 0;
  private cachedFileIno: string | null = null;
  private cachedHeaderByteLength = -1;
  private cachedHeaderSha256: string | null = null;

  constructor(options: ByteOffsetLineFramerOptions) {
    if (typeof options.filePath !== 'string' || options.filePath.trim().length === 0) {
      throw new TypeError('ByteOffsetLineFramer requires a non-empty filePath.');
    }
    this.filePath = options.filePath;
    this.resolvedFilePath = path.resolve(options.filePath);
    this.maxLineBytes = PositiveSafeIntSchema.parse(
      options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
    );
    this.onLine = options.onLine;
    this.onOversizedLine = options.onOversizedLine;
  }

  get totalBytes(): number {
    return this.totalBytesProcessed;
  }

  get lineCount(): number {
    return this.emittedLines;
  }

  get oversizedLineCount(): number {
    return this.emittedOversizedLines;
  }

  push(chunk: Buffer | Uint8Array): void {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (buf.length === 0) {
      return;
    }

    let pos = 0;
    while (pos < buf.length) {
      const nlIdx = buf.indexOf(0x0a, pos);
      const segEnd = nlIdx === -1 ? buf.length : nlIdx;
      const segLen = segEnd - pos;
      let seg: Buffer | null = null;

      if (segLen > 0) {
        seg = pos === 0 && segEnd === buf.length ? buf : buf.subarray(pos, segEnd);
        this.currentLineRawBytes += segLen;
        this.lastByteWasCR = seg[seg.length - 1] === 0x0d;

        if (!this.oversized) {
          const withinExactCrBoundary =
            this.currentLineRawBytes === this.maxLineBytes + 1 && this.lastByteWasCR;
          if (this.currentLineRawBytes <= this.maxLineBytes || withinExactCrBoundary) {
            if (nlIdx === -1) {
              // Copy carried segment so caller buffer reuse cannot mutate buffered bytes.
              this.pendingChunks.push(Buffer.from(seg));
            }
          } else {
            // Immediately release buffered RAM for oversized lines while preserving exact offsets.
            this.oversized = true;
            this.pendingChunks = [];
          }
        }
      }

      if (nlIdx === -1) {
        this.totalBytesProcessed += segLen;
        break;
      }

      const isCRLF = this.lastByteWasCR && this.currentLineRawBytes > 0;
      const payloadByteLength = isCRLF ? this.currentLineRawBytes - 1 : this.currentLineRawBytes;
      const terminatedBy: LineTerminatorKind = isCRLF ? 'crlf' : 'lf';
      const byteOffset = this.lineStartOffset;
      const isOversized = this.oversized || payloadByteLength > this.maxLineBytes;
      const lineStr = isOversized ? null : this.decodeCurrentLine(seg, payloadByteLength);

      // Advance offsets and reset per-line buffers BEFORE invoking callbacks so a direct caller
      // throwing synchronously leaves framer state completely consistent.
      this.lineStartOffset += this.currentLineRawBytes + 1;
      this.totalBytesProcessed += segLen + 1;
      this.currentLineRawBytes = 0;
      this.pendingChunks = [];
      this.lastByteWasCR = false;
      this.oversized = false;
      pos = nlIdx + 1;

      const diskMeta = this.captureDiskMetadata();
      if (isOversized) {
        this.emittedOversizedLines += 1;
        this.onOversizedLine?.({
          filePath: this.filePath,
          byteOffset,
          byteLength: payloadByteLength,
          ...diskMeta,
          maxLineBytes: this.maxLineBytes,
          terminatedBy,
        });
      } else {
        this.emittedLines += 1;
        this.onLine({
          filePath: this.filePath,
          byteOffset,
          byteLength: payloadByteLength,
          ...diskMeta,
          line: lineStr!,
          terminatedBy,
        });
      }
    }
  }

  /**
   * Flushes any trailing EOF bytes that did not end with `0x0a`.
   * Trailing `\r` at EOF (without a following `\n`) is preserved verbatim in payload bytes.
   * Clean EOF immediately after `\n` (or an empty stream) emits nothing. Idempotent.
   */
  flush(): void {
    if (this.currentLineRawBytes === 0) {
      return;
    }

    const byteOffset = this.lineStartOffset;
    const payloadByteLength = this.currentLineRawBytes;
    const isOversized = this.oversized || payloadByteLength > this.maxLineBytes;
    const lineStr = isOversized ? null : this.decodeCurrentLine(null, payloadByteLength);

    this.lineStartOffset += this.currentLineRawBytes;
    this.currentLineRawBytes = 0;
    this.pendingChunks = [];
    this.lastByteWasCR = false;
    this.oversized = false;

    const diskMeta = this.captureDiskMetadata();
    if (isOversized) {
      this.emittedOversizedLines += 1;
      this.onOversizedLine?.({
        filePath: this.filePath,
        byteOffset,
        byteLength: payloadByteLength,
        ...diskMeta,
        maxLineBytes: this.maxLineBytes,
        terminatedBy: 'eof',
      });
    } else {
      this.emittedLines += 1;
      this.onLine({
        filePath: this.filePath,
        byteOffset,
        byteLength: payloadByteLength,
        ...diskMeta,
        line: lineStr!,
        terminatedBy: 'eof',
      });
    }
  }

  private captureDiskMetadata(): Partial<
    Pick<RawLogPointer, 'fileIno' | 'fileSize' | 'headerByteLength' | 'headerSha256'>
  > {
    let lst: fs.BigIntStats;
    try {
      lst = fs.lstatSync(this.resolvedFilePath, { bigint: true });
    } catch {
      // Tolerate diskless unit tests where filePath does not exist on disk.
      return {};
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return {};
    }
    if (lst.size < 0n || lst.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      return {};
    }
    const fileSize = Number(lst.size);
    const fileIno = lst.ino.toString();
    const headerByteLength = Math.min(RAW_LOG_POINTER_HEADER_MAX_BYTES, fileSize);

    if (
      this.cachedFileIno === fileIno &&
      this.cachedHeaderByteLength === headerByteLength &&
      this.cachedHeaderSha256 !== null
    ) {
      return {
        fileIno,
        fileSize,
        headerByteLength,
        headerSha256: this.cachedHeaderSha256,
      };
    }

    if (headerByteLength === 0) {
      const emptyHash = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
      this.cachedFileIno = fileIno;
      this.cachedHeaderByteLength = 0;
      this.cachedHeaderSha256 = emptyHash;
      return {
        fileIno,
        fileSize,
        headerByteLength: 0,
        headerSha256: emptyHash,
      };
    }

    const flags =
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = fs.openSync(this.resolvedFilePath, flags);
    } catch {
      return {};
    }
    try {
      const headerSha256 = computeFileSha256PrefixFromFd(fd, headerByteLength);
      this.cachedFileIno = fileIno;
      this.cachedHeaderByteLength = headerByteLength;
      this.cachedHeaderSha256 = headerSha256;
      return {
        fileIno,
        fileSize,
        headerByteLength,
        headerSha256,
      };
    } catch {
      return {};
    } finally {
      fs.closeSync(fd);
    }
  }

  private decodeCurrentLine(trailingSeg: Buffer | null, payloadByteLength: number): string {
    if (payloadByteLength === 0) {
      return '';
    }
    if (this.pendingChunks.length === 0) {
      if (trailingSeg === null) {
        return '';
      }
      return trailingSeg.subarray(0, payloadByteLength).toString('utf8');
    }
    if (trailingSeg !== null && trailingSeg.length > 0) {
      this.pendingChunks.push(trailingSeg);
    }
    const combined =
      this.pendingChunks.length === 1
        ? this.pendingChunks[0]!
        : Buffer.concat(this.pendingChunks, this.currentLineRawBytes);
    return combined.subarray(0, payloadByteLength).toString('utf8');
  }
}

/**
 * Synchronous `0o600` private log file writer opened with `O_NOFOLLOW`.
 * Synchronous `write()` guarantees that any `onStdoutLine` callback immediately calling
 * `readRawLogPointer(frame)` observes 100% of the bytes already written on disk with zero async race.
 */
export class PrivateLogFileWriter {
  readonly filePath: string;
  private fd: number | null;
  private totalWritten = 0;

  constructor(filePath: string) {
    const resolved = path.resolve(filePath);
    this.filePath = resolved;

    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);

    let fd: number;
    try {
      fd = fs.openSync(resolved, flags, PRIVATE_FILE_MODE);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ELOOP') {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing symlink for run log file: ${resolved}`,
          { targetPath: resolved, cause: err },
        );
      }
      if (code === 'ENXIO' || code === 'EISDIR') {
        throw new StateRootSecurityError(
          'NOT_A_REGULAR_FILE',
          `Expected regular file for run log: ${resolved}`,
          { targetPath: resolved, cause: err },
        );
      }
      if (code === 'EACCES') {
        let lst: fs.Stats | null = null;
        try {
          lst = fs.lstatSync(resolved);
        } catch {
          lst = null;
        }
        if (lst !== null) {
          if (lst.isSymbolicLink()) {
            throw new StateRootSecurityError(
              'SYMLINK_REJECTED',
              `Refusing symlink for run log file: ${resolved}`,
              { targetPath: resolved, cause: err },
            );
          }
          if (!lst.isFile()) {
            throw new StateRootSecurityError(
              'NOT_A_REGULAR_FILE',
              `Expected regular file for run log: ${resolved}`,
              { targetPath: resolved, cause: err },
            );
          }
          assertOwnedByCurrentUid(lst, resolved);
        }
      }
      throw err;
    }

    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        throw new StateRootSecurityError(
          'NOT_A_REGULAR_FILE',
          `Expected regular file for run log: ${resolved}`,
          { targetPath: resolved },
        );
      }
      assertOwnedByCurrentUid(st, resolved);
      if (isPosixPlatform()) {
        fs.fchmodSync(fd, PRIVATE_FILE_MODE);
      }
      this.fd = fd;
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
      throw err;
    }
  }

  get bytesWritten(): number {
    return this.totalWritten;
  }

  get isOpen(): boolean {
    return this.fd !== null;
  }

  write(chunk: Buffer | Uint8Array): number {
    if (this.fd === null) {
      throw new Error(`Cannot write to closed PrivateLogFileWriter (${this.filePath}).`);
    }
    if (chunk.byteLength === 0) {
      return 0;
    }
    const written = writeAllSync(this.fd, chunk);
    this.totalWritten += written;
    return written;
  }

  /**
   * Flushes file data to storage and closes the file descriptor. Idempotent.
   */
  syncAndClose(): void {
    if (this.fd === null) {
      return;
    }
    const fd = this.fd;
    this.fd = null;
    try {
      try {
        fs.fdatasyncSync(fd);
      } catch {
        try {
          fs.fsyncSync(fd);
        } catch {
          // Ignore fsync failure on virtual filesystems.
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

export interface PreparedRunLogFiles {
  readonly runLogDir: string;
  readonly agentJsonlPath: string;
  readonly stderrLogPath: string;
  readonly stdoutWriter: PrivateLogFileWriter;
  readonly stderrWriter: PrivateLogFileWriter;
}

/**
 * Validates `runId` via `EntityIdSchema`, ensures `<logsDir>/<runId>` exists with mode `0o700`,
 * and opens `0o600` writers for `agent.jsonl` and `stderr.log`.
 */
export function prepareRunLogFiles(logsDir: string, runId: string): PreparedRunLogFiles {
  const validRunId = EntityIdSchema.parse(runId);
  const resolvedLogsDir = path.resolve(logsDir);
  const runLogDir = path.join(resolvedLogsDir, validRunId);
  assertPathContained(resolvedLogsDir, runLogDir);

  ensurePrivateDirectory(resolvedLogsDir);
  ensurePrivateDirectory(runLogDir);

  const agentJsonlPath = path.join(runLogDir, 'agent.jsonl');
  const stderrLogPath = path.join(runLogDir, 'stderr.log');

  const stdoutWriter = new PrivateLogFileWriter(agentJsonlPath);
  let stderrWriter: PrivateLogFileWriter;
  try {
    stderrWriter = new PrivateLogFileWriter(stderrLogPath);
  } catch (err) {
    stdoutWriter.syncAndClose();
    throw err;
  }

  return {
    runLogDir,
    agentJsonlPath,
    stderrLogPath,
    stdoutWriter,
    stderrWriter,
  };
}

/**
 * Reads the exact raw byte slice specified by a `RawLogPointer` directly from disk.
 */
export function readRawLogPointer(pointer: RawLogPointer): Buffer {
  const valid = RawLogPointerSchema.parse(pointer);
  const resolved = path.resolve(valid.filePath);
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(resolved, flags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ELOOP') {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink for RawLogPointer target: ${resolved}`,
        { targetPath: resolved, cause: err },
      );
    }
    if (code === 'ENXIO' || code === 'EISDIR') {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `RawLogPointer target is not a regular file: ${resolved}`,
        { targetPath: resolved, cause: err },
      );
    }
    if (code === 'EACCES') {
      let lst: fs.Stats | null = null;
      try {
        lst = fs.lstatSync(resolved);
      } catch {
        lst = null;
      }
      if (lst !== null) {
        if (lst.isSymbolicLink()) {
          throw new StateRootSecurityError(
            'SYMLINK_REJECTED',
            `Refusing symlink for RawLogPointer target: ${resolved}`,
            { targetPath: resolved, cause: err },
          );
        }
        if (!lst.isFile()) {
          throw new StateRootSecurityError(
            'NOT_A_REGULAR_FILE',
            `RawLogPointer target is not a regular file: ${resolved}`,
            { targetPath: resolved, cause: err },
          );
        }
        assertOwnedByCurrentUid(lst, resolved);
      }
    }
    throw err;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `RawLogPointer target is not a regular file: ${resolved}`,
        { targetPath: resolved },
      );
    }
    assertOwnedByCurrentUid(stat, resolved);

    // Generation / rotation / replacement validation (when recorded on the pointer).
    // Legacy pointers without these optional fields remain backward-compatible.
    if (valid.fileIno !== undefined) {
      const bigStat = fs.fstatSync(fd, { bigint: true });
      const actualIno = bigStat.ino.toString();
      const expectedIno = String(valid.fileIno);
      if (actualIno !== expectedIno) {
        throw new LogPointerMismatchError(
          `RawLogPointer inode mismatch for ${resolved}: expected ${expectedIno}, got ${actualIno} (log file rotated or replaced).`,
        );
      }
    }
    if (valid.fileSize !== undefined && stat.size < valid.fileSize) {
      throw new LogPointerMismatchError(
        `RawLogPointer file size ${stat.size} is smaller than captured size ${valid.fileSize} (${resolved}; log file truncated or replaced).`,
      );
    }
    if (valid.headerByteLength !== undefined && valid.headerSha256 !== undefined) {
      if (stat.size < valid.headerByteLength) {
        throw new LogPointerMismatchError(
          `RawLogPointer header prefix (${valid.headerByteLength} bytes) exceeds file size ${stat.size} (${resolved}).`,
        );
      }
      const actualHeaderSha256 = computeFileSha256PrefixFromFd(fd, valid.headerByteLength);
      if (actualHeaderSha256 !== valid.headerSha256) {
        throw new LogPointerMismatchError(
          `RawLogPointer header digest mismatch for ${resolved} (log file rotated or replaced).`,
        );
      }
    }

    if (valid.byteOffset > stat.size || valid.byteLength > stat.size - valid.byteOffset) {
      throw new RangeError(
        `RawLogPointer range [${valid.byteOffset}, +${valid.byteLength}) exceeds file size ${stat.size} (${resolved}).`,
      );
    }
    if (valid.byteLength === 0) {
      return Buffer.alloc(0);
    }
    const out = Buffer.allocUnsafe(valid.byteLength);
    let totalRead = 0;
    while (totalRead < valid.byteLength) {
      const n = fs.readSync(
        fd,
        out,
        totalRead,
        valid.byteLength - totalRead,
        valid.byteOffset + totalRead,
      );
      if (n === 0) {
        throw new RangeError(
          `Unexpected EOF reading RawLogPointer(${valid.filePath} @ ${valid.byteOffset}+${valid.byteLength}): read only ${totalRead} bytes.`,
        );
      }
      totalRead += n;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

export function readRawLogPointerUtf8(pointer: RawLogPointer): string {
  return readRawLogPointer(pointer).toString('utf8');
}
