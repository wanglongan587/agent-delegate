import {
  type AdapterId,
  type CanonicalAgentEvent,
  type PermissionDecision,
  type RawLogPointer,
  type ToolCategory,
} from '@agent-delegate/contracts';
import path from 'node:path';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import { normalizeToolResultContent, toRawLogPointer } from '../_shared/driver-utils.js';
import { createCanonicalEvent } from '../core/event-stream.js';
import { categorizeTool } from '../../domain/tools/tool-categorizer.js';

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface UnwrappedMcpToolCall {
  readonly unwrapped: boolean;
  readonly serverName?: string;
  readonly mcpToolName?: string;
  readonly effectiveToolName: string;
  readonly effectiveInput: unknown;
}

export interface TrackedAcpToolCall {
  readonly toolCallId: string;
  toolName: string;
  effectiveToolName: string;
  title: string;
  kind: string | null;
  category: ToolCategory;
  rawInput: unknown;
  effectiveInput: unknown;
  useEmitted: boolean;
  resultEmitted: boolean;
}

export interface AcpMapperState {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly toolCalls: Map<string, TrackedAcpToolCall>;
  accumulatedText: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  hasUsage: boolean;
  now: () => string;
}

export function createAcpMapperState(input: {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId?: AdapterId;
  readonly now?: () => string;
}): AcpMapperState {
  return {
    runId: input.runId,
    sessionId: input.sessionId,
    adapterId: input.adapterId ?? 'antigravity',
    toolCalls: new Map(),
    accumulatedText: '',
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    hasUsage: false,
    now: input.now ?? (() => new Date().toISOString()),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Unwraps Antigravity lazy MCP invocations (`call_mcp_tool` with `{ ServerName, ToolName, Arguments }`)
 * so `evaluatePermissionPolicy` and UI timelines see the concrete MCP tool name and arguments.
 */
export function unwrapAntigravityMcpToolCall(
  toolName: string,
  rawInput: unknown,
): UnwrappedMcpToolCall {
  const normalized = toolName.trim().toLowerCase();
  if (normalized === 'call_mcp_tool' && isPlainObject(rawInput)) {
    const serverName =
      typeof rawInput['ServerName'] === 'string' && rawInput['ServerName'].trim().length > 0
        ? rawInput['ServerName'].trim()
        : typeof rawInput['serverName'] === 'string' && rawInput['serverName'].trim().length > 0
          ? rawInput['serverName'].trim()
          : undefined;
    const mcpToolName =
      typeof rawInput['ToolName'] === 'string' && rawInput['ToolName'].trim().length > 0
        ? rawInput['ToolName'].trim()
        : typeof rawInput['toolName'] === 'string' && rawInput['toolName'].trim().length > 0
          ? rawInput['toolName'].trim()
          : undefined;
    if (serverName !== undefined && mcpToolName !== undefined) {
      const innerArgs =
        rawInput['Arguments'] !== undefined
          ? rawInput['Arguments']
          : rawInput['arguments'] !== undefined
            ? rawInput['arguments']
            : {};
      return {
        unwrapped: true,
        serverName,
        mcpToolName,
        effectiveToolName: `mcp__${serverName}__${mcpToolName}`,
        effectiveInput: innerArgs,
      };
    }
  }
  return {
    unwrapped: false,
    effectiveToolName: toolName,
    effectiveInput: rawInput,
  };
}

function inferCategoryFromAcpTool(
  effectiveToolName: string,
  kind: string | null,
): ToolCategory {
  const byName = categorizeTool(effectiveToolName);
  if (byName !== 'other') {
    return byName;
  }
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'search':
      return 'search';
    case 'execute':
      return 'bash';
    default:
      return 'other';
  }
}

function extractTextFromAcpContentBlock(block: unknown): string {
  if (typeof block === 'string') {
    return block;
  }
  if (!isPlainObject(block)) {
    return '';
  }
  if (typeof block['text'] === 'string') {
    return block['text'];
  }
  if (block['type'] === 'content' && block['content'] !== undefined) {
    return extractTextFromAcpContentBlock(block['content']);
  }
  if (block['type'] === 'diff' && typeof block['path'] === 'string') {
    const newText = typeof block['newText'] === 'string' ? block['newText'] : '';
    return `[diff ${block['path']}]${newText.length > 0 ? `\n${newText}` : ''}`;
  }
  if (block['type'] === 'terminal' && typeof block['terminalId'] === 'string') {
    return `[terminal ${block['terminalId']}]`;
  }
  return '';
}

function extractAcpToolOutput(update: Record<string, unknown>): string {
  if (update['rawOutput'] !== undefined && update['rawOutput'] !== null) {
    return normalizeToolResultContent(update['rawOutput']);
  }
  if (Array.isArray(update['content'])) {
    const parts = update['content']
      .map(extractTextFromAcpContentBlock)
      .filter((s) => s.length > 0);
    if (parts.length > 0) {
      return parts.join('\n');
    }
    return JSON.stringify(update['content']);
  }
  return '';
}

function nonNegInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return undefined;
}

