import type {
  CanonicalAgentEvent,
  PermissionDecision,
  RawLogPointer,
  ToolCategory,
} from '@agent-delegate/contracts';
import { categorizeTool } from '../../../domain/tools/tool-categorizer.js';
import { createCanonicalEvent } from '../core/event-stream.js';

/**
 * Pure mapping of `opencode serve` SSE events (`GET /event`) into
 * `CanonicalAgentEvent`s. Every event sourced from SSE carries a `rawPointer`
 * into the driver-maintained *normalized driver frame* log
 * (`<logsDir>/<runId>/driver-events.jsonl`, see `driver-frame-log.ts`), NOT
 * into raw CLI stdout — the serve process prints only its listening line.
 */

export interface OpenCodeSseEvent {
  readonly type: string;
  readonly properties: Record<string, unknown>;
}

interface OpenCodeSseMapperState {
  readonly partTypes: Map<string, string>;
  readonly emittedText: Map<string, string>;
  readonly messageRoles: Map<string, string>;
  readonly partMessageIds: Map<string, string>;
  sawBusy: boolean;
  emittedAnyPart: boolean;
}

export function createOpenCodeSseMapperState(): OpenCodeSseMapperState {
  return {
    partTypes: new Map(),
    emittedText: new Map(),
    messageRoles: new Map(),
    partMessageIds: new Map(),
    sawBusy: false,
    emittedAnyPart: false,
  };
}

interface OpenCodeMapperContext {
  readonly runId: string;
  readonly sessionId: string;
  /** Native session id this turn is bound to; `null` until `POST /session` returned. */
  readonly sessionIdFilter: string | null;
  readonly state?: OpenCodeSseMapperState;
}

type OpenCodeMappedResult =
  | {
      readonly kind: 'events';
      readonly events: readonly CanonicalAgentEvent[];
      /** `step-finish` part reason — the driver records it as the turn's `stopReason`. */
      readonly stopReason?: string;
    }
  | { readonly kind: 'permission'; readonly record: OpenCodePermissionRecord }
  | { readonly kind: 'terminal'; readonly terminal: OpenCodeTerminal }
  | { readonly kind: 'ignored' };

export type OpenCodeTerminal =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'error';
      readonly errorName: string;
      readonly message: string;
      readonly statusCode: number | null;
    }
  | { readonly kind: 'aborted'; readonly errorName: string; readonly message: string };

/** `permission.asked` payload (the `properties` object IS the record). */
export interface OpenCodePermissionRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly permission: string;
  readonly patterns: readonly string[];
  readonly command: string;
  readonly metadata: Record<string, unknown>;
  readonly targetPaths: readonly string[];
  readonly toolCallId: string | null;
  readonly messageId: string | null;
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

function base(ctx: OpenCodeMapperContext) {
  return { runId: ctx.runId, sessionId: ctx.sessionId, timestamp: new Date().toISOString() };
}

function sessionMatches(evt: OpenCodeSseEvent, ctx: OpenCodeMapperContext): boolean {
  if (ctx.sessionIdFilter === null) {
    return false;
  }
  const sid =
    str(evt.properties['sessionID']) ||
    (isRecord(evt.properties['part']) ? str(evt.properties['part']['sessionID']) : '') ||
    (isRecord(evt.properties['info']) ? str(evt.properties['info']['sessionID']) : '');
  return sid.length === 0 || sid === ctx.sessionIdFilter;
}

