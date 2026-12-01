import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { type RawLogPointer } from '@agent-delegate/shared';
import type { ExtractedToolTargets } from '../core/tool-categorizer.js';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import { resolveSpawnTarget } from '../../supervisor/win32-spawn.js';

export type { StdoutLineFrame };

/**
 * Result of parsing one JSONL stdout frame. `ok: false` frames are never fatal: the
 * caller counts them (`malformedLines`) and moves on.
 */
export type ParsedJsonlLine =
  | { readonly ok: true; readonly value: Record<string, unknown>; readonly rawPointer: RawLogPointer }
  | {
      readonly ok: false;
      readonly reason: 'invalid_json' | 'oversized' | 'not_an_object';
      readonly rawPointer: RawLogPointer;
      readonly preview: string;
    };

const PREVIEW_MAX_CHARS = 160;

/** Strips a `StdoutLineFrame` down to the exact `RawLogPointer` triple stored on events. */
export function toRawLogPointer(frame: StdoutLineFrame): RawLogPointer {
  return {
    filePath: frame.filePath,
    byteOffset: frame.byteOffset,
    byteLength: frame.byteLength,
  };
}

function previewOf(line: string): string {
  const escaped = line.slice(0, PREVIEW_MAX_CHARS).replace(/[\x00-\x1f\x7f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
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

function normalizeTextBlock(block: unknown): string {
  if (typeof block === 'string') {
    return block;
  }
  if (isPlainObject(block) && typeof block['text'] === 'string') {
    return block['text'];
  }
  return '';
}

/**
 * Normalizes heterogeneous tool-result payloads (Claude `tool_result.content`, Pi
 * `result`/`partialResult`) into a plain string: strings pass through, `{content: [...]}` /
 * arrays of text blocks are joined with `\n`, objects are JSON-serialized, anything else
 * becomes `String(value)`.
 */
export function normalizeToolResultContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (content === undefined || content === null) {
    return '';
  }
  if (Array.isArray(content)) {
    const parts = content.map(normalizeTextBlock).filter((s) => s.length > 0);
    if (parts.length === 0) {
      // Non-text blocks (e.g. images) → lossless JSON so nothing is silently dropped.
      return JSON.stringify(content);
    }
    return parts.join('\n');
  }
  if (isPlainObject(content)) {
    const inner = content['content'];
    if (inner !== undefined) {
      return normalizeToolResultContent(inner);
    }
    return JSON.stringify(content);
  }
  return String(content);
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

export type ProbeCliVersionResult =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly version: null; readonly error: string; readonly code: string };

export interface ProbeCliVersionOptions {
  readonly binary: string;
  readonly args?: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /**
   * Optional cancellation signal. When aborted, the probe child is killed promptly (Node's
   * execFile `signal` support) and the probe resolves `{ ok:false, code:'ABORTED' }` — probes
   * are best-effort diagnostics and never throw. When omitted, an ambient signal installed via
   * `withProbeAbortSignal` (e.g. by DoctorService for a superseded scan) is used if present.
   */
  readonly signal?: AbortSignal;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

/**
 * Ambient probe-cancellation context. `DoctorService` runs a scan's probe round inside
 * `withProbeAbortSignal(signal, ...)` so that EVERY `probeCliVersion` child spawned by any
 * driver during that round can be killed when the scan is superseded — without changing the
 * frozen `DriverProbeOptions` contract or any driver's probe() call sites.
 */
const probeAbortContext = new AsyncLocalStorage<AbortSignal>();

/** Runs `fn` with an ambient probe-abort signal visible to every `probeCliVersion` it spawns. */
export function withProbeAbortSignal<T>(signal: AbortSignal, fn: () => T): T {
  return probeAbortContext.run(signal, fn);
}

function errnoCodeOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return undefined;
}

/**
 * Runs `<binary> --version` (or `args`) via `child_process.execFile` — NO shell — with a
 * bounded timeout and the exact env passed by the caller (the driver supplies the sandbox
 * env; this helper never reads `process.env` on its own). Used for `probe()` ONLY, never for
 * turns (turns MUST go through `ProcessSupervisor.spawnManaged`).
 *
 * - ENOENT → `{ ok: false, code: 'ENOENT' }` (CLI not installed).
 * - EACCES / spawn errors → `code` = errno string.
 * - Non-zero exit / signal / timeout → `code` = `'EXIT_<n>'` / `'SIGNAL_<sig>'` / `'TIMEOUT'`.
 * - Empty stdout → `code` = `'EMPTY_OUTPUT'`.
 */
export async function probeCliVersion(opts: ProbeCliVersionOptions): Promise<ProbeCliVersionResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const args = opts.args ?? ['--version'];
  const abortSignal = opts.signal ?? probeAbortContext.getStore();

  return new Promise<ProbeCliVersionResult>((resolve) => {
    try {
      const target = resolveSpawnTarget(opts.binary, args, opts.env);
      const child = execFile(
        target.command,
        [...target.args],
        {
          cwd: opts.cwd,
          env: opts.env,
          timeout: timeoutMs,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 1024 * 1024,
          ...(abortSignal !== undefined ? { signal: abortSignal } : {}),
        },
        (err, stdout) => {
          if (err !== null && err !== undefined) {
            // Abort wins over the generic killed/signal classification: a superseded scan's
            // probe reports ABORTED, never a spurious TIMEOUT.
            if (abortSignal?.aborted === true) {
              resolve({ ok: false, version: null, error: 'Probe aborted (scan superseded by a stricter-budget caller).', code: 'ABORTED' });
              return;
            }
            const code = errnoCodeOf(err);
            const killed = (err as { readonly killed?: unknown }).killed === true;
            const signal = (err as { readonly signal?: unknown }).signal;
            if (killed && code === undefined) {
              resolve({ ok: false, version: null, error: `Probe timed out after ${timeoutMs}ms.`, code: 'TIMEOUT' });
              return;
            }
            if (typeof signal === 'string' && signal.length > 0) {
              resolve({ ok: false, version: null, error: `Probe terminated by ${signal}.`, code: `SIGNAL_${signal}` });
              return;
            }
            if (code !== undefined) {
              resolve({ ok: false, version: null, error: err.message, code });
              return;
            }
            const exitCode = (err as { readonly code?: unknown }).code;
            const exitNum = typeof exitCode === 'number' ? exitCode : -1;
            resolve({ ok: false, version: null, error: err.message, code: `EXIT_${exitNum}` });
            return;
          }
          const version = stdout.trim();
          if (version.length === 0) {
            resolve({ ok: false, version: null, error: 'CLI printed an empty version string.', code: 'EMPTY_OUTPUT' });
            return;
          }
          resolve({ ok: true, version });
        },
      );
      // Never let the probe child inherit our stdin/stderr.
      child.stdin?.end();
    } catch (err) {
      resolve({ ok: false, version: null, error: err instanceof Error ? err.message : String(err), code: errnoCodeOf(err) ?? 'SPAWN_FAILED' });
    }
  });
}

export const DEFAULT_STDERR_TAIL_BYTES = 4096;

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
export function readTailOfFile(filePath: string, fallback: string, maxBytes: number = DEFAULT_STDERR_TAIL_BYTES): string {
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
export interface ProcessExitFacts {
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
export function describeStartupFailure(subject: string, exit: ProcessExitFacts, stderrTail: string): string {
  const cause = exit.signal !== null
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
