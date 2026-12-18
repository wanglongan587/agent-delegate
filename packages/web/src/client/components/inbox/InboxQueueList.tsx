import { Check, Inbox, Plus } from 'lucide-react';
import type { ReactElement } from 'react';
import { formatRelativeTime } from '../../lib/format-time.js';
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
  readonly onSelectGroup: (group: DeskGroup) => void;
  readonly onNewThread: () => void;
}

export function InboxEmptyState({
  group,
  resolvedHistoryCount,
  onSelectGroup,
  onNewThread,
}: InboxEmptyStateProps): ReactElement {
  return (
    <section className="desk-clear" aria-label="收件箱空状态">
      <Inbox size={42} strokeWidth={1.4} className="desk-clear-icon" aria-hidden="true" />
      <h2>
        {group === 'now'
          ? '需要你的事都处理完了'
          : group === 'later'
            ? '目前没有需要稍后查看的提醒'
            : '还没有处理记录'}
      </h2>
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
  readonly onSelectItem: (id: string) => void;
}

export function InboxQueueList({
  items,
  activeItemId,
  group,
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
                  formatRelativeTime(item.card.createdAt)
                )}
              </time>
            </button>
          );
        })}
      </div>
    </>
  );
}
