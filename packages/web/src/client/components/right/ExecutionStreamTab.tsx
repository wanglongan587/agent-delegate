import type {
  CanonicalAgentEvent,
  RawLogPointer,
  SubtaskLogEntry,
  SubtaskRun,
  SubtaskRunStatus,
  SubtaskStatus,
  ToolCategory,
} from '@agent-delegate/shared';
import { RefreshCw, ScrollText, Terminal, Wrench } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import type { RunStreamBuffer, ToolCallEntry } from '../../stores/types.js';
import { Badge, type BadgeVariant, Button, EmptyState } from '../ui/index.js';

interface TimelineToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly input?: unknown;
  readonly outputDelta: string;
  readonly output?: unknown;
  readonly isError: boolean;
  readonly status: 'running' | 'finished';
  readonly rawPointer?: ToolCallEntry['rawPointer'] | RawLogPointer;
}

const TAIL_LINE_OPTIONS = [50, 100, 200, 500, 1000] as const;

function runStatusVariant(status: SubtaskRunStatus | RunStreamBuffer['status']): BadgeVariant {
  switch (status) {
    case 'completed':
      return 'success';
    case 'running':
      return 'info';
    case 'rate_limited':
    case 'aborted':
      return 'warning';
    case 'failed':
    case 'timed_out':
      return 'danger';
  }
}

