import type { CanonicalAgentEvent, ToolCategory } from '@agent-delegate/contracts';
import {
  normalizeToolResultContent,
  parseJsonlFrame,
  toRawLogPointer,
} from '../_shared/driver-utils.js';
import { sanitizeNativeSessionId } from '../../../domain/runs/session-and-failure-policy.js';
import { categorizeTool, extractToolTargets } from '../../../domain/tools/tool-categorizer.js';
import { projectToolInputForEvent } from '../../../domain/tools/tool-input-projector.js';
import type { StdoutLineFrame } from '../../../ports/process-supervisor.js';

export interface ClaudeParserEmitContext {
  readonly runId: string;
  readonly sessionId: string;
  readonly timestamp: string;
}

type ClaudeParserEvent =
  | Extract<CanonicalAgentEvent, { type: 'thinking_delta' }>
  | Extract<CanonicalAgentEvent, { type: 'text_delta' }>
  | Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>
  | Extract<CanonicalAgentEvent, { type: 'tool_call_updated' }>
  | Extract<CanonicalAgentEvent, { type: 'tool_call_finished' }>;

export interface ClaudeResultFrame {
  readonly subtype: string;
  readonly isError: boolean;
  readonly durationMs: number | undefined;
  readonly result: string;
  readonly errors: readonly string[];
  readonly session_id: string | null;
  readonly totalCostUsd: number | undefined;
  readonly usage: {
    readonly inputTokens: number | undefined;
    readonly outputTokens: number | undefined;
    readonly cachedInputTokens: number | undefined;
  } | null;
}

interface ClaudeParserSnapshot {
  /** Lines that were not valid JSON objects (junk diagnostics, oversized lines). */
  readonly malformedLines: number;
  /** `session_id` from `system/init` (raw, unsanitized). */
  readonly initSessionId: string | null;
  /** Last `result` frame seen (Claude emits exactly one per turn in `-p` mode). */
  readonly result: ClaudeResultFrame | null;
  /** Concatenated `text_delta` payloads. */
  readonly text: string;
  /** Whether at least one `text_delta` was streamed for the current assistant message. */
  readonly sawTextDeltaForMessage: boolean;
  /** tool_use ids already announced via `tool_call_started`. */
  readonly startedToolCalls: ReadonlySet<string>;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asNonNegNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function normalizeUsage(raw: unknown): ClaudeResultFrame['usage'] {
  const rec = asRecord(raw);
  if (rec === null) {
    return null;
  }
  const input = rec['input_tokens'];
  const output = rec['output_tokens'];
  const cached = rec['cache_read_input_tokens'];
  const toInt = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
      ? v
      : typeof v === 'bigint' && v >= 0n
        ? Number(v)
        : undefined;
  return {
    inputTokens: toInt(input),
    outputTokens: toInt(output),
    cachedInputTokens: toInt(cached),
  };
}

function parseResultFrame(value: Record<string, unknown>): ClaudeResultFrame {
  const errorsRaw = value['errors'];
  const errors = Array.isArray(errorsRaw)
    ? errorsRaw.filter((e): e is string => typeof e === 'string')
    : [];
  return {
    subtype: asString(value['subtype']) ?? '',
    isError: value['is_error'] === true,
    durationMs: asNonNegNumber(value['duration_ms']),
    result: asString(value['result']) ?? '',
    errors,
    session_id: asString(value['session_id']),
    totalCostUsd: asNonNegNumber(value['total_cost_usd']),
    usage: normalizeUsage(value['usage']),
  };
}

/** Builds the canonical `usage_updated` payload from a Claude `result` frame. */
export function usageFromClaudeResult(result: ClaudeResultFrame): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly costUsd?: number;
} {
  const usage = result.usage;
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    ...(usage?.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(result.totalCostUsd !== undefined ? { costUsd: result.totalCostUsd } : {}),
  };
}

/** Human-readable diagnostic for a failed turn: `errors[]` joined, else `result`, else stderr. */
export function claudeFailureMessage(result: ClaudeResultFrame, stderrTail: string): string {
  const primary = result.errors.filter((e) => e.trim().length > 0).join('; ');
  if (primary.length > 0) {
    return primary;
  }
  if (result.result.trim().length > 0) {
    return result.result;
  }
  return stderrTail.trim().length > 0 ? stderrTail : 'Claude Code reported an execution error.';
}

