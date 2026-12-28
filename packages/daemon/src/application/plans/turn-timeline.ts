import path from 'node:path';
import {
  type CanonicalAgentEvent,
  type MessageChangedFileRef,
  type MessageMetadata,
  MessageMetadataSchema,
  type ToolCategory,
  type TurnTimelineItem,
  type TurnTimelineToolCallItem,
  type WorkTraceStepMetadata,
} from '@agent-delegate/contracts';
import { processLiveSecrets } from '../../ports/live-secret-registry.js';
import { extractToolTargets } from '../../domain/tools/tool-categorizer.js';
import { redactSecrets } from '../../domain/security/log-redaction.js';
import {
  normalizeToolOutputForPreview,
  truncateToolOutputForPreview,
} from './tool-output-normalizer.js';

const MAX_PERSISTED_WORK_TRACE_STEPS = 200;
const MAX_PERSISTED_TIMELINE_ITEMS = 200;
const PER_TOOL_OUTPUT_PREVIEW_BYTES = 8_192;
const PER_MESSAGE_OUTPUT_BUDGET_BYTES = 65_536;
const OVER_BUDGET_TOOL_OUTPUT_PREVIEW_BYTES = 1_024;
const MAX_SUMMARY_CHARS = 160;

export const TOOL_ONLY_TURN_CONTENT = (toolCallCount: number): string =>
  `已完成 ${Math.max(1, toolCallCount)} 项工具操作。`;

export function normalizeTurnTracePath(rawTarget: string, repoPath: string | null): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (repoPath !== null) {
    const resolvedRepo = path.resolve(repoPath);
    const resolvedTarget = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(resolvedRepo, trimmed);
    const rel = path.relative(resolvedRepo, resolvedTarget);
    if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const posix = rel === '' ? '.' : rel.split(path.sep).join('/');
      const normalized = posix.length > 1 && posix.endsWith('/') ? posix.slice(0, -1) : posix;
      return normalized.length > 0 ? normalized : null;
    }
  }
  const fallback = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const normalizedFallback =
    fallback.length > 1 && fallback.endsWith('/') ? fallback.slice(0, -1) : fallback;
  return normalizedFallback.length > 0 ? normalizedFallback : null;
}

const TOOL_QUERY_INPUT_KEYS = [
  'pattern',
  'query',
  'glob',
  'regex',
  'search',
  'q',
  'url',
  'uri',
  'symbol',
  'name',
  'prompt',
  'description',
] as const;

function extractToolQuerySummary(
  rawInput: unknown,
  secrets: readonly (string | undefined)[] = [],
): string | undefined {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return undefined;
  }
  const record = rawInput as Record<string, unknown>;
  for (const key of TOOL_QUERY_INPUT_KEYS) {
    const val = record[key];
    if (typeof val === 'string') {
      const collapsed = val.replace(/\s+/g, ' ').trim();
      if (collapsed.length > 0) {
        return redactSecrets(collapsed, { secrets, maxLength: MAX_SUMMARY_CHARS });
      }
    }
  }
  return undefined;
}

