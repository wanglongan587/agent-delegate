import { Plus, RefreshCw, Users } from 'lucide-react';
import { type ReactElement, useEffect, useMemo } from 'react';
import { INBOX_PROMISES } from '../../lib/inbox-kinds.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { useInboxStore } from '../../stores/inbox-store.js';
import { PresenceMark } from '../ui/PresenceMark.js';
import { InboxCardView, type InboxCardActions } from './InboxCardView.js';
import { SteerInline, StopInline } from './SteerInline.js';

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`;
}

/** 收件箱（07 §4 S1）：需要你（就地可完成）+ 可以先不管 + 「正在跑」单行条 + 简报。 */
export function InboxView(): ReactElement {
  const model = useInboxStore((s) => s.model);
  const loading = useInboxStore((s) => s.loading);
  const error = useInboxStore((s) => s.error);
  const brief = useInboxStore((s) => s.brief);
  const refresh = useInboxStore((s) => s.refresh);
  const tick = useInboxStore((s) => s.tick);
  const dismissBrief = useInboxStore((s) => s.dismissBrief);

  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const createChannel = useChatStore((s) => s.createChannel);
  const selectChannel = useChatStore((s) => s.selectChannel);

  useEffect(() => {
    void refresh().catch(() => {});
    const timer = setInterval(() => tick(), 30_000);
    return () => clearInterval(timer);
  }, [refresh, tick]);

  const actions: InboxCardActions = useMemo(
    () => ({
      resolvePermission: (requestId, decision) =>
        useInboxStore.getState().resolvePermission(requestId, decision),
      approvePlan: (planId) => useInboxStore.getState().approvePlan(planId),
      cancelPlan: (planId) => useInboxStore.getState().cancelPlan(planId),
      requestPlanAdjust: (card) => useInboxStore.getState().requestPlanAdjust(card),
      askAgentResolveConflict: (card) => useInboxStore.getState().askAgentResolveConflict(card),
      openReview: (card) => useInboxStore.getState().openReview(card),
      openDropDialog: (card) => useInboxStore.getState().openDropDialog(card),
      steer: (channelId, prompt) => useInboxStore.getState().steer(channelId, prompt),
      stop: (channelId) => useInboxStore.getState().stop(channelId),
      openThread: (channelId) => useInboxStore.getState().openThread(channelId),
      openSubtask: (subtaskId) => useInboxStore.getState().openSubtask(subtaskId),
      dismiss: (cardId) => useInboxStore.getState().dismiss(cardId),
    }),
    [],
  );

  const targetWorkspaceId = selectedWorkspaceId ?? workspaces[0]?.id ?? null;

  async function handleNewThread(): Promise<void> {
    if (targetWorkspaceId === null) {
      return;
    }
    try {
      const channel = await createChannel(targetWorkspaceId, {
        type: 'planner',
        title: '新对话',
        isolationMode: 'local',
      });
      selectWorkspace(targetWorkspaceId);
      setActiveView('workspaces');
      await selectChannel(channel.id);
    } catch (err) {
      pushNotification('error', '新建对话失败', err instanceof Error ? err.message : '无法创建对话。');
    }
  }

  async function handleNewRoom(): Promise<void> {
    if (targetWorkspaceId === null) {
      return;
    }
    const members = rosterAgents.filter((a) => a.enabled).slice(0, 3);
    if (members.length < 2) {
      pushNotification('warning', '还不能开圆桌', '圆桌至少需要 2 个可用角色，请先到设置里启用角色。');
      return;
    }
    try {
      const channel = await createChannel(targetWorkspaceId, {
        type: 'group',
        title: '新圆桌',
        isolationMode: 'local',
        defaultResponderMode: 'auto',
        members: members.map((a) => ({ rosterAgentId: a.id })),
      });
      selectWorkspace(targetWorkspaceId);
      setActiveView('workspaces');
      await selectChannel(channel.id);
    } catch (err) {
      pushNotification('error', '新建圆桌失败', err instanceof Error ? err.message : '无法创建圆桌。');
    }
  }

  return (
    <div id="inbox-view" className="inbox-view">
      <header className="inbox-head">
        <div className="inbox-head-title">
          <h1>收件箱</h1>
          <span className="inbox-count" data-testid="inbox-attention">
            {model.attentionCount > 0 ? `${model.attentionCount} 件事需要你` : '没有需要你的事'}
          </span>
        </div>
        <div className="inbox-head-actions">
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            data-act="inbox-refresh"
            aria-label="刷新收件箱"
            title="刷新收件箱"
            disabled={loading}
            onClick={() => { void refresh().catch(() => {}); }}
          >
            <RefreshCw size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{loading ? '刷新中…' : '刷新'}</span>
          </button>
          <button type="button" className="btn btn-sm" data-act="inbox-new-thread" onClick={() => { void handleNewThread(); }}>
            <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>新对话</span>
          </button>
          <button type="button" className="btn btn-sm" data-act="inbox-new-room" onClick={() => { void handleNewRoom(); }}>
            <Users size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>新圆桌</span>
          </button>
        </div>
      </header>

      {error !== null ? (
        <div className="inbox-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" data-act="inbox-retry" onClick={() => { void refresh().catch(() => {}); }}>
            重试
          </button>
        </div>
      ) : null}

      {brief !== null ? (
        <section id="inbox-brief" className="inbox-brief" aria-label="离开期间的简报">
          <div className="row-between">
            <strong>你离开的 {brief.awayMinutes} 分钟里</strong>
            <button type="button" className="btn btn-sm btn-ghost" data-act="brief-dismiss" onClick={dismissBrief}>
              知道了
            </button>
          </div>
          <div className="inbox-brief-lines">
            {brief.lines.map((line) => (
              <span key={line.kind} className="inbox-brief-line" data-line-kind={line.kind}>
                <PresenceMark state={line.kind === 'waiting' ? 'attend' : line.kind === 'stalled' ? 'idle' : 'done'} />
                {line.text}
              </span>
            ))}
          </div>
        </section>
      ) : null}

      {model.blocking.length > 0 ? (
        <section className="inbox-section" aria-label="需要你">
          <div className="inbox-section-head">
            <h2>需要你</h2>
            <span className="muted">只有这里会打断你 · 按「能不能不管」排序</span>
          </div>
          <div className="inbox-list">
            {model.blocking.map((card) => (
              <InboxCardView key={card.id} card={card} actions={actions} />
            ))}
          </div>
        </section>
      ) : null}

      {model.later.length > 0 ? (
        <section className="inbox-section" aria-label="可以先不管">
          <div className="inbox-section-head">
            <h2>可以先不管</h2>
            <span className="muted">不处理也不会卡住别的事</span>
          </div>
          <div className="inbox-list">
            {model.later.map((card) => (
              <InboxCardView key={card.id} card={card} actions={actions} />
            ))}
          </div>
        </section>
      ) : null}

      {model.cards.length === 0 && !loading ? (
        <section id="inbox-empty" className="inbox-empty" aria-label="没有需要你的事">
          <PresenceMark state="done" />
          <h2>没有需要你的事</h2>
          <p className="secondary">你会在这些时候被叫到：</p>
          <ul className="inbox-promises">
            {INBOX_PROMISES.map((promise) => (
              <li key={promise.kind} data-promise-kind={promise.kind}>
                {promise.text}
              </li>
            ))}
          </ul>
          <div className="row-md">
            <button type="button" className="btn btn-primary" data-act="inbox-continue" onClick={() => setActiveView('workspaces')}>
              继续上次的线程
            </button>
            <button type="button" className="btn" data-act="inbox-empty-room" onClick={() => { void handleNewRoom(); }}>
              开一个圆桌
            </button>
          </div>
        </section>
      ) : null}

      <section className="inbox-section" aria-label="正在跑">
        <div className="inbox-section-head">
          <h2>正在跑</h2>
          <span className="muted">{model.running.length} 个 · 做完会告诉你</span>
        </div>
        {model.running.length === 0 ? (
          <div className="muted inbox-running-empty">现在没有在跑的回合。</div>
        ) : (
          <div id="inbox-running" className="run-strip">
            {model.running.map((row) => (
              <div
                key={row.id}
                className={`run-row${row.stalled ? ' run-row--stalled' : ''}`}
                data-run-id={row.runId}
                data-stalled={row.stalled ? 'true' : 'false'}
              >
                <PresenceMark state={row.stalled ? 'idle' : 'run'} />
                <span className="run-agent">{row.agentLabel}</span>
                <span className="run-verb">{row.verb}</span>
                <span className="muted">· {row.threadTitle}</span>
                <span className="mono muted" data-run-elapsed>
                  {formatElapsed(row.elapsedMs)}
                </span>
                <span className="inbox-spacer" />
                {row.channelId !== null ? <SteerInline channelId={row.channelId} onSteer={actions.steer} /> : null}
                {row.channelId !== null ? <StopInline channelId={row.channelId} onStop={actions.stop} /> : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
