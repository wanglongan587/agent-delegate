import { AlertTriangle, Expand } from 'lucide-react';
import { type ReactElement, type ReactNode, useState } from 'react';
import { formatRelativeTime } from '../../lib/format-time.js';
import { INBOX_KIND_SPECS } from '../../lib/inbox-kinds.js';
import type {
  ConflictInboxCard,
  DeliveryInboxCard,
  EscapeInboxCard,
  InboxCard,
  PermissionInboxCard,
  PlanInboxCard,
  StalledInboxCard,
} from '../../lib/inbox-model.js';
import { PresenceMark } from '../ui/PresenceMark.js';
import { SteerInline, StopInline } from './SteerInline.js';

export interface InboxCardActions {
  resolvePermission(requestId: string, decision: 'allow_once' | 'allow_session' | 'deny'): Promise<void>;
  approvePlan(planId: string): Promise<void>;
  cancelPlan(planId: string): Promise<void>;
  requestPlanAdjust(card: PlanInboxCard): void;
  askAgentResolveConflict(card: ConflictInboxCard): Promise<void>;
  openReview(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  openDropDialog(card: DeliveryInboxCard | ConflictInboxCard): Promise<void>;
  steer(channelId: string, prompt: string): Promise<void>;
  stop(channelId: string): Promise<void>;
  openThread(channelId: string | null): void;
  openSubtask(subtaskId: string | null): void;
  dismiss(cardId: string): void;
}

export interface InboxCardViewProps {
  readonly card: InboxCard;
  readonly actions: InboxCardActions;
}

function CardShell({
  card,
  markState,
  title,
  meta,
  children,
  foot,
}: {
  readonly card: InboxCard;
  readonly markState: 'attend' | 'idle';
  readonly title: string;
  readonly meta: string;
  readonly children: ReactNode;
  readonly foot: ReactElement;
}): ReactElement {
  return (
    <article
      className={`inbox-card ${card.blocking ? 'inbox-card--attend' : 'inbox-card--later'}`}
      data-kind={card.kind}
      data-card-id={card.id}
      aria-label={`${INBOX_KIND_SPECS[card.kind].cardTitle}：${title}`}
    >
      <div className="inbox-card-head">
        <PresenceMark state={markState} />
        <strong className="inbox-card-title">{title}</strong>
        <span className="meta-line">{meta}</span>
      </div>
      {children !== null && children !== undefined ? <div className="inbox-card-body">{children}</div> : null}
      <div className="inbox-card-foot">{foot}</div>
    </article>
  );
}

function PermissionCard({ card, actions }: { readonly card: PermissionInboxCard; readonly actions: InboxCardActions }): ReactElement {
  const [busy, setBusy] = useState(false);
  const decide = (decision: 'allow_once' | 'allow_session' | 'deny'): void => {
    if (busy) {
      return;
    }
    setBusy(true);
    void actions.resolvePermission(card.requestId, decision).finally(() => setBusy(false));
  };

  return (
    <CardShell
      card={card}
      markState="attend"
      title={`权限请求 · ${card.toolName}`}
      meta={`${card.agentLabel ?? '未指派智能体'} · ${formatRelativeTime(card.createdAt)}`}
      foot={
        <>
          <button type="button" className="btn btn-sm btn-danger" data-act="perm-deny" disabled={busy} onClick={() => decide('deny')}>
            拒绝
          </button>
          <button type="button" className="btn btn-sm btn-primary" data-act="perm-once" disabled={busy} onClick={() => decide('allow_once')}>
            仅允许本次
          </button>
          <button type="button" className="btn btn-sm" data-act="perm-session" disabled={busy} onClick={() => decide('allow_session')}>
            本会话允许
          </button>
          <span className="inbox-spacer" />
          {card.channelId !== null ? (
            <button type="button" className="btn btn-sm btn-ghost" data-act="open-thread" onClick={() => actions.openThread(card.channelId)}>
              看上下文
            </button>
          ) : null}
        </>
      }
    >
      <div className="inbox-kv">
        <span>做什么</span>
        <b>{card.what}</b>
      </div>
      <div className="inbox-kv">
        <span>类别</span>
        <b>{card.categoryLabel}</b>
      </div>
      {card.command !== null ? <div className="perm-cmd mono">$ {card.command}</div> : null}
      {card.blockedReason !== null ? (
        <div className="why">
          <b>为什么被拦：</b>
          {card.blockedReason}
        </div>
      ) : null}
      {card.allowPaths !== null && card.allowPaths.length > 0 ? (
        <div className="inbox-kv">
          <span>允许路径</span>
          <b className="mono">{card.allowPaths.join(' · ')}</b>
        </div>
      ) : null}
      <div className="inbox-kv">
        <span>影响范围</span>
        <b>{card.impact}</b>
      </div>
      {card.planStatusWord !== null ? (
        <div className="inbox-note">所属计划状态：{card.planStatusWord}</div>
      ) : null}
    </CardShell>
  );
}

function PlanCard({ card, actions }: { readonly card: PlanInboxCard; readonly actions: InboxCardActions }): ReactElement {
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);