export function extractWorkTraceSteps(
  events: readonly CanonicalAgentEvent[],
  repoPath: string | null,
): WorkTraceStepMetadata[] {
  interface PendingTraceStep {
    readonly kind: string;
    toolName: string;
    detail: string;
    isError: boolean;
  }
  const steps: PendingTraceStep[] = [];
  const indexByCallId = new Map<string, number>();

  const summarizeDetail = (toolName: string, payload: unknown): string => {
    if (payload === undefined) {
      return '';
    }
    const targets = extractToolTargets(toolName, payload);
    const normalizedPaths = targets.targetPaths
      .map((p) => normalizeTurnTracePath(p, repoPath))
      .filter((p): p is string => p !== null);
    if (normalizedPaths.length > 0) {
      return normalizedPaths.slice(0, 4).join(', ');
    }
    if (targets.command !== undefined && targets.command.length > 0) {
      return targets.command.slice(0, 120);
    }
    const querySummary = extractToolQuerySummary(payload, processLiveSecrets.list());
    if (querySummary !== undefined) {
      return querySummary.slice(0, 120);
    }
    return '';
  };

  for (const ev of events) {
    if (ev.type === 'tool_call_started') {
      if (steps.length >= MAX_PERSISTED_WORK_TRACE_STEPS && !indexByCallId.has(ev.toolCallId)) {
        continue;
      }
      const existingIdx = indexByCallId.get(ev.toolCallId);
      if (existingIdx !== undefined) {
        const entry = steps[existingIdx]!;
        const detail = summarizeDetail(ev.toolName, ev.input);
        if (detail.length > 0) {
          entry.detail = detail;
        }
        continue;
      }
      const idx = steps.length;
      steps.push({
        kind: ev.category,
        toolName: ev.toolName,
        detail: summarizeDetail(ev.toolName, ev.input),
        isError: false,
      });
      indexByCallId.set(ev.toolCallId, idx);
    } else if (ev.type === 'tool_call_updated') {
      const existingIdx = indexByCallId.get(ev.toolCallId);
      if (existingIdx !== undefined) {
        const entry = steps[existingIdx]!;
        if (
          ev.toolName !== undefined &&
          ev.toolName.trim().length > 0 &&
          entry.toolName === 'tool'
        ) {
          entry.toolName = ev.toolName;
        }
        if (ev.input !== undefined) {
          const detail = summarizeDetail(entry.toolName, ev.input);
          if (detail.length > 0) {
            entry.detail = detail;
          }
        }
      } else if (steps.length < MAX_PERSISTED_WORK_TRACE_STEPS) {
        const effectiveToolName = ev.toolName ?? 'tool';
        steps.push({
          kind: ev.category,
          toolName: effectiveToolName,
          detail: ev.input !== undefined ? summarizeDetail(effectiveToolName, ev.input) : '',
          isError: false,
        });
        indexByCallId.set(ev.toolCallId, steps.length - 1);
      }
    } else if (ev.type === 'tool_call_finished') {
      const existingIdx = indexByCallId.get(ev.toolCallId);
      if (existingIdx !== undefined) {
        const entry = steps[existingIdx]!;
        entry.isError = ev.isError;
        if (entry.detail.length === 0 && ev.output !== undefined) {
          entry.detail = summarizeDetail(entry.toolName, ev.output);
        }
      } else if (steps.length < MAX_PERSISTED_WORK_TRACE_STEPS) {
        const effectiveToolName = ev.toolName ?? 'tool';
        steps.push({
          kind: ev.category,
          toolName: effectiveToolName,
          detail: summarizeDetail(effectiveToolName, ev.output),
          isError: ev.isError,
        });
        indexByCallId.set(ev.toolCallId, steps.length - 1);
      }
    }
  }

  return steps.map((step) => {
    const base = step.detail.length > 0 ? `${step.toolName} ${step.detail}` : step.toolName;
    return {
      kind: step.kind,
      text: step.isError ? `${base} (error)` : base,
    };
  });
}

