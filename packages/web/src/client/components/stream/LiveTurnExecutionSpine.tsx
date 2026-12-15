import { ScrollText } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
import { deriveLiveTurnSpine } from '../../lib/stream-model.js';
import type { RunStreamBuffer } from '../../stores/types.js';
import { ExecutionSpine } from '../ui/index.js';

export interface LiveTurnExecutionSpineProps {
  readonly stream: RunStreamBuffer;
  readonly thinkingText: string | null;
  readonly onOpenSystemLog: () => void;
}

/**
 * Single collapsible ExecutionSpine for an active/settling/failed live turn.
 * Prioritizes active tool name or failure reason over elapsed stopwatch & counts,
 * and reveals thinking trace + system log entry when expanded.
 */
export function LiveTurnExecutionSpine({
  stream,
  thinkingText,
  onOpenSystemLog,
}: LiveTurnExecutionSpineProps): ReactElement | null {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [stream.runId]);

  useEffect(() => {
    if (stream.status !== 'running') {
      return;
    }
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [stream.status, stream.startedAt]);

  const summary = deriveLiveTurnSpine(stream, thinkingText, nowMs);
  if (!summary.hasProcess) {
    return null;
  }

  if (stream.status === 'completed_pending_persist') {
    return (
      <div className="live-turn-spine-wrap">
        <div className="live-turn-settling" role="status">
          <span className="status-dot status-dot--idle" aria-hidden="true" />
          <span>正在保存</span>
        </div>
      </div>
    );
  }

  const trimmedThinking = thinkingText?.trim() ?? '';
  const hasExpandableDetail =
    trimmedThinking.length > 0 || stream.status === 'failed' || stream.toolCalls.length > 0;

  return (
    <div className="live-turn-spine-wrap">
      <ExecutionSpine
        status={summary.status}
        headline={summary.headline}
        elapsedSeconds={summary.elapsedSeconds}
        toolCallCount={summary.toolCallCount}
        expanded={expanded}
        onToggle={hasExpandableDetail ? () => setExpanded((prev) => !prev) : undefined}
      />

      {expanded && hasExpandableDetail ? (
        <div className="live-turn-spine-detail">
          {trimmedThinking.length > 0 ? (
            <div className="turn-thinking-body">{trimmedThinking}</div>
          ) : null}
          <div className="live-turn-spine-actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={onOpenSystemLog}
            >
              <ScrollText size={13} strokeWidth={1.5} />
              <span>查看系统日志</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
