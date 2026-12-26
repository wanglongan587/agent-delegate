import type {
  ExecutionPlan,
  Message,
  Subtask,
  TurnTimelineItem,
} from '@agent-delegate/contracts';
import type { ExecutionSpineStatus, ExecutionSubtaskStats } from '../shared/ui/ExecutionSpine.js';
import {
  timelineItemToTurnToolItem,
  toolCallEntryToTurnToolItem,
  type TurnToolItem,
} from '../components/stream/TurnToolGroup.js';
import type { RunStreamBuffer } from '../stores/types.js';
import { isUserStoppedReason } from '../shared/lib/engine-availability.js';
import { planStatusWord, subtaskStatusWord } from '../shared/lib/status-dict.js';

export function splitThinkingBlocks(content: string): {
  readonly thinking: string | null;
  readonly body: string;
} {
  const regex = /<thinking>([\s\S]*?)<\/thinking>/gi;
  const thoughts: string[] = [];
  const stripped = content.replace(regex, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed.length > 0) {
      thoughts.push(trimmed);
    }
    return '';
  });
  return {
    thinking: thoughts.length > 0 ? thoughts.join('\n\n') : null,
    body: stripped.trim(),
  };
}

export function messageThinkingText(msg: Message): string | null {
  const parsed = splitThinkingBlocks(msg.content);
  const persistedThinking =
    typeof msg.metadata.thinking === 'string' && msg.metadata.thinking.trim().length > 0
      ? msg.metadata.thinking.trim()
      : null;
  return persistedThinking !== null &&
    parsed.thinking !== null &&
    persistedThinking !== parsed.thinking
    ? `${persistedThinking}\n\n${parsed.thinking}`
    : (persistedThinking ?? parsed.thinking);
}

export type TimelineRenderChunk =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tools'; readonly items: readonly TurnToolItem[] };

export function groupPersistedTimeline(
  timeline: readonly TurnTimelineItem[],
  runId?: string,
  messageId?: number,
): TimelineRenderChunk[] {
  const chunks: TimelineRenderChunk[] = [];
  let pendingTools: TurnToolItem[] = [];

  const flushTools = (): void => {
    if (pendingTools.length > 0) {
      chunks.push({ kind: 'tools', items: pendingTools });
      pendingTools = [];
    }
  };

  for (const item of timeline) {
    if (item.kind === 'text') {
      flushTools();
      if (item.text.trim().length > 0) {
        chunks.push({ kind: 'text', text: item.text });
      }
    } else {
      pendingTools.push(timelineItemToTurnToolItem(item, runId, messageId));
    }
  }
  flushTools();
  return chunks;
}

export interface LiveStreamSegment {
  readonly steeredMessage?: Message;
  readonly chunks: readonly TimelineRenderChunk[];
}

export function buildLiveStreamSegments(
  stream: RunStreamBuffer,
  messageById: ReadonlyMap<number, Message>,
): LiveStreamSegment[] {
  const toolMap = new Map<string, TurnToolItem>();
  for (const tc of stream.toolCalls) {
    toolMap.set(tc.toolCallId, toolCallEntryToTurnToolItem(tc, stream.runId));
  }

  const markers = stream.markers ?? [];
  if (markers.length === 0) {
    const chunks: TimelineRenderChunk[] = [];
    if (stream.toolCalls.length > 0) {
      chunks.push({
        kind: 'tools',
        items: stream.toolCalls.map((tc) => toolCallEntryToTurnToolItem(tc, stream.runId)),
      });
    }
    if (stream.text.trim().length > 0) {
      chunks.push({ kind: 'text', text: stream.text });
    }
    return [{ chunks }];
  }

  const segments: LiveStreamSegment[] = [];
  let currentChunks: TimelineRenderChunk[] = [];
  let pendingTools: TurnToolItem[] = [];
  let pendingSteerMsg: Message | undefined;
  let textCursor = 0;

  const flushTools = (): void => {
    if (pendingTools.length > 0) {
      currentChunks.push({ kind: 'tools', items: pendingTools });
      pendingTools = [];
    }
  };

  const pushTextSlice = (upTo: number): void => {
    const clamped = Math.max(textCursor, Math.min(stream.text.length, upTo));
    if (clamped > textCursor) {
      const slice = stream.text.slice(textCursor, clamped);
      if (slice.trim().length > 0) {
        flushTools();
        currentChunks.push({ kind: 'text', text: slice });
      }
      textCursor = clamped;
    }
  };

  const renderedToolIds = new Set<string>();
  for (const marker of markers) {
    pushTextSlice(marker.atTextOffset);
    if (marker.kind === 'tool') {
      const item = toolMap.get(marker.toolCallId);
      if (item !== undefined) {
        pendingTools.push(item);
        renderedToolIds.add(marker.toolCallId);
      }
    } else if (marker.kind === 'steer') {
      flushTools();
      const steeredMsg = messageById.get(marker.messageId);
      if (steeredMsg !== undefined) {
        segments.push({
          ...(pendingSteerMsg !== undefined ? { steeredMessage: pendingSteerMsg } : {}),
          chunks: currentChunks,
        });
        currentChunks = [];
        pendingSteerMsg = steeredMsg;
      }
    }
  }

  // Append any tool calls that were not referenced in markers
  for (const tc of stream.toolCalls) {
    if (!renderedToolIds.has(tc.toolCallId)) {
      pendingTools.push(toolCallEntryToTurnToolItem(tc, stream.runId));
    }
  }
  pushTextSlice(stream.text.length);
  flushTools();

  segments.push({
    ...(pendingSteerMsg !== undefined ? { steeredMessage: pendingSteerMsg } : {}),
    chunks: currentChunks,
  });

  return segments;
}

