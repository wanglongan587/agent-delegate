import { AlertTriangle, Check, Inbox, Plus, RefreshCw, RotateCcw } from 'lucide-react';
import type { ReactElement } from 'react';
import { formatRelativeTime } from '../../shared/lib/format-time.js';
import { INBOX_KIND_SPECS, INBOX_PROMISES } from '../../shared/lib/inbox-kinds.js';
import { Button } from '../../shared/ui/index.js';
import {
  CardKindIcon,
  cardKindLabel,
  cardQueueSubject,
  type DeskGroup,
  type DeskQueueItem,
} from './inbox-desk-helpers.js';
import type { ActiveRunsCoverage } from './inbox-store.js';

interface InboxEmptyStateProps {
  readonly group: DeskGroup;
  readonly resolvedHistoryCount: number;
  readonly activeSnoozedCount?: number;
  readonly coverage?: ActiveRunsCoverage | null;
  readonly error?: string | null;
  readonly hasStaleData?: boolean;
  readonly loading?: boolean;
  readonly initialLoading?: boolean;
  readonly loadingMoreCoverage?: boolean;
  readonly onSelectGroup: (group: DeskGroup) => void;
  readonly onRestoreSnoozed?: () => void;
  readonly onRetry?: () => void;
  readonly onLoadMoreCoverage?: () => void;
  readonly onNewThread: () => void;
}