export function extractAcpPermissionOptions(rawOptions: unknown): AcpPermissionOption[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const out: AcpPermissionOption[] = [];
  for (const item of rawOptions) {
    if (!isPlainObject(item)) {
      continue;
    }
    const optionId = typeof item['optionId'] === 'string' ? item['optionId'].trim() : '';
    const kind = typeof item['kind'] === 'string' ? item['kind'].trim() : '';
    const name = typeof item['name'] === 'string' ? item['name'].trim() : optionId;
    if (optionId.length > 0 && kind.length > 0) {
      out.push({ optionId, name, kind });
    }
  }
  return out;
}

export function pickAcpPermissionOutcome(
  options: readonly AcpPermissionOption[],
  decision: PermissionDecision,
): { readonly outcome: 'cancelled' } | { readonly outcome: 'selected'; readonly optionId: string } {
  const byKind = (kind: string): AcpPermissionOption | undefined =>
    options.find((opt) => opt.kind === kind);

  if (decision === 'allow_once') {
    const opt = byKind('allow_once') ?? byKind('allow_always');
    return opt !== undefined
      ? { outcome: 'selected', optionId: opt.optionId }
      : { outcome: 'cancelled' };
  }
  if (decision === 'allow_session') {
    const opt = byKind('allow_always') ?? byKind('allow_once');
    return opt !== undefined
      ? { outcome: 'selected', optionId: opt.optionId }
      : { outcome: 'cancelled' };
  }
  const opt = byKind('reject_once') ?? byKind('reject_always');
  return opt !== undefined
    ? { outcome: 'selected', optionId: opt.optionId }
    : { outcome: 'cancelled' };
}

/**
 * Allows read-only access to Antigravity's own lazy MCP tool schema cache directories
 * (`~/.gemini/antigravity-cli/mcp` and `~/.gemini/antigravity/mcp`) when the session has
 * authorized MCP tools, so `readOnly` Main Planner runs can discover tool schemas cleanly.
 */
export function isAntigravityMcpSchemaReadPath(
  rawPath: string,
  userHomeDir: string,
): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    return false;
  }
  const normalizedTarget = path.resolve(trimmed).replace(/\\/g, '/').toLowerCase();
  const home = path.resolve(userHomeDir);
  const roots = [
    path.join(home, '.gemini', 'antigravity-cli', 'mcp'),
    path.join(home, '.gemini', 'antigravity', 'mcp'),
  ].map((r) => path.resolve(r).replace(/\\/g, '/').toLowerCase());

  return roots.some(
    (root) => normalizedTarget === root || normalizedTarget.startsWith(`${root}/`),
  );
}

export function resolveAcpToolCallName(toolCall: Record<string, unknown>): string {
  if (typeof toolCall['name'] === 'string' && toolCall['name'].trim().length > 0) {
    return toolCall['name'].trim();
  }
  if (typeof toolCall['title'] === 'string' && toolCall['title'].trim().length > 0) {
    return toolCall['title'].trim();
  }
  if (typeof toolCall['kind'] === 'string' && toolCall['kind'].trim().length > 0) {
    return toolCall['kind'].trim();
  }
  return 'unknown_tool';
}

export function accumulateAcpUsage(state: AcpMapperState, rawUsage: unknown): void {
  if (!isPlainObject(rawUsage)) {
    return;
  }
  const inputTokens = nonNegInt(rawUsage['inputTokens'] ?? rawUsage['input_tokens']);
  const outputTokens = nonNegInt(rawUsage['outputTokens'] ?? rawUsage['output_tokens']);
  const cachedReadTokens = nonNegInt(
    rawUsage['cachedReadTokens'] ?? rawUsage['cached_read_tokens'] ?? rawUsage['cacheReadTokens'],
  );
  const thoughtTokens = nonNegInt(
    rawUsage['thoughtTokens'] ?? rawUsage['thought_tokens'] ?? rawUsage['thinkingTokens'],
  );

  if (inputTokens !== undefined) {
    state.inputTokens = Math.max(state.inputTokens, inputTokens);
    state.hasUsage = true;
  }
  if (outputTokens !== undefined) {
    state.outputTokens = Math.max(state.outputTokens, outputTokens);
    state.hasUsage = true;
  }
  if (cachedReadTokens !== undefined) {
    state.cachedInputTokens = Math.max(state.cachedInputTokens, cachedReadTokens);
    state.hasUsage = true;
  }
  if (thoughtTokens !== undefined) {
    state.reasoningTokens = Math.max(state.reasoningTokens, thoughtTokens);
    state.hasUsage = true;
  }
}

