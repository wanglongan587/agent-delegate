import { Activity, AlertTriangle, ChevronDown, ExternalLink, MessageCircle, Square } from 'lucide-react';
import type { ReactElement } from 'react';
import type { RunningRow } from '../../shared/lib/inbox-model.js';
import type { ActiveRunsCoverage } from '../../stores/inbox-store.js';
import { PresenceMark } from '../../shared/ui/PresenceMark.js';
import { SteerInline } from './SteerInline.js';
import {
  formatElapsedCompact,
  monogramFor,
  type ConfirmAction,
} from './inbox-desk-helpers.js';

export interface InboxRunningStripProps {
  readonly rows: readonly RunningRow[];
  readonly folded: boolean;
  readonly steeringRowId: string | null;
  readonly monogramByName: ReadonlyMap<string, string>;
  readonly coverage?: ActiveRunsCoverage | null;
  readonly loadingMoreCoverage?: boolean;
  readonly onToggleFold: () => void;
  readonly onRetry?: () => void;
  readonly onLoadMoreCoverage?: () => void;
  readonly onOpenThread: (channelId: string, workspaceId: string | null) => void;
  readonly onToggleSteerRow: (rowId: string) => void;
  readonly onCancelSteerRow: () => void;
  readonly onSteerRow: (channelId: string, prompt: string) => Promise<void>;
  readonly onRequestStop: (action: ConfirmAction) => void;
}

export function InboxRunningStrip({
  rows,
  folded,
  steeringRowId,
  monogramByName,
  coverage = null,
  loadingMoreCoverage = false,
  onToggleFold,
  onRetry,
  onLoadMoreCoverage,
  onOpenThread,
  onToggleSteerRow,
  onCancelSteerRow,
  onSteerRow,
  onRequestStop,
}: InboxRunningStripProps): ReactElement | null {
  const showCoverageNotice =
    coverage !== null && !coverage.complete && coverage.reason !== null;
  if (rows.length === 0 && !showCoverageNotice) {
    return null;
  }

  return (
    <section className="desk-activity" aria-label="正在运行的智能体">
      <button
        type="button"
        className="desk-activity-head"
        aria-expanded={!folded}
        onClick={onToggleFold}
      >
        <Activity size={17} strokeWidth={1.7} aria-hidden="true" />
        <span>正在运行</span>
        <span className="mono muted">{rows.length}</span>
        <ChevronDown
          size={15}
          strokeWidth={1.7}
          className={`desk-activity-chev${folded ? ' is-folded' : ''}`}
          aria-hidden="true"
        />
      </button>

      {!folded ? (
        <div className="desk-activity-list">
          {showCoverageNotice ? (
            <div
              className="inbox-coverage-note"
              role="status"
              data-testid="inbox-runs-coverage-notice"
            >
              <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>{coverage.reason}</span>
              {coverage.canLoadMore && onLoadMoreCoverage !== undefined ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  data-act="inbox-strip-load-more"
                  disabled={loadingMoreCoverage}
                  onClick={onLoadMoreCoverage}
                >
                  {loadingMoreCoverage ? '加载中…' : '继续加载更早历史'}
                </button>
              ) : null}
              {onRetry !== undefined ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  data-act="inbox-strip-retry"
                  disabled={loadingMoreCoverage}
                  onClick={onRetry}
                >
                  重试
                </button>
              ) : null}
            </div>
          ) : null}
          {rows.map((row: RunningRow) => {
            const isSteering = steeringRowId === row.id;
            return (
              <div
                key={row.id}
                className="desk-active-row"
                data-running-id={row.id}
                data-awaiting={row.awaitingPermission === true ? 'true' : undefined}
              >
                <span className="desk-mono-badge">
                  {monogramFor(row.agentLabel, monogramByName)}
                </span>
                <b className="desk-active-agent">{row.agentLabel}</b>
                <span className="desk-active-work">{row.verb}</span>
                {row.channelId !== null ? (
                  <button
                    type="button"
                    className="desk-active-source"
                    onClick={() => onOpenThread(row.channelId!, row.workspaceId ?? null)}
                  >
                    <span>{row.threadTitle}</span>
                    <ExternalLink size={13} strokeWidth={1.6} aria-hidden="true" />
                  </button>
                ) : (
                  <span className="desk-active-source muted">{row.threadTitle}</span>
                )}
                <time className="desk-active-time mono">
                  <PresenceMark state="run" />
                  <span>{formatElapsedCompact(row.elapsedMs)}</span>
                </time>
                {row.channelId !== null ? (
                  <>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm desk-interrupt"
                      onClick={() => onToggleSteerRow(row.id)}
                    >
                      <MessageCircle size={14} strokeWidth={1.6} aria-hidden="true" />
                      <span>插话</span>
                    </button>
                    <button
                      type="button"
                      className="desk-halt"
                      aria-label={`停止 ${row.threadTitle}`}
                      title="停止本轮"
                      onClick={() =>
                        onRequestStop({
                          kind: 'stop-run',
                          channelId: row.channelId!,
                          title: row.threadTitle,
                        })
                      }
                    >
                      <Square size={13} strokeWidth={1.7} fill="currentColor" aria-hidden="true" />
                    </button>
                  </>
                ) : null}
                {isSteering && row.channelId !== null ? (
                  <div className="desk-active-steer">
                    <SteerInline
                      channelId={row.channelId}
                      defaultOpen
                      onCancel={onCancelSteerRow}
                      onSteer={onSteerRow}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