export function InboxEmptyState({
  group,
  resolvedHistoryCount,
  activeSnoozedCount = 0,
  coverage = null,
  error = null,
  hasStaleData = false,
  loading = false,
  initialLoading = false,
  loadingMoreCoverage = false,
  onSelectGroup,
  onRestoreSnoozed,
  onRetry,
  onLoadMoreCoverage,
  onNewThread,
}: InboxEmptyStateProps): ReactElement {
  const blockingCount = INBOX_PROMISES.filter((p) => INBOX_KIND_SPECS[p.kind].blocking).length;
  const laterCount = INBOX_PROMISES.length - blockingCount;
  const isQueueGroup = group === 'now' || group === 'later';
  const isInitialLoading = isQueueGroup && initialLoading;
  const isFailed = isQueueGroup && !isInitialLoading && error !== null && !hasStaleData;
  const isIncomplete =
    isQueueGroup &&
    !isInitialLoading &&
    !isFailed &&
    (hasStaleData || (coverage !== null && !coverage.complete));

  const heading =
    group === 'now'
      ? isInitialLoading
        ? '正在扫描待处理事项…'
        : isFailed
          ? '暂时无法确认待处理事项'
          : isIncomplete
            ? '已扫描范围内无待处理'
            : '需要你的事都处理完了'
      : group === 'later'
        ? isInitialLoading
          ? '正在扫描稍后查看提醒…'
          : isFailed
            ? '暂时无法确认稍后查看提醒'
            : isIncomplete
              ? '已扫描范围内无稍后查看提醒'
              : activeSnoozedCount > 0
                ? `当前有 ${activeSnoozedCount} 项无进展提醒已暂缓`
                : '目前没有需要稍后查看的提醒'
        : '还没有处理记录';

  const incompleteReason =
    coverage !== null && !coverage.complete && coverage.reason !== null
      ? coverage.reason
      : '部分数据源上次刷新未完成，当前仅基于上次已知快照。';

  return (
    <section
      className="desk-clear"
      aria-label={isInitialLoading ? '收件箱首次扫描中' : '收件箱空状态'}
      aria-busy={isInitialLoading ? 'true' : undefined}
      role={isInitialLoading ? 'status' : undefined}
      data-empty-state={
        isInitialLoading ? 'loading' : isFailed ? 'error' : isIncomplete ? 'incomplete' : 'complete'
      }
    >
      <Inbox size={42} strokeWidth={1.4} className="desk-clear-icon" aria-hidden="true" />
      <h2>{heading}</h2>
      {isInitialLoading ? (
        <p className="muted" data-testid="inbox-initial-loading-notice">
          正在核对各工作区的权限请求、计划审批、交付验收与后台运行状态，扫描完成后将显示结果。
        </p>
      ) : isFailed ? (
        <div
          className="inbox-coverage-note inbox-empty-notice"
          role="alert"
          data-testid="inbox-empty-error-notice"
        >
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : isIncomplete ? (
        <div
          className="inbox-coverage-note inbox-empty-notice"
          role="status"
          data-testid="inbox-empty-coverage-notice"
        >
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{incompleteReason}</span>
        </div>
      ) : null}
      {group === 'now' && !isInitialLoading && !isFailed && !isIncomplete ? (
        <>
          <p className="muted">
            只在 {blockingCount} 类需要你裁决时打断你；另有 {laterCount}{' '}
            类非阻塞提醒会归入「稍后查看」（共 {INBOX_PROMISES.length} 类）：
          </p>
          <ul className="desk-clear-promises">
            {INBOX_PROMISES.map((p) => (
              <li key={p.kind} data-promise-kind={p.kind}>
                {p.text}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {isInitialLoading ? null : (
        <div className="row-wrap">
          {isFailed ? (
            <>
              {onRetry !== undefined ? (
                <Button
                  variant="primary"
                  data-act="inbox-empty-retry"
                  loading={loading}
                  onClick={onRetry}
                >
                  <RefreshCw size={14} strokeWidth={1.6} />
                  <span>重试</span>
                </Button>
              ) : null}
              <Button onClick={onNewThread}>
                <Plus size={14} strokeWidth={1.6} />
                <span>新对话</span>
              </Button>
            </>
          ) : isIncomplete ? (
            <>
              {coverage?.canLoadMore && onLoadMoreCoverage !== undefined ? (
                <Button
                  variant="primary"
                  data-act="inbox-load-more"
                  loading={loadingMoreCoverage}
                  onClick={onLoadMoreCoverage}
                >
                  <span>继续加载更早历史</span>
                </Button>
              ) : null}
              {onRetry !== undefined ? (
                <Button
                  variant={coverage?.canLoadMore ? 'default' : 'primary'}
                  data-act="inbox-empty-retry"
                  loading={loading && !loadingMoreCoverage}
                  onClick={onRetry}
                >
                  <RefreshCw size={14} strokeWidth={1.6} />
                  <span>重新扫描</span>
                </Button>
              ) : null}
              {group === 'now' && resolvedHistoryCount > 0 ? (
                <Button variant="ghost" onClick={() => onSelectGroup('history')}>
                  查看处理记录
                </Button>
              ) : group === 'now' ? (
                <Button variant="ghost" onClick={onNewThread}>
                  <Plus size={14} strokeWidth={1.6} />
                  <span>新对话</span>
                </Button>
              ) : null}
            </>
          ) : group === 'now' ? (
            resolvedHistoryCount > 0 ? (
              <Button onClick={() => onSelectGroup('history')}>查看处理记录</Button>
            ) : (
              <Button onClick={onNewThread}>
                <Plus size={14} strokeWidth={1.6} />
                <span>新对话</span>
              </Button>
            )
          ) : group === 'later' && activeSnoozedCount > 0 && onRestoreSnoozed !== undefined ? (
            <>
              <Button data-act="restore-snoozed" onClick={onRestoreSnoozed}>
                <RotateCcw size={14} strokeWidth={1.6} />
                <span>恢复暂缓提醒（{activeSnoozedCount}）</span>
              </Button>
              <Button variant="ghost" onClick={() => onSelectGroup('now')}>
                返回待处理
              </Button>
            </>
          ) : (
            <Button onClick={() => onSelectGroup('now')}>返回待处理</Button>
          )}
        </div>
      )}
    </section>
  );
}

interface InboxQueueListProps {
  readonly items: readonly DeskQueueItem[];
  readonly activeItemId: string;
  readonly group: DeskGroup;
  readonly clockDate?: Date;
  readonly onSelectItem: (id: string) => void;
}

export function InboxQueueList({
  items,
  activeItemId,
  group,
  clockDate,
  onSelectItem,
}: InboxQueueListProps): ReactElement {
  return (
    <>
      <select
        id="mobile-items"
        className="desk-mobile-select"
        aria-label="切换待办事项"
        value={activeItemId}
        onChange={(e) => onSelectItem(e.target.value)}
      >
        {items.map((item, idx) => (
          <option key={item.id} value={item.id}>
            {idx + 1} / {items.length} · {cardKindLabel(item.card.kind)} ·{' '}
            {cardQueueSubject(item.card)}
          </option>
        ))}
      </select>

      <div className="desk-tickets" role="listbox" aria-label="待办事项队列">
        {items.map((item) => {
          const selected = item.id === activeItemId;
          const isAttendSelected = selected && group === 'now';
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={selected}
              data-ticket-id={item.id}
              className={`desk-ticket${selected ? ' is-selected' : ''}${isAttendSelected ? ' inbox-card--attend' : ''}`}
              onClick={() => onSelectItem(item.id)}
            >
              <span className={`desk-ticket-symbol${isAttendSelected ? ' chip--attend' : ''}`}>
                <CardKindIcon kind={item.card.kind} />
              </span>
              <span className="desk-ticket-text">
                <strong>{cardQueueSubject(item.card)}</strong>
                <span>
                  {cardKindLabel(item.card.kind)}
                  {item.card.threadTitle ? ` · ${item.card.threadTitle}` : ''}
                </span>
              </span>
              <time className="desk-ticket-time">
                {item.outcome !== undefined ? (
                  <Check size={14} strokeWidth={1.8} aria-label="已处理" />
                ) : (
                  formatRelativeTime(item.card.createdAt, clockDate)
                )}
              </time>
            </button>
          );
        })}
      </div>
    </>
  );
}
