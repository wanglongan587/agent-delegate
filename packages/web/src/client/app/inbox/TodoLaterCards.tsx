import { AlertTriangle, ArrowUpRight, Clock, RefreshCw } from 'lucide-react';
import type { ReactElement } from 'react';
import { INBOX_KIND_SPECS } from '../../shared/lib/inbox-kinds.js';
import type {
  EscapeInboxCard,
  RunningRow,
  StalledInboxCard,
} from '../../shared/lib/inbox-model.js';
import { Button } from '../../shared/ui/index.js';
import { PresenceMark } from '../../shared/ui/PresenceMark.js';
import { useInboxStore } from './inbox-store.js';
import { SteerInline, StopInline } from './SteerInline.js';
import {
  formatTargetContext,
  PermissionTodoCard,
  PlanTodoCard,
  type TodoCardItemProps,
} from './TodoBlockingCards.js';
import { ConflictTodoCard, DeliveryTodoCard } from './TodoDeliveryConflictCards.js';

function formatElapsed(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  if (mins < 1) return '不到 1 分钟';
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hours} 小时` : `${hours} 小时 ${rem} 分钟`;
}

function formatClock(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function StalledTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onNavigateSubtask,
}: TodoCardItemProps & { readonly card: StalledInboxCard }): ReactElement {
  const steer = useInboxStore((s) => s.steer);
  const stop = useInboxStore((s) => s.stop);
  const dismiss = useInboxStore((s) => s.dismiss);
  const refresh = useInboxStore((s) => s.refresh);
  const meta = formatTargetContext(card, workspaceNameById);

  return (
    <article
      className="inbox-card inbox-card--later"
      data-card-id={card.id}
      data-card-kind="stalled"
      data-run-id={card.runId}
    >
      <div className="inbox-card-head">
        <Clock size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="inbox-card-title">
          {INBOX_KIND_SPECS.stalled.cardTitle} · 已 {card.idleMinutes} 分钟没有输出
        </span>
        <span className="chip">{INBOX_KIND_SPECS.stalled.statusWord}</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div className="inbox-kv">
          <span>最后输出</span>
          <b className="mono">{formatClock(card.lastOutputAt)}</b>
        </div>
        {card.channelId === null ? (
          <div className="inbox-note" data-testid="stalled-no-channel-note">
            该运行没有关联可操作会话，无法直接插话或停止；可刷新状态或查看关联子任务。
          </div>
        ) : (
          <div className="inbox-note">
            非阻塞提醒：可向当前回合插话补充指令、确认停止，或暂缓 30
            分钟（运行结束或恢复输出会自动解除）。
          </div>
        )}
      </div>

      <div className="inbox-card-foot">
        {card.channelId !== null ? (
          <>
            <SteerInline channelId={card.channelId} onSteer={steer} />
            <StopInline channelId={card.channelId} onStop={stop} />
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => void refresh()}>
            <RefreshCw size={13} strokeWidth={1.6} />
            <span>刷新</span>
          </Button>
        )}
        {card.subtaskId !== null ? (
          <Button
            size="sm"
            variant="ghost"
            data-act="open-subtask"
            onClick={() => onNavigateSubtask(card.subtaskId!, card.planId)}
          >
            查看子任务
          </Button>
        ) : null}
        {card.channelId !== null ? (
          <Button
            size="sm"
            variant="ghost"
            data-act="open-thread"
            onClick={() => onNavigateThread(card.channelId!, card.workspaceId)}
          >
            <ArrowUpRight size={13} strokeWidth={1.6} />
            <span>前往会话</span>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          data-act="stalled-dismiss"
          onClick={() => dismiss(card.id)}
        >
          暂缓 30 分钟
        </Button>
      </div>
    </article>
  );
}

function EscapeTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onNavigateSubtask,
}: TodoCardItemProps & { readonly card: EscapeInboxCard }): ReactElement {
  const dismiss = useInboxStore((s) => s.dismiss);
  const meta = formatTargetContext(card, workspaceNameById);

  return (
    <article
      className="inbox-card inbox-card--later"
      data-card-id={card.id}
      data-card-kind="escape"
    >
      <div className="inbox-card-head">
        <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="inbox-card-title">
          {INBOX_KIND_SPECS.escape.cardTitle} · {card.subtaskTitle}
        </span>
        <span className="chip">{INBOX_KIND_SPECS.escape.statusWord}</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div>
          事后事实：{card.adapterLabel ?? '该引擎'}不支持在越界写入前挂起等待批准，以下路径改动
          <strong>已经发生</strong>。该子任务已判失败，改动未合入主分支。
        </div>
        <div className="inbox-kv">
          <span>所属计划</span>
          <b>{card.planTitle}</b>
        </div>
        <div className="inbox-kv">
          <span>越界路径</span>
          <b className="mono">{card.paths.join('、')}</b>
        </div>
      </div>

      <div className="inbox-card-foot">
        {card.subtaskId !== null ? (
          <Button
            size="sm"
            data-act="open-subtask"
            onClick={() => onNavigateSubtask(card.subtaskId!, card.planId)}
          >
            查看子任务
          </Button>
        ) : null}
        {card.channelId !== null ? (
          <Button
            size="sm"
            variant="ghost"
            data-act="open-thread"
            onClick={() => onNavigateThread(card.channelId!, card.workspaceId)}
          >
            <ArrowUpRight size={13} strokeWidth={1.6} />
            <span>前往会话</span>
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" data-act="escape-ack" onClick={() => dismiss(card.id)}>
          知道了
        </Button>
      </div>
    </article>
  );
}

export function renderTodoCard(props: TodoCardItemProps): ReactElement {
  switch (props.card.kind) {
    case 'permission':
      return <PermissionTodoCard {...props} card={props.card} />;
    case 'plan':
      return <PlanTodoCard {...props} card={props.card} />;
    case 'delivery':
      return <DeliveryTodoCard {...props} card={props.card} />;
    case 'conflict':
      return <ConflictTodoCard {...props} card={props.card} />;
    case 'stalled':
      return <StalledTodoCard {...props} card={props.card} />;
    case 'escape':
      return <EscapeTodoCard {...props} card={props.card} />;
  }
}

export function TodoRunningRow({
  row,
  onSteer,
  onStop,
  onNavigateThread,
  onNavigateSubtask,
}: {
  readonly row: RunningRow;
  readonly onSteer: (channelId: string, prompt: string) => Promise<void>;
  readonly onStop: (channelId: string) => Promise<void>;
  readonly onNavigateThread: (channelId: string, workspaceId: string | null) => void;
  readonly onNavigateSubtask: (subtaskId: string, planId?: string | null) => void;
}): ReactElement {
  return (
    <div className={`run-row${row.stalled ? ' run-row--stalled' : ''}`} data-running-id={row.id}>
      <PresenceMark state="run" />
      <span className="run-agent">{row.agentLabel}</span>
      <span className="muted">·</span>
      <span className="truncate">{row.threadTitle}</span>
      <span className="run-verb">{row.verb}</span>
      <span className="mono muted shrink-0">{formatElapsed(row.elapsedMs)}</span>
      <div className="todo-run-actions">
        {row.channelId !== null ? (
          <>
            <SteerInline channelId={row.channelId} onSteer={onSteer} />
            <StopInline channelId={row.channelId} onStop={onStop} />
            <Button
              size="sm"
              variant="ghost"
              data-act="running-open-thread"
              onClick={() => onNavigateThread(row.channelId!, row.workspaceId ?? null)}
            >
              前往会话
            </Button>
          </>
        ) : (
          <span className="muted text-xs">无关联会话</span>
        )}
        {row.subtaskId !== null ? (
          <Button
            size="sm"
            variant="ghost"
            data-act="running-open-subtask"
            onClick={() => onNavigateSubtask(row.subtaskId!, row.planId)}
          >
            看子任务
          </Button>
        ) : null}
      </div>
    </div>
  );
}