export function extractFallbackChangedFilesFromEvents(
  events: readonly CanonicalAgentEvent[],
  repoPath: string | null,
  roleCode: string | null,
): MessageChangedFileRef[] {
  const pathsByCallId = new Map<string, string[]>();
  const seen = new Set<string>();
  const out: MessageChangedFileRef[] = [];

  for (const ev of events) {
    if (ev.type === 'tool_call_started' && ev.category === 'edit') {
      const targets = extractToolTargets(ev.toolName, ev.input).targetPaths;
      pathsByCallId.set(ev.toolCallId, [...targets]);
    } else if (
      ev.type === 'tool_call_updated' &&
      ev.category === 'edit' &&
      ev.input !== undefined
    ) {
      const prev = pathsByCallId.get(ev.toolCallId) ?? [];
      const updated = extractToolTargets(ev.toolName ?? 'edit', ev.input).targetPaths;
      pathsByCallId.set(ev.toolCallId, [...prev, ...updated]);
    } else if (ev.type === 'tool_call_finished' && ev.category === 'edit') {
      const startedPaths = pathsByCallId.get(ev.toolCallId) ?? [];
      pathsByCallId.delete(ev.toolCallId);
      if (ev.isError) {
        continue;
      }
      const outputPaths =
        ev.output !== undefined
          ? extractToolTargets(ev.toolName ?? 'edit', ev.output).targetPaths
          : [];
      for (const rawPath of [...startedPaths, ...outputPaths]) {
        const normalized = normalizeTurnTracePath(rawPath, repoPath);
        if (normalized !== null && !seen.has(normalized)) {
          seen.add(normalized);
          out.push({
            path: normalized,
            status: 'modified',
            added: 0,
            removed: 0,
            ...(roleCode ? { roleCode } : {}),
          });
        }
      }
    }
  }

  return out;
}

interface ExtractTurnTimelineOptions {
  readonly repoPath: string | null;
  readonly secrets?: readonly (string | undefined)[];
}

interface ExtractedTurnTimelineResult {
  readonly timeline: TurnTimelineItem[];
  readonly durationMs?: number;
}

interface PendingTimelineToolEntry {
  toolCallId: string;
  toolName: string;
  category: ToolCategory;
  startedInput: unknown;
  latestUpdatedInput: unknown;
  hasUpdatedInput: boolean;
  inputTruncated: boolean;
  outputDeltas: string[];
  finishedOutput: unknown;
  isError: boolean;
}

type DraftTimelineNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool_call'; readonly entry: PendingTimelineToolEntry };

function summarizeToolCall(
  toolName: string,
  command: string | undefined,
  targetPaths: readonly string[],
  querySummary?: string,
): string {
  if (command !== undefined && command.length > 0) {
    const firstLine = command
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstLine !== undefined && firstLine.length > 0) {
      return firstLine.length > MAX_SUMMARY_CHARS
        ? `${firstLine.slice(0, MAX_SUMMARY_CHARS - 1)}…`
        : firstLine;
    }
  }
  if (querySummary !== undefined && querySummary.length > 0) {
    if (targetPaths.length > 0) {
      const combined = `${querySummary} · ${targetPaths.slice(0, 2).join(', ')}`;
      return combined.length > MAX_SUMMARY_CHARS
        ? `${combined.slice(0, MAX_SUMMARY_CHARS - 1)}…`
        : combined;
    }
    return querySummary.length > MAX_SUMMARY_CHARS
      ? `${querySummary.slice(0, MAX_SUMMARY_CHARS - 1)}…`
      : querySummary;
  }
  if (targetPaths.length > 0) {
    const joined = targetPaths.slice(0, 4).join(', ');
    if (joined.length > 0) {
      return joined;
    }
  }
  const trimmedName = toolName.trim();
  return trimmedName.length > 0 ? trimmedName : 'tool';
}

