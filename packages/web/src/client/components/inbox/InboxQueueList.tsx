import { Check, Inbox, Plus, RotateCcw } from 'lucide-react';
import type { ReactElement } from 'react';
import { formatRelativeTime } from '../../lib/format-time.js';
import { INBOX_KIND_SPECS, INBOX_PROMISES } from '../../lib/inbox-kinds.js';
import { Button } from '../ui/index.js';
import {
  CardKindIcon,
  cardKindLabel,
  cardQueueSubject,
  type DeskGroup,
  type DeskQueueItem,
} from './inbox-desk-helpers.js';

export interface InboxEmptyStateProps {
  readonly group: DeskGroup;
  readonly resolvedHistoryCount: number;
  readonly activeSnoozedCount?: number;
  readonly onSelectGroup: (group: DeskGroup) => void;
  readonly onRestoreSnoozed?: () => void;
  readonly onNewThread: () => void;
}

export function InboxEmptyState({
  group,
  resolvedHistoryCount,
  activeSnoozedCount = 0,
  onSelectGroup,
  onRestoreSnoozed,
  onNewThread,
}: InboxEmptyStateProps): ReactElement {
  const blockingCount = INBOX_PROMISES.filter((p) => INBOX_KIND_SPECS[p.kind].blocking).length;
  const laterCount = INBOX_PROMISES.length - blockingCount;

  return (
    <section className="desk-clear" aria-label="收件箱空状态">
      <Inbox size={42} strokeWidth={1.4} className="desk-clear-icon" aria-hidden="true" />
      <h2>
        {group === 'now'
          ? '需要你的事都处理完了'
          : group === 'later'
            ? activeSnoozedCount > 0
              ? `当前有 ${activeSnoozedCount} 项无进展提醒已暂缓`
              : '目前没有需要稍后查看的提醒'
            : '还没有处理记录'}
      </h2>
      {group === 'now' ? (
        <>
          <p className="muted">
            只在 {blockingCount} 类需要你裁决时打断你；另有 {laterCount} 类非阻塞提醒会归入「稍后查看」（共 {INBOX_PROMISES.length} 类）：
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
      <div className="row-wrap">
        {group === 'now' ? (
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
    </section>
  );
}

export interface InboxQueueListProps {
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
              <span
                className={`desk-ticket-symbol${isAttendSelected ? ' chip--attend' : ''}`}
              >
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
