import {
  type AdapterId,
  AdapterIdSchema,
  CONTROL_CHAR_REGEX,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  type SafeNativeSessionId,
  SafeNativeSessionIdSchema,
  type SafeSessionId,
  SafeSessionIdSchema,
  type ToolCategory,
  type TurnFailureReason,
} from '@agent-delegate/contracts';
import { InvalidSessionIdError } from './types.js';

export const SAFE_ASCII_SESSION_ID_REGEX = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,255}$/;

const BUILTIN_MCP_TOOL_SET: ReadonlySet<string> = new Set<string>([
  ...PLANNER_MCP_TOOL_NAMES,
  PERMISSION_MCP_TOOL_NAME,
  'mcp',
  'mcp_tool_call',
  'mcptoolcall',
  'use_mcp_tool',
  'call_mcp_tool',
  'access_mcp_resource',
  'list_mcp_resources',
  'read_mcp_resource',
]);

const EXPLICIT_OTHER_TOOLS: ReadonlySet<string> = new Set<string>([
  'task',
  'agent',
  'subagent',
  'todo_write',
  'todowrite',
  'todo_read',
  'todoread',
  'ask_user_question',
  'question',
  'enter_plan_mode',
  'exit_plan_mode',
  'web_fetch',
  'webfetch',
  'skill',
  'view_image',
  'update_plan',
  'reasoning',
  'agent_message',
  'lsp',
]);

const READ_TOOLS: ReadonlySet<string> = new Set<string>([
  'read',
  'read_file',
  'read_resource',
  'list_resources',
  'view',
  'view_file',
  'cat',
  'notebook_read',
  'ls',
  'list',
  'list_dir',
  'list_directory',
  'stat',
  'tree',
  'read_many_files',
]);

const EDIT_TOOLS: ReadonlySet<string> = new Set<string>([
  'edit',
  'multi_edit',
  'multiedit',
  'write',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'notebook_edit',
  'file_change',
  'file_edit',
  'file_write',
  'patch',
  'apply_patch',
  'patch_file',
  'write_file',
  'edit_file',
  'create_file',
  'delete',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'str_replace',
  'replace_in_file',
  'insert_file',
]);

const BASH_TOOLS: ReadonlySet<string> = new Set<string>([
  'bash',
  'bash_output',
  'kill_bash',
  'kill_shell',
  'shell',
  'shell_command',
  'local_shell',
  'local_shell_call',
  'exec',
  'exec_command',
  'execute',
  'run',
  'run_command',
  'run_shell_command',
  'command_execution',
  'command_status',
  'send_command_input',
  'read_terminal',
  'container_exec',
  'terminal',
  'write_stdin',
]);

const SEARCH_TOOLS: ReadonlySet<string> = new Set<string>([
  'grep',
  'grep_files',
  'grep_search',
  'glob',
  'find',
  'find_files',
  'find_by_name',
  'search',
  'search_files',
  'search_code',
  'code_search',
  'codesearch',
  'codebase_search',
  'file_search',
  'list_files',
  'ripgrep',
  'rg',
  'fd',
  'web_search',
  'websearch',
  'web_search_call',
  'symbol_search',
  'semantic_search',
]);

function toSnakeCaseToolName(trimmed: string): string {
  return trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-./:\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();
}

/**
 * Classifies any tool name emitted by Claude Code, Codex, OpenCode, or Pi into a canonical
 * `ToolCategory` (`'read' | 'edit' | 'bash' | 'search' | 'mcp' | 'other'`).
 */