  return (
    <CardShell
      card={card}
      markState="attend"
      title={`计划待你批准 · ${card.title}`}
      meta={`${card.agentLabel ?? '规划者'} · ${formatRelativeTime(card.createdAt)}`}
      foot={
        <>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            data-act="plan-approve"
            disabled={busy}
            onClick={() => {
              if (card.planId === null || busy) {
                return;
              }
              setBusy(true);
              void actions.approvePlan(card.planId).finally(() => setBusy(false));
            }}
          >
            批准执行
          </button>
          <button type="button" className="btn btn-sm" data-act="plan-adjust" onClick={() => actions.requestPlanAdjust(card)}>
            要求调整
          </button>
          {confirmCancel ? (
            <span className="inbox-confirm" role="alert">
              <span>取消后这份计划作废；若已创建工作树会一并回收，main 不受影响。</span>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                data-act="plan-cancel-confirm"
                disabled={busy}
                onClick={() => {
                  if (card.planId === null || busy) {
                    return;
                  }
                  setBusy(true);
                  void actions
                    .cancelPlan(card.planId)
                    .then(() => setConfirmCancel(false))
                    .finally(() => setBusy(false));
                }}
              >
                确认取消
              </button>
              <button type="button" className="btn btn-sm btn-ghost" data-act="plan-cancel-abort" onClick={() => setConfirmCancel(false)}>
                保留计划
              </button>
            </span>
          ) : (
            <button type="button" className="btn btn-sm btn-danger" data-act="plan-cancel" onClick={() => setConfirmCancel(true)}>
              取消计划
            </button>
          )}
          <span className="inbox-spacer" />
          {card.channelId !== null ? (
            <button type="button" className="btn btn-sm btn-ghost" data-act="open-thread" onClick={() => actions.openThread(card.channelId)}>
              看完整计划
            </button>
          ) : null}
        </>
      }
    >
      <div className="secondary">{card.summary}</div>
      {card.steps.length > 0 ? (
        <div className="plan-mini">
          {card.steps.map((step) => (
            <div className="plan-mini-row" key={step.subtaskId}>
              <span className="plan-mini-agent">{step.agentLabel ?? '未指派'}</span>
              <span className="plan-mini-title">{step.title}</span>
              <span className="mono muted">{step.allowPaths.length > 0 ? step.allowPaths.join(' · ') : '未声明允许路径'}</span>
              <span className="mono muted">{step.verifyCommand ?? '无验收命令'}</span>
            </div>
          ))}
        </div>
      ) : null}
      <div className="inbox-note">批准后才会创建工作树、才会动文件。</div>
    </CardShell>
  );
}

function DeliveryCard({ card, actions }: { readonly card: DeliveryInboxCard; readonly actions: InboxCardActions }): ReactElement {
  return (
    <CardShell
      card={card}
      markState="attend"
      title={`交付待你验收 · ${card.title}`}
      meta={`${formatRelativeTime(card.createdAt)} · 本次共叫你 ${card.calledCount} 次`}
      foot={
        <>
          <button
            type="button"
            className="btn btn-sm btn--verify"
            data-act="delivery-review"
            onClick={() => { void actions.openReview(card); }}
          >
            <Expand size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>全宽审阅</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            data-act="delivery-merge"
            disabled
            title="进全宽审阅才能合入"
          >
            合入 main…
          </button>
          <span className="gate-why">合入必须进全宽审阅</span>
          <span className="inbox-spacer" />
          {card.channelId !== null ? (
            <button type="button" className="btn btn-sm btn-ghost" data-act="open-thread" onClick={() => actions.openThread(card.channelId)}>
              看线程
            </button>
          ) : null}
        </>
      }
    >
      {card.evidenceReady ? (
        <div className="evidence3">
          <span className="e3">
            <b>改动</b>
            <span className="diff-stat-add">+{card.totals.add}</span>
            <span className="diff-stat-del">−{card.totals.del}</span>
          </span>
          <span className="e3">
            <b>子任务</b>
            {card.subtaskDone}/{card.subtaskTotal} 完成
          </span>
          <span className="e3">
            <b>验证</b>
            {card.verifyLabel}
          </span>
        </div>
      ) : (
        <div className="muted">正在读取改动规模…</div>
      )}
      {card.verifyFailedCount > 0 ? (
        <div className="fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{card.verifyFailedCount} 个子任务验证失败；合入前必须处理。</span>
        </div>
      ) : null}
      {card.conflictFiles.length > 0 ? (
        <div className="fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>与 main 有冲突（{card.conflictFiles.join('、')}）。</span>
        </div>
      ) : null}
    </CardShell>
  );
}

