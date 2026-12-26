import type { CanonicalAgentEvent, RawLogPointer, ToolCategory } from '@agent-delegate/contracts';
import { categorizeTool } from '../../../domain/tools/tool-categorizer.js';
import { toRawLogPointer } from '../_shared/driver-utils.js';
import { createCanonicalEvent } from '../core/event-stream.js';

export interface CodexNotificationContext {
  readonly runId: string;
  readonly sessionId: string;
  readonly isCurrentTurn: (threadId: unknown, turnId: unknown) => boolean;
  readonly sawTextDelta?: () => boolean;
  readonly sawThinkingDelta?: () => boolean;
}

const CODEX_TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'webSearch',
]);

export function codexItemToolName(itemType: string): string {
  switch (itemType) {
    case 'commandExecution':
      return 'commandExecution';
    case 'fileChange':
      return 'apply_patch';
    case 'mcpToolCall':
      return 'mcp_tool_call';
    case 'webSearch':
      return 'web_search';
    default:
      return itemType;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function base(ctx: CodexNotificationContext) {
  return { runId: ctx.runId, sessionId: ctx.sessionId, timestamp: new Date().toISOString() };
}

export function toRawPointer(frame: RawLogPointer): RawLogPointer {
  return toRawLogPointer(frame);
}

export type CodexTerminalStatus = 'completed' | 'failed' | 'interrupted';

export interface CodexTurnTerminal {
  readonly kind: 'terminal';
  readonly status: CodexTerminalStatus;
  readonly errorMessage: string | null;
  readonly errorCode: string | null;
}

export type CodexMappedResult =
  | { readonly kind: 'events'; readonly events: readonly CanonicalAgentEvent[] }
  | CodexTurnTerminal
  | { readonly kind: 'ignored' };

function extractCodexCompletedText(item: Record<string, unknown>): string {
  const direct = str(item['text']);
  if (direct.length > 0) {
    return direct;
  }
  const summary = item['summary'];
  if (Array.isArray(summary)) {
    const joined = summary
      .map((entry) =>
        typeof entry === 'string' ? entry : isRecord(entry) ? str(entry['text']) : '',
      )
      .filter((s) => s.length > 0)
      .join('\n');
    if (joined.length > 0) {
      return joined;
    }
  }
  const content = item['content'];
  if (Array.isArray(content)) {
    return content
      .map((entry) =>
        typeof entry === 'string' ? entry : isRecord(entry) ? str(entry['text']) : '',
      )
      .filter((s) => s.length > 0)
      .join('');
  }
  return '';
}

function buildToolInput(item: Record<string, unknown>): Record<string, unknown> | undefined {
  const input: Record<string, unknown> = {};
  if (typeof item['command'] === 'string') {
    input['command'] = item['command'];
  }
  if (item['changes'] !== undefined) {
    input['changes'] = item['changes'];
  }
  if (typeof item['tool'] === 'string') {
    input['tool'] = item['tool'];
  }
  if (item['arguments'] !== undefined) {
    input['arguments'] = item['arguments'];
  }
  return Object.keys(input).length > 0 ? input : undefined;
}

export function mapAppServerNotification(
  msg: { readonly method: string; readonly params: Record<string, unknown> },
  frame: RawLogPointer,
  ctx: CodexNotificationContext,
): CodexMappedResult {
  const params = msg.params;
  const threadId = params['threadId'];
  const turnId = params['turnId'];
  const rawPointer = toRawPointer(frame);

  switch (msg.method) {
    case 'turn/started':
    case 'thread/started':
    case 'thread/tokenUsage/updated':
    case 'item/started':
    case 'item/completed':
    case 'item/commandExecution/outputDelta':
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta':
    case 'item/agentMessage/delta':
    case 'turn/completed':
      break;
    default:
      return { kind: 'ignored' };
  }

  if (!ctx.isCurrentTurn(threadId, turnId)) {
    return { kind: 'ignored' };
  }

  switch (msg.method) {
    case 'turn/started':
      return { kind: 'ignored' };

    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta': {
      const delta = str(params['delta']);
      if (delta.length === 0) {
        return { kind: 'ignored' };
      }
      return {
        kind: 'events',
        events: [createCanonicalEvent({ type: 'thinking_delta', delta, ...base(ctx) })],
      };
    }

    case 'item/agentMessage/delta': {
      const delta = str(params['delta']);
      if (delta.length === 0) {
        return { kind: 'ignored' };
      }
      return {
        kind: 'events',
        events: [createCanonicalEvent({ type: 'text_delta', delta, ...base(ctx) })],
      };
    }

    case 'item/started': {
      const item = params['item'];
      if (!isRecord(item)) {
        return { kind: 'ignored' };
      }
      const itemId = str(item['id']);
      if (itemId.length === 0) {
        return { kind: 'ignored' };
      }
      const itemType = str(item['type']);
      if (!CODEX_TOOL_ITEM_TYPES.has(itemType)) {
        return { kind: 'ignored' };
      }
      const toolName = codexItemToolName(itemType);
      const category: ToolCategory = categorizeTool(toolName);
      const input = buildToolInput(item);
      return {
        kind: 'events',
        events: [
          createCanonicalEvent({
            type: 'tool_call_started',
            toolCallId: itemId,
            toolName,
            category,
            ...(input !== undefined ? { input } : {}),
            rawPointer,
            ...base(ctx),
          }),
        ],
      };
    }

    case 'item/commandExecution/outputDelta': {
      const itemId = str(params['itemId']);
      const delta = str(params['delta']);
      if (itemId.length === 0 || delta.length === 0) {
        return { kind: 'ignored' };
      }
      return {
        kind: 'events',
        events: [
          createCanonicalEvent({
            type: 'tool_call_updated',
            toolCallId: itemId,
            toolName: 'commandExecution',
            category: 'bash',
            outputDelta: delta,
            rawPointer,
            ...base(ctx),
          }),
        ],
      };
    }

    case 'item/completed': {
      const item = params['item'];
      if (!isRecord(item)) {
        return { kind: 'ignored' };
      }
      const itemId = str(item['id']);
      const itemType = str(item['type']);
      if (itemType === 'agentMessage') {
        if (ctx.sawTextDelta?.() === true) {
          return { kind: 'ignored' };
        }
        const text = extractCodexCompletedText(item);
        if (text.length === 0) {
          return { kind: 'ignored' };
        }
        return {
          kind: 'events',
          events: [createCanonicalEvent({ type: 'text_delta', delta: text, ...base(ctx) })],
        };
      }
      if (itemType === 'reasoning') {
        if (ctx.sawThinkingDelta?.() === true) {
          return { kind: 'ignored' };
        }
        const thinking = extractCodexCompletedText(item);
        if (thinking.length === 0) {
          return { kind: 'ignored' };
        }
        return {
          kind: 'events',
          events: [createCanonicalEvent({ type: 'thinking_delta', delta: thinking, ...base(ctx) })],
        };
      }
      if (itemId.length === 0 || !CODEX_TOOL_ITEM_TYPES.has(itemType)) {
        return { kind: 'ignored' };
      }
      const toolName = codexItemToolName(itemType);
      const category: ToolCategory = categorizeTool(toolName);
      const exitCode = num(item['exitCode']) ?? null;
      const status = str(item['status']);
      const isError =
        (exitCode !== null && exitCode !== 0) || (status.length > 0 && status !== 'completed');
      const output: Record<string, unknown> = { exitCode, status: status || null };
      if (typeof item['aggregatedOutput'] === 'string') {
        output['aggregatedOutput'] = item['aggregatedOutput'];
      }
      if (item['command'] !== undefined) {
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
      return {
        kind: 'events',
        events: [
          createCanonicalEvent({
            type: 'tool_call_finished',
            toolCallId: itemId,
            toolName,
            category,
            output,
            isError,
            rawPointer,
            ...base(ctx),
          }),
        ],
      };
    }

    case 'thread/tokenUsage/updated': {
      const usage = isRecord(params['tokenUsage']) ? params['tokenUsage'] : null;
      const last = usage !== null && isRecord(usage['last']) ? usage['last'] : null;
      if (last === null) {
        return { kind: 'ignored' };
      }
      const inputTokens = num(last['inputTokens']);
      const outputTokens = num(last['outputTokens']);
      if (inputTokens === undefined || outputTokens === undefined) {
        return { kind: 'ignored' };
      }
      const cachedInputTokens = num(last['cachedInputTokens']);
      const reasoningTokens = num(last['reasoningOutputTokens']);
      return {
        kind: 'events',
        events: [
          createCanonicalEvent({
            type: 'usage_updated',
            inputTokens,
            outputTokens,
            ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...base(ctx),
          }),
        ],
      };
    }

    case 'turn/completed': {
      const turn = params['turn'];
      const turnRec = isRecord(turn) ? turn : {};
      const statusRaw = str(turnRec['status']);
      const status: CodexTerminalStatus =
        statusRaw === 'failed'
          ? 'failed'
          : statusRaw === 'interrupted'
            ? 'interrupted'
            : 'completed';
      const error = isRecord(turnRec['error']) ? turnRec['error'] : null;
      return {
        kind: 'terminal',
        status,
        errorMessage: error !== null ? str(error['message']) || null : null,
        errorCode: error !== null ? str(error['codexErrorInfo']) || null : null,
      };
    }

    default:
      return { kind: 'ignored' };
  }
}