export function categorizeTool(toolName: string): ToolCategory {
  if (typeof toolName !== 'string') {
    return 'other';
  }
  const trimmed = toolName.trim();
  if (trimmed.length === 0) {
    return 'other';
  }

  const lower = trimmed.toLowerCase();

  // Priority 1: MCP prefix and built-in MCP tools ALWAYS categorize as 'mcp'.
  if (/^mcp(?:__|_|:|\/|\.|-)/.test(lower) || BUILTIN_MCP_TOOL_SET.has(lower)) {
    return 'mcp';
  }

  const normalized = toSnakeCaseToolName(trimmed);
  if (BUILTIN_MCP_TOOL_SET.has(normalized)) {
    return 'mcp';
  }

  // Priority 2: Explicit anti-false-positive 'other' entries (e.g. TodoWrite, TodoRead, WebFetch).
  if (EXPLICIT_OTHER_TOOLS.has(normalized)) {
    return 'other';
  }

  // Priority 3: Exhaustive exact category lookup.
  if (READ_TOOLS.has(normalized)) {
    return 'read';
  }
  if (EDIT_TOOLS.has(normalized)) {
    return 'edit';
  }
  if (BASH_TOOLS.has(normalized)) {
    return 'bash';
  }
  if (SEARCH_TOOLS.has(normalized)) {
    return 'search';
  }

  return 'other';
}

const PATH_INPUT_KEYS = [
  'file_path',
  'filePath',
  'FilePath',
  'path',
  'Path',
  'paths',
  'Paths',
  'target_file',
  'targetFile',
  'TargetFile',
  'target_path',
  'targetPath',
  'TargetPath',
  'absolute_path',
  'absolutePath',
  'AbsolutePath',
  'directory_path',
  'directoryPath',
  'DirectoryPath',
  'search_path',
  'searchPath',
  'SearchPath',
  'notebook_path',
  'notebookPath',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'OldPath',
  'NewPath',
  'source',
  'destination',
  'dest',
  'directory',
  'dir',
] as const;

const CWD_INPUT_KEYS = [
  'cwd',
  'Cwd',
  'workdir',
  'working_directory',
  'workingDirectory',
] as const;

/**
 * Extracts normalized working-directory override paths (`cwd`, `workdir`, `working_directory`,
 * `workingDirectory`) from an arbitrary tool input payload.
 */
export function extractCwdPathsFromRawInput(rawInput: unknown): string[] {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return [];
  }
  const record = rawInput as Record<string, unknown>;
  const cwdSet = new Set<string>();
  for (const key of CWD_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        cwdSet.add(trimmed);
      }
    }
  }
  return [...cwdSet];
}

const COMMAND_INPUT_KEYS = [
  'command',
  'CommandLine',
  'cmd',
  'script',
  'shell_command',
  'shellCommand',
] as const;

const DIFF_INPUT_KEYS = ['patch', 'diff', 'input', 'changes'] as const;

function extractPathsFromDiffText(text: string, out: Set<string>): void {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const patchHeader =
      /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s+(.+?)\s*$/.exec(line);
    if (patchHeader?.[1]) {
      const p = patchHeader[1].trim();
      if (p.length > 0 && p !== '/dev/null') {
        out.add(p);
      }
      continue;
    }

    const unifiedHeader = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(.+?)(?:\t.*)?$/.exec(line);
    if (unifiedHeader?.[1]) {
      const p = unifiedHeader[1].trim();
      if (p.length > 0 && p !== '/dev/null') {
        out.add(p);
      }
    }
  }
}

export interface ExtractedToolTargets {
  readonly targetPaths: readonly string[];
  readonly cwdPaths: readonly string[];
  readonly command?: string;
}

/**
 * Extracts normalized target file/directory paths, working-directory paths (`cwd`/`workdir`),
 * and shell commands from heterogeneous CLI tool inputs (Claude Code, Codex `apply_patch`/diff/exec,
 * OpenCode, Pi).
 */
