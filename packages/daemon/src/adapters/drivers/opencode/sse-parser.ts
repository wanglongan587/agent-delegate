/**
 * Incremental Server-Sent Events (SSE) frame parser (`text/event-stream`).
 *
 * Handles arbitrary chunk splits (including multi-byte UTF-8 already decoded by
 * the caller), CRLF/LF/CR line endings, multi-line `data:` fields, `event:`,
 * `id:` and `retry:` fields, comment lines (`: keepalive`), and a final flush
 * via `end()`. It never throws; malformed lines are ignored per the SSE spec.
 */

export interface SseFrame {
  /** `event:` field value; `undefined` when the frame only set `data:`. */
  readonly event?: string;
  /** `data:` lines joined with `\n`. */
  readonly data: string;
  /** `id:` field value (without leading NUL handling; may be empty). */
  readonly id?: string;
}

function pushFrame(buffer: { event?: string; data: string[]; id?: string }, out: SseFrame[]): void {
  // WHATWG event-stream dispatch: "If the data buffer is an empty string, set
  // the data buffer and the event type buffer to the empty string and return."
  // Only a `data` field (even with an empty value) makes the buffer non-empty;
  // `event:`/`id:` alone never dispatch.
  if (buffer.data.length === 0) {
    return;
  }
  const frame: SseFrame = {
    data: buffer.data.join('\n'),
    ...(buffer.event !== undefined ? { event: buffer.event } : {}),
    ...(buffer.id !== undefined ? { id: buffer.id } : {}),
  };
  out.push(frame);
}

export class SseFrameParser {
  private pending = '';
  private current: { event?: string; data: string[]; id?: string } = { data: [] };
  private readonly maxBufferBytes: number;

  constructor(options?: { readonly maxBufferBytes?: number }) {
    this.maxBufferBytes = options?.maxBufferBytes ?? 16 * 1024 * 1024;
  }

  /** Number of bytes currently buffered (incomplete line). */
  get bufferedBytes(): number {
    return this.pending.length;
  }

  /** Feeds decoded text; returns every complete frame contained in it (in order). */
  push(text: string): SseFrame[] {
    this.pending += text;
    if (this.pending.length > this.maxBufferBytes) {
      // Fail safe against a runaway server: drop the incomplete buffer, keep parsing.
      this.pending = '';
      return [];
    }
    const out: SseFrame[] = [];
    let idx: number;
    while ((idx = indexOfLineBreak(this.pending)) !== -1) {
      const breakLen = this.pending[idx + 1] === '\n' && this.pending[idx] === '\r' ? 2 : 1;
      const line = this.pending.slice(0, idx);
      this.pending = this.pending.slice(idx + breakLen);
      this.consumeLine(line, out);
    }
    return out;
  }

  /** Flushes any trailing line and frame (e.g. stream ended without a final blank line). */
  end(): SseFrame[] {
    const out: SseFrame[] = [];
    if (this.pending.length > 0) {
      this.consumeLine(this.pending, out);
      this.pending = '';
    }
    pushFrame(this.current, out);
    this.current = { data: [] };
    return out;
  }

  private consumeLine(line: string, out: SseFrame[]): void {
    if (line.length === 0) {
      pushFrame(this.current, out);
      this.current = { data: [] };
      return;
    }
    if (line.startsWith(':')) {
      return; // comment / keepalive
    }
    const colon = line.indexOf(':');
    if (colon === -1) {
      // Per the SSE spec a line with no colon is a field with an EMPTY value:
      // `data` appends an empty data line (the frame still dispatches on the
      // blank line), `event` resets the event type, `id` clears the id.
      switch (line) {
        case 'data':
          this.current.data.push('');
          break;
        case 'event':
          this.current.event = '';
          break;
        case 'id':
          this.current.id = '';
          break;
        default:
          break;
      }
      return;
    }
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    switch (field) {
      case 'event':
        this.current.event = value;
        break;
      case 'data':
        this.current.data.push(value);
        break;
      case 'id':
        this.current.id = value;
        break;
      default:
        // `retry:` and unknown fields are ignored.
        break;
    }
  }
}

function indexOfLineBreak(s: string): number {
  const lf = s.indexOf('\n');
  const cr = s.indexOf('\r');
  if (lf === -1) {
    return cr;
  }
  if (cr === -1) {
    return lf;
  }
  return Math.min(lf, cr);
}

/** Parses one `data:` payload as JSON; returns `null` for empty/invalid payloads. */
export function parseSseJson<T>(frame: SseFrame): T | null {
  const raw = frame.data.trim();
  if (raw.length === 0) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
