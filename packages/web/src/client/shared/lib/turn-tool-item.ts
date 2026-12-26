import type { ToolCategory, TurnTimelineToolCallItem } from '@agent-delegate/contracts';
import type { ToolCallEntry } from '../state/types.js';

export interface TurnToolItem {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly summary: string;
  readonly command?: string;
  readonly targetPaths?: readonly string[];
  readonly inputPreview?: string;
  readonly outputPreview?: string;
  readonly outputTruncated?: boolean;
  readonly inputTruncated?: boolean;
  readonly isError: boolean;
  readonly status: 'running' | 'finished';
  readonly runId?: string;
  readonly messageId?: number;
}

export interface LegacyWorkTraceStep {
  readonly kind: string;
  readonly text: string;
  readonly status?: 'running' | 'finished';
  readonly isError?: boolean;
}

const TOOL_QUERY_KEYS = [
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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractCommandFromInput(input: unknown): string | undefined {
  if (!isObjectRecord(input)) {
    return undefined;
  }
  const cmd = input['command'] ?? input['cmd'];
  if (typeof cmd === 'string' && cmd.trim().length > 0) {
    return cmd;
  }
  return undefined;
}

function extractQuerySummaryFromInput(input: unknown): string | undefined {
  if (!isObjectRecord(input)) {
    return undefined;
  }
  for (const key of TOOL_QUERY_KEYS) {
    const val = input[key];
    if (typeof val === 'string') {
      const collapsed = val.replace(/\s+/g, ' ').trim();
      if (collapsed.length > 0) {
        return collapsed.length > 160 ? `${collapsed.slice(0, 159)}…` : collapsed;
      }
    }
  }
  return undefined;
}

function formatCompactInputPreview(input: unknown): string | undefined {
  if (!isObjectRecord(input) || Object.keys(input).length === 0) {
    return undefined;
  }
  try {
    const text = JSON.stringify(input, null, 2);
    if (!text || text === '{}') {
      return undefined;
    }
    return text.length > 1200 ? `${text.slice(0, 1200)}\n…` : text;
  } catch {
    return undefined;
  }
}

function extractTargetPathsFromInput(input: unknown): string[] {
  if (!isObjectRecord(input)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: unknown): void => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  };
  for (const key of ['file_path', 'path', 'file', 'target_file', 'targetPath']) {
    push(input[key]);
  }
  if (Array.isArray(input['paths'])) {
    for (const p of input['paths']) {
      push(p);
    }
  }
  return out;
}

function normalizeLiveOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (output === null || output === undefined) {
    return '';
  }
  if (isObjectRecord(output) && typeof output['aggregatedOutput'] === 'string') {
    const base = output['aggregatedOutput'];
    const exitCode = output['exitCode'];
    if (typeof exitCode === 'number') {
      return base.length > 0 ? `${base}\n[exit ${exitCode}]` : `[exit ${exitCode}]`;
    }
    return base;
  }
  try {
    return JSON.stringify(output, null, 2) ?? '';
  } catch {
    return String(output);
  }
}

export function toolCallEntryToTurnToolItem(tc: ToolCallEntry, runId?: string): TurnToolItem {
  const command = extractCommandFromInput(tc.input);
  const querySummary = extractQuerySummaryFromInput(tc.input);
  const targetPaths = extractTargetPathsFromInput(tc.input);
  const inputPreview = formatCompactInputPreview(tc.input);
  const cmdFirstLine = command
    ?.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
    ?.slice(0, 160);
  const summary =
    cmdFirstLine ??
    (querySummary !== undefined && targetPaths.length > 0
      ? `${querySummary} · ${targetPaths.slice(0, 2).join(', ')}`.slice(0, 160)
      : querySummary) ??
    (targetPaths.length > 0 ? targetPaths.slice(0, 4).join(', ') : undefined) ??
    (tc.toolName.trim() || 'tool');

  const normalizedOut = normalizeLiveOutput(tc.output);
  const outputPreview =
    tc.outputDelta.length >= normalizedOut.length ? tc.outputDelta : normalizedOut;

  return {
    toolCallId: tc.toolCallId,
    toolName: tc.toolName,
    category: tc.category,
    summary,
    ...(command !== undefined ? { command } : {}),
    ...(targetPaths.length > 0 ? { targetPaths } : {}),
    ...(inputPreview !== undefined ? { inputPreview } : {}),
    ...(outputPreview.length > 0 ? { outputPreview } : {}),
    ...(tc.inputTruncated === true ? { inputTruncated: true } : {}),
    isError: tc.isError,
    status: tc.status,
    ...(runId !== undefined ? { runId } : {}),
  };
}

export function timelineItemToTurnToolItem(
  item: TurnTimelineToolCallItem,
  runId?: string,
  messageId?: number,
): TurnToolItem {
  return {
    toolCallId: item.toolCallId,
    toolName: item.toolName,
    category: item.category,
    summary: item.summary,
    ...(item.command !== undefined ? { command: item.command } : {}),
    ...(item.targetPaths !== undefined ? { targetPaths: item.targetPaths } : {}),
    ...(item.outputPreview !== undefined ? { outputPreview: item.outputPreview } : {}),
    ...(item.outputTruncated !== undefined ? { outputTruncated: item.outputTruncated } : {}),
    ...(item.inputTruncated !== undefined ? { inputTruncated: item.inputTruncated } : {}),
    isError: item.isError,
    status: 'finished',
    ...(runId !== undefined ? { runId } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
  };
}
