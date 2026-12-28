import { normalizeToolResultContent } from '../../../ports/agent-driver.js';
export { normalizeToolResultContent };
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { type RawLogPointer } from '@agent-delegate/contracts';
import type { ExtractedToolTargets } from '../../../domain/tools/tool-categorizer.js';
import type { StdoutLineFrame } from '../../../ports/process-supervisor.js';

export type { StdoutLineFrame };

/**
 * Result of parsing one JSONL stdout frame. `ok: false` frames are never fatal: the
 * caller counts them (`malformedLines`) and moves on.
 */
type ParsedJsonlLine =
  | {
      readonly ok: true;
      readonly value: Record<string, unknown>;
      readonly rawPointer: RawLogPointer;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid_json' | 'oversized' | 'not_an_object';
      readonly rawPointer: RawLogPointer;
      readonly preview: string;
    };

const PREVIEW_MAX_CHARS = 160;

/** Strips a `StdoutLineFrame` (or extended pointer) down to the canonical `RawLogPointer` stored on events, preserving optional rotation-detection metadata when present. */
export function toRawLogPointer(frame: RawLogPointer): RawLogPointer {
  return {
    filePath: frame.filePath,
    byteOffset: frame.byteOffset,
    byteLength: frame.byteLength,
    ...(frame.fileIno !== undefined ? { fileIno: frame.fileIno } : {}),
    ...(frame.fileSize !== undefined ? { fileSize: frame.fileSize } : {}),
    ...(frame.headerByteLength !== undefined ? { headerByteLength: frame.headerByteLength } : {}),
    ...(frame.headerSha256 !== undefined ? { headerSha256: frame.headerSha256 } : {}),
  };
}

function previewOf(line: string): string {
  const escaped = line
    .slice(0, PREVIEW_MAX_CHARS)
    .replace(/[\x00-\x1f\x7f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return line.length > PREVIEW_MAX_CHARS ? `${escaped}…` : escaped;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses one framed stdout line as a JSON object. Blank lines, truncated ("oversized")
 * payloads, non-JSON text and JSON that is not an object all yield `ok: false`.
 */
export function parseJsonlFrame(frame: StdoutLineFrame): ParsedJsonlLine {
  const rawPointer = toRawLogPointer(frame);
  const line = frame.line;
  if (frame.terminatedBy === 'eof' && line.length === 0) {
    return { ok: false, reason: 'invalid_json', rawPointer, preview: '' };
  }
  if (line.length === 0 || line.trim().length === 0) {
    return { ok: false, reason: 'invalid_json', rawPointer, preview: '' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'invalid_json', rawPointer, preview: previewOf(line) };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'not_an_object', rawPointer, preview: previewOf(line) };
  }
  return { ok: true, value: parsed, rawPointer };
}

/** Returns `v` when it is a non-negative safe integer, otherwise `undefined`. */
export function safeNonNegativeInt(v: unknown): number | undefined {
  if (typeof v === 'bigint') {
    return v >= 0n && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : undefined;
  }
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    return undefined;
  }
  return v;
}

/** Returns `v` when it is a finite non-negative number, otherwise `undefined`. */
export function safeNonNegativeNumber(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    return undefined;
  }
  return v;
}

/** Human-readable one-line description of a tool invocation for permission requests. */
export function buildToolDescription(toolName: string, targets: ExtractedToolTargets): string {
  if (targets.command !== undefined && targets.command.length > 0) {
    return `Execute ${toolName}: ${targets.command}`;
  }
  if (targets.targetPaths.length > 0) {
    return `Invoke ${toolName} on ${targets.targetPaths.join(', ')}`;
  }
  if (targets.cwdPaths.length > 0) {
    return `Invoke ${toolName} in ${targets.cwdPaths.join(', ')}`;
  }
  return `Invoke tool ${toolName}`;
}

const DEFAULT_STDERR_TAIL_BYTES = 4096;

/** Bounded stderr tail (≤ `limit` chars) used for crash / no-result diagnostics. */
export class StderrTail {
  private buf = '';

  constructor(private readonly limit: number = DEFAULT_STDERR_TAIL_BYTES) {}

  append(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    this.buf = `${this.buf}${text}`.slice(-this.limit);
  }

  get value(): string {
    return this.buf;
  }
}

/**
 * Reads the last `maxBytes` of a text file (stderr logs). Returns `fallback` when the path is empty or
 * unreadable, and `''` when the file exists but is empty — an empty stderr log is authoritative "no
 * stderr", not "unknown". Never throws.
 */
export function readTailOfFile(
  filePath: string,
  fallback: string,
  maxBytes: number = DEFAULT_STDERR_TAIL_BYTES,
): string {
  if (filePath.length === 0) {
    return fallback;
  }
  try {
    const fd = openSync(filePath, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size === 0) {
        return '';
      }
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing / unreadable log: the streamed tail is the only evidence left.
    return fallback;
  }
}

/** How a managed CLI process ended — the subset of `ManagedExitResult` the diagnostics need. */
interface ProcessExitFacts {
  readonly exitCode: number | null;
  readonly signal: string | null;
}

/**
 * True when the managed process FAILED (non-zero exit, or killed by a signal) rather than finishing
 * normally. A `null` exit code with no signal means "unknown" (e.g. the supervisor never observed the
 * child) and is deliberately NOT treated as a startup failure.
 */
export function isStartupFailure(exit: ProcessExitFacts): boolean {
  return exit.signal !== null || (exit.exitCode !== null && exit.exitCode !== 0);
}

/**
 * Error-fidelity contract for terminal driver outcomes: when the managed CLI FAILED to run (non-zero
 * exit / fatal signal), the reported message must state the real process outcome and carry the real
 * stderr tail — never only a downstream protocol symptom ("no session id", "transport closed",
 * "no result frame"), which sends investigators after the wrong root cause.
 *
 * `subject` names the CLI/process ("Pi", "codex app-server", …). The stderr tail is kept verbatim as
 * the message body so existing diagnostics (and their assertions) keep matching; the exit code /
 * signal is prefixed so the process outcome is never lost, including when stderr is empty.
 */
export function describeStartupFailure(
  subject: string,
  exit: ProcessExitFacts,
  stderrTail: string,
): string {
  const cause =
    exit.signal !== null
      ? `terminated by ${exit.signal}`
      : `exited with code ${exit.exitCode ?? 'null'}`;
  const tail = stderrTail.trim();
  return tail.length > 0 ? `${subject} ${cause}: ${tail}` : `${subject} ${cause}.`;
}

/**
 * Auth-file presence heuristic shared by `probe()` implementations: `'authenticated'` when
 * `authFilePath` names an existing regular file, otherwise `'unauthenticated'`. Never reads
 * the file contents (the user's real `~/.codex` / `~/.pi` auth material is never opened).
 * Like `probeCliVersion`, this performs I/O only when called — nothing happens at import.
 */
export function looksLikeAuthFile(authFilePath: string): 'authenticated' | 'unauthenticated' {
  if (typeof authFilePath !== 'string' || authFilePath.length === 0) {
    return 'unauthenticated';
  }
  try {
    const stat = statSync(authFilePath);
    return stat.isFile() ? 'authenticated' : 'unauthenticated';
  } catch {
    return 'unauthenticated';
  }
}
