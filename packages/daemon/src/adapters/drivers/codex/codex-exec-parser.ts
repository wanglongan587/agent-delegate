import type { CanonicalAgentEvent, RawLogPointer, ToolCategory } from '@agent-delegate/contracts';
import { toRawLogPointer } from '../_shared/driver-utils.js';
import { categorizeTool } from '../../../domain/tools/tool-categorizer.js';
import { createCanonicalEvent } from '../core/event-stream.js';
import { parseJsonLineSafe } from './jsonrpc-lines.js';

/**
 * Pure parser for `codex exec [resume <id>] --json` output: one JSON object per
 * line, `type`-discriminated (`thread.started`, `turn.started`, `item.started`,
 * `item.completed`, `turn.completed`, `turn.failed`, `error`).
 */

type CodexExecTerminalStatus = 'completed' | 'failed' | 'error' | 'rate_limited';

interface CodexExecState {
  readonly nativeSessionId: string | null;
  readonly text: string;
  readonly usage:
    | {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cachedInputTokens?: number;
      }
    | undefined;
  readonly terminal: CodexExecTerminalStatus | null;
  readonly errorMessage: string | null;
  /** Set when an `error` line (rate-limit / transport) was observed. */
  readonly sawErrorLine: boolean;
  readonly finishedTools: ReadonlySet<string>;
  /** Set when a mutating tool (`edit` / `bash`) fails due to permission or sandbox denial. */
  readonly permissionDeniedError: string | null;
}

export function createCodexExecState(): CodexExecState {
  return {
    nativeSessionId: null,
    text: '',
    usage: undefined,
    terminal: null,
    errorMessage: null,
    sawErrorLine: false,
    finishedTools: new Set<string>(),
    permissionDeniedError: null,
  };
}

type CodexExecParsed =
  | {
      readonly kind: 'events';
      readonly events: readonly CanonicalAgentEvent[];
      readonly state: CodexExecState;
    }
  | { readonly kind: 'ignored'; readonly state: CodexExecState };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Returns a copy of `state` with the terminal fields updated. */
function withTerminal(
  state: CodexExecState,
  terminal: CodexExecTerminalStatus,
  errorMessage: string | null,
): CodexExecState {
  return { ...state, terminal, errorMessage };
}

interface CodexExecParserContext {
  readonly runId: string;
  readonly sessionId: string;
}

function execItemToolName(itemType: string): string | null {
  switch (itemType) {
    case 'command_execution':
    case 'commandExecution':
      return 'commandExecution';
    case 'file_change':
    case 'fileChange':
      return 'apply_patch';
    case 'mcp_tool_call':
    case 'mcpToolCall':
      return 'mcp_tool_call';
    case 'web_search':
    case 'webSearch':
      return 'web_search';
    default:
      return null;
  }
}

function buildExecToolInput(item: Record<string, unknown>): Record<string, unknown> | undefined {
  const input: Record<string, unknown> = {};
  if (typeof item['command'] === 'string') {
    input['command'] = item['command'];
  }
  if (item['changes'] !== undefined) {
    input['changes'] = item['changes'];
  }
  if (typeof item['server'] === 'string') {
    input['server'] = item['server'];
  }
  if (typeof item['tool'] === 'string') {
    input['tool'] = item['tool'];
  }
  if (item['arguments'] !== undefined) {
    input['arguments'] = item['arguments'];
  }
  if (typeof item['query'] === 'string') {
    input['query'] = item['query'];
  }
  return Object.keys(input).length > 0 ? input : undefined;
}

const PERMISSION_SANDBOX_DENIAL_REGEX =
  /\b(?:permission\s+denied|access\s+(?:is\s+)?denied|operation\s+not\s+permitted|read-?only\s+file\s*system|eacces|eperm|erofs|sandbox(?:ed|ing)?\s+(?:denied|blocked|rejected|error|violation|restriction|policy)|blocked\s+by\s+sandbox|approval\s+(?:required|denied|rejected|declined)|rejected\s+by\s+(?:user|policy|sandbox)|declined\s+by\s+(?:user|policy)|user\s+rejected|not\s+permitted\s+in\s+(?:read-?only|sandbox)|command\s+(?:not\s+permitted|blocked))\b/i;

function extractOutputText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (isRecord(value)) {
    const parts: string[] = [];
    for (const key of [
      'message',
      'reason',
      'error',
      'aggregatedOutput',
      'stderr',
      'output',
    ] as const) {
      const candidate = value[key];
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        parts.push(candidate.trim());
      }
    }
    return parts.join('\n');
  }
  return '';
}

function classifyCodexExecPermissionDenial(
  toolName: string,
  category: ToolCategory,
  status: string,
  exitCode: number | null,
  output: Record<string, unknown>,
): string | null {
  if (category !== 'edit' && category !== 'bash') {
    return null;
  }
  const diagnosticParts = [
    extractOutputText(output['error']),
    extractOutputText(output['aggregatedOutput']),
    extractOutputText(output['result']),
  ].filter((part) => part.length > 0);
  const diagnosticText = diagnosticParts.join('\n').trim();

  if (status === 'declined') {
    return diagnosticText.length > 0
      ? `Codex exec ${toolName} declined: ${diagnosticText.slice(0, 300)}`
      : `Codex exec ${toolName} failed with status "declined" (permission/sandbox denial).`;
  }
  if (diagnosticText.length > 0 && PERMISSION_SANDBOX_DENIAL_REGEX.test(diagnosticText)) {
    return `Codex exec ${toolName} failed due to permission/sandbox denial: ${diagnosticText.slice(0, 300)}`;
  }
  if (status === 'failed' && exitCode === null && diagnosticText.length === 0) {
    return `Codex exec ${toolName} failed with status "failed" and null exitCode (permission/sandbox denial).`;
  }
  return null;
}