export function extractToolTargets(_toolName: string, rawInput: unknown): ExtractedToolTargets {
  const pathSet = new Set<string>();
  const cwdSet = new Set<string>();
  let command: string | undefined;

  if (typeof rawInput === 'string') {
    extractPathsFromDiffText(rawInput, pathSet);
    return {
      targetPaths: [...pathSet],
      cwdPaths: [],
    };
  }

  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return { targetPaths: [], cwdPaths: [] };
  }

  const record = rawInput as Record<string, unknown>;

  for (const key of PATH_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        pathSet.add(trimmed);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed.length > 0) {
            pathSet.add(trimmed);
          }
        }
      }
    }
  }

  for (const key of CWD_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        cwdSet.add(trimmed);
      }
    }
  }

  for (const key of DIFF_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      extractPathsFromDiffText(val, pathSet);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'object' && item !== null) {
          const itemRec = item as Record<string, unknown>;
          for (const subKey of ['path', 'file_path', 'filePath', 'old_path', 'new_path']) {
            if (typeof itemRec[subKey] === 'string' && itemRec[subKey]!.trim().length > 0) {
              pathSet.add(itemRec[subKey]!.trim());
            }
          }
        }
      }
    }
  }

  for (const key of COMMAND_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      command = val.trim();
      break;
    }
    if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
      const joined = (val as string[]).join(' ').trim();
      if (joined.length > 0) {
        command = joined;
        break;
      }
    }
  }

  return {
    targetPaths: [...pathSet],
    cwdPaths: [...cwdSet],
    ...(command !== undefined ? { command } : {}),
  };
}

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
  if (maxBytes <= 0 || input.length === 0) {
    return '';
  }
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) {
    return input;
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8').replace(/\uFFFD+$/, '');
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
      const projectedItem =
        typeof item === 'string' && Buffer.byteLength(item, 'utf8') > maxFieldBytes
          ? sliceUtf8HeadSafe(item, maxFieldBytes)
          : item;
      const itemBytes = jsonUtf8Bytes(projectedItem) + 1;
      if (runningBytes + itemBytes > maxFieldBytes) {
        break;
      }
      out.push(projectedItem);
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
    while (jsonUtf8Bytes(projected) > MAX_TOOL_INPUT_EVENT_BYTES && Array.isArray(projected['paths'])) {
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
    projected['paths'] = projectWhitelistedValue([...extracted.targetPaths], MAX_WHITELIST_INPUT_FIELD_BYTES);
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

  if (jsonUtf8Bytes(projected) > MAX_TOOL_INPUT_EVENT_BYTES) {
    const remainingKeys = Object.keys(projected).sort(
      (a, b) => jsonUtf8Bytes(projected[b]) - jsonUtf8Bytes(projected[a]),
    );
    for (const k of remainingKeys) {
      delete projected[k];
      if (jsonUtf8Bytes(projected) <= MAX_TOOL_INPUT_EVENT_BYTES) {
        break;
      }
    }
  }

  return { input: projected, inputTruncated: true };
}

function formatSafePreview(value: unknown): string {
  if (typeof value !== 'string') {
    return `<${typeof value}>`;
  }
  const escaped = value
    .slice(0, 32)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return JSON.stringify(escaped);
}

function isStrictSafeAsciiSessionId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (!SAFE_ASCII_SESSION_ID_REGEX.test(value)) {
    return false;
  }
  if (value.includes('..')) {
    return false;
  }
  return SafeNativeSessionIdSchema.safeParse(value).success;
}

/**
 * Validates an untrusted native CLI session/thread ID strictly against CLI option injection
 * (`-` prefix), path/URL traversal (`..`, `/`, `\`, `?`, `#`, `%`), control chars, and
 * non-ASCII lookalikes. Returns validated ID or `null` (never throws).
 */
export function sanitizeNativeSessionId(value: unknown): SafeNativeSessionId | null {
  if (!isStrictSafeAsciiSessionId(value)) {
    return null;
  }
  return value as SafeNativeSessionId;
}

export function assertSafeNativeSessionId(value: unknown): SafeNativeSessionId {
  const sanitized = sanitizeNativeSessionId(value);
  if (sanitized === null) {
    throw new InvalidSessionIdError(
      'nativeSessionId',
      `Invalid nativeSessionId ${formatSafePreview(value)}: must be 1..256 ASCII chars matching ${SAFE_ASCII_SESSION_ID_REGEX.source} without "..".`,
    );
  }
  return sanitized;
}