/**
 * Deduplicates live streams against already-persisted messages (by runId) and sorts chronologically
 * so reconnecting mid-run never renders duplicate turns or scrambled order.
 */
export function selectChannelLiveStreams(
  streams: readonly RunStreamBuffer[],
  channelId: string,
  persistedMessages: readonly Message[],
): RunStreamBuffer[] {
  const persistedRunIds = new Set<string>();
  for (const msg of persistedMessages) {
    if (typeof msg.metadata.runId === 'string' && msg.metadata.runId.length > 0) {
      persistedRunIds.add(msg.metadata.runId);
    }
  }

  const seenRunIds = new Set<string>();
  const result: RunStreamBuffer[] = [];
  for (const stream of streams) {
    if (stream.channelId !== channelId || seenRunIds.has(stream.runId)) {
      continue;
    }
    if (stream.status === 'completed_pending_persist' && persistedRunIds.has(stream.runId)) {
      continue;
    }
    seenRunIds.add(stream.runId);
    result.push(stream);
  }
  result.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return result;
}

export interface AttentionSubtaskSummary {
  readonly id: string;
  readonly title: string;
  readonly status: Subtask['status'];
  readonly statusWord: string;
  readonly kind: 'failed' | 'blocked';
}

export interface PlanSpineSummary {
  readonly status: ExecutionSpineStatus;
  readonly headline: string;
  readonly subtaskStats: ExecutionSubtaskStats;
  readonly attentionSubtasks: readonly AttentionSubtaskSummary[];
}

/**
 * Derives a single canonical ExecutionSpine summary for a plan's subtasks.
 * Status words come strictly from status-dict.ts; failed/blocked task titles take priority
 * over elapsed time, counts, or concurrent running subtasks so folded summaries never hide
 * waiting or failed decisions. Never conflates 已完成 (merged) with 待审阅/待你验收.
 */
export function derivePlanExecutionSpine(
  plan: ExecutionPlan,
  subtasks: readonly Subtask[],
): PlanSpineSummary {
  let completed = 0;
  let running = 0;
  let failed = 0;
  let blocked = 0;

  const failedList: AttentionSubtaskSummary[] = [];
  const blockedList: AttentionSubtaskSummary[] = [];
  let firstFailed: Subtask | undefined;
  let firstBlocked: Subtask | undefined;
  let firstRunning: Subtask | undefined;

  for (const st of subtasks) {
    if (st.status === 'merged') {
      completed += 1;
    } else if (st.status === 'running') {
      running += 1;
      firstRunning ??= st;
    } else if (st.status === 'failed' || st.status === 'merge_conflict') {
      failed += 1;
      firstFailed ??= st;
      failedList.push({
        id: st.id,
        title: st.title,
        status: st.status,
        statusWord: subtaskStatusWord(st.status),
        kind: 'failed',
      });
    } else if (
      st.status === 'awaiting_review' ||
      st.status === 'changes_requested' ||
      st.status === 'paused' ||
      st.status === 'rate_limited'
    ) {
      blocked += 1;
      firstBlocked ??= st;
      blockedList.push({
        id: st.id,
        title: st.title,
        status: st.status,
        statusWord: subtaskStatusWord(st.status),
        kind: 'blocked',
      });
    }
  }

  const attentionSubtasks: readonly AttentionSubtaskSummary[] = [...failedList, ...blockedList];

  const subtaskStats: ExecutionSubtaskStats = {
    completed,
    total: subtasks.length,
    running,
    failed,
  };

  if (firstFailed !== undefined) {
    const blockedSuffix =
      firstBlocked !== undefined
        ? `；${firstBlocked.title} · ${subtaskStatusWord(firstBlocked.status)}`
        : '';
    const runningSuffix = running > 0 ? `（另有 ${running} 项进行中）` : '';
    return {
      status: 'failed',
      headline: `${firstFailed.title} · ${subtaskStatusWord(firstFailed.status)}${blockedSuffix}${runningSuffix}`,
      subtaskStats,
      attentionSubtasks,
    };
  }

  if (plan.status === 'ready_to_merge') {
    return {
      status: 'blocked',
      headline: `${plan.title} · ${planStatusWord(plan.status)}`,
      subtaskStats,
      attentionSubtasks,
    };
  }

  if (firstBlocked !== undefined) {
    const runningSuffix = running > 0 ? `（另有 ${running} 项进行中）` : '';
    const moreBlockedSuffix = blocked > 1 ? ` · 共 ${blocked} 项待处理` : '';
    return {
      status: 'blocked',
      headline: `${firstBlocked.title} · ${subtaskStatusWord(firstBlocked.status)}${moreBlockedSuffix}${runningSuffix}`,
      subtaskStats,
      attentionSubtasks,
    };
  }

  if (firstRunning !== undefined || plan.status === 'running') {
    const focus = firstRunning !== undefined ? firstRunning.title : plan.title;
    return {
      status: 'streaming',
      headline: `${focus} · ${subtaskStatusWord('running')}`,
      subtaskStats,
      attentionSubtasks,
    };
  }

  if (plan.status === 'merged' || (subtasks.length > 0 && completed === subtasks.length)) {
    return {
      status: 'completed',
      headline: `${plan.title} · ${planStatusWord(plan.status)}`,
      subtaskStats,
      attentionSubtasks,
    };
  }

  return {
    status: blocked > 0 ? 'blocked' : 'completed',
    headline: `${plan.title} · ${planStatusWord(plan.status)}`,
    subtaskStats,
    attentionSubtasks,
  };
}