/**
 * Pure, stateful mapper from Claude Code `--output-format stream-json --verbose` frames to
 * canonical events. Never performs I/O; the driver feeds `StdoutLineFrame`s and pushes the
 * returned events into its `AsyncEventQueue`.
 *
 * Mapping:
 * - non-JSON / oversized            → nothing emitted, `malformedLines += 1`
 * - `system/init`                   → nothing emitted, records `session_id`
 * - `stream_event` thinking_delta   → `thinking_delta`
 * - `stream_event` text_delta       → `text_delta` (appended to `text`)
 * - `stream_event` tool_use start   → `tool_call_started` (deduped per tool id)
 * - `assistant` tool_use            → `tool_call_started` (deduped per tool id)
 * - `assistant` text                → nothing (already streamed); a single `text_delta` only
 *                                     when no delta was streamed for this message
 * - `user` tool_result              → `tool_call_finished`
 * - `result`                        → recorded only; the driver emits terminal events after `wait()`
 */
export class ClaudeStreamParser {
  private malformedLines = 0;
  private initSessionId: string | null = null;
  private result: ClaudeResultFrame | null = null;
  private consumedSteerResults = 0;
  private text = '';
  private sawTextDeltaForMessage = false;
  private sawThinkingDeltaForMessage = false;
  private readonly startedToolCalls = new Set<string>();
  private readonly activeToolBlocksByIndex = new Map<
    number,
    { id: string; name: string; category: ToolCategory; partialJson: string }
  >();
  private readonly emittedInputCallIds = new Set<string>();

  constructor(initialSessionId: string | null = null) {
    this.initSessionId = initialSessionId;
  }

  /** Pre-populates session_id for follow-up turns on a warm persistent Claude process. */
  seedInitialSessionId(sessionId: string | null): void {
    if (this.initSessionId === null && sessionId !== null) {
      this.initSessionId = sessionId;
    }
  }

  /**
   * Consumes an intermediate `result` frame when a mid-flight steer is pending,
   * preserving `initSessionId` (if unset) and clearing `result` so the turn waits
   * for the steered follow-up `result` frame.
   */
  consumeSteerResult(): ClaudeResultFrame | null {
    const consumed = this.result;
    if (consumed === null) {
      return null;
    }
    if (this.initSessionId === null && consumed.session_id !== null) {
      this.initSessionId = consumed.session_id;
    }
    this.result = null;
    this.sawTextDeltaForMessage = false;
    this.sawThinkingDeltaForMessage = false;
    this.activeToolBlocksByIndex.clear();
    this.consumedSteerResults += 1;
    return consumed;
  }

  /** Restores an intermediate result if a concurrent optimistic steer failed to write to stdin. */
  restoreSteerResult(frame: ClaudeResultFrame): void {
    if (this.result === null) {
      this.result = frame;
    }
  }

  consumedSteerResultCount(): number {
    return this.consumedSteerResults;
  }