export function sanitizeSessionId(value: unknown): SafeSessionId | null {
  if (!isStrictSafeAsciiSessionId(value)) {
    return null;
  }
  const parsed = SafeSessionIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function assertSafeSessionId(value: unknown): SafeSessionId {
  const sanitized = sanitizeSessionId(value);
  if (sanitized === null) {
    throw new InvalidSessionIdError(
      'sessionId',
      `Invalid sessionId ${formatSafePreview(value)}: must be 1..256 ASCII chars matching ${SAFE_ASCII_SESSION_ID_REGEX.source} without "..".`,
    );
  }
  return sanitized;
}

const MULTILINE_FORBIDDEN_CONTROL_CHAR_REGEX = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

/**
 * Validates a string CLI flag argument against NUL bytes, C0/DEL/C1 control characters,
 * and (unless `allowLeadingDash: true`) leading `-` CLI option injection.
 * When `allowMultiline: true`, tab (`\t`), LF (`\n`), and CR (`\r`) are permitted while
 * NUL and all other C0/DEL/C1 control characters remain rejected.
 */
export function assertSafeCliFlagValue(
  value: unknown,
  fieldName: string,
  opts?: { readonly allowLeadingDash?: boolean; readonly allowMultiline?: boolean },
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidSessionIdError('cliFlag', `CLI flag "${fieldName}" must be a non-empty string.`);
  }
  const forbiddenControlRegex = opts?.allowMultiline
    ? MULTILINE_FORBIDDEN_CONTROL_CHAR_REGEX
    : CONTROL_CHAR_REGEX;
  if (forbiddenControlRegex.test(value)) {
    throw new InvalidSessionIdError(
      'cliFlag',
      `CLI flag "${fieldName}" contains forbidden control characters.`,
    );
  }
  if (!opts?.allowLeadingDash && value.startsWith('-')) {
    throw new InvalidSessionIdError(
      'cliFlag',
      `CLI flag "${fieldName}" must not start with "-": ${formatSafePreview(value)}.`,
    );
  }
  return value;
}

/**
 * Constructs CLI resume arguments after strictly validating `nativeSessionId` against
 * `-`-prefix option injection and traversal.
 */
export function buildSafeResumeArgs(
  adapterId: AdapterId,
  nativeSessionId: string,
): string[] {
  const validAdapter = AdapterIdSchema.parse(adapterId);
  const safeId = assertSafeNativeSessionId(nativeSessionId);

  switch (validAdapter) {
    case 'claude-code':
      return ['--resume', safeId];
    case 'codex':
      return ['exec', 'resume', safeId];
    case 'opencode':
      return ['--session', safeId];
    case 'pi':
      // Pi resumes by sandbox `--session <path>` file, not raw remote session ID.
      return [];
    case 'antigravity':
      return ['--conversation', safeId];
  }
}

const ABORT_STOP_REASON_REGEX = /^(?:aborted|cancelled|canceled|interrupted|user_aborted)$/i;
const ABORT_ERROR_CODE_REGEX = /^(?:ABORT_ERR|ERR_ABORTED|CANCELLED|CANCELED)$/i;
const RATE_LIMIT_ERROR_CODE_REGEX =
  /^(?:rate_?limit(?:_?(?:exceeded|reached|error))?|too_?many_?requests|quota_?(?:exceeded|reached|exhausted)|usage_?limit(?:_?(?:reached|exceeded))?|insufficient_?quota|resource_?exhausted|throttl(?:ing|ed)_?exception|overloaded_?error)$/i;