export interface LiveTurnSpineSummary {
  readonly hasProcess: boolean;
  readonly status: ExecutionSpineStatus;
  readonly headline: string;
  readonly elapsedSeconds: number;
  readonly toolCallCount: number;
}

function liveToolActionLabel(
  tool: Pick<RunStreamBuffer['toolCalls'][number], 'category' | 'toolName'>,
  mode: 'running' | 'failed',
): string {
  const isWeb = tool.category !== 'bash' && tool.category !== 'read' && tool.category !== 'edit' && tool.category !== 'search' && /web|fetch/i.test(tool.toolName);
  if (mode === 'running') {
    switch (tool.category) {
      case 'bash':
        return '正在运行命令';
      case 'read':
        return '正在读取文件';
      case 'edit':
        return '正在编辑文件';
      case 'search':
        return '正在搜索代码';
      default:
        return isWeb ? '正在搜索网页' : '正在调用工具';
    }
  }
  switch (tool.category) {
    case 'bash':
      return '运行命令失败';
    case 'read':
      return '读取文件失败';
    case 'edit':
      return '编辑文件失败';
    case 'search':
      return '搜索代码失败';
    default:
      return isWeb ? '搜索网页失败' : '调用工具失败';
  }
}

export function deriveLiveTurnSpine(
  stream: RunStreamBuffer,
  thinkingText: string | null,
  nowMs: number = Date.now(),
): LiveTurnSpineSummary {
  const toolCallCount = stream.toolCalls.length;
  const hasThinking = thinkingText !== null && thinkingText.trim().length > 0;
  const hasProcess =
    stream.status === 'running' ||
    stream.status === 'failed' ||
    toolCallCount > 0 ||
    hasThinking;

  const startTs = Date.parse(stream.startedAt);
  const endTs = stream.finishedAt !== null ? Date.parse(stream.finishedAt) : nowMs;
  const elapsedSeconds = Number.isFinite(startTs)
    ? Math.max(0, Math.floor((Math.max(startTs, endTs) - startTs) / 1000))
    : 0;

  const failedTool = [...stream.toolCalls].reverse().find((tc) => tc.isError);
  const runningTool = [...stream.toolCalls].reverse().find((tc) => tc.status === 'running');

  if (stream.status === 'failed' && isUserStoppedReason(stream.failureReason, stream.errorMessage)) {
    return {
      hasProcess,
      status: 'stopped',
      headline: '已停止',
      elapsedSeconds,
      toolCallCount,
    };
  }

  if (stream.status === 'failed') {
    const reason =
      stream.errorMessage?.trim() ||
      (failedTool ? liveToolActionLabel(failedTool, 'failed') : '执行失败 · 查看日志');
    return {
      hasProcess,
      status: 'failed',
      headline: reason,
      elapsedSeconds,
      toolCallCount,
    };
  }

  if (failedTool !== undefined && stream.status !== 'running') {
    return {
      hasProcess,
      status: 'failed',
      headline: liveToolActionLabel(failedTool, 'failed'),
      elapsedSeconds,
      toolCallCount,
    };
  }

  if (stream.status === 'running') {
    const headline = runningTool
      ? liveToolActionLabel(runningTool, 'running')
      : hasThinking
        ? '思考中'
        : '执行中';
    return {
      hasProcess,
      status: 'streaming',
      headline,
      elapsedSeconds,
      toolCallCount,
    };
  }

  return {
    hasProcess,
    status: 'completed',
    headline: stream.status === 'completed_pending_persist' ? '正在保存结果' : '执行过程',
    elapsedSeconds,
    toolCallCount,
  };
}
