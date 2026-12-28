import type { CanonicalAgentEvent, ToolCategory } from '@agent-delegate/contracts';
import {
  normalizeToolResultContent,
  parseJsonlFrame,
  safeNonNegativeInt,
  safeNonNegativeNumber,
  toRawLogPointer,
} from '../_shared/driver-utils.js';
import { sanitizeNativeSessionId } from '../../../domain/runs/session-and-failure-policy.js';
import { categorizeTool } from '../../../domain/tools/tool-categorizer.js';
import type { StdoutLineFrame } from '../../../ports/process-supervisor.js';

export interface PiParserEmitContext {
  readonly runId: string;
  readonly sessionId: string;
  readonly timestamp: string;
}

type PiParserEvent =
  | Extract<CanonicalAgentEvent, { type: 'thinking_delta' }>
  | Extract<CanonicalAgentEvent, { type: 'text_delta' }>
  | Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>
  | Extract<CanonicalAgentEvent, { type: 'tool_call_updated' }>
  | Extract<CanonicalAgentEvent, { type: 'tool_call_finished' }>;

interface PiUsageSnapshot {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly costUsd?: number;
}

interface PiAssistantSummary {
  readonly stopReason: string | null;
  readonly errorMessage: string | null;
  readonly usage: PiUsageSnapshot | null;
}

interface PiParserSnapshot {
  readonly malformedLines: number;
  /** `id` from the `session` header line of THIS run (raw, unsanitized). */
  readonly headerSessionId: string | null;
  readonly text: string;
  /** `turn_end.message` (assistant message carrying usage + stopReason). */
  readonly turnEnd: PiAssistantSummary | null;
  /** `agent_end.messages[last]` stopReason/errorMessage (authoritative terminal). */
  readonly agentEndStopReason: string | null;
  readonly agentEndErrorMessage: string | null;
  readonly sawAgentEnd: boolean;
  readonly startedToolCalls: ReadonlySet<string>;
}