/**
 * Parses one `codex exec --json` line and returns the resulting events plus the
 * next state. Invalid JSON, blank lines and stray banners are ignored.
 */
export function parseCodexExecLine(
  line: string,
  state: CodexExecState,
  frame: RawLogPointer,
  ctx: CodexExecParserContext,
): CodexExecParsed {
  const parsed = parseJsonLineSafe(line);
  if (!parsed.ok || !isRecord(parsed.value)) {
    return { kind: 'ignored', state };
  }
  const msg = parsed.value;
  const type = str(msg['type']);
  const base = { runId: ctx.runId, sessionId: ctx.sessionId, timestamp: new Date().toISOString() };
  const events: CanonicalAgentEvent[] = [];
  let next: CodexExecState = state;

  switch (type) {
    case 'thread.started': {
      const id = str(msg['thread_id']);
      next = id.length > 0 ? { ...state, nativeSessionId: id } : state;
      break;
    }

    case 'turn.started':
      break;

    case 'item.started': {
      const item = isRecord(msg['item']) ? msg['item'] : null;
      if (item === null) {
        break;
      }
      const itemType = str(item['type']);
      const toolName = execItemToolName(itemType);
      if (toolName === null) {
        break;
      }
      const itemId = str(item['id']);
      if (itemId.length === 0) {
        break;
      }
      const category: ToolCategory = categorizeTool(toolName);
      const input = buildExecToolInput(item);
      events.push(
        createCanonicalEvent({
          type: 'tool_call_started',
          toolCallId: itemId,
          toolName,
          category,
          ...(input !== undefined ? { input } : {}),
          rawPointer: toRawLogPointer(frame),
          ...base,
        }),
      );
      break;
    }

    case 'item.completed': {
      const item = isRecord(msg['item']) ? msg['item'] : null;
      if (item === null) {
        break;
      }
      const itemType = str(item['type']);
      const itemId = str(item['id']);
      if (itemId.length === 0) {
        break;
      }
      if (itemType === 'agent_message') {
        const text = str(item['text']);
        next = { ...next, text: next.text + text };
        if (text.length > 0) {
          events.push(createCanonicalEvent({ type: 'text_delta', delta: text, ...base }));
        }
        break;
      }
      if (itemType === 'reasoning') {
        const text = str(item['text']);
        if (text.length > 0) {
          events.push(createCanonicalEvent({ type: 'thinking_delta', delta: text, ...base }));
        }
        break;
      }
      const toolName = execItemToolName(itemType);
      if (toolName !== null) {
        const category: ToolCategory = categorizeTool(toolName);
        const exitCode = num(item['exit_code']) ?? null;
        const status = str(item['status']);
        const isError =
          (exitCode !== null && exitCode !== 0) || (status.length > 0 && status !== 'completed');
        const output: Record<string, unknown> = { exitCode, status: status || null };
        if (typeof item['aggregated_output'] === 'string') {
          output['aggregatedOutput'] = item['aggregated_output'];
        }
        if (typeof item['command'] === 'string') {
          output['command'] = item['command'];
        }
        if (item['changes'] !== undefined) {
          output['changes'] = item['changes'];
        }
        if (item['result'] !== undefined) {
          output['result'] = item['result'];
        }
        if (item['error'] !== undefined) {
          output['error'] = item['error'];
        }
        if (typeof item['query'] === 'string') {
          output['query'] = item['query'];
        }
        const finished = new Set(next.finishedTools);
        finished.add(itemId);
        let permissionDeniedError = next.permissionDeniedError;
        if (isError && permissionDeniedError === null) {
          permissionDeniedError = classifyCodexExecPermissionDenial(
            toolName,
            category,
            status,
            exitCode,
            output,
          );
        }
        next = { ...next, finishedTools: finished, permissionDeniedError };
        events.push(
          createCanonicalEvent({
            type: 'tool_call_finished',
            toolCallId: itemId,
            toolName,
            category,
            output,
            isError,
            rawPointer: toRawLogPointer(frame),
            ...base,
          }),
        );
        break;
      }
      break;
    }

    case 'turn.completed': {
      const usageRec = isRecord(msg['usage']) ? msg['usage'] : null;
      if (usageRec !== null) {
        const inputTokens = num(usageRec['input_tokens']);
        const outputTokens = num(usageRec['output_tokens']);
        if (inputTokens !== undefined && outputTokens !== undefined) {
          const cachedInputTokens = num(usageRec['cached_input_tokens']);
          next = {
            ...next,
            usage: {
              inputTokens,
              outputTokens,
              ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
            },
          };
          events.push(
            createCanonicalEvent({
              type: 'usage_updated',
              inputTokens,
              outputTokens,
              ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
              ...base,
            }),
          );
        }
      }
      next = withTerminal(next, 'completed', null);
      break;
    }

    case 'turn.failed': {
      const error = isRecord(msg['error']) ? msg['error'] : {};
      // Keep a previously observed `error` line terminal (e.g. rate-limit emits
      // `error` then `turn.failed` then exits 1); the first terminal is authoritative.
      if (next.terminal === null) {
        next = withTerminal(
          next,
          'failed',
          str(error['message']) || 'codex exec reported turn.failed',
        );
      }
      break;
    }

    case 'error': {
      const message = str(msg['message']);
      next = { ...next, sawErrorLine: true };
      if (next.terminal === null) {
        next = withTerminal(next, 'error', message || 'codex exec reported an error');
      }
      break;
    }

    default:
      break;
  }

  return events.length > 0
    ? { kind: 'events', events, state: next }
    : { kind: 'ignored', state: next };
}