function ConflictCard({ card, actions }: { readonly card: ConflictInboxCard; readonly actions: InboxCardActions }): ReactElement {
  const [busy, setBusy] = useState(false);
  return (
    <CardShell
      card={card}
      markState="attend"
      title={`有冲突 · ${card.title}`}
      meta={formatRelativeTime(card.createdAt)}
      foot={
        <>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            data-act="conflict-agent"
            disabled={busy}
            onClick={() => {
              if (busy) {
                return;
              }
              setBusy(true);
              void actions.askAgentResolveConflict(card).finally(() => setBusy(false));
            }}
          >
            让 agent 解冲突
          </button>
          <button type="button" className="btn btn-sm" data-act="conflict-view" onClick={() => { void actions.openReview(card); }}>
            看冲突
          </button>
          <button type="button" className="btn btn-sm btn-danger" data-act="conflict-drop" onClick={() => { void actions.openDropDialog(card); }}>
            放弃这次交付
          </button>
          <span className="inbox-spacer" />
          {card.channelId !== null ? (
            <button type="button" className="btn btn-sm btn-ghost" data-act="open-thread" onClick={() => actions.openThread(card.channelId)}>
              看线程
            </button>
          ) : null}
        </>
      }
    >
      <div className="secondary">
        {card.integrationBranch} 与 main 在 {card.conflictFiles.join('、')} 上冲突
        {card.mainAhead > 0 ? `（main 已前进 ${card.mainAhead} 个 commit）` : ''}。
      </div>
      <div className="inbox-note">冲突必须先解决，合入按钮在此之前不可用。</div>
    </CardShell>
  );
}

function StalledCard({ card, actions }: { readonly card: StalledInboxCard; readonly actions: InboxCardActions }): ReactElement {
  return (
    <CardShell
      card={card}
      markState="idle"
      title={`无进展 · ${card.agentLabel ?? '未指派智能体'} 已 ${card.idleMinutes} 分钟没有输出`}
      meta={`${card.threadTitle ?? '未知线程'} · 可以先不管`}
      foot={
        <>
          {card.channelId !== null ? <SteerInline channelId={card.channelId} onSteer={actions.steer} /> : null}
          {card.channelId !== null ? <StopInline channelId={card.channelId} onStop={actions.stop} /> : null}
          <span className="inbox-spacer" />
          <button type="button" className="btn btn-sm btn-ghost" data-act="stalled-later" onClick={() => actions.dismiss(card.id)}>
            稍后
          </button>
        </>
      }
    >
      <div className="inbox-note">
        超过 20 分钟没有任何输出。可以先不管：插一句话或停止它。
      </div>
    </CardShell>
  );
}

function EscapeCard({ card, actions }: { readonly card: EscapeInboxCard; readonly actions: InboxCardActions }): ReactElement {
  return (
    <CardShell
      card={card}
      markState="idle"
      title={`越界已放行 · ${card.agentLabel ?? 'Pi 执行者'} 写了允许路径之外的文件`}
      meta={`${card.threadTitle ?? '未知线程'} · 可以先不管`}
      foot={
        <>
          <button
            type="button"
            className="btn btn-sm"
            data-act="escape-file"
            onClick={() => actions.openSubtask(card.subtaskId)}
          >
            看这个文件
          </button>
          <span className="inbox-spacer" />
          <button type="button" className="btn btn-sm btn-ghost" data-act="escape-ack" onClick={() => actions.dismiss(card.id)}>
            知道了
          </button>
        </>
      }
    >
      <div className="inbox-kv">
        <span>发生了什么</span>
        <b className="mono">{card.paths.join('、')}</b>
      </div>
      <div className="inbox-note">
        <b>为什么没有问你：</b>Pi 不支持挂起等你裁决（启动期收口），越界改动已放行。
      </div>
      <div className="inbox-note">
        <b>现在是什么状态：</b>事后校验已发现，该子任务「{card.subtaskTitle}」已判失败；改动留在子任务工作树，未进入集成工作树、未合入。
      </div>
    </CardShell>
  );
}

export function InboxCardView({ card, actions }: InboxCardViewProps): ReactElement {
  switch (card.kind) {
    case 'permission':
      return <PermissionCard card={card} actions={actions} />;
    case 'plan':
      return <PlanCard card={card} actions={actions} />;
    case 'delivery':
      return <DeliveryCard card={card} actions={actions} />;
    case 'conflict':
      return <ConflictCard card={card} actions={actions} />;
    case 'stalled':
      return <StalledCard card={card} actions={actions} />;
    case 'escape':
      return <EscapeCard card={card} actions={actions} />;
  }
}