/** Maps one parsed SSE event. */
export function mapServeEvent(
  raw: OpenCodeSseEvent,
  rawPointer: RawLogPointer,
  ctx: OpenCodeMapperContext,
): OpenCodeMappedResult {
  const evt = normalizeSseEvent(raw);
  if (evt === null) {
    return { kind: 'ignored' };
  }
  if (!sessionMatches(evt, ctx)) {
    return { kind: 'ignored' };
  }
  const props = evt.properties;

  switch (evt.type) {
    case 'server.connected':
    case 'permission.replied':
      return { kind: 'ignored' };

    case 'message.updated': {
      const info = isRecord(props['info']) ? props['info'] : props;
      const msgId = str(info['id']) || str(props['messageID']) || str(props['messageId']);
      const role = str(info['role']);
      if (ctx.state !== undefined && msgId.length > 0 && role.length > 0) {
        ctx.state.messageRoles?.set(msgId, role);
      }
      return { kind: 'ignored' };
    }

    case 'session.status': {
      const status = isRecord(props['status']) ? props['status'] : null;
      const statusType = status !== null ? str(status['type']) : str(props['status']);
      if (statusType === 'busy' || statusType === 'running') {
        if (ctx.state !== undefined) {
          ctx.state.sawBusy = true;
        }
        return { kind: 'ignored' };
      }
      if (
        statusType === 'idle' &&
        ctx.state !== undefined &&
        (ctx.state.sawBusy || ctx.state.emittedAnyPart)
      ) {
        return { kind: 'terminal', terminal: { kind: 'idle' } };
      }
      return { kind: 'ignored' };
    }

    case 'session.idle':
      return { kind: 'terminal', terminal: { kind: 'idle' } };

    case 'session.error': {
      const error = isRecord(props['error']) ? props['error'] : {};
      const data = isRecord(error['data']) ? error['data'] : {};
      const name = str(error['name']) || 'UnknownError';
      const message =
        str(data['message']) || str(props['message']) || `opencode session error (${name})`;
      if (name === 'MessageAbortedError') {
        return { kind: 'terminal', terminal: { kind: 'aborted', errorName: name, message } };
      }
      const statusCode = num(data['statusCode']) ?? null;
      return {
        kind: 'terminal',
        terminal: { kind: 'error', errorName: name, message, statusCode },
      };
    }

    case 'message.part.updated': {
      const res = mapPartUpdated(props, rawPointer, ctx);
      if (res.kind === 'events' && ctx.state !== undefined) {
        ctx.state.emittedAnyPart = true;
      }
      return res;
    }

    case 'message.part.delta': {
      const res = mapPartDelta(props, ctx);
      if (res.kind === 'events' && ctx.state !== undefined) {
        ctx.state.emittedAnyPart = true;
      }
      return res;
    }

    case 'permission.asked': {
      const record = parsePermissionRecord(props);
      return record === null ? { kind: 'ignored' } : { kind: 'permission', record };
    }

    default:
      return { kind: 'ignored' };
  }
}

function normalizeSseEvent(raw: OpenCodeSseEvent): OpenCodeSseEvent | null {
  if (typeof raw.type !== 'string' || raw.type.length === 0) {
    return null;
  }
  const props = isRecord(raw.properties) ? raw.properties : {};
  return { type: raw.type, properties: props };
}

function emitStreamingTextDelta(
  partType: 'reasoning' | 'text',
  delta: string,
  ctx: OpenCodeMapperContext,
): OpenCodeMappedResult {
  const eventType = partType === 'reasoning' ? 'thinking_delta' : 'text_delta';
  return {
    kind: 'events',
    events: [createCanonicalEvent({ type: eventType, delta, ...base(ctx) })],
  };
}

function isIgnoredMessageRole(msgId: string, ctx: OpenCodeMapperContext): boolean {
  if (msgId.length === 0 || ctx.state === undefined) {
    return false;
  }
  const role = ctx.state.messageRoles?.get(msgId);
  return role === 'user' || role === 'system';
}

