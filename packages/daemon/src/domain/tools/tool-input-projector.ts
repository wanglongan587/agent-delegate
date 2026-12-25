import {
  COMMAND_INPUT_KEYS,
  CWD_INPUT_KEYS,
  extractPathsFromDiffText,
  extractToolTargets,
  PATH_INPUT_KEYS,
} from './tool-categorizer.js';

export const MAX_TOOL_INPUT_EVENT_BYTES = 65_536;
const MAX_WHITELIST_INPUT_FIELD_BYTES = 16_384;
const TRUNCATED_INPUT_HEAD_BYTES = 2_048;

const WHITELIST_INPUT_KEYS: ReadonlySet<string> = new Set<string>([
  ...PATH_INPUT_KEYS,
  ...CWD_INPUT_KEYS,
  ...COMMAND_INPUT_KEYS,
]);

const LARGE_TEXT_INPUT_KEYS: ReadonlySet<string> = new Set<string>([
  'old_string',
  'new_string',
  'oldString',
  'newString',
  'content',
  'newContent',
  'oldContent',
  'patch',
  'diff',
  'changes',
  'input',
  'text',
  'body',
  'code',
  'rawPartialJson',
]);

function sliceUtf8HeadSafe(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) {
    return input;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function sanitizeJsonValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    case 'object': {
      if (value instanceof Date) {
        return Number.isFinite(value.getTime()) ? value.toISOString() : null;
      }
      if (seen.has(value)) {
        return '[Circular]';
      }
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return value.map((item) => {
            const sanitizedItem = sanitizeJsonValue(item, seen);
            return sanitizedItem === undefined ? null : sanitizedItem;
          });
        }
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
          const sanitizedEntry = sanitizeJsonValue(entry, seen);
          if (sanitizedEntry !== undefined) {
            out[key] = sanitizedEntry;
          }
        }
        return out;
      } finally {
        seen.delete(value);
      }
    }
  }
}

function jsonUtf8Bytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, 'utf8');
}

function truncateStringOrJsonPlaceholder(value: unknown): {
  readonly __truncated: true;
  readonly originalBytes: number;
  readonly head: string;
} {
  const rawStr = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return {
    __truncated: true,
    originalBytes: Buffer.byteLength(rawStr, 'utf8'),
    head: sliceUtf8HeadSafe(rawStr, TRUNCATED_INPUT_HEAD_BYTES),
  };
}

function projectWhitelistedValue(value: unknown, maxFieldBytes: number): unknown {
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8') > maxFieldBytes
      ? sliceUtf8HeadSafe(value, maxFieldBytes)
      : value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    let runningBytes = 2;
    for (const item of value) {
      const itemBytes = jsonUtf8Bytes(item) + 1;
      if (runningBytes + itemBytes > maxFieldBytes) {
        break;
      }
      out.push(item);
      runningBytes += itemBytes;
    }
    return out;
  }
  if (jsonUtf8Bytes(value) <= maxFieldBytes) {
    return value;
  }
  return truncateStringOrJsonPlaceholder(value);
}

/**
 * Projects an arbitrary tool input payload so its JSON serialization fits within
 * `MAX_TOOL_INPUT_EVENT_BYTES` (64 KiB), preserving whitelisted path/cwd/command keys
 * and summarizing oversized text/diff fields with `{ __truncated: true, originalBytes, head }`.
 */
export function projectToolInputForEvent(
  toolName: string,
  rawInput: unknown,
): { readonly input: unknown; readonly inputTruncated?: true } {
  const sanitized = sanitizeJsonValue(rawInput, new WeakSet<object>());
  if (sanitized === undefined) {
    return { input: undefined };
  }
  if (jsonUtf8Bytes(sanitized) <= MAX_TOOL_INPUT_EVENT_BYTES) {
    return { input: sanitized };
  }

  if (typeof sanitized === 'string') {
    const pathSet = new Set<string>();
    extractPathsFromDiffText(sanitized, pathSet);
    const extractedPaths = [...pathSet].slice(0, 64);
    const projected: Record<string, unknown> = {
      __truncated: true,
      originalBytes: Buffer.byteLength(sanitized, 'utf8'),
      head: sliceUtf8HeadSafe(sanitized, TRUNCATED_INPUT_HEAD_BYTES),
      ...(extractedPaths.length > 0 ? { paths: extractedPaths } : {}),
    };
    while (
      jsonUtf8Bytes(projected) > MAX_TOOL_INPUT_EVENT_BYTES &&
      Array.isArray(projected['paths'])
    ) {
      const paths = projected['paths'] as unknown[];
      if (paths.length === 0) {
        delete projected['paths'];
        break;
      }
      paths.pop();
    }
    return { input: projected, inputTruncated: true };
  }

  if (Array.isArray(sanitized)) {
    const rawStr = JSON.stringify(sanitized) ?? '[]';
    return {
      input: {
        __truncated: true,
        originalBytes: Buffer.byteLength(rawStr, 'utf8'),
        itemCount: sanitized.length,
        head: sliceUtf8HeadSafe(rawStr, TRUNCATED_INPUT_HEAD_BYTES),
      },
      inputTruncated: true,
    };
  }

  const record = sanitized as Record<string, unknown>;
  const extracted = extractToolTargets(toolName, record);
  const projected: Record<string, unknown> = {};
  let hasPathKey = false;

  for (const [key, val] of Object.entries(record)) {
    if (WHITELIST_INPUT_KEYS.has(key)) {
      if ((PATH_INPUT_KEYS as readonly string[]).includes(key)) {
        hasPathKey = true;
      }
      projected[key] = projectWhitelistedValue(val, MAX_WHITELIST_INPUT_FIELD_BYTES);
    } else if (LARGE_TEXT_INPUT_KEYS.has(key) || jsonUtf8Bytes(val) > TRUNCATED_INPUT_HEAD_BYTES) {
      projected[key] = truncateStringOrJsonPlaceholder(val);
    } else {
      projected[key] = val;
    }
  }

  if (!hasPathKey && extracted.targetPaths.length > 0 && projected['paths'] === undefined) {
    projected['paths'] = projectWhitelistedValue(
      [...extracted.targetPaths],
      MAX_WHITELIST_INPUT_FIELD_BYTES,
    );
  }

  if (jsonUtf8Bytes(projected) > MAX_TOOL_INPUT_EVENT_BYTES) {
    const nonWhitelistKeys = Object.keys(projected)
      .filter((k) => !WHITELIST_INPUT_KEYS.has(k))
      .sort((a, b) => jsonUtf8Bytes(projected[b]) - jsonUtf8Bytes(projected[a]));
    for (const k of nonWhitelistKeys) {
      delete projected[k];
      if (jsonUtf8Bytes(projected) <= MAX_TOOL_INPUT_EVENT_BYTES) {
        break;
      }
    }
  }

  if (jsonUtf8Bytes(projected) > MAX_TOOL_INPUT_EVENT_BYTES) {
    for (const limit of [4_096, 1_024, 256]) {
      for (const k of Object.keys(projected)) {
        projected[k] = projectWhitelistedValue(projected[k], limit);
      }
      if (jsonUtf8Bytes(projected) <= MAX_TOOL_INPUT_EVENT_BYTES) {
        break;
      }
    }
  }

  return { input: projected, inputTruncated: true };
}
