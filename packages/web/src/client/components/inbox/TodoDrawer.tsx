import type { PermissionDecision } from '@agent-delegate/shared';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  Clock,
  Expand,
  GitMerge,
  MessageSquarePlus,
  RefreshCw,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { INBOX_PROMISES } from '../../lib/inbox-kinds.js';
import {
  derivePermissionPathCheck,
  formatTrustModeLabel,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  type EscapeInboxCard,
  type InboxCard,
  type PermissionInboxCard,
  type PlanInboxCard,
  type RunningRow,
  type StalledInboxCard,
} from '../../lib/inbox-model.js';
import { useAppStore } from '../../stores/app-store.js';
import { isExpiredOrStaleError, useInboxStore } from '../../stores/inbox-store.js';
import {
  createNewRoom,
  createNewThread,
  rememberNavigationOrigin,
} from '../../stores/ui-actions.js';
import { Button, Drawer } from '../ui/index.js';
import { PresenceMark } from '../ui/PresenceMark.js';
import { SteerInline, StopInline } from './SteerInline.js';

function formatElapsed(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  if (mins < 1) {
    return '不到 1 分钟';
  }
  if (mins < 60) {
    return `${mins} 分钟`;
  }
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hours} 小时` : `${hours} 小时 ${rem} 分钟`;
}

function formatClock(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    return iso;
  }
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatTargetContext(
  card: InboxCard,
  workspaceNameById: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [];
  if (card.workspaceId !== null) {
    const wsName = workspaceNameById.get(card.workspaceId);
    if (wsName !== undefined) {
      parts.push(wsName);
    }
  }
  if (card.threadTitle !== null && card.threadTitle.trim().length > 0) {
    parts.push(card.threadTitle);
  } else if (card.channelId === null) {
    parts.push('无关联会话');
  }
  if (card.agentLabel !== null && card.agentLabel.trim().length > 0) {
    parts.push(card.agentLabel);
  }
  return parts.join(' · ');
}

interface CardItemProps {
  readonly card: InboxCard;
  readonly workspaceNameById: ReadonlyMap<string, string>;
  readonly onNavigateThread: (channelId: string, workspaceId: string | null) => void;
  readonly onNavigateSubtask: (subtaskId: string, planId?: string | null) => void;
  readonly onCloseDrawer: () => void;
}

function PermissionTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
}: CardItemProps & { readonly card: PermissionInboxCard }): ReactElement {
  const resolvePermission = useInboxStore((s) => s.resolvePermission);
  const refresh = useInboxStore((s) => s.refresh);
  const focusStreamCard = useInboxStore((s) => s.focusStreamCard);
  const lifecycle = useInboxStore((s) => s.permissionLifecycleById[card.requestId]);
  const workspaces = useAppStore((s) => s.workspaces);
  const inFlightRef = useRef(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const busy = localBusy || lifecycle?.status === 'pending_submit';
  const resolved = lifecycle?.status === 'resolved';
  const expired = lifecycle?.status === 'expired';
  const error = localError ?? (expired ? (lifecycle?.message ?? '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。') : null);
  const disabledActions = busy || expired || resolved;

  const meta = formatTargetContext(card, workspaceNameById);
  const linkedWorkspace =
    card.workspaceId !== null
      ? (workspaces.find((w) => w.id === card.workspaceId) ?? null)
      : null;
  const repoPath = linkedWorkspace?.repoPath ?? null;
  const effectiveTrustModeLabel =
    card.trustModeLabel ?? formatTrustModeLabel(linkedWorkspace?.defaultTrustMode);
  const pathCheck = derivePermissionPathCheck(card.targetPaths, card.allowPaths, repoPath);

  async function decide(decision: PermissionDecision): Promise<void> {
    if (inFlightRef.current || disabledActions) {
      return;
    }
    inFlightRef.current = true;
    setLocalBusy(true);
    setLocalError(null);
    try {
      await resolvePermission(card.requestId, decision);
    } catch (err) {
      if (isExpiredOrStaleError(err)) {
        setLocalError('该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。');
      } else {
        setLocalError(err instanceof Error ? err.message : '权限审批失败，请稍后重试。');
      }
    } finally {
      inFlightRef.current = false;
      setLocalBusy(false);
    }
  }

  return (
    <article
      className="inbox-card inbox-card--attend"
      data-card-id={card.id}
      data-card-kind="permission"
    >
      <div className="inbox-card-head">
        <span className="mark mark--attend" aria-label="阻塞需要你" />
        <ShieldAlert size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="inbox-card-title">权限审批 · {card.toolName}</span>
        <span className="chip chip--attend">{card.categoryLabel}</span>
        {resolved ? <span className="chip">已处理</span> : null}
        {expired ? <span className="chip">已失效</span> : null}
        {card.channelId === null ? (
          <span className="chip" data-testid="todo-no-channel-badge">
            无关联会话 · 在此处理
          </span>
        ) : null}
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div className="inbox-kv">
          <span>实际请求</span>
          <b>{card.what}</b>
        </div>
        <div className="inbox-kv">
          <span>请求方</span>
          <b>
            {card.agentLabel !== null
              ? effectiveTrustModeLabel
                ? `${card.agentLabel} · ${effectiveTrustModeLabel}`
                : card.agentLabel
              : effectiveTrustModeLabel
                ? `未提供（工作区默认：${effectiveTrustModeLabel}）`
                : '未提供（后端未附带请求方标识）'}
          </b>
        </div>
        {card.command !== null ? (
          <div className="inbox-kv">
            <span>执行命令</span>
            <b className="mono">{card.command}</b>
          </div>
        ) : null}
        {card.targetPaths.length > 0 ? (
          <div className="inbox-kv">
            <span>目标路径</span>
            <b className="mono">{card.targetPaths.join('、')}</b>
          </div>
        ) : null}
        {card.allowPaths !== null && card.allowPaths.length > 0 ? (
          <div className="inbox-kv">
            <span>子任务允许范围</span>
            <b className="mono">{card.allowPaths.join('、')}</b>
          </div>
        ) : null}
        <div className="inbox-kv">
          <span>影响范围</span>
          <b>{card.impact}</b>
        </div>
        {pathCheck !== null ? (
          <div className="why" role="note">
            路径检查：{pathCheck.summary}
          </div>
        ) : null}
        <div className="inbox-note">
          授权后果：「仅允许本次」只批准当前这一项请求；「本会话允许」在本会话内可复用与本次授权范围匹配的请求，其他文件或操作仍可能需要确认，且不扩大子任务允许路径。
        </div>
        {error !== null ? (
          <div className="fail-line" role="alert">
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{error}</span>
            {expired ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  void refresh();
                }}
              >
                <RefreshCw size={13} strokeWidth={1.6} />
                <span>刷新</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="inbox-card-foot">
        <Button
          size="sm"
          variant="danger"
          data-act="perm-deny"
          disabled={disabledActions}
          onClick={() => {
            void decide('deny');
          }}
        >
          拒绝
        </Button>
        <Button
          size="sm"
          variant="primary"
          data-act="perm-allow-once"
          disabled={disabledActions}
          loading={busy}
          onClick={() => {
            void decide('allow_once');
          }}
        >
          仅允许本次
        </Button>
        <Button
          size="sm"
          data-act="perm-allow-session"
          disabled={disabledActions}
          onClick={() => {
            void decide('allow_session');
          }}
        >
          本会话允许
        </Button>
        {card.channelId !== null ? (
          <Button
            size="sm"
            variant="ghost"
            data-act="open-thread"
            onClick={() => {
              focusStreamCard({
                cardId: card.id,
                requestId: card.requestId,
                channelId: card.channelId!,
              });
              onNavigateThread(card.channelId!, card.workspaceId);
            }}
          >
            <ArrowUpRight size={13} strokeWidth={1.6} />
            <span>前往会话</span>
          </Button>
        ) : null}
      </div>
    </article>
  );
}

function PlanTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onCloseDrawer,
}: CardItemProps & { readonly card: PlanInboxCard }): ReactElement {
  const approvePlan = useInboxStore((s) => s.approvePlan);
  const cancelPlan = useInboxStore((s) => s.cancelPlan);
  const requestPlanAdjust = useInboxStore((s) => s.requestPlanAdjust);
  const refresh = useInboxStore((s) => s.refresh);
  const inFlightRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  const [dirtyConflict, setDirtyConflict] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const meta = formatTargetContext(card, workspaceNameById);

  async function runApprove(baselineMode?: 'clean_head' | 'dirty_snapshot'): Promise<void> {
    if (card.planId === null || inFlightRef.current || busy || expired) {
      return;
    }
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const outcome = await approvePlan(card.planId, baselineMode);
      if (!outcome.ok) {
        setDirtyConflict(true);
      } else {
        setDirtyConflict(false);
      }
    } catch (err) {
      if (isExpiredOrStaleError(err)) {
        setExpired(true);
        setError('该计划状态已变化或已处理，不可重复审批。请刷新同步状态。');
      } else {
        setError(err instanceof Error ? err.message : '批准计划失败，请重试。');
      }
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  }

  async function runCancel(): Promise<void> {
    if (card.planId === null || inFlightRef.current || busy || expired) {
      return;
    }
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await cancelPlan(card.planId);
      setConfirmCancel(false);
    } catch (err) {
      if (isExpiredOrStaleError(err)) {
        setExpired(true);
        setConfirmCancel(false);
        setError('该计划状态已变化或已处理，不可重复取消。请刷新同步状态。');
      } else {
        setError(err instanceof Error ? err.message : '取消计划失败，请重试。');
      }
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  }

  return (
    <article className="inbox-card inbox-card--attend" data-card-id={card.id} data-card-kind="plan">
      <div className="inbox-card-head">
        <span className="mark mark--attend" aria-label="阻塞需要你" />
        <span className="inbox-card-title">计划审批 · {card.title}</span>
        <span className="chip chip--attend">待批准</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        {card.summary ? <div>{card.summary}</div> : null}
        {card.steps.length > 0 ? (
          <div className="plan-mini">
            {card.steps.map((step) => (
              <div key={step.subtaskId} className="plan-mini-row">
                <span className="plan-mini-agent">{step.agentLabel ?? '待指派'}</span>
                <span className="plan-mini-title">{step.title}</span>
                <span className="mono muted">
                  {step.allowPaths.length > 0 ? step.allowPaths.join('、') : '未限定路径'}
                </span>
                <span className="mono muted">{step.verifyCommand ?? '未设验证命令'}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="inbox-note">
          批准后将按分工创建隔离工作树并派发子任务；取消会回收工作树，main 不会被改动。
        </div>
        {dirtyConflict ? (
          <div className="why" role="alert">
            <div>工作区存在未提交改动，请选择工作树基线：</div>
            <div className="inbox-card-foot">
              <Button
                size="sm"
                data-act="plan-baseline-clean"
                disabled={busy}
                onClick={() => {
                  void runApprove('clean_head');
                }}
              >
                使用纯净 HEAD 基线
              </Button>
              <Button
                size="sm"
                variant="primary"
                data-act="plan-baseline-dirty"
                disabled={busy}
                onClick={() => {
                  void runApprove('dirty_snapshot');
                }}
              >
                使用当前改动快照基线
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setDirtyConflict(false)}
              >
                取消
              </Button>
            </div>
          </div>
        ) : null}
        {error !== null ? (
          <div className="fail-line" role="alert">
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{error}</span>
            {expired ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  void refresh();
                }}
              >
                <RefreshCw size={13} strokeWidth={1.6} />
                <span>刷新</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {!dirtyConflict ? (
        <div className="inbox-card-foot">
          <Button
            size="sm"
            variant="primary"
            data-act="plan-approve"
            disabled={busy || expired || card.planId === null}
            loading={busy}
            onClick={() => {
              void runApprove();
            }}
          >
            <Check size={13} strokeWidth={1.6} />
            <span>批准执行</span>
          </Button>
          {card.channelId !== null ? (
            <Button
              size="sm"
              data-act="plan-adjust"
              disabled={busy}
              onClick={() => {
                onCloseDrawer();
                useAppStore.getState().requestGuardedAction(() => {
                  rememberNavigationOrigin();
                  requestPlanAdjust(card);
                });
              }}
            >
              要求调整
            </Button>
          ) : null}
          {confirmCancel ? (
            <span className="inbox-confirm" role="alert">
              <span>取消后将回收工作树，main 不受影响。</span>
              <Button
                size="sm"
                variant="danger"
                data-act="plan-cancel-confirm"
                disabled={busy}
                onClick={() => {
                  void runCancel();
                }}
              >
                确认取消
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-act="plan-cancel-abort"
                disabled={busy}
                onClick={() => setConfirmCancel(false)}
              >
                保留
              </Button>
            </span>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              data-act="plan-cancel-open"
              disabled={busy || expired || card.planId === null}
              onClick={() => setConfirmCancel(true)}
            >
              取消计划
            </Button>
          )}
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
      ) : null}
    </article>
  );
}

function DeliveryTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onCloseDrawer,
}: CardItemProps & { readonly card: DeliveryInboxCard }): ReactElement {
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
        <span className="inbox-card-title">交付验收 · {card.title}</span>
        <span className="chip chip--attend">待验收</span>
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
            if (useAppStore.getState().unsavedDraftSource !== null) {
              onCloseDrawer();
              useAppStore.getState().requestGuardedAction(() => {
                rememberNavigationOrigin();
                void openReview(card).catch((err) => {
                  useAppStore.getState().pushNotification(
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

function ConflictTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onCloseDrawer,
}: CardItemProps & { readonly card: ConflictInboxCard }): ReactElement {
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
        <span className="inbox-card-title">合入冲突 · {card.title}</span>
        <span className="chip chip--attend">有冲突</span>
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
            if (useAppStore.getState().unsavedDraftSource !== null) {
              onCloseDrawer();
              useAppStore.getState().requestGuardedAction(() => {
                rememberNavigationOrigin();
                void openReview(card).catch((err) => {
                  useAppStore.getState().pushNotification(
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

function StalledTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
  onNavigateSubtask,
}: CardItemProps & { readonly card: StalledInboxCard }): ReactElement {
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
    >
      <div className="inbox-card-head">
        <Clock size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="inbox-card-title">
          无进展 · 已 {card.idleMinutes} 分钟没有输出
        </span>
        <span className="chip">稍后查看</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div className="inbox-kv">
          <span>最后输出</span>
          <b className="mono">{formatClock(card.lastOutputAt)}</b>
        </div>
        <div className="inbox-kv">
          <span>运行标识</span>
          <b className="mono">{card.runId}</b>
        </div>
        {card.channelId === null ? (
          <div className="inbox-note" data-testid="stalled-no-channel-note">
            该运行没有关联可操作会话，无法直接插话或停止；可刷新状态或查看关联子任务。
          </div>
        ) : (
          <div className="inbox-note">
            非阻塞提醒：可向当前回合插话补充指令、确认停止或稍后查看。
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
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void refresh();
            }}
          >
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
          稍后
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
}: CardItemProps & { readonly card: EscapeInboxCard }): ReactElement {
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
        <span className="inbox-card-title">越界已放行 · {card.subtaskTitle}</span>
        <span className="chip">事后事实</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div>
          该引擎不支持在越界写入前挂起等待批准，以下路径改动<strong>已经发生</strong>。该子任务已判失败，改动未合入主分支。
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
        <Button
          size="sm"
          variant="ghost"
          data-act="escape-ack"
          onClick={() => dismiss(card.id)}
        >
          知道了
        </Button>
      </div>
    </article>
  );
}

function renderTodoCard(props: CardItemProps): ReactElement {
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

export function TodoDrawer(): ReactElement | null {
  const open = useInboxStore((s) => s.drawerOpen);
  const focusedCardId = useInboxStore((s) => s.focusedCardId);
  const model = useInboxStore((s) => s.model);
  const loading = useInboxStore((s) => s.loading);
  const error = useInboxStore((s) => s.error);
  const brief = useInboxStore((s) => s.brief);
  const closeTodoDrawer = useInboxStore((s) => s.closeTodoDrawer);
  const openTodoDrawer = useInboxStore((s) => s.openTodoDrawer);
  const refresh = useInboxStore((s) => s.refresh);
  const tick = useInboxStore((s) => s.tick);
  const dismissBrief = useInboxStore((s) => s.dismissBrief);
  const steer = useInboxStore((s) => s.steer);
  const stop = useInboxStore((s) => s.stop);
  const openThread = useInboxStore((s) => s.openThread);
  const openSubtask = useInboxStore((s) => s.openSubtask);

  const workspaces = useAppStore((s) => s.workspaces);
  const canCreate = workspaces.length > 0;

  const workspaceNameById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws.name])),
    [workspaces],
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    const timer = setInterval(() => {
      tick();
    }, 30_000);
    return () => clearInterval(timer);
  }, [open, tick]);

  const focusedCard = useMemo(
    () =>
      focusedCardId !== null
        ? (model.cards.find((c) => c.id === focusedCardId) ?? null)
        : null,
    [focusedCardId, model.cards],
  );

  function handleNavigateThread(channelId: string, workspaceId: string | null): void {
    closeTodoDrawer();
    useAppStore.getState().requestGuardedAction(() => {
      rememberNavigationOrigin();
      openThread(channelId, workspaceId);
    });
  }

  function handleNavigateSubtask(subtaskId: string, planId?: string | null): void {
    closeTodoDrawer();
    useAppStore.getState().requestGuardedAction(() => {
      openSubtask(subtaskId, planId);
    });
  }

  function renderRunningRow(row: RunningRow): ReactElement {
    return (
      <div
        key={row.id}
        className={`run-row${row.stalled ? ' run-row--stalled' : ''}`}
        data-running-id={row.id}
      >
        <PresenceMark state="run" />
        <span className="run-agent">{row.agentLabel}</span>
        <span className="muted">·</span>
        <span className="truncate">{row.threadTitle}</span>
        <span className="run-verb">{row.verb}</span>
        <span className="mono muted shrink-0">{formatElapsed(row.elapsedMs)}</span>
        <div className="todo-run-actions">
          {row.channelId !== null ? (
            <>
              <SteerInline channelId={row.channelId} onSteer={steer} />
              <StopInline channelId={row.channelId} onStop={stop} />
              <Button
                size="sm"
                variant="ghost"
                data-act="running-open-thread"
                onClick={() => handleNavigateThread(row.channelId!, null)}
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
              onClick={() => handleNavigateSubtask(row.subtaskId!, row.planId)}
            >
              看子任务
            </Button>
          ) : null}
        </div>
      </div>
    );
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

  return (
    <Drawer
      open={open}
      onClose={closeTodoDrawer}
      title={title}
      subtitle={subtitle}
      width={680}
    >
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
              onClick={() => {
                void refresh();
              }}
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
              onClick={() => {
                closeTodoDrawer();
                createNewThread();
              }}
            >
              <MessageSquarePlus size={13} strokeWidth={1.6} />
              <span>新对话</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-act="todo-new-room"
              disabled={!canCreate}
              onClick={() => {
                closeTodoDrawer();
                createNewRoom();
              }}
            >
              <Users size={13} strokeWidth={1.6} />
              <span>新圆桌</span>
            </Button>
          </div>
        </div>

        {error !== null ? (
          <div className="inbox-error" role="alert" data-testid="todo-error-bar">
            <span>加载待办失败：{error}</span>
            <Button
              size="sm"
              data-act="todo-retry"
              onClick={() => {
                void refresh();
              }}
            >
              重试
            </Button>
          </div>
        ) : null}

        {brief !== null && brief.lines.length > 0 ? (
          <section className="inbox-brief" aria-label="离开返回简报" data-testid="todo-brief">
            <div className="todo-brief-head">
              <strong>你离开 {brief.awayMinutes} 分钟期间的变化</strong>
              <Button
                size="sm"
                variant="ghost"
                data-act="brief-dismiss"
                onClick={dismissBrief}
              >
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
                })}
              </div>
            </section>
          ) : (
            <section className="inbox-empty" role="status" data-testid="todo-stale-state">
              <h2>该事项已失效或已处理</h2>
              <p className="muted">
                目标编号 <span className="mono">{focusedCardId}</span> 不在当前待处理列表中，可能已经过期、完成或被其他操作关闭。不会借用当前会话代为处理。
              </p>
              <div className="inbox-card-foot">
                <Button
                  size="sm"
                  data-act="stale-refresh"
                  loading={loading}
                  onClick={() => {
                    void refresh();
                  }}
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
                      })}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="inbox-empty" data-testid="todo-empty-blocking">
                  <h2>当前没有阻塞你的事项</h2>
                  <p className="muted">只在以下六类情况出现时才会通知你：</p>
                  <ul className="inbox-promises">
                    {INBOX_PROMISES.map((p) => (
                      <li key={p.kind} data-promise-kind={p.kind}>
                        {p.text}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <section className="inbox-section" aria-label="后台运行" data-section="running">
              <div className="inbox-section-head">
                <h2>后台运行</h2>
                <span className="muted mono">{model.running.length}</span>
              </div>
              {model.running.length > 0 ? (
                <div className="run-strip">{model.running.map(renderRunningRow)}</div>
              ) : (
                <div className="inbox-running-empty">当前没有正在后台运行的回合。</div>
              )}
            </section>

            <section className="inbox-section" aria-label="稍后查看" data-section="later">
              <div className="inbox-section-head">
                <h2>稍后查看</h2>
                <span className="muted mono">{model.later.length}</span>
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
                      })}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="inbox-running-empty">当前没有非阻塞提醒事项。</div>
              )}
            </section>
          </>
        )}
      </div>
    </Drawer>
  );
}