function mapPartDelta(
  props: Record<string, unknown>,
  ctx: OpenCodeMapperContext,
): OpenCodeMappedResult {
  const partId = str(props['partID']) || str(props['partId']);
  const msgId =
    str(props['messageID']) ||
    str(props['messageId']) ||
    (partId.length > 0 ? (ctx.state?.partMessageIds?.get(partId) ?? '') : '');
  if (isIgnoredMessageRole(msgId, ctx)) {
    return { kind: 'ignored' };
  }
  const field = str(props['field']);
  const delta = str(props['delta']);
  if (delta.length === 0) {
    return { kind: 'ignored' };
  }
  if (field.length > 0 && field !== 'text' && field !== 'reasoning' && field !== 'thinking') {
    return { kind: 'ignored' };
  }
  const knownType = partId.length > 0 ? ctx.state?.partTypes.get(partId) : undefined;
  const partType =
    knownType ??
    (field === 'reasoning' || field === 'thinking'
      ? 'reasoning'
      : field === 'text' || field === ''
        ? 'text'
        : '');
  if (partType !== 'text' && partType !== 'reasoning') {
    return { kind: 'ignored' };
  }
  if (partId.length > 0 && ctx.state !== undefined) {
    const prev = ctx.state.emittedText.get(partId) ?? '';
    ctx.state.emittedText.set(partId, prev + delta);
  }
  return emitStreamingTextDelta(partType, delta, ctx);
}

function mapPartUpdated(
  props: Record<string, unknown>,
  rawPointer: RawLogPointer,
  ctx: OpenCodeMapperContext,
): OpenCodeMappedResult {
  const part = props['part'];
  if (!isRecord(part)) {
    return { kind: 'ignored' };
  }
  const partId = str(part['id']);
  const msgId =
    str(part['messageID']) ||
    str(part['messageId']) ||
    str(props['messageID']) ||
    str(props['messageId']);
  if (partId.length > 0 && msgId.length > 0 && ctx.state !== undefined) {
    ctx.state.partMessageIds?.set(partId, msgId);
  }
  if (isIgnoredMessageRole(msgId, ctx)) {
    return { kind: 'ignored' };
  }
  const partType = str(part['type']);
  const delta = str(props['delta']);

  if (partId.length > 0 && ctx.state !== undefined && partType.length > 0) {
    ctx.state.partTypes.set(partId, partType);
  }

  if (partType === 'reasoning' || partType === 'text') {
    const fullText = str(part['text']);
    if (ctx.state !== undefined && partId.length > 0) {
      const prev = ctx.state.emittedText.get(partId) ?? '';
      if (delta.length > 0) {
        if (fullText.length > 0 && prev === fullText) {
          return { kind: 'ignored' };
        }
        const next = fullText.startsWith(prev + delta) ? fullText : prev + delta;
        ctx.state.emittedText.set(partId, next);
        return emitStreamingTextDelta(partType, delta, ctx);
      }
      if (fullText.length === 0 || fullText === prev || prev.startsWith(fullText)) {
        return { kind: 'ignored' };
      }
      const textToEmit = fullText.startsWith(prev) ? fullText.slice(prev.length) : fullText;
      if (textToEmit.length === 0) {
        return { kind: 'ignored' };
      }
      ctx.state.emittedText.set(partId, fullText);
      return emitStreamingTextDelta(partType, textToEmit, ctx);
    }

    const text = delta.length > 0 ? delta : fullText;
    if (text.length === 0) {
      return { kind: 'ignored' };
    }
    return emitStreamingTextDelta(partType, text, ctx);
  }

  if (partType === 'step-finish') {
    const tokens = isRecord(part['tokens']) ? part['tokens'] : null;
    const inputTokens = tokens !== null ? num(tokens['input']) : undefined;
    const outputTokens = tokens !== null ? num(tokens['output']) : undefined;
    if (inputTokens === undefined || outputTokens === undefined) {
      return { kind: 'ignored' };
    }
    const reasoningTokens = tokens !== null ? num(tokens['reasoning']) : undefined;
    const cache = tokens !== null && isRecord(tokens['cache']) ? tokens['cache'] : null;
    const cachedInputTokens = cache !== null ? num(cache['read']) : undefined;
    const costUsd = num(part['cost']);
    const reason = str(part['reason']);
    return {
      kind: 'events',
      ...(reason.length > 0 ? { stopReason: reason } : {}),
      events: [
        createCanonicalEvent({
          type: 'usage_updated',
          inputTokens,
          outputTokens,
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          ...base(ctx),
        }),
      ],
    };
  }

  if (partType === 'tool') {
    const callId = str(part['callID']);
    const toolName = str(part['tool']);
    if (callId.length === 0 || toolName.length === 0) {
      return { kind: 'ignored' };
    }
    const category: ToolCategory = categorizeTool(toolName);
    const state = isRecord(part['state']) ? part['state'] : {};
    const status = str(state['status']);
    const input = state['input'];
    if (status === 'running' || status === 'pending') {
      return {
        kind: 'events',
        events: [
          createCanonicalEvent({
            type: 'tool_call_started',
            toolCallId: callId,
            toolName,
            category,
            ...(input !== undefined ? { input } : {}),
            rawPointer,
            ...base(ctx),
          }),
        ],
      };
    }
    if (status === 'completed' || status === 'error') {
      const output = state['output'];
      return {
        kind: 'events',
        events: [
          createCanonicalEvent({
            type: 'tool_call_finished',
            toolCallId: callId,
            toolName,
            category,
            ...(output !== undefined ? { output } : {}),
            isError: status === 'error',
            rawPointer,
            ...base(ctx),
          }),
        ],
      };
    }
    return { kind: 'ignored' };
  }

  return { kind: 'ignored' };
}

