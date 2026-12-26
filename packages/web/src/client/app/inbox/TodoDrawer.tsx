import {
  AlertTriangle,
  ArrowLeft,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Users,
} from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import {
  INBOX_BLOCKING_PROMISES,
  INBOX_LATER_PROMISES,
  INBOX_PROMISES,
} from '../../shared/lib/inbox-kinds.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { rememberNavigationOrigin } from '../../shared/state/navigation-origin.js';
import { Button, Drawer } from '../../shared/ui/index.js';
import { createNewRoom, createNewThread } from '../ui-actions.js';
import type { ConfirmAction } from './inbox-desk-helpers.js';
import { isExpiredOrStaleError, useInboxStore } from './inbox-store.js';
import { InboxConfirmDialog } from './InboxConfirmDialog.js';
import {
  describeStaleCardId,
  formatTargetContext,
  runGuardedFromDrawer,
} from './TodoBlockingCards.js';
import { renderTodoCard, TodoRunningRow } from './TodoLaterCards.js';

export function TodoDrawer(): ReactElement | null {
  const open = useInboxStore((s) => s.drawerOpen);
  const focusedCardId = useInboxStore((s) => s.focusedCardId);
  const model = useInboxStore((s) => s.model);
  const loading = useInboxStore((s) => s.loading);
  const error = useInboxStore((s) => s.error);
  const activeRunsCoverage = useInboxStore((s) => s.activeRunsCoverage);
  const hasStaleData = useInboxStore((s) => s.hasStaleData);
  const lastRefreshedAt = useInboxStore((s) => s.lastRefreshedAt);
  const activeSnoozedCardIds = useInboxStore((s) => s.activeSnoozedCardIds);
  const brief = useInboxStore((s) => s.brief);
  const closeTodoDrawer = useInboxStore((s) => s.closeTodoDrawer);
  const openTodoDrawer = useInboxStore((s) => s.openTodoDrawer);
  const refresh = useInboxStore((s) => s.refresh);
  const restoreSnoozed = useInboxStore((s) => s.restoreSnoozed);
  const dismissBrief = useInboxStore((s) => s.dismissBrief);
  const resolvePermission = useInboxStore((s) => s.resolvePermission);
  const steer = useInboxStore((s) => s.steer);
  const stop = useInboxStore((s) => s.stop);
  const openThread = useInboxStore((s) => s.openThread);
  const openSubtask = useInboxStore((s) => s.openSubtask);

  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [cardErrorsById, setCardErrorsById] = useState<Readonly<Record<string, string>>>({});

  useEffect(() => {
    if (!open) {
      setConfirmAction(null);
      setCardErrorsById({});
    }
  }, [open]);

  const clearCardError = (cardId: string): void => {
    setCardErrorsById((prev) => {
      if (!(cardId in prev)) return prev;
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
  };

  const handleConfirmAccept = (): void => {
    const action = confirmAction;
    setConfirmAction(null);
    if (action === null) return;
    if (action.kind === 'session') {
      const targetCard = action.card;
      clearCardError(targetCard.id);
      void resolvePermission(targetCard.requestId, 'allow_session').catch((err) => {
        const message = isExpiredOrStaleError(err)
          ? '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。'
          : err instanceof Error
            ? err.message
            : '权限审批失败，请稍后重试。';
        setCardErrorsById((prev) => ({ ...prev, [targetCard.id]: message }));
      });
    }
  };

  const hasCompletedInitialScan =
    lastRefreshedAt !== null || (activeRunsCoverage !== null && !loading);
  const isInitialLoading =
    (loading && lastRefreshedAt === null) || (!hasCompletedInitialScan && error === null);
  const isFailedScan = !isInitialLoading && error !== null && !hasStaleData;
  const isIncompleteScan =
    !isInitialLoading &&
    !isFailedScan &&
    (hasStaleData || (activeRunsCoverage !== null && !activeRunsCoverage.complete));

  const workspaces = useAppStore((s) => s.workspaces);
  const clockNowMs = useAppStore((s) => s.clockNowMs);
  const canCreate = workspaces.length > 0;

  const clockDate = useMemo(() => {
    const wall = Date.now();
    return new Date(Math.abs(clockNowMs - wall) > 5000 ? clockNowMs : wall);
  }, [clockNowMs]);

  const workspaceNameById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws.name])),
    [workspaces],
  );

  const focusedCard = useMemo(
    () =>
      focusedCardId !== null ? (model.cards.find((c) => c.id === focusedCardId) ?? null) : null,
    [focusedCardId, model.cards],
  );

  function handleNavigateThread(channelId: string, workspaceId: string | null): void {
    runGuardedFromDrawer(() => {
      rememberNavigationOrigin();
      openThread(channelId, workspaceId);
    });
  }

  function handleNavigateSubtask(subtaskId: string, planId?: string | null): void {
    runGuardedFromDrawer(() => {
      openSubtask(subtaskId, planId);
    });
  }

  const title = focusedCardId !== null ? '待办详情' : '待办与后台运行';
  const subtitle =
    focusedCardId !== null
      ? focusedCard !== null
        ? formatTargetContext(focusedCard, workspaceNameById) || '独立待办详情'
        : '目标事项已变化或失效'
      : model.attentionCount > 0
        ? `待你处理 ${model.attentionCount} 项 · 后台运行 ${model.running.length} 项`
        : model.running.length > 0 || model.later.length > 0
          ? `后台运行 ${model.running.length} 项 · 稍后查看 ${model.later.length} 项`
          : '只有需要你的事会打断你';

  const showCoverageNotice =
    activeRunsCoverage !== null &&
    !activeRunsCoverage.complete &&
    activeRunsCoverage.reason !== null;
  const showLaterSection = model.later.length > 0 || activeSnoozedCardIds.length > 0;
  const showRunningSection = model.running.length > 0 || showCoverageNotice;

  return (
    <Drawer open={open} onClose={closeTodoDrawer} title={title} subtitle={subtitle} width={560}>
      <div id="todo-drawer-content" className="todo-drawer">
        <div className="todo-drawer-toolbar">
          <div className="todo-drawer-toolbar-left">
            {focusedCardId !== null ? (
              <Button
                size="sm"
                variant="ghost"
                data-act="todo-show-all"
                onClick={() => openTodoDrawer(null)}
              >
                <ArrowLeft size={14} strokeWidth={1.6} />
                <span>全部待办</span>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              data-act="todo-refresh"
              loading={loading}
              onClick={() => void refresh()}
            >
              <RefreshCw size={13} strokeWidth={1.6} />
              <span>刷新</span>
            </Button>
          </div>
          <div className="todo-drawer-toolbar-right">
            <Button
              size="sm"
              variant="ghost"
              data-act="todo-new-thread"
              disabled={!canCreate}
              onClick={() => runGuardedFromDrawer(() => createNewThread())}
            >
              <MessageSquarePlus size={13} strokeWidth={1.6} />
              <span>新对话</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-act="todo-new-room"
              disabled={!canCreate}
              onClick={() => runGuardedFromDrawer(() => createNewRoom())}
            >
              <Users size={13} strokeWidth={1.6} />
              <span>新圆桌</span>
            </Button>
          </div>
        </div>

        {error !== null || hasStaleData ? (
          <div className="inbox-error" role="alert" data-testid="todo-error-bar">
            <span>
              {error ?? '部分数据源上次刷新未完成，当前展示的是上次已知状态。'}
              {lastRefreshedAt !== null ? (
                <span className="muted" title={formatFullTimestamp(lastRefreshedAt)}>
                  {' '}
                  · 上次同步 {formatRelativeTime(lastRefreshedAt, clockDate)}
                </span>
              ) : null}
            </span>
            <Button size="sm" data-act="todo-retry" onClick={() => void refresh()}>
              重试
            </Button>
          </div>
        ) : null}

        {brief !== null && brief.lines.length > 0 ? (
          <section className="inbox-brief" aria-label="离开返回简报" data-testid="todo-brief">
            <div className="todo-brief-head">
              <strong>你离开 {brief.awayMinutes} 分钟期间的变化</strong>
              <Button size="sm" variant="ghost" data-act="brief-dismiss" onClick={dismissBrief}>
                知道了
              </Button>
            </div>
            <div className="inbox-brief-lines">
              {brief.lines.map((line) => (
                <span key={line.kind} className="inbox-brief-line">
                  {line.text}
                </span>
              ))}
            </div>
          </section>
        ) : null}

        {focusedCardId !== null ? (
          focusedCard !== null ? (
            <section className="inbox-section" aria-label="指定待办详情">
              <div key={focusedCard.id}>
                {renderTodoCard({
                  card: focusedCard,
                  workspaceNameById,
                  onNavigateThread: handleNavigateThread,
                  onNavigateSubtask: handleNavigateSubtask,
                  onCloseDrawer: closeTodoDrawer,
                  onRequestConfirm: setConfirmAction,
                  externalError: cardErrorsById[focusedCard.id] ?? null,
                  onClearExternalError: clearCardError,
                })}
              </div>
            </section>
          ) : (
            <section
              className="inbox-empty"
              role="status"
              data-testid="todo-stale-state"
              data-focused-card-id={focusedCardId}
            >
              <h2>该事项已失效或已处理</h2>
              <p className="muted">
                {describeStaleCardId(focusedCardId)}
                ，可能已经过期、完成或被其他操作关闭。不会借用当前会话代为处理。
              </p>
              <div className="inbox-card-foot">
                <Button
                  size="sm"
                  data-act="stale-refresh"
                  loading={loading}
                  onClick={() => void refresh()}
                >
                  <RefreshCw size={13} strokeWidth={1.6} />
                  <span>刷新同步</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-act="stale-show-all"
                  onClick={() => openTodoDrawer(null)}
                >
                  查看全部待办
                </Button>
              </div>
            </section>
          )
        ) : (
          <>
            <section className="inbox-section" aria-label="待你处理" data-section="blocking">
              <div className="inbox-section-head">
                <h2>待你处理</h2>
                <span className="muted mono">{model.attentionCount}</span>
              </div>
              {model.blocking.length > 0 ? (
                <div className="inbox-list">
                  {model.blocking.map((card) => (
                    <div key={card.id}>
                      {renderTodoCard({
                        card,
                        workspaceNameById,
                        onNavigateThread: handleNavigateThread,
                        onNavigateSubtask: handleNavigateSubtask,
                        onCloseDrawer: closeTodoDrawer,
                        onRequestConfirm: setConfirmAction,
                        externalError: cardErrorsById[card.id] ?? null,
                        onClearExternalError: clearCardError,
                      })}
                    </div>
                  ))}
                </div>
              ) : model.later.length === 0 ? (
                isInitialLoading ? (
                  <div
                    className="inbox-empty"
                    role="status"
                    aria-busy="true"
                    data-testid="todo-initial-loading"
                  >
                    <h2>正在扫描待处理事项…</h2>
                    <p className="muted">
                      正在核对各工作区的权限请求、计划审批、交付验收与后台运行状态，扫描完成后将显示结果。
                    </p>
                  </div>
                ) : isFailedScan ? (
                  <div className="inbox-empty" role="alert" data-testid="todo-error-empty">
                    <h2>暂时无法确认待处理事项</h2>
                    <p className="muted">{error}</p>
                    <Button
                      size="sm"
                      variant="primary"
                      data-act="todo-empty-retry"
                      loading={loading}
                      onClick={() => void refresh()}
                    >
                      重试
                    </Button>
                  </div>
                ) : isIncompleteScan ? (
                  <div className="inbox-empty" role="status" data-testid="todo-incomplete-empty">
                    <h2>已扫描范围内无阻塞事项</h2>
                    <p className="muted">
                      {activeRunsCoverage?.reason ??
                        '部分数据源上次刷新未完成，当前仅基于上次已知快照。'}
                    </p>
                    <Button
                      size="sm"
                      data-act="todo-empty-retry"
                      loading={loading}
                      onClick={() => void refresh()}
                    >
                      重新扫描
                    </Button>
                  </div>
                ) : (
                  <div className="inbox-empty" data-testid="todo-empty-blocking">
                    <h2>当前没有阻塞你的事项</h2>
                    <p className="muted">
                      只在以下 {INBOX_BLOCKING_PROMISES.length} 类需要你裁决时才会打断你：
                    </p>
                    <ul className="inbox-promises">
                      {INBOX_BLOCKING_PROMISES.map((p) => (
                        <li key={p.kind} data-promise-kind={p.kind}>
                          {p.text}
                        </li>
                      ))}
                    </ul>
                    <p className="muted">
                      以下 {INBOX_LATER_PROMISES.length} 类不打断你，仅在「稍后查看」提示（共{' '}
                      {INBOX_PROMISES.length} 类）：
                    </p>
                    <ul className="inbox-promises">
                      {INBOX_LATER_PROMISES.map((p) => (
                        <li key={p.kind} data-promise-kind={p.kind}>
                          {p.text}
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              ) : (
                <div className="inbox-running-empty" data-testid="todo-empty-blocking">
                  当前没有需要立即裁决的阻塞事项，其余提醒见下方「稍后查看」。
                </div>
              )}
            </section>

            {showLaterSection ? (
              <section className="inbox-section" aria-label="稍后查看" data-section="later">
                <div className="inbox-section-head">
                  <h2>稍后查看</h2>
                  <span className="muted mono">{model.later.length}</span>
                  {activeSnoozedCardIds.length > 0 ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      data-act="restore-snoozed"
                      onClick={() => restoreSnoozed()}
                    >
                      <RotateCcw size={13} strokeWidth={1.6} />
                      <span>已暂缓 {activeSnoozedCardIds.length} 项 · 恢复</span>
                    </Button>
                  ) : null}
                </div>
                {model.later.length > 0 ? (
                  <div className="inbox-list">
                    {model.later.map((card) => (
                      <div key={card.id}>
                        {renderTodoCard({
                          card,
                          workspaceNameById,
                          onNavigateThread: handleNavigateThread,
                          onNavigateSubtask: handleNavigateSubtask,
                          onCloseDrawer: closeTodoDrawer,
                          onRequestConfirm: setConfirmAction,
                          externalError: cardErrorsById[card.id] ?? null,
                          onClearExternalError: clearCardError,
                        })}
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            ) : null}

            {showRunningSection ? (
              <section className="inbox-section" aria-label="后台运行" data-section="running">
                <div className="inbox-section-head">
                  <h2>后台运行</h2>
                  <span className="muted mono">{model.running.length}</span>
                </div>
                {showCoverageNotice ? (
                  <div
                    className="inbox-coverage-note"
                    role="status"
                    data-testid="todo-runs-coverage-notice"
                  >
                    <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
                    <span>{activeRunsCoverage.reason}</span>
                  </div>
                ) : null}
                {model.running.length > 0 ? (
                  <div className="run-strip">
                    {model.running.map((row) => (
                      <TodoRunningRow
                        key={row.id}
                        row={row}
                        onSteer={steer}
                        onStop={stop}
                        onNavigateThread={handleNavigateThread}
                        onNavigateSubtask={handleNavigateSubtask}
                      />
                    ))}
                  </div>
                ) : null}
              </section>
            ) : null}
          </>
        )}
      </div>
      <InboxConfirmDialog
        action={confirmAction}
        onCancel={() => setConfirmAction(null)}
        onAccept={handleConfirmAccept}
      />
    </Drawer>
  );
}
