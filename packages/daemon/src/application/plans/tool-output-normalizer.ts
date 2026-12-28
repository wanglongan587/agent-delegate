import { normalizeToolResultContent } from '../../ports/agent-driver.js';
import { redactSecrets } from '../../domain/security/log-redaction.js';

export const TRUNCATED_OUTPUT_MARKER = '\n… [已截断中间输出] …\n';
const NEWLINE_SNAP_WINDOW_BYTES = 256;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serializeFallbackValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || value === undefined) {
    return '';
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Normalizes heterogeneous tool outputs across Claude Code, Codex, OpenCode, and Pi
 * into a human-readable string suitable for preview truncation and secret redaction.
 */
export function normalizeToolOutputForPreview(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (output === null || output === undefined) {
    return '';
  }
  if (isPlainObject(output) && typeof output['aggregatedOutput'] === 'string') {
    let base = output['aggregatedOutput'];
    if (base.length === 0) {
      if (output['error'] !== undefined && output['error'] !== null) {
        base = serializeFallbackValue(output['error']);
      } else if (output['result'] !== undefined && output['result'] !== null) {
        base = serializeFallbackValue(output['result']);
      }
    }
    if (typeof output['exitCode'] === 'number' && Number.isFinite(output['exitCode'])) {
      const exitTag = `[exit ${output['exitCode']}]`;
      return base.length > 0 ? `${base}\n${exitTag}` : exitTag;
    }
    return base;
  }
  if ((isPlainObject(output) && 'content' in output) || Array.isArray(output)) {
    return normalizeToolResultContent(output);
  }
  return serializeFallbackValue(output);
}

/**
 * Finds the largest byte offset `<= maxBytes` that does not split a multi-byte UTF-8 sequence.
 */
function findUtf8HeadBoundary(buf: Buffer, maxBytes: number): number {
  if (maxBytes <= 0) {
    return 0;
  }
  if (maxBytes >= buf.length) {
    return buf.length;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return end;
}

/**
 * Finds the smallest byte offset `>= startOffset` that does not start on a UTF-8 continuation byte.
 */
function findUtf8TailBoundary(buf: Buffer, startOffset: number): number {
  if (startOffset <= 0) {
    return 0;
  }
  if (startOffset >= buf.length) {
    return buf.length;
  }
  let start = startOffset;
  while (start < buf.length && (buf[start]! & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return start;
}

export function sliceUtf8HeadFromBuffer(buf: Buffer, maxBytes: number): string {
  const end = findUtf8HeadBoundary(buf, maxBytes);
  return buf
    .subarray(0, end)
    .toString('utf8')
    .replace(/\uFFFD+$/, '');
}

export function sliceUtf8TailFromBuffer(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  const startOffset = Math.max(0, buf.length - maxBytes);
  const start = findUtf8TailBoundary(buf, startOffset);
  return buf
    .subarray(start)
    .toString('utf8')
    .replace(/^\uFFFD+/, '');
}

export function sliceUtf8HeadSafe(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) {
    return '';
  }
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) {
    return input;
  }
  return sliceUtf8HeadFromBuffer(buf, maxBytes);
}

export function sliceUtf8TailSafe(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) {
    return '';
  }
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) {
    return input;
  }
  return sliceUtf8TailFromBuffer(buf, maxBytes);
}

interface TruncateToolOutputOptions {
  readonly secrets?: readonly (string | undefined)[];
  readonly maxBytes: number;
  readonly headBudgetBytes?: number;
  readonly tailBudgetBytes?: number;
}

interface TruncatedToolOutputResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly outputBytes: number;
}

/**
 * Redacts secrets first (with `maxLength: Number.MAX_SAFE_INTEGER` to bypass the 4096-char
 * log-redaction default), then truncates head/tail along UTF-8 and `\n` boundaries so the
 * resulting string never contains `U+FFFD` and never exceeds `opts.maxBytes` UTF-8 bytes.
 */
export function truncateToolOutputForPreview(
  raw: string,
  opts: TruncateToolOutputOptions,
): TruncatedToolOutputResult {
  const redacted = redactSecrets(raw, {
    secrets: opts.secrets,
    maxLength: Number.MAX_SAFE_INTEGER,
  });
  const totalBytes = Buffer.byteLength(redacted, 'utf8');
  if (totalBytes <= opts.maxBytes) {
    return {
      text: redacted,
      truncated: false,
      outputBytes: totalBytes,
    };
  }

  const markerBytes = Buffer.byteLength(TRUNCATED_OUTPUT_MARKER, 'utf8');
  if (opts.maxBytes <= markerBytes + 16) {
    const text = sliceUtf8HeadSafe(redacted, opts.maxBytes);
    return {
      text,
      truncated: true,
      outputBytes: Buffer.byteLength(text, 'utf8'),
    };
  }

  const available = Math.max(0, opts.maxBytes - markerBytes);
  const headTarget =
    opts.headBudgetBytes ?? (opts.maxBytes >= 8192 ? 5120 : Math.floor((available * 2) / 3));
  const tailTarget =
    opts.tailBudgetBytes ?? (opts.maxBytes >= 8192 ? 2560 : Math.max(0, available - headTarget));

  const buf = Buffer.from(redacted, 'utf8');
  let headEnd = findUtf8HeadBoundary(buf, Math.min(headTarget, available));
  if (headEnd > 0) {
    const nl = buf.lastIndexOf(0x0a, headEnd - 1);
    if (nl > 0 && headEnd - nl <= NEWLINE_SNAP_WINDOW_BYTES) {
      headEnd = nl;
    }
  }

  const effectiveTailTarget = Math.min(tailTarget, Math.max(0, available - headEnd));
  let tailStart = findUtf8TailBoundary(buf, Math.max(headEnd, buf.length - effectiveTailTarget));
  if (tailStart < buf.length) {
    const nl = buf.indexOf(0x0a, tailStart);
    if (nl !== -1 && nl - tailStart <= NEWLINE_SNAP_WINDOW_BYTES && nl + 1 < buf.length) {
      tailStart = nl + 1;
    }
  }
  if (tailStart < headEnd) {
    tailStart = headEnd;
  }

  const headStr = buf
    .subarray(0, headEnd)
    .toString('utf8')
    .replace(/\uFFFD+$/, '');
  const tailStr = buf
    .subarray(tailStart)
    .toString('utf8')
    .replace(/^\uFFFD+/, '');
  let joined = `${headStr}${TRUNCATED_OUTPUT_MARKER}${tailStr}`;
  if (Buffer.byteLength(joined, 'utf8') > opts.maxBytes) {
    joined = sliceUtf8HeadSafe(joined, opts.maxBytes);
  }

  return {
    text: joined,
    truncated: true,
    outputBytes: Buffer.byteLength(joined, 'utf8'),
  };
}