const OPENCODE_PATH_METADATA_KEYS = [
  'filepath',
  'filePath',
  'file_path',
  'path',
  'paths',
  'target_file',
  'targetFile',
  'target_path',
  'targetPath',
  'parentDir',
  'directory',
  'dir',
  'files',
] as const;

export function parsePermissionRecord(
  props: Record<string, unknown>,
): OpenCodePermissionRecord | null {
  const id = str(props['id']);
  const sessionId = str(props['sessionID']);
  const permission = str(props['permission']);
  if (id.length === 0 || sessionId.length === 0 || permission.length === 0) {
    return null;
  }
  const rawPatterns = Array.isArray(props['patterns']) ? props['patterns'] : [];
  const patterns = rawPatterns.filter((p): p is string => typeof p === 'string');
  const metadata = isRecord(props['metadata']) ? props['metadata'] : {};
  const category = categorizeTool(permission);
  const command =
    category === 'bash' ? str(metadata['command']) || patterns.join(' ') : str(metadata['command']);

  const targetSet = new Set<string>();
  const addTrimmed = (v: unknown): void => {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed.length > 0) {
        targetSet.add(trimmed);
      }
    } else if (Array.isArray(v)) {
      for (const item of v) {
        addTrimmed(item);
      }
    }
  };
  for (const key of OPENCODE_PATH_METADATA_KEYS) {
    addTrimmed(metadata[key]);
  }
  if (category !== 'bash') {
    addTrimmed(patterns);
  }

  const tool = isRecord(props['tool']) ? props['tool'] : null;
  return {
    id,
    sessionId,
    permission,
    patterns,
    command,
    metadata,
    targetPaths: [...targetSet],
    toolCallId: tool !== null ? str(tool['callID']) || null : null,
    messageId: tool !== null ? str(tool['messageID']) || null : null,
  };
}

/** `PermissionDecision` → `/permission/<id>/reply` body value. */
export function toOpenCodeReply(decision: PermissionDecision): 'once' | 'always' | 'reject' {
  switch (decision) {
    case 'allow_once':
      return 'once';
    case 'allow_session':
      return 'always';
    default:
      return 'reject';
  }
}

/** Reply value recorded in `permission.replied` → decision (used to verify the server ack). */
export function fromOpenCodeReply(reply: string): PermissionDecision {
  switch (reply) {
    case 'once':
      return 'allow_once';
    case 'always':
      return 'allow_session';
    default:
      return 'deny';
  }
}