  ingest(frame: StdoutLineFrame, ctx: ClaudeParserEmitContext): ClaudeParserEvent[] {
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
    ctx: ClaudeParserEmitContext,
  ): ClaudeParserEvent[] {
    const type = asString(value['type']);
    if (type === 'system') {
      const sid = asString(value['session_id']);
      if (sid !== null) {
        this.initSessionId = sid;
      }
      return [];
    }

    if (type === 'result') {
      this.result = parseResultFrame(value);
      return [];
    }

    if (type === 'stream_event') {
      return this.ingestStreamEvent(asRecord(value['event']), rawPointer, ctx);
    }

    if (type === 'assistant') {
      const message = asRecord(value['message']);
      const content = message?.['content'];
      if (!Array.isArray(content)) {
        return [];
      }
      const events: ClaudeParserEvent[] = [];
      let sawText = false;
      let sawThinking = false;
      for (const block of content) {
        const rec = asRecord(block);
        if (rec === null) {
          continue;
        }
        if (rec['type'] === 'tool_use') {
          const started = this.emitToolCallStarted(rec, rawPointer, ctx);
          if (started !== null) {
            events.push(started);
          } else {
            const id = asString(rec['id']);
            const rawInput = asRecord(rec['input']);
            if (
              id !== null &&
              id.length > 0 &&
              this.startedToolCalls.has(id) &&
              !this.emittedInputCallIds.has(id) &&
              rawInput !== null &&
              Object.keys(rawInput).length > 0
            ) {
              this.emittedInputCallIds.add(id);
              const name = asString(rec['name']);
              const effectiveName = name !== null && name.length > 0 ? name : 'tool';
              const projected = projectToolInputForEvent(effectiveName, rawInput);
              events.push({
                type: 'tool_call_updated',
                runId: ctx.runId,
                sessionId: ctx.sessionId,
                timestamp: ctx.timestamp,
                toolCallId: id,
                ...(name !== null && name.length > 0 ? { toolName: name } : {}),
                category: this.categoryFor(id, name),
                input: projected.input,
                ...(projected.inputTruncated === true ? { inputTruncated: true } : {}),
                rawPointer,
              });
            }
          }
        } else if (rec['type'] === 'thinking') {
          sawThinking = true;
          const thinking = asString(rec['thinking']) ?? asString(rec['text']);
          if (thinking !== null && !this.sawThinkingDeltaForMessage && thinking.length > 0) {
            events.push({
              type: 'thinking_delta',
              runId: ctx.runId,
              sessionId: ctx.sessionId,
              timestamp: ctx.timestamp,
              delta: thinking,
            });
          }
        } else if (rec['type'] === 'text') {
          sawText = true;
          const text = asString(rec['text']);
          // Real Claude Code streams text via text_delta BEFORE the assistant frame when
          // --include-partial-messages is set; emit fallback here when no delta arrived.
          if (text !== null && !this.sawTextDeltaForMessage && text.length > 0) {
            this.text += text;
            events.push({
              type: 'text_delta',
              runId: ctx.runId,
              sessionId: ctx.sessionId,
              timestamp: ctx.timestamp,
              delta: text,
            });
          }
        }
      }
      if (sawText) {
        // Next assistant message starts with a fresh delta tracker.
        this.sawTextDeltaForMessage = false;
      }
      if (sawThinking) {
        this.sawThinkingDeltaForMessage = false;
      }
      return events;
    }

    if (type === 'user') {
      const message = asRecord(value['message']);
      const content = message?.['content'];
      if (!Array.isArray(content)) {
        return [];
      }
      const events: ClaudeParserEvent[] = [];
      for (const block of content) {
        const rec = asRecord(block);
        if (rec === null || rec['type'] !== 'tool_result') {
          continue;
        }
        const toolUseId = asString(rec['tool_use_id']);
        if (toolUseId === null || toolUseId.length === 0) {
          continue;
        }
        events.push({
          type: 'tool_call_finished',
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          timestamp: ctx.timestamp,
          toolCallId: toolUseId,
          category: this.categoryFor(toolUseId, rec['name']),
          output: normalizeToolResultContent(rec['content']),
          isError: rec['is_error'] === true,
          rawPointer,
        });
      }
      return events;
    }

    // Unknown frame types are ignored silently (forward compatibility).
    return [];
  }