function formatSubtaskStatus(status: SubtaskStatus): string {
  switch (status) {
    case 'pending':
      return '等待依赖';
    case 'ready':
      return '就绪';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'awaiting_review':
      return '待验收';
    case 'changes_requested':
      return '待修订';
    case 'merge_conflict':
      return '合并冲突';
    case 'rate_limited':
      return '限流等待';
    case 'merged':
      return '已合入';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

function formatRunStatus(status: SubtaskRunStatus | RunStreamBuffer['status']): string {
  switch (status) {
    case 'running':
      return '执行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'rate_limited':
      return '限流等待';
    case 'aborted':
      return '已中止';
    case 'timed_out':
      return '已超时';
  }
}

function logStreamVariant(stream: SubtaskLogEntry['stream']): BadgeVariant {
  switch (stream) {
    case 'canonical':
      return 'info';
    case 'verify':
      return 'purple';
    case 'stderr':
      return 'danger';
    case 'stdout':
      return 'default';
  }
}

function stringifyCompact(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function deriveStreamFromCanonicalEvents(
  _runId: string,
  events: readonly CanonicalAgentEvent[],
): {
  readonly status: 'running' | 'completed' | 'failed';
  readonly text: string;
  readonly thinking: string;
  readonly toolCalls: readonly TimelineToolCall[];
} {
  let status: 'running' | 'completed' | 'failed' = 'running';
  let text = '';
  let thinking = '';
  const toolCalls: TimelineToolCall[] = [];

  for (const ev of events) {
    switch (ev.type) {
      case 'text_delta':
        text += ev.delta;
        break;
      case 'thinking_delta':
        thinking += ev.delta;
        break;
      case 'tool_call_started':
        toolCalls.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          category: ev.category,
          input: ev.input,
          outputDelta: '',
          isError: false,
          status: 'running',
          rawPointer: ev.rawPointer,
        });
        break;
      case 'tool_call_updated': {
        const idx = toolCalls.findIndex((tc) => tc.toolCallId === ev.toolCallId);
        if (idx !== -1) {
          const prev = toolCalls[idx];
          if (prev !== undefined) {
            toolCalls[idx] = {
              ...prev,
              outputDelta: prev.outputDelta + (ev.outputDelta ?? ''),
            };
          }
        }
        break;
      }
      case 'tool_call_finished': {
        const idx = toolCalls.findIndex((tc) => tc.toolCallId === ev.toolCallId);
        if (idx !== -1) {
          const prev = toolCalls[idx];
          if (prev !== undefined) {
            toolCalls[idx] = {
              ...prev,
              output: ev.output,
              isError: ev.isError,
              status: 'finished',
            };
          }
        }
        break;
      }
      case 'turn_completed':
        status = 'completed';
        break;
      case 'turn_failed':
        status = 'failed';
        break;
      default:
        break;
    }
  }

  return { status, text, thinking, toolCalls };
}

function formatCanonicalSummary(ev: CanonicalAgentEvent): string {
  switch (ev.type) {
    case 'turn_started':
      return `turn_started (${ev.adapterId})`;
    case 'text_delta':
      return `text_delta: ${ev.delta}`;
    case 'thinking_delta':
      return `thinking_delta: ${ev.delta}`;
    case 'tool_call_started':
      return `tool_call_started [${ev.category}] ${ev.toolName}`;
    case 'tool_call_updated':
      return `tool_call_updated ${ev.toolName ?? ev.toolCallId}: ${ev.outputDelta ?? ''}`;
    case 'tool_call_finished':
      return `tool_call_finished ${ev.toolName ?? ev.toolCallId} (error=${String(ev.isError)})`;
    case 'permission_requested':
      return `permission_requested ${ev.toolName}: ${ev.description}`;
    case 'permission_resolved':
      return `permission_resolved ${ev.requestId}: ${ev.decision}`;
    case 'usage_updated':
      return `usage_updated in=${ev.inputTokens} out=${ev.outputTokens}`;
    case 'turn_completed':
      return `turn_completed (${ev.stopReason ?? 'done'})`;
    case 'turn_failed':
      return `turn_failed [${ev.reason}]: ${ev.message}`;
  }
}

export function ExecutionStreamTab(): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const subtaskLogsById = usePlanStore((s) => s.subtaskLogsById);
  const liveSubtaskEventsByRunId = usePlanStore((s) => s.liveSubtaskEventsByRunId);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const loadSubtaskLogs = usePlanStore((s) => s.loadSubtaskLogs);

  const workspacePlans =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];
  const effectivePlanId = selectedPlanId ?? workspacePlans[0]?.id ?? null;
  const activePlanDetail = effectivePlanId !== null ? planDetailsById[effectivePlanId] : undefined;

  const subtasks = activePlanDetail?.subtasks ?? [];
  const allRuns = activePlanDetail?.runs ?? [];
  const driverStreams = useMemo(() => Object.values(liveStreamsByRunId), [liveStreamsByRunId]);

  const effectiveSubtaskId =
    selectedSubtaskId !== null && subtasks.some((s) => s.id === selectedSubtaskId)
      ? selectedSubtaskId
      : (subtasks[0]?.id ?? null);

  const subtaskRuns: readonly SubtaskRun[] = useMemo(
    () =>
      effectiveSubtaskId !== null
        ? allRuns
            .filter((r) => r.subtaskId === effectiveSubtaskId)
            .sort((a, b) => b.attemptNumber - a.attemptNumber)
        : [],
    [allRuns, effectiveSubtaskId],
  );

  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [tailLines, setTailLines] = useState<number>(200);
  const [autoRefresh, setAutoRefresh] = useState<boolean>(false);
  const [loadingLogs, setLoadingLogs] = useState<boolean>(false);
  const [logsError, setLogsError] = useState<string | null>(null);

  const availableRunOptions = useMemo(() => {
    const items: Array<{ readonly runId: string; readonly label: string; readonly isRunning: boolean }> = [];
    const seen = new Set<string>();
    for (const run of subtaskRuns) {
      seen.add(run.id);
      items.push({
        runId: run.id,
        label: `第 ${run.attemptNumber} 次尝试 · ${run.adapterId} · ${formatRunStatus(run.status)}`,
        isRunning: run.status === 'running',
      });
    }
    for (const ds of driverStreams) {
      if (!seen.has(ds.runId) && (effectiveSubtaskId === null || ds.subtaskId === effectiveSubtaskId)) {
        seen.add(ds.runId);
        items.push({
          runId: ds.runId,
          label: `实时运行 · ${ds.adapterId ?? 'Agent'} · ${formatRunStatus(ds.status)}`,
          isRunning: ds.status === 'running',
        });
      }
    }
    return items;
  }, [subtaskRuns, driverStreams, effectiveSubtaskId]);

  useEffect(() => {
    if (availableRunOptions.length === 0) {
      setSelectedRunId('');
      return;
    }
    if (!availableRunOptions.some((opt) => opt.runId === selectedRunId)) {
      setSelectedRunId(availableRunOptions[0]?.runId ?? '');
    }
  }, [availableRunOptions, selectedRunId]);

  const activeRun = subtaskRuns.find((r) => r.id === selectedRunId) ?? null;

  async function fetchLogs(targetSubtaskId: string, runId: string, lines: number): Promise<void> {
    setLoadingLogs(true);
    setLogsError(null);
    try {
      await loadSubtaskLogs(targetSubtaskId, {
        ...(runId.length > 0 && subtaskRuns.some((r) => r.id === runId) ? { runId } : {}),
        tailLines: lines,
      });
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : '加载子任务日志失败。');
    } finally {
      setLoadingLogs(false);
    }
  }

  useEffect(() => {
    if (effectiveSubtaskId !== null) {
      void fetchLogs(effectiveSubtaskId, selectedRunId, tailLines);
    }
  }, [effectiveSubtaskId, selectedRunId, tailLines]);

  useEffect(() => {
    if (!autoRefresh || effectiveSubtaskId === null) {
      return;
    }
    const timer = globalThis.setInterval(() => {
      void fetchLogs(effectiveSubtaskId, selectedRunId, tailLines);
    }, 3000);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [autoRefresh, effectiveSubtaskId, selectedRunId, tailLines]);

  const chatStream = selectedRunId.length > 0 ? liveStreamsByRunId[selectedRunId] : undefined;
  const canonicalSubtaskEvents =
    selectedRunId.length > 0 ? (liveSubtaskEventsByRunId[selectedRunId] ?? []) : [];
  const derivedSubtaskStream = useMemo(
    () =>
      canonicalSubtaskEvents.length > 0
        ? deriveStreamFromCanonicalEvents(selectedRunId, canonicalSubtaskEvents)
        : null,
    [selectedRunId, canonicalSubtaskEvents],
  );

  const mergedText = chatStream?.text || derivedSubtaskStream?.text || '';
  const mergedThinking = chatStream?.thinking || derivedSubtaskStream?.thinking || '';
  const mergedToolCalls =
    chatStream !== undefined && chatStream.toolCalls.length > 0
      ? chatStream.toolCalls
      : (derivedSubtaskStream?.toolCalls ?? []);

  const logsResponse = effectiveSubtaskId !== null ? subtaskLogsById[effectiveSubtaskId] : undefined;

  if (subtasks.length === 0 && driverStreams.length === 0) {
    return (
      <div className="workbench-body workbench-empty-pad">
        <EmptyState
          icon={<Terminal size={26} />}
          title="暂无执行流记录"
          description="选择包含子任务的执行计划，或触发一次 Agent 对话轮次，即可在此查看实时工具调用与日志。"
        />
      </div>
    );
  }

  return (
    <div className="workbench-body workbench-body-scroll">
      {/* Selector & Log Controls */}
      <div className="workbench-panel-header">
        <div className="grid-2">
          <div className="form-field">
            <label htmlFor="stream-subtask-select" className="form-label">
              子任务
            </label>
            <select
              id="stream-subtask-select"
              aria-label="选择执行流子任务"
              className="select"
              value={effectiveSubtaskId ?? ''}
              onChange={(e) => selectSubtask(e.target.value || null)}
            >
              {subtasks.length === 0 ? (
                <option value="">实时 Agent 运行流</option>
              ) : (
                subtasks.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.title}（{formatSubtaskStatus(st.status)}）
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="stream-run-select" className="form-label">
              运行 / 尝试
            </label>
            <select
              id="stream-run-select"
              aria-label="选择运行记录"
              className="select"
              value={selectedRunId}
              onChange={(e) => setSelectedRunId(e.target.value)}
            >
              {availableRunOptions.length === 0 ? (
                <option value="">暂无运行记录</option>
              ) : (
                availableRunOptions.map((opt) => (
                  <option key={opt.runId} value={opt.runId}>
                    {opt.label}
                  </option>
                ))
              )}
            </select>
          </div>
        </div>

        <div className="row-between-wrap">
          <div className="row-sm">
            {activeRun !== null ? (
              <Badge variant={runStatusVariant(activeRun.status)}>
                {formatRunStatus(activeRun.status)}
              </Badge>
            ) : chatStream !== undefined ? (
              <Badge variant={runStatusVariant(chatStream.status)}>
                {formatRunStatus(chatStream.status)}
              </Badge>
            ) : null}
            {chatStream?.usage ? (
              <Badge className="mono">
                输入:{chatStream.usage.inputTokens} 输出:{chatStream.usage.outputTokens}
              </Badge>
            ) : null}
          </div>

          <div className="row-md">
            <select
              aria-label="日志末尾行数"
              className="select select-compact"
              value={tailLines}
              onChange={(e) => setTailLines(Number(e.target.value))}
            >
              {TAIL_LINE_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  最近 {n} 行
                </option>
              ))}
            </select>
            <label className="checkbox-label-xs">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              <span>自动刷新</span>
            </label>
            <Button
              size="sm"
              loading={loadingLogs}
              disabled={effectiveSubtaskId === null}
              onClick={() => {
                if (effectiveSubtaskId !== null) {
                  void fetchLogs(effectiveSubtaskId, selectedRunId, tailLines);
                }
              }}
            >
              <RefreshCw size={12} />
              <span>刷新日志</span>
            </Button>
          </div>
        </div>
      </div>

      {/* Live Tool-Call Timeline & Streaming Deltas */}
      <div className="trajectory-list">
        {mergedThinking.length > 0 ? (
          <details className="thinking-fold" open>
            <summary>💭 实时思考流</summary>
            <pre className="mono code-pre-inline thinking-fold-content">{mergedThinking}</pre>
          </details>
        ) : null}

        {mergedText.length > 0 ? (
          <div className="subtask-card">
            <strong className="text-sm">实时文本输出</strong>
            <pre className="mono code-pre-inline">{mergedText}</pre>
          </div>
        ) : null}

        {mergedToolCalls.length > 0 ? (
          <section aria-label="工具调用时间线" className="stack-sm">
            <div className="row-sm">
              <Wrench size={13} />
              <strong className="text-sm">工具调用时间线（{mergedToolCalls.length}）</strong>
            </div>
            {mergedToolCalls.map((tc) => (
              <div key={tc.toolCallId} className="subtask-card">
                <div className="row-between">
                  <div className="row-sm">
                    <strong className="mono text-sm">{tc.toolName}</strong>
                    <Badge variant="info">{tc.category}</Badge>
                  </div>
                  <Badge
                    variant={
                      tc.isError ? 'danger' : tc.status === 'finished' ? 'success' : 'warning'
                    }
                  >
                    {tc.isError ? '出错' : tc.status === 'finished' ? '已完成' : '执行中'}
                  </Badge>
                </div>
                {tc.input !== undefined ? (
                  <div className="mono text-xs text-secondary break-anywhere">
                    入参: {stringifyCompact(tc.input)}
                  </div>
                ) : null}
                {tc.outputDelta.length > 0 ? (
                  <pre className="mono code-pre-inline">{tc.outputDelta}</pre>
                ) : tc.output !== undefined ? (
                  <pre className="mono code-pre-inline">{stringifyCompact(tc.output)}</pre>
                ) : null}
                {tc.rawPointer ? (
                  <div className="form-hint mono">
                    {'logPath' in tc.rawPointer
                      ? `日志: ${tc.rawPointer.logPath}${tc.rawPointer.lineStart !== undefined ? `:${tc.rawPointer.lineStart}` : ''}`
                      : `日志: ${tc.rawPointer.filePath} (${tc.rawPointer.byteOffset}+${tc.rawPointer.byteLength})`}
                  </div>
                ) : null}
              </div>
            ))}
          </section>
        ) : null}

        {/* Structured Subtask Log Tail */}
        <section aria-label="子任务执行日志" className="stack-sm">
          <div className="row-between">
            <div className="row-sm">
              <ScrollText size={13} />
              <strong className="text-sm">
                执行日志尾部（{logsResponse?.entries.length ?? 0} 条）
              </strong>
            </div>
            {logsResponse?.run ? (
              <Badge className="mono">第 {logsResponse.run.attemptNumber} 次尝试</Badge>
            ) : null}
          </div>

          {logsError !== null ? (
            <div role="alert" className="form-error">
              {logsError}
            </div>
          ) : null}

          {logsResponse?.verifyOutputTail ? (
            <div className="subtask-card">
              <strong className="text-xs">校验命令输出尾部</strong>
              <pre className="mono code-pre-inline">{logsResponse.verifyOutputTail}</pre>
            </div>
          ) : null}

          {logsResponse === undefined || logsResponse.entries.length === 0 ? (
            <div className="form-hint">该子任务暂无日志条目。</div>
          ) : (
            <div className="stack-xs">
              {logsResponse.entries.map((entry) => (
                <div key={`${entry.seq}-${entry.stream}`} className="log-entry-card">
                  <div className="row-between">
                    <div className="row-sm">
                      <Badge variant={logStreamVariant(entry.stream)}>{entry.stream}</Badge>
                      <span className="mono text-xs text-muted">#{entry.seq}</span>
                    </div>
                    <time
                      className="message-time"
                      dateTime={entry.ts}
                      title={formatFullTimestamp(entry.ts)}
                    >
                      {formatRelativeTime(entry.ts)}
                    </time>
                  </div>
                  <pre className="mono code-pre-inline">
                    {entry.event !== undefined ? formatCanonicalSummary(entry.event) : entry.text}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