export function extractTurnTimeline(
  events: readonly CanonicalAgentEvent[],
  options: ExtractTurnTimelineOptions,
): ExtractedTurnTimelineResult {
  const secrets = options.secrets ?? processLiveSecrets.list();
  const nodes: DraftTimelineNode[] = [];
  const entriesByCallId = new Map<string, PendingTimelineToolEntry>();

  let pendingText = '';
  let fallbackSeq = 0;
  let firstEventTs: number | null = null;
  let lastEventTs: number | null = null;
  let turnCompletedDurationMs: number | undefined;

  const flushPendingText = (): void => {
    const trimmed = pendingText.trim();
    pendingText = '';
    if (trimmed.length > 0 && nodes.length < MAX_PERSISTED_TIMELINE_ITEMS) {
      nodes.push({ kind: 'text', text: trimmed });
    }
  };

  const resolveEffectiveCallId = (rawCallId: unknown): string => {
    if (typeof rawCallId === 'string' && rawCallId.trim().length > 0) {
      return rawCallId;
    }
    fallbackSeq += 1;
    return `tc_fallback_${fallbackSeq}`;
  };

  const ensureToolEntry = (
    callId: string,
    toolName: string | undefined,
    category: ToolCategory,
  ): PendingTimelineToolEntry | null => {
    const existing = entriesByCallId.get(callId);
    if (existing !== undefined) {
      return existing;
    }
    flushPendingText();
    if (nodes.length >= MAX_PERSISTED_TIMELINE_ITEMS) {
      return null;
    }
    const effectiveName =
      typeof toolName === 'string' && toolName.trim().length > 0 ? toolName.trim() : 'tool';
    const entry: PendingTimelineToolEntry = {
      toolCallId: callId,
      toolName: effectiveName,
      category,
      startedInput: undefined,
      latestUpdatedInput: undefined,
      hasUpdatedInput: false,
      inputTruncated: false,
      outputDeltas: [],
      finishedOutput: undefined,
      isError: false,
    };
    entriesByCallId.set(callId, entry);
    nodes.push({ kind: 'tool_call', entry });
    return entry;
  };

  for (const ev of events) {
    const parsedTs = typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : Number.NaN;
    if (Number.isFinite(parsedTs)) {
      if (firstEventTs === null) {
        firstEventTs = parsedTs;
      }
      lastEventTs = parsedTs;
    }

    switch (ev.type) {
      case 'text_delta':
        pendingText += ev.delta;
        break;
      case 'tool_call_started': {
        const callId = resolveEffectiveCallId(ev.toolCallId);
        const entry = ensureToolEntry(callId, ev.toolName, ev.category);
        if (entry !== null) {
          if (ev.toolName.trim().length > 0) {
            entry.toolName = ev.toolName.trim();
          }
          entry.startedInput = ev.input;
          if (ev.inputTruncated === true) {
            entry.inputTruncated = true;
          }
        }
        break;
      }
      case 'tool_call_updated': {
        const callId = resolveEffectiveCallId(ev.toolCallId);
        const entry = ensureToolEntry(callId, ev.toolName, ev.category);
        if (entry !== null) {
          if (
            typeof ev.toolName === 'string' &&
            ev.toolName.trim().length > 0 &&
            entry.toolName === 'tool'
          ) {
            entry.toolName = ev.toolName.trim();
          }
          if (ev.input !== undefined) {
            entry.latestUpdatedInput = ev.input;
            entry.hasUpdatedInput = true;
          }
          if (ev.inputTruncated === true) {
            entry.inputTruncated = true;
          }
          if (typeof ev.outputDelta === 'string' && ev.outputDelta.length > 0) {
            entry.outputDeltas.push(ev.outputDelta);
          }
        }
        break;
      }
      case 'tool_call_finished': {
        const callId = resolveEffectiveCallId(ev.toolCallId);
        const entry = ensureToolEntry(callId, ev.toolName, ev.category);
        if (entry !== null) {
          if (
            typeof ev.toolName === 'string' &&
            ev.toolName.trim().length > 0 &&
            entry.toolName === 'tool'
          ) {
            entry.toolName = ev.toolName.trim();
          }
          entry.isError = ev.isError;
          if (ev.output !== undefined) {
            entry.finishedOutput = ev.output;
          }
        }
        break;
      }
      case 'turn_completed':
        if (
          typeof ev.durationMs === 'number' &&
          Number.isFinite(ev.durationMs) &&
          ev.durationMs >= 0
        ) {
          turnCompletedDurationMs = ev.durationMs;
        }
        break;
      default:
        break;
    }
  }

  flushPendingText();

  const timeline: TurnTimelineItem[] = [];
  let cumulativeOutputBytes = 0;

  for (const node of nodes.slice(0, MAX_PERSISTED_TIMELINE_ITEMS)) {
    if (node.kind === 'text') {
      timeline.push({ kind: 'text', text: node.text });
      continue;
    }
    const { entry } = node;
    const mergedInput = entry.hasUpdatedInput ? entry.latestUpdatedInput : entry.startedInput;
    const targets = extractToolTargets(entry.toolName, mergedInput);
    const seenPaths = new Set<string>();
    const targetPaths: string[] = [];
    for (const rawPath of targets.targetPaths) {
      const normalized = normalizeTurnTracePath(rawPath, options.repoPath);
      if (normalized !== null && !seenPaths.has(normalized)) {
        seenPaths.add(normalized);
        targetPaths.push(normalized);
      }
    }
    const command =
      targets.command !== undefined && targets.command.trim().length > 0
        ? targets.command.trim()
        : undefined;
    const querySummary = extractToolQuerySummary(mergedInput, secrets);
    const summary = summarizeToolCall(entry.toolName, command, targetPaths, querySummary);

    const deltaCombined = entry.outputDeltas.join('');
    const finishedNormalized = normalizeToolOutputForPreview(entry.finishedOutput);
    const rawOutput =
      Buffer.byteLength(deltaCombined, 'utf8') > Buffer.byteLength(finishedNormalized, 'utf8')
        ? deltaCombined
        : finishedNormalized;

    let outputPreview: string | undefined;
    let outputTruncated: boolean | undefined;
    if (rawOutput.length > 0) {
      const budget =
        cumulativeOutputBytes >= PER_MESSAGE_OUTPUT_BUDGET_BYTES
          ? OVER_BUDGET_TOOL_OUTPUT_PREVIEW_BYTES
          : PER_TOOL_OUTPUT_PREVIEW_BYTES;
      const truncatedResult = truncateToolOutputForPreview(rawOutput, {
        secrets,
        maxBytes: budget,
      });
      cumulativeOutputBytes += truncatedResult.outputBytes;
      outputPreview = truncatedResult.text;
      if (truncatedResult.truncated) {
        outputTruncated = true;
      }
    }

    const item: TurnTimelineToolCallItem = {
      kind: 'tool_call',
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      category: entry.category,
      summary,
      ...(command !== undefined ? { command } : {}),
      ...(targetPaths.length > 0 ? { targetPaths } : {}),
      ...(outputPreview !== undefined ? { outputPreview } : {}),
      ...(outputTruncated === true ? { outputTruncated: true } : {}),
      ...(entry.inputTruncated ? { inputTruncated: true } : {}),
      isError: entry.isError,
    };
    timeline.push(item);
  }

  const rawDurationMs =
    turnCompletedDurationMs ??
    (firstEventTs !== null && lastEventTs !== null && lastEventTs >= firstEventTs
      ? lastEventTs - firstEventTs
      : undefined);

  return {
    timeline,
    ...(rawDurationMs !== undefined ? { durationMs: Math.max(0, Math.round(rawDurationMs)) } : {}),
  };
}

/**
 * Validates merged message metadata (`legacyBase` + `enrichedPatch`) against `MessageMetadataSchema`.
 * Never throws on enriched timeline/duration validation failures — emits a redacted warning via
 * `onWarn` and falls back to `MessageMetadataSchema.parse(legacyBase)` (preserving `toolOnlyTurn`).
 */
export function safeBuildTurnMessageMetadata(
  legacyBase: MessageMetadata,
  enrichedPatch: Partial<MessageMetadata>,
  onWarn?: (summary: string) => void,
): MessageMetadata {
  const candidate = { ...legacyBase, ...enrichedPatch };
  const parsed = MessageMetadataSchema.safeParse(candidate);
  if (parsed.success) {
    return parsed.data;
  }
  const rawSummary = parsed.error.issues
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');
  const redactedSummary = redactSecrets(rawSummary, {
    secrets: processLiveSecrets.list(),
    maxLength: 512,
  });
  onWarn?.(redactedSummary);
  return MessageMetadataSchema.parse(legacyBase);
}
