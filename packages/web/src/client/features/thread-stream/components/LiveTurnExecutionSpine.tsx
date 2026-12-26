import { ScrollText } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { deriveLiveTurnSpine } from '../../../shared/lib/stream-model.js';
import type { RunStreamBuffer } from '../../../shared/state/types.js';
import { ExecutionSpine } from '../../../shared/ui/index.js';
import { TurnToolGroup, type TurnToolItem } from './TurnToolGroup.js';

interface LiveTurnExecutionSpineProps {
  readonly stream: RunStreamBuffer;
  readonly thinkingText: string | null;
  readonly leadingTools?: readonly TurnToolItem[];
  readonly effectiveRoot?: string | null;
  readonly onOpenFilePath?: (path: string) => void;
  readonly onOpenSystemLog: () => void;
}

/**
 * Single collapsible ExecutionSpine for an active/settling/failed live turn.
 * Prioritizes active tool name or failure reason over elapsed stopwatch & counts,
 * and reveals thinking trace + live tool rows + system log entry when expanded.
 */
export function LiveTurnExecutionSpine({
  stream,
  thinkingText,
  leadingTools = [],
  effectiveRoot,
  onOpenFilePath,
  onOpenSystemLog,
}: LiveTurnExecutionSpineProps): ReactElement | null {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expanded, setExpanded] = useState(false);
  const thinkingBodyRef = useRef<HTMLDivElement | null>(null);
  const stickThinkingRef = useRef(true);

  const trimmedThinking = thinkingText?.trim() ?? '';
  const hasExpandableDetail =
    trimmedThinking.length > 0 || stream.status === 'failed' || leadingTools.length > 0;
  const isFoldOpen =
    expanded && hasExpandableDetail && stream.status !== 'completed_pending_persist';

  useEffect(() => {
    setExpanded(false);
    stickThinkingRef.current = true;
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

  useEffect(() => {
    const el = thinkingBodyRef.current;
    if (isFoldOpen && el !== null && stickThinkingRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [isFoldOpen, trimmedThinking]);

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

  return (
    <div className="live-turn-spine-wrap">
      <ExecutionSpine
        status={summary.status}
        headline={summary.headline}
        elapsedSeconds={summary.elapsedSeconds}
        toolCallCount={summary.toolCallCount}
        expanded={isFoldOpen}
        onToggle={hasExpandableDetail ? () => setExpanded((prev) => !prev) : undefined}
      />

      <div
        className="v6-fold v6-live-spine-fold"
        data-open={isFoldOpen ? 'true' : 'false'}
        aria-hidden={!isFoldOpen || undefined}
        inert={!isFoldOpen ? true : undefined}
      >
        <div className="v6-fold-inner">
          {isFoldOpen ? (
            <div className="live-turn-spine-detail">
              {trimmedThinking.length > 0 ? (
                <div
                  ref={thinkingBodyRef}
                  className="turn-thinking-body"
                  onScroll={(ev) => {
                    const el = ev.currentTarget;
                    stickThinkingRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
                  }}
                >
                  {trimmedThinking}
                </div>
              ) : null}
              {leadingTools.length > 0 ? (
                <TurnToolGroup
                  turnKey={`live-${stream.runId}`}
                  items={leadingTools}
                  effectiveRoot={effectiveRoot}
                  subtaskId={stream.subtaskId}
                  onOpenFilePath={onOpenFilePath}
                  isRunning={stream.status === 'running'}
                  hasError={stream.status === 'failed'}
                  embedded
                  channelId={stream.channelId}
                  workspaceId={stream.workspaceId}
                  runId={stream.runId}
                />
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
      </div>
    </div>
  );
}