const RATE_LIMIT_TEXT_PATTERNS: readonly RegExp[] = [
  /\b(?:http(?:\/\d(?:\.\d)?)?\s*429|status(?:\s+code)?\s*[:=]?\s*429|error\s*(?:code\s*)?[:=]?\s*429|429\s+too\s+many\s+requests)\b/i,
  /^\s*429\s*$/,
  /\brate[ _-]?limit(?:ed|s|ing|_?exceeded|_?error)?\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\b(?:usage|spending|subscription|plan|session|5-?hour|weekly|daily|monthly|token|request)\s+limit(?:s)?\s+(?:reached|exceeded|hit)\b/i,
  /\b(?:hit|reached|exceeded)\s+(?:your\s+|the\s+)?(?:(?:5-?hour|hourly|daily|weekly|monthly)\s+)?(?:rate|usage|token|request|spending|subscription|plan|api|codex|claude|openai|anthropic)\s+limit\b/i,
  /\b(?:quota|usage_limit|rate_limit)[ _-]?(?:exceeded|exhausted|reached)\b/i,
  /\binsufficient_quota\b/i,
  /\bresource_exhausted\b/i,
  /\bThrottlingException\b/i,
  /\brequests?\s+(?:was\s+|were\s+)?throttled\b/i,
  /\b(?:requests?|tokens?)\s+per\s+(?:second|minute|hour|day)\s+(?:limit|quota|exceeded)\b/i,
  /\b(?:rpm|tpm|rpd|tpd)\s+limit\b/i,
  /\b(?:overloaded_error|api_overloaded)\b/i,
  /\bcredit\s+balance\s+is\s+too\s+low\b/i,
];

/**
 * Checks whether a failure diagnostic text indicates a provider rate-limit or quota exhaustion,
 * avoiding false positives on ordinary compiler messages like `"line 429"` or `"No overload matches"`.
 */
export function isRateLimitMessage(text: string | null | undefined): boolean {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return false;
  }
  return RATE_LIMIT_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

export interface ClassifyTurnFailureInput {
  readonly aborted?: boolean;
  readonly stopRequested?: boolean;
  readonly timedOut?: boolean;
  readonly isRateLimitFlag?: boolean;
  readonly httpStatus?: number | null;
  readonly errorCode?: string | number | null;
  readonly stopReason?: string | null;
  readonly message?: string | null;
  readonly stderr?: string | null;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

/**
 * Classifies a failed turn into a canonical `TurnFailureReason` (`'aborted' | 'rate_limited' | 'error'`)
 * with strict precedence: explicit abort -> rate limit -> generic error.
 * Note: `timedOut: true` or unexpected `SIGKILL` without `aborted`/`stopRequested` maps to `'error'`.
 */
export function classifyTurnFailure(input: ClassifyTurnFailureInput): TurnFailureReason {
  // 1. Explicit abort / user cancellation takes highest precedence.
  if (input.aborted === true || input.stopRequested === true) {
    return 'aborted';
  }
  if (
    typeof input.stopReason === 'string' &&
    ABORT_STOP_REASON_REGEX.test(input.stopReason.trim())
  ) {
    return 'aborted';
  }
  if (
    typeof input.errorCode === 'string' &&
    ABORT_ERROR_CODE_REGEX.test(input.errorCode.trim())
  ) {
    return 'aborted';
  }

  // 2. Structured and diagnostic rate-limit signals across all 4 adapters.
  if (input.isRateLimitFlag === true) {
    return 'rate_limited';
  }
  if (
    input.httpStatus === 429 ||
    input.errorCode === 429 ||
    (typeof input.errorCode === 'string' && input.errorCode.trim() === '429')
  ) {
    return 'rate_limited';
  }
  if (
    typeof input.errorCode === 'string' &&
    RATE_LIMIT_ERROR_CODE_REGEX.test(input.errorCode.trim())
  ) {
    return 'rate_limited';
  }

  const diagnosticParts: string[] = [];
  if (typeof input.message === 'string' && input.message.length > 0) {
    diagnosticParts.push(input.message);
  }
  if (typeof input.stderr === 'string' && input.stderr.length > 0) {
    diagnosticParts.push(input.stderr);
  }
  if (typeof input.stopReason === 'string' && input.stopReason.length > 0) {
    diagnosticParts.push(input.stopReason);
  }
  const combinedDiagnostic = diagnosticParts.join('\n');
  if (isRateLimitMessage(combinedDiagnostic)) {
    return 'rate_limited';
  }

  // 3. All other failures (timeouts, crashes, exit-0 errors, out-of-scope edits) -> 'error'.
  return 'error';
}