export const PI_MISSING_SESSION_ID_MESSAGE = 'Pi session file did not yield a session id';

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Extracts the canonical usage payload from a Pi assistant `message.usage` object. */
export function usageFromPiMessage(
  message: Record<string, unknown> | null,
): PiUsageSnapshot | null {
  const usage = asRecord(message?.['usage']);
  if (usage === null) {
    return null;
  }
  const input = safeNonNegativeInt(usage['input']);
  const output = safeNonNegativeInt(usage['output']);
  if (input === undefined || output === undefined) {
    return null;
  }
  const cacheRead = safeNonNegativeInt(usage['cacheRead']);
  const cost = safeNonNegativeNumber(asRecord(usage['cost'])?.['total']);
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

function summarizeAssistant(message: Record<string, unknown> | null): PiAssistantSummary {
  return {
    stopReason: asString(message?.['stopReason']),
    errorMessage: asString(message?.['errorMessage']),
    usage: usageFromPiMessage(message),
  };
}

/**
 * Pure, stateful mapper from Pi `--mode json` JSONL frames to canonical events. Never
 * performs I/O; the driver feeds `StdoutLineFrame`s and pushes returned events.
 *
 * Mapping:
 * - non-JSON / oversized                 → nothing emitted, `malformedLines += 1`
 * - `{type:'session', id}`               → records `headerSessionId` (no event)
 * - `agent_start` / `turn_start` / `message_start` / `message_end` → nothing
 * - `message_update` thinking_delta      → `thinking_delta`
 * - `message_update` text_delta          → `text_delta` (appended to `text`)
 * - `tool_execution_start`               → `tool_call_started` (category via `categorizeTool`)
 * - `tool_execution_update`              → `tool_call_updated{outputDelta}`
 * - `tool_execution_end`                 → `tool_call_finished{output, isError}`
 * - `turn_end`                           → records usage/stopReason/errorMessage (no event; the
 *                                           driver emits `usage_updated` exactly once)
 * - `agent_end`                          → records `messages[last].stopReason`/`errorMessage`
 */
export class PiStreamParser {
  private malformedLines = 0;
  private headerSessionId: string | null = null;
  private text = '';
  private turnEnd: PiAssistantSummary | null = null;
  private agentEndStopReason: string | null = null;
  private agentEndErrorMessage: string | null = null;
  private sawAgentEnd = false;
  private readonly startedToolCalls = new Set<string>();
  private readonly toolCategories = new Map<string, ToolCategory>();

  ingest(frame: StdoutLineFrame, ctx: PiParserEmitContext): PiParserEvent[] {
    const parsed = parseJsonlFrame(frame);
    if (!parsed.ok) {
      this.malformedLines += 1;
      return [];
    }
    return this.ingestValue(parsed.value, toRawLogPointer(frame), ctx);
  }

  /** Counts a line the framer dropped as oversized (> 4 MiB) without emitting anything. */
  noteOversizedLine(): void {
    this.malformedLines += 1;
  }

  /** Feeds an already-parsed JSON object (unit-test seam; `ingest` is the runtime path). */
  ingestValue(
    value: Record<string, unknown>,
    rawPointer: ReturnType<typeof toRawLogPointer>,
    ctx: PiParserEmitContext,
  ): PiParserEvent[] {
    const type = asString(value['type']);

    if (type === 'session') {
      const id = asString(value['id']);
      if (id !== null) {
        this.headerSessionId = id;
      }
      return [];
    }

    if (type === 'message_update') {
      const ev = asRecord(value['assistantMessageEvent']);
      if (ev === null) {
        return [];
      }
      const delta = asString(ev['delta']);
      if (delta === null || delta.length === 0) {
        return [];
      }
      const kind = asString(ev['type']);
      if (kind === 'thinking_delta') {
        return [{ type: 'thinking_delta', ...ctx, delta }];
      }
      if (kind === 'text_delta') {
        this.text += delta;
        return [{ type: 'text_delta', ...ctx, delta }];
      }
      return [];
    }

    if (type === 'tool_execution_start') {
      const toolCallId = asString(value['toolCallId']);
      const toolName = asString(value['toolName']);
      if (
        toolCallId === null ||
        toolCallId.length === 0 ||
        toolName === null ||
        toolName.length === 0
      ) {
        return [];
      }
      if (this.startedToolCalls.has(toolCallId)) {
        return [];
      }
      this.startedToolCalls.add(toolCallId);
      const category = categorizeTool(toolName);
      this.toolCategories.set(toolCallId, category);
      const input = value['args'];
      return [
        {
          type: 'tool_call_started',
          ...ctx,
          toolCallId,
          toolName,
          category,
          ...(input !== undefined ? { input } : {}),
          rawPointer,
        },
      ];
    }

    if (type === 'tool_execution_update') {
      const toolCallId = asString(value['toolCallId']);
      if (toolCallId === null || toolCallId.length === 0) {
        return [];
      }
      const partial = asRecord(value['partialResult']);
      const outputDelta = normalizeToolResultContent(
        partial?.['content'] ?? value['partialResult'],
      );
      const toolName = asString(value['toolName']);
      return [
        {
          type: 'tool_call_updated',
          ...ctx,
          toolCallId,
          ...(toolName !== null ? { toolName } : {}),
          category: this.categoryFor(toolCallId, toolName),
          ...(outputDelta.length > 0 ? { outputDelta } : {}),
          rawPointer,
        },
      ];
    }

    if (type === 'tool_execution_end') {
      const toolCallId = asString(value['toolCallId']);
      if (toolCallId === null || toolCallId.length === 0) {
        return [];
      }
      const toolName = asString(value['toolName']);
      const result = value['result'];
      const resultRecord = asRecord(result);
      const output =
        resultRecord !== null && resultRecord['content'] !== undefined
          ? normalizeToolResultContent(resultRecord['content'])
          : normalizeToolResultContent(result);
      return [
        {
          type: 'tool_call_finished',
          ...ctx,
          toolCallId,
          ...(toolName !== null ? { toolName } : {}),
          category: this.categoryFor(toolCallId, toolName),
          output,
          isError: value['isError'] === true,
          rawPointer,
        },
      ];
    }

    if (type === 'turn_end') {
      this.turnEnd = summarizeAssistant(asRecord(value['message']));
      return [];
    }

    if (type === 'agent_end') {
      const messages = value['messages'];
      const last: unknown =
        Array.isArray(messages) && messages.length > 0 ? messages[messages.length - 1] : undefined;
      const lastRecord = asRecord(last);
      this.agentEndStopReason = asString(lastRecord?.['stopReason']) ?? null;
      this.agentEndErrorMessage = asString(lastRecord?.['errorMessage']) ?? null;
      if (this.turnEnd === null) {
        this.turnEnd = summarizeAssistant(lastRecord);
      }
      this.sawAgentEnd = true;
      return [];
    }

    // agent_start / turn_start / message_start / message_end / unknown → nothing.
    return [];
  }

  private categoryFor(toolCallId: string, fallbackName: string | null): ToolCategory {
    const known = this.toolCategories.get(toolCallId);
    if (known !== undefined) {
      return known;
    }
    const category = fallbackName === null ? 'other' : categorizeTool(fallbackName);
    this.toolCategories.set(toolCallId, category);
    return category;
  }

  snapshot(): PiParserSnapshot {
    return {
      malformedLines: this.malformedLines,
      headerSessionId: this.headerSessionId,
      text: this.text,
      turnEnd: this.turnEnd,
      agentEndStopReason: this.agentEndStopReason,
      agentEndErrorMessage: this.agentEndErrorMessage,
      sawAgentEnd: this.sawAgentEnd,
      startedToolCalls: new Set(this.startedToolCalls),
    };
  }

  /** Sanitized `session.id` header from this run, or `null` when missing/unsafe. */
  nativeSessionId(): string | null {
    return this.headerSessionId === null ? null : sanitizeNativeSessionId(this.headerSessionId);
  }

  /** Authoritative stop reason: `agent_end.messages[last]` first, then `turn_end.message`. */
  stopReason(): string | null {
    return this.agentEndStopReason ?? this.turnEnd?.stopReason ?? null;
  }

  errorMessage(): string | null {
    return this.agentEndErrorMessage ?? this.turnEnd?.errorMessage ?? null;
  }

  /** Usage from `turn_end.message.usage` (exactly one `usage_updated` per turn). */
  usage(): PiUsageSnapshot | null {
    return this.turnEnd?.usage ?? null;
  }
}
