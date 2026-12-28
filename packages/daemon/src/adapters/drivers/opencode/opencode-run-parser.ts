import type { CanonicalAgentEvent, RawLogPointer, ToolCategory } from '@agent-delegate/contracts';
import { toRawLogPointer } from '../_shared/driver-utils.js';
import { categorizeTool } from '../../../domain/tools/tool-categorizer.js';
import { createCanonicalEvent } from '../core/event-stream.js';

/**
 * Pure parser for `opencode run --format json` output: one JSON object per line
 * `{ type, timestamp?, sessionID, part | error }` with `type` one of
 * `step_start`, `text`, `reasoning`, `tool_use`, `step_finish`, `error`.
 */

/** Tolerant JSON-line parse (kept adapter-local; never throws). */
export function parseOpenCodeJsonLine(
  line: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false };
  }
}

type OpenCodeRunTerminal = 'completed' | 'failed';

interface OpenCodeRunState {
  readonly nativeSessionId: string | null;
  readonly text: string;
  readonly usage:
    | {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cachedInputTokens?: number;
        readonly reasoningTokens?: number;
        readonly costUsd?: number;
      }
    | undefined;
  /** `stopReason` from `step_finish`; `undefined` when the run exits without one. */
  readonly stopReason: string | undefined;
  readonly terminal: OpenCodeRunTerminal | null;
  readonly errorMessage: string | null;
  readonly errorName: string | null;
  readonly statusCode: number | null;
  readonly finishedTools: ReadonlySet<string>;
}

export function createOpenCodeRunState(): OpenCodeRunState {
  return {
    nativeSessionId: null,
    text: '',
    usage: undefined,
    stopReason: undefined,
    terminal: null,
    errorMessage: null,
    errorName: null,
    statusCode: null,
    finishedTools: new Set<string>(),
  };
}

type OpenCodeRunParsed =
  | {
      readonly kind: 'events';
      readonly events: readonly CanonicalAgentEvent[];
      readonly state: OpenCodeRunState;
    }
  | { readonly kind: 'ignored'; readonly state: OpenCodeRunState };

interface OpenCodeRunParserContext {
  readonly runId: string;
  readonly sessionId: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function pointer(frame: RawLogPointer): RawLogPointer {
  return toRawLogPointer(frame);
}

export function parseOpenCodeRunLine(
  line: string,
  state: OpenCodeRunState,
  frame: RawLogPointer,
  ctx: OpenCodeRunParserContext,
): OpenCodeRunParsed {
  const parsed = parseOpenCodeJsonLine(line);
  if (!parsed.ok || !isRecord(parsed.value)) {
    return { kind: 'ignored', state };
  }
  const msg = parsed.value;
  const type = str(msg['type']);
  const base = { runId: ctx.runId, sessionId: ctx.sessionId, timestamp: new Date().toISOString() };
  const events: CanonicalAgentEvent[] = [];
  let next = state;

  const sessionId = str(msg['sessionID']);
  if (sessionId.length > 0 && next.nativeSessionId === null) {
    next = { ...next, nativeSessionId: sessionId };
  }

  switch (type) {
    case 'step_start':
      break;

    case 'text':
    case 'reasoning': {
      const part = isRecord(msg['part']) ? msg['part'] : {};
      const text = str(part['text']);
      if (text.length === 0) {
        break;
      }
      if (type === 'text') {
        next = { ...next, text: next.text + text };
        events.push(createCanonicalEvent({ type: 'text_delta', delta: text, ...base }));
      } else {
        events.push(createCanonicalEvent({ type: 'thinking_delta', delta: text, ...base }));
      }
      break;
    }

    case 'tool_use': {
      const part = isRecord(msg['part']) ? msg['part'] : {};
      const callId = str(part['callID']);
      const toolName = str(part['tool']);
      if (callId.length === 0 || toolName.length === 0) {
        break;
      }
      const category: ToolCategory = categorizeTool(toolName);
      const stateRec = isRecord(part['state']) ? part['state'] : {};
      const status = str(stateRec['status']);
      const input = stateRec['input'];
      events.push(
        createCanonicalEvent({
          type: 'tool_call_started',
          toolCallId: callId,
          toolName,
          category,
          ...(input !== undefined ? { input } : {}),
          rawPointer: pointer(frame),
          ...base,
        }),
      );
      const rawOutput = stateRec['output'];
      const rawError = stateRec['error'];
      const hasNonEmptyOutput =
        typeof rawOutput === 'string' ? rawOutput.length > 0 : rawOutput !== undefined;
      const hasNonEmptyError =
        typeof rawError === 'string' ? rawError.length > 0 : rawError !== undefined;
      const output = hasNonEmptyOutput
        ? rawOutput
        : status !== 'completed' && hasNonEmptyError
          ? rawError
          : rawOutput;
      events.push(
        createCanonicalEvent({
          type: 'tool_call_finished',
          toolCallId: callId,
          toolName,
          category,
          ...(output !== undefined ? { output } : {}),
          isError: status !== 'completed',
          rawPointer: pointer(frame),
          ...base,
        }),
      );
      const finished = new Set(next.finishedTools);
      finished.add(callId);
      next = { ...next, finishedTools: finished };
      break;
    }

    case 'step_finish': {
      const part = isRecord(msg['part']) ? msg['part'] : {};
      const tokens = isRecord(part['tokens']) ? part['tokens'] : {};
      const inputTokens = num(tokens['input']);
      const outputTokens = num(tokens['output']);
      const reasoningTokens = num(tokens['reasoning']);
      const cache = isRecord(tokens['cache']) ? tokens['cache'] : {};
      const cachedInputTokens = num(cache['read']);
      const costUsd = num(part['cost']);
      const reason = str(part['reason']);
      if (inputTokens !== undefined && outputTokens !== undefined) {
        next = {
          ...next,
          usage: {
            inputTokens,
            outputTokens,
            ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
          },
        };
        events.push(
          createCanonicalEvent({
            type: 'usage_updated',
            inputTokens,
            outputTokens,
            ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...base,
          }),
        );
      }
      next = {
        ...next,
        stopReason: reason.length > 0 ? reason : next.stopReason,
        terminal: 'completed',
      };
      break;
    }

    case 'error': {
      const error = isRecord(msg['error']) ? msg['error'] : {};
      const data = isRecord(error['data']) ? error['data'] : {};
      const message = str(data['message']) || 'opencode run reported an error';
      next = {
        ...next,
        terminal: 'failed',
        errorMessage: message,
        errorName: str(error['name']) || 'UnknownError',
        statusCode: num(data['statusCode']) ?? null,
      };
      break;
    }

    default:
      break;
  }

  return events.length > 0
    ? { kind: 'events', events, state: next }
    : { kind: 'ignored', state: next };
}
