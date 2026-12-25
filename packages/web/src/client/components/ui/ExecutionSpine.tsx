import { ChevronRight } from 'lucide-react';
import type { ReactElement } from 'react';

export type ExecutionSpineStatus = 'streaming' | 'completed' | 'stopped' | 'failed' | 'blocked';

export interface ExecutionSubtaskStats {
  readonly completed: number;
  readonly total: number;
  readonly running: number;
  readonly failed: number;
}

export interface ExecutionSpineProps {
  readonly status: ExecutionSpineStatus;
  readonly elapsedSeconds?: number;
  readonly toolCallCount?: number;
  readonly subtaskStats?: ExecutionSubtaskStats;
  readonly headline: string;
  readonly expanded?: boolean;
  readonly className?: string;
  readonly onToggle?: () => void;
}

const STATUS_LABELS: Readonly<Record<ExecutionSpineStatus, string>> = {
  streaming: '进行中',
  completed: '已完成',
  stopped: '已停止',
  failed: '失败',
  blocked: '待裁决',
};

export function formatSpineDuration(elapsedSeconds: number): string {
  const safe = Math.max(0, Math.trunc(Number.isFinite(elapsedSeconds) ? elapsedSeconds : 0));
  if (safe < 60) {
    return `${safe}s`;
  }
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  if (minutes < 60) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${String(remMinutes).padStart(2, '0')}m`;
}

export function ExecutionSpine({
  status,
  elapsedSeconds,
  toolCallCount,
  subtaskStats,
  headline,
  expanded = false,
  className,
  onToggle,
}: ExecutionSpineProps): ReactElement {
  const classes = ['ui-execution-spine', `ui-execution-spine--${status}`];
  if (className) {
    classes.push(className);
  }

  const resolvedHeadline = headline.trim().length > 0 ? headline : STATUS_LABELS[status];

  const metrics: Array<{ readonly key: string; readonly text: string; readonly failed?: boolean }> = [];
  if (elapsedSeconds !== undefined && Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0) {
    metrics.push({ key: 'elapsed', text: formatSpineDuration(elapsedSeconds) });
  }
  const safeToolCalls =
    toolCallCount !== undefined && Number.isFinite(toolCallCount)
      ? Math.max(0, Math.trunc(toolCallCount))
      : 0;
  if (safeToolCalls > 0) {
    metrics.push({ key: 'tools', text: `${safeToolCalls} 次工具调用` });
  }
  if (subtaskStats !== undefined && Number.isFinite(subtaskStats.total)) {
    const safeTotal = Math.max(0, Math.trunc(subtaskStats.total));
    if (safeTotal > 0) {
      const safeCompleted = Number.isFinite(subtaskStats.completed)
        ? Math.max(0, Math.trunc(subtaskStats.completed))
        : 0;
      const safeRunning = Number.isFinite(subtaskStats.running)
        ? Math.max(0, Math.trunc(subtaskStats.running))
        : 0;
      const safeFailed = Number.isFinite(subtaskStats.failed)
        ? Math.max(0, Math.trunc(subtaskStats.failed))
        : 0;
      const base = `子任务 ${safeCompleted}/${safeTotal}`;
      const suffix =
        safeFailed > 0
          ? ` (${safeFailed} 失败)`
          : safeRunning > 0
            ? ` (${safeRunning} 运行)`
            : '';
      metrics.push({
        key: 'subtasks',
        text: `${base}${suffix}`,
        failed: safeFailed > 0,
      });
    }
  }

  const inner = (
    <>
      <span
        className={`ui-execution-spine__dot ui-execution-spine__dot--${status}`}
        aria-hidden="true"
      />
      <span className="visually-hidden">{STATUS_LABELS[status]}：</span>
      <span
        className="ui-execution-spine__headline"
        title={resolvedHeadline.length > 0 ? resolvedHeadline : undefined}
      >
        {resolvedHeadline}
      </span>
      {metrics.length > 0 ? (
        <span className="ui-execution-spine__metrics">
          {metrics.map((metric, idx) => (
            <span
              key={metric.key}
              className={
                metric.failed
                  ? 'ui-execution-spine__metric ui-execution-spine__metric--failed'
                  : 'ui-execution-spine__metric'
              }
            >
              {idx > 0 ? <span className="ui-execution-spine__sep">· </span> : null}
              {metric.text}
            </span>
          ))}
        </span>
      ) : null}
      {onToggle !== undefined ? (
        <ChevronRight
          size={12}
          strokeWidth={1.6}
          className="ui-execution-spine__chevron"
          aria-hidden="true"
        />
      ) : null}
    </>
  );

  if (onToggle !== undefined) {
    return (
      <button
        type="button"
        className={classes.join(' ')}
        data-spine-status={status}
        aria-expanded={expanded}
        onClick={onToggle}
      >
        {inner}
      </button>
    );
  }

  return (
    <div
      className={classes.join(' ')}
      data-spine-status={status}
    >
      {inner}
    </div>
  );
}
