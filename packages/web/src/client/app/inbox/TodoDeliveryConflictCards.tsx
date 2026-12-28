import { AlertTriangle, ArrowUpRight, Expand, GitMerge } from 'lucide-react';
import { type ReactElement, useRef, useState } from 'react';
import { INBOX_KIND_SPECS } from '../../shared/lib/inbox-kinds.js';
import type { ConflictInboxCard, DeliveryInboxCard } from '../../shared/lib/inbox-model.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { rememberNavigationOrigin } from '../../shared/state/navigation-origin.js';
import { Button } from '../../shared/ui/index.js';
import { useInboxStore } from './inbox-store.js';
import { formatTargetContext, type TodoCardItemProps } from './TodoBlockingCards.js';

export function DeliveryTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onCloseDrawer,
}: TodoCardItemProps & { readonly card: DeliveryInboxCard }): ReactElement {
  const openReview = useInboxStore((s) => s.openReview);
  const openDropDialog = useInboxStore((s) => s.openDropDialog);
  const inFlightRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const meta = formatTargetContext(card, workspaceNameById);

  return (
    <article
      className="inbox-card inbox-card--attend"
      data-card-id={card.id}
      data-card-kind="delivery"
    >
      <div className="inbox-card-head">
        <span className="mark mark--attend" aria-label="阻塞需要你" />
        <GitMerge size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="inbox-card-title">
          {INBOX_KIND_SPECS.delivery.cardTitle} · {card.title}
        </span>
        <span className="chip chip--attend">{INBOX_KIND_SPECS.delivery.statusWord}</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div className="evidence3">
          <span className="e3">
            <b>改动</b>
            {card.evidenceReady ? (
              <span className="mono">
                <span className="diff-stat-add">+{card.totals.add}</span>{' '}
                <span className="diff-stat-del">−{card.totals.del}</span>
              </span>
            ) : (
              <span className="muted">证据读取中…</span>
            )}
          </span>
          <span className="e3">
            <b>子任务</b>
            <span className="mono">
              {card.subtaskDone}/{card.subtaskTotal}
            </span>
          </span>
          <span className="e3">
            <b>验证</b>
            <span>{card.verifyLabel}</span>
          </span>
          {card.evidenceReady && card.totals.pending > 0 ? (
            <span className="e3">
              <b>待决块</b>
              <span className="mono">{card.totals.pending}</span>
            </span>
          ) : null}
        </div>
        {card.verifyFailedCount > 0 ? (
          <div className="fail-line" role="alert">
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{card.verifyFailedCount} 个子任务验证未通过，合入前请审阅或确认。</span>
          </div>
        ) : null}
        {card.conflictFiles.length > 0 ? (
          <div className="why" role="note">
            与 main 存在冲突文件：{card.conflictFiles.join('、')}
          </div>
        ) : null}
        <div className="inbox-note">
          分支 <span className="mono">{card.integrationBranch}</span> · 本次共打断你{' '}
          {card.calledCount} 次。合入与放弃均需审阅确认。
        </div>
        {error !== null ? (
          <div className="fail-line" role="alert">
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}
      </div>

      <div className="inbox-card-foot">
        <Button
          size="sm"
          className="btn--verify"
          data-act="delivery-review"
          disabled={busy || card.planId === null || card.workspaceId === null}
          loading={busy}
          onClick={() => {
            if (inFlightRef.current || busy) return;
            const app = useAppStore.getState();
            if (app.unsavedDraftSource !== null) {
              useInboxStore.getState().suspendDrawerForGuard();
              app.requestGuardedAction(() => {
                rememberNavigationOrigin();
                void openReview(card).catch((err) => {
                  useAppStore
                    .getState()
                    .pushNotification(
                      'error',
                      '无法打开审阅面板',
                      err instanceof Error ? err.message : '无法打开审阅面板。',
                    );
                });
              });
              return;
            }
            inFlightRef.current = true;
            setBusy(true);
            setError(null);
            rememberNavigationOrigin();
            void openReview(card)
              .then(() => onCloseDrawer())
              .catch((err) => {
                setError(err instanceof Error ? err.message : '无法打开审阅面板。');
              })
              .finally(() => {
                inFlightRef.current = false;
                setBusy(false);
              });
          }}
        >
          <Expand size={13} strokeWidth={1.6} />
          <span>审阅交付</span>
        </Button>
        <Button
          size="sm"
          variant="danger"
          data-act="delivery-drop"
          disabled={busy || card.planId === null || card.workspaceId === null}
          onClick={() => {
            if (inFlightRef.current || busy) return;
            inFlightRef.current = true;
            setBusy(true);
            setError(null);
            void openDropDialog(card)
              .then(() => onCloseDrawer())
              .catch((err) => {
                setError(err instanceof Error ? err.message : '无法打开放弃确认。');
              })
              .finally(() => {
                inFlightRef.current = false;
                setBusy(false);
              });
          }}
        >
          放弃交付…
        </Button>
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
      </div>
    </article>
  );
}

export function ConflictTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onCloseDrawer,
}: TodoCardItemProps & { readonly card: ConflictInboxCard }): ReactElement {
  const askAgentResolveConflict = useInboxStore((s) => s.askAgentResolveConflict);
  const openReview = useInboxStore((s) => s.openReview);
  const openDropDialog = useInboxStore((s) => s.openDropDialog);
  const inFlightRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const meta = formatTargetContext(card, workspaceNameById);

  return (
    <article
      className="inbox-card inbox-card--attend"
      data-card-id={card.id}
      data-card-kind="conflict"
    >
      <div className="inbox-card-head">
        <span className="mark mark--attend" aria-label="阻塞需要你" />
        <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="inbox-card-title">
          {INBOX_KIND_SPECS.conflict.cardTitle} · {card.title}
        </span>
        <span className="chip chip--attend">{INBOX_KIND_SPECS.conflict.statusWord}</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div className="inbox-kv">
          <span>冲突文件</span>
          <b className="mono">{card.conflictFiles.join('、') || '未知文件'}</b>
        </div>
        <div className="inbox-kv">
          <span>集成分支</span>
          <b className="mono">
            {card.integrationBranch}
            {card.mainAhead > 0 ? `（main 已前进 ${card.mainAhead} 个提交）` : ''}
          </b>
        </div>
        <div className="inbox-note">
          存在冲突时不会自动合入 main；可让 agent 解冲突、复查差异或确认放弃交付。
        </div>
        {error !== null ? (
          <div className="fail-line" role="alert">
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}
      </div>

      <div className="inbox-card-foot">
        {card.channelId !== null ? (
          <Button
            size="sm"
            variant="primary"
            data-act="conflict-ask-agent"
            disabled={busy}
            loading={busy}
            onClick={() => {
              if (inFlightRef.current || busy) return;
              inFlightRef.current = true;
              setBusy(true);
              setError(null);
              void askAgentResolveConflict(card)
                .catch((err) => {
                  setError(err instanceof Error ? err.message : '发送解冲突请求失败，请重试。');
                })
                .finally(() => {
                  inFlightRef.current = false;
                  setBusy(false);
                });
            }}
          >
            让 agent 解冲突
          </Button>
        ) : null}
        <Button
          size="sm"
          data-act="conflict-review"
          disabled={busy || card.planId === null || card.workspaceId === null}
          onClick={() => {
            if (inFlightRef.current || busy) return;
            const app = useAppStore.getState();
            if (app.unsavedDraftSource !== null) {
              useInboxStore.getState().suspendDrawerForGuard();
              app.requestGuardedAction(() => {
                rememberNavigationOrigin();
                void openReview(card).catch((err) => {
                  useAppStore
                    .getState()
                    .pushNotification(
                      'error',
                      '无法打开冲突复查',
                      err instanceof Error ? err.message : '无法打开冲突复查。',
                    );
                });
              });
              return;
            }
            inFlightRef.current = true;
            setBusy(true);
            setError(null);
            rememberNavigationOrigin();
            void openReview(card)
              .then(() => onCloseDrawer())
              .catch((err) => {
                setError(err instanceof Error ? err.message : '无法打开冲突复查。');
              })
              .finally(() => {
                inFlightRef.current = false;
                setBusy(false);
              });
          }}
        >
          看冲突
        </Button>
        <Button
          size="sm"
          variant="danger"
          data-act="conflict-drop"
          disabled={busy || card.planId === null || card.workspaceId === null}
          onClick={() => {
            if (inFlightRef.current || busy) return;
            inFlightRef.current = true;
            setBusy(true);
            setError(null);
            void openDropDialog(card)
              .then(() => onCloseDrawer())
              .catch((err) => {
                setError(err instanceof Error ? err.message : '无法打开放弃确认。');
              })
              .finally(() => {
                inFlightRef.current = false;
                setBusy(false);
              });
          }}
        >
          放弃交付…
        </Button>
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
      </div>
    </article>
  );
}