  private ingestStreamEvent(
    event: Record<string, unknown> | null,
    rawPointer: ReturnType<typeof toRawLogPointer>,
    ctx: ClaudeParserEmitContext,
  ): ClaudeParserEvent[] {
    if (event === null) {
      return [];
    }
    const eventType = asString(event['type']);
    if (eventType === 'message_start') {
      this.activeToolBlocksByIndex.clear();
      return [];
    }
    if (eventType === 'content_block_start') {
      const block = asRecord(event['content_block']);
      if (block !== null && block['type'] === 'tool_use') {
        const started = this.emitToolCallStarted(block, rawPointer, ctx);
        if (started !== null) {
          const index = event['index'];
          if (typeof index === 'number' && Number.isInteger(index) && index >= 0) {
            this.activeToolBlocksByIndex.set(index, {
              id: started.toolCallId,
              name: started.toolName,
              category: started.category,
              partialJson: '',
            });
          }
          return [started];
        }
        return [];
      }
      return [];
    }
    if (eventType === 'content_block_stop') {
      const index = event['index'];
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        return [];
      }
      const rec = this.activeToolBlocksByIndex.get(index);
      if (rec === undefined) {
        return [];
      }
      this.activeToolBlocksByIndex.delete(index);
      if (rec.partialJson.trim().length === 0) {
        return [];
      }
      let parsedInput: unknown;
      try {
        parsedInput = JSON.parse(rec.partialJson);
      } catch {
        parsedInput = { rawPartialJson: rec.partialJson };
      }
      this.emittedInputCallIds.add(rec.id);
      const projected = projectToolInputForEvent(rec.name, parsedInput);
      return [
        {
          type: 'tool_call_updated',
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          timestamp: ctx.timestamp,
          toolCallId: rec.id,
          toolName: rec.name,
          category: rec.category,
          input: projected.input,
          ...(projected.inputTruncated === true ? { inputTruncated: true } : {}),
          rawPointer,
        },
      ];
    }
    if (eventType !== 'content_block_delta') {
      return [];
    }
    const delta = asRecord(event['delta']);
    if (delta === null) {
      return [];
    }
    const deltaType = asString(delta['type']);
    if (deltaType === 'input_json_delta') {
      const index = event['index'];
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        return [];
      }
      const rec = this.activeToolBlocksByIndex.get(index);
      if (rec === undefined) {
        return [];
      }
      const partialJson = asString(delta['partial_json']);
      if (partialJson !== null && partialJson.length > 0) {
        rec.partialJson += partialJson;
      }
      return [];
    }
    if (deltaType === 'thinking_delta') {
      const thinking = asString(delta['thinking']);
      if (thinking === null || thinking.length === 0) {
        return [];
      }
      this.sawThinkingDeltaForMessage = true;
      return [
        {
          type: 'thinking_delta',
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          timestamp: ctx.timestamp,
          delta: thinking,
        },
      ];
    }
    if (deltaType === 'text_delta') {
      const text = asString(delta['text']);
      if (text === null || text.length === 0) {
        return [];
      }
      this.text += text;
      this.sawTextDeltaForMessage = true;
      return [
        {
          type: 'text_delta',
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          timestamp: ctx.timestamp,
          delta: text,
        },
      ];
    }
    return [];
  }

  private emitToolCallStarted(
    block: Record<string, unknown>,
    rawPointer: ReturnType<typeof toRawLogPointer>,
    ctx: ClaudeParserEmitContext,
  ): Extract<CanonicalAgentEvent, { type: 'tool_call_started' }> | null {
    const id = asString(block['id']);
    const name = asString(block['name']);
    if (id === null || id.length === 0 || name === null || name.length === 0) {
      return null;
    }
    if (this.startedToolCalls.has(id)) {
      return null;
    }
    this.startedToolCalls.add(id);
    this.toolCategories.set(id, categorizeTool(name));
    const rawInput = block['input'];
    const inputObj = asRecord(rawInput);
    let projectedInput: unknown = rawInput;
    let inputTruncated = false;
    if (inputObj !== null && Object.keys(inputObj).length > 0) {
      this.emittedInputCallIds.add(id);
      const projected = projectToolInputForEvent(name, rawInput);
      projectedInput = projected.input;
      inputTruncated = projected.inputTruncated === true;
    }
    return {
      type: 'tool_call_started',
      runId: ctx.runId,
      sessionId: ctx.sessionId,
      timestamp: ctx.timestamp,
      toolCallId: id,
      toolName: name,
      category: this.toolCategories.get(id)!,
      input: projectedInput,
      ...(inputTruncated ? { inputTruncated: true } : {}),
      rawPointer,
    };
  }

  private readonly toolCategories = new Map<string, ToolCategory>();

  private categoryFor(toolCallId: string, fallbackName: unknown): ToolCategory {
    const known = this.toolCategories.get(toolCallId);
    if (known !== undefined) {
      return known;
    }
    const name = asString(fallbackName);
    return name === null ? 'other' : categorizeTool(name);
  }

  /** Raw pointer helper for callers that only hold a frame. */
  static rawPointerOf(frame: StdoutLineFrame): ReturnType<typeof toRawLogPointer> {
    return toRawLogPointer(frame);
  }

  snapshot(): ClaudeParserSnapshot {
    return {
      malformedLines: this.malformedLines,
      initSessionId: this.initSessionId,
      result: this.result,
      text: this.text,
      sawTextDeltaForMessage: this.sawTextDeltaForMessage,
      startedToolCalls: new Set(this.startedToolCalls),
    };
  }

  /**
   * Best sanitized native session id observed so far: `result.session_id` first, then
   * `system/init.session_id`; `null` when neither is present or both are unsafe.
   */
  nativeSessionId(): string | null {
    const candidates = [this.result?.session_id, this.initSessionId];
    for (const candidate of candidates) {
      if (typeof candidate === 'string') {
        const safe = sanitizeNativeSessionId(candidate);
        if (safe !== null) {
          return safe;
        }
      }
    }
    return null;
  }

  /** Targets for a tool call (used by the driver for permission descriptions). */
  static toolTargetsOf(toolName: string, input: unknown): ReturnType<typeof extractToolTargets> {
    return extractToolTargets(toolName, input);
  }
}