export function mapAcpSessionUpdate(
  params: Record<string, unknown>,
  state: AcpMapperState,
  frame?: StdoutLineFrame,
): CanonicalAgentEvent[] {
  const update = isPlainObject(params['update']) ? params['update'] : null;
  if (update === null) {
    return [];
  }
  const kind = typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : '';
  const ts = state.now();
  const rawPointer: RawLogPointer =
    frame !== undefined
      ? toRawLogPointer(frame)
      : { filePath: 'acp://stdout', byteOffset: 0, byteLength: 0 };

  switch (kind) {
    case 'agent_message_chunk': {
      const text = extractTextFromAcpContentBlock(update['content']);
      if (text.length === 0) {
        return [];
      }
      state.accumulatedText += text;
      return [
        createCanonicalEvent({
          type: 'text_delta',
          runId: state.runId,
          sessionId: state.sessionId,
          timestamp: ts,
          delta: text,
        }),
      ];
    }

    case 'agent_thought_chunk': {
      const text = extractTextFromAcpContentBlock(update['content']);
      if (text.length === 0) {
        return [];
      }
      return [
        createCanonicalEvent({
          type: 'thinking_delta',
          runId: state.runId,
          sessionId: state.sessionId,
          timestamp: ts,
          delta: text,
        }),
      ];
    }

    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId =
        typeof update['toolCallId'] === 'string' && update['toolCallId'].trim().length > 0
          ? update['toolCallId'].trim()
          : '';
      if (toolCallId.length === 0) {
        return [];
      }

      const existing = state.toolCalls.get(toolCallId);
      const rawName =
        typeof update['name'] === 'string' && update['name'].trim().length > 0
          ? update['name'].trim()
          : existing?.toolName ?? resolveAcpToolCallName(update);
      const title =
        typeof update['title'] === 'string' && update['title'].trim().length > 0
          ? update['title'].trim()
          : existing?.title ?? rawName;
      const acpKind =
        typeof update['kind'] === 'string' && update['kind'].trim().length > 0
          ? update['kind'].trim()
          : existing?.kind ?? null;
      const rawInput =
        update['rawInput'] !== undefined ? update['rawInput'] : existing?.rawInput;
      const unwrapped = unwrapAntigravityMcpToolCall(rawName, rawInput);
      const category = inferCategoryFromAcpTool(unwrapped.effectiveToolName, acpKind);

      const tracked: TrackedAcpToolCall = existing ?? {
        toolCallId,
        toolName: rawName,
        effectiveToolName: unwrapped.effectiveToolName,
        title,
        kind: acpKind,
        category,
        rawInput,
        effectiveInput: unwrapped.effectiveInput,
        useEmitted: false,
        resultEmitted: false,
      };
      tracked.toolName = rawName;
      tracked.effectiveToolName = unwrapped.effectiveToolName;
      tracked.title = title;
      tracked.kind = acpKind;
      tracked.category = category;
      tracked.rawInput = rawInput;
      tracked.effectiveInput = unwrapped.effectiveInput;
      state.toolCalls.set(toolCallId, tracked);

      const events: CanonicalAgentEvent[] = [];
      const status = typeof update['status'] === 'string' ? update['status'] : '';

      if (!tracked.useEmitted && (kind === 'tool_call' || status === 'pending' || status === 'in_progress' || status === 'completed' || status === 'failed')) {
        tracked.useEmitted = true;
        events.push(
          createCanonicalEvent({
            type: 'tool_call_started',
            runId: state.runId,
            sessionId: state.sessionId,
            timestamp: ts,
            toolCallId,
            toolName: tracked.effectiveToolName,
            category: tracked.category,
            input: tracked.effectiveInput ?? {},
            rawPointer,
          }),
        );
      }

      if ((status === 'completed' || status === 'failed') && !tracked.resultEmitted) {
        tracked.resultEmitted = true;
        const output = extractAcpToolOutput(update);
        events.push(
          createCanonicalEvent({
            type: 'tool_call_finished',
            runId: state.runId,
            sessionId: state.sessionId,
            timestamp: ts,
            toolCallId,
            toolName: tracked.effectiveToolName,
            category: tracked.category,
            output,
            isError: status === 'failed',
            rawPointer,
          }),
        );
      }

      return events;
    }

    case 'usage_update': {
      const prevIn = state.inputTokens;
      const prevOut = state.outputTokens;
      const prevCached = state.cachedInputTokens;
      const prevReasoning = state.reasoningTokens;
      accumulateAcpUsage(state, update);
      if (
        state.hasUsage &&
        (state.inputTokens !== prevIn ||
          state.outputTokens !== prevOut ||
          state.cachedInputTokens !== prevCached ||
          state.reasoningTokens !== prevReasoning)
      ) {
        return [
          createCanonicalEvent({
            type: 'usage_updated',
            runId: state.runId,
            sessionId: state.sessionId,
            timestamp: ts,
            inputTokens: state.inputTokens,
            outputTokens: state.outputTokens,
            ...(state.cachedInputTokens > 0
              ? { cachedInputTokens: state.cachedInputTokens }
              : {}),
            ...(state.reasoningTokens > 0
              ? { reasoningTokens: state.reasoningTokens }
              : {}),
          }),
        ];
      }
      return [];
    }

    default:
      return [];
  }
}
