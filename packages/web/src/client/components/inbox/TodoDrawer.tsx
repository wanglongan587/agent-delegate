import type { PermissionDecision } from '@agent-delegate/contracts';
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
  RotateCcw,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../shared/lib/format-time.js';
import {
  INBOX_BLOCKING_PROMISES,
  INBOX_KIND_SPECS,
  INBOX_LATER_PROMISES,
  INBOX_PROMISES,
  isInboxKind,
} from '../../shared/lib/inbox-kinds.js';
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
} from '../../shared/lib/inbox-model.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { isExpiredOrStaleError, useInboxStore } from '../../stores/inbox-store.js';
import {
  createNewRoom,
  createNewThread,
  rememberNavigationOrigin,
} from '../../stores/ui-actions.js';
import { Button, Drawer } from '../../shared/ui/index.js';
import { PresenceMark } from '../../shared/ui/PresenceMark.js';
import type { ConfirmAction } from './inbox-desk-helpers.js';
import { InboxConfirmDialog } from './InboxConfirmDialog.js';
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

function describeStaleCardId(cardId: string): string {
  const colonIdx = cardId.indexOf(':');
  const prefix = colonIdx > 0 ? cardId.slice(0, colonIdx) : '';
  if (isInboxKind(prefix)) {
    return `该${INBOX_KIND_SPECS[prefix].cardTitle}已不在当前待处理列表中`;
  }
  return '该待办事项已不在当前待处理列表中';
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

function runGuardedFromDrawer(action: () => void): void {
  const app = useAppStore.getState();
  const inbox = useInboxStore.getState();
  if (app.unsavedDraftSource !== null) {
    inbox.suspendDrawerForGuard();
    app.requestGuardedAction(action);
    return;
  }
  app.requestGuardedAction(() => {
    inbox.closeTodoDrawer();
    action();
  });
}

interface CardItemProps {
  readonly card: InboxCard;
  readonly workspaceNameById: ReadonlyMap<string, string>;
  readonly onNavigateThread: (channelId: string, workspaceId: string | null) => void;
  readonly onNavigateSubtask: (subtaskId: string, planId?: string | null) => void;
  readonly onCloseDrawer: () => void;
  readonly onRequestConfirm: (action: ConfirmAction) => void;
  readonly externalError?: string | null;
  readonly onClearExternalError?: (cardId: string) => void;
}

function PermissionTodoCard({
  card,
  workspaceNameById,
  onRequestConfirm,
  externalError = null,
  onClearExternalError,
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
  const error =
    localError ??
    externalError ??
    (expired
      ? (lifecycle?.message ?? '该权限请求已过期或已在其他位置处理，不可重复操作。请刷新同步状态。')
      : null);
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
  const redundantImpactText =
    card.targetPaths.length > 0 ? `目标路径：${card.targetPaths.join('、')}` : null;
  const showImpactRow =
    card.targetPaths.length === 0 || card.impact !== redundantImpactText;

  async function decide(decision: Exclude<PermissionDecision, 'allow_session'>): Promise<void> {
    if (inFlightRef.current || disabledActions) {
      return;
    }
    inFlightRef.current = true;
    setLocalBusy(true);
    setLocalError(null);
    onClearExternalError?.(card.id);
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
        <span className="inbox-card-title">
          {INBOX_KIND_SPECS.permission.cardTitle} · {card.toolName}
        </span>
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
          <div className="cmd mono" data-testid="todo-perm-cmd">
            $ {card.command}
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
        {showImpactRow ? (
          <div className="inbox-kv">
            <span>影响范围</span>
            <b>{card.impact}</b>
          </div>
        ) : null}
        {pathCheck !== null ? (
          <div
            className="why"
            data-outside={pathCheck.relation === 'outside_allow_paths' ? 'true' : 'false'}
            role="note"
          >
            路径检查：{pathCheck.summary}
          </div>
        ) : null}
        <div className="inbox-note">
          {card.planStatusWord !== null
            ? `所属计划${card.planTitle ? `「${card.planTitle}」` : ''}当前状态：${card.planStatusWord}。`
            : ''}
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
            onRequestConfirm({ kind: 'session', card });
          }}
        >
          本会话允许…
        </Button>
        {card.channelId !== null ? (
          <Button
            size="sm"
            variant="ghost"
            data-act="open-thread"
            onClick={() => {
              runGuardedFromDrawer(() => {
                rememberNavigationOrigin();
                focusStreamCard({
                  cardId: card.id,
                  requestId: card.requestId,
                  channelId: card.channelId!,
                });
                useInboxStore.getState().openThread(card.channelId!, card.workspaceId);
              });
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
}: CardItemProps & { readonly card: PlanInboxCard }): ReactElement {
  const approvePlan = useInboxStore((s) => s.approvePlan);
  const cancelPlan = useInboxStore((s) => s.cancelPlan);
  const requestPlanAdjust = useInboxStore((s) => s.requestPlanAdjust);
  const refresh = useInboxStore((s) => s.refresh);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const inFlightRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [autoApproveBusy, setAutoApproveBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  const [dirtyConflict, setDirtyConflict] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const meta = formatTargetContext(card, workspaceNameById);
  const linkedChannel =
    card.channelId !== null
      ? Object.values(channelsByWorkspace)
          .flat()
          .find((c) => c.id === card.channelId)
      : undefined;
  const autoApproveEnabled = Boolean(
    linkedChannel?.autoApprovePlans ?? card.autoApprovePlans ?? false,
  );

  async function toggleAutoApprove(enabled: boolean): Promise<void> {
    if (card.channelId === null || autoApproveBusy || busy || expired) {
      return;
    }
    setAutoApproveBusy(true);
    setError(null);
    try {
      await updateChannel(card.channelId, { autoApprovePlans: enabled });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '更新自动批准设置失败，请重试。';
      setError(msg);
      pushNotification('error', '更新自动批准失败', msg);
    } finally {
      setAutoApproveBusy(false);
    }
  }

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
        <span className="inbox-card-title">
          {INBOX_KIND_SPECS.plan.cardTitle} · {card.title}
        </span>
        <span className="chip chip--attend">{INBOX_KIND_SPECS.plan.statusWord}</span>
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
        {card.channelId !== null ? (
          <label className="checkbox-label">
            <input
              type="checkbox"
              data-act="plan-auto-approve"
              checked={autoApproveEnabled}
              disabled={busy || autoApproveBusy || expired}
              onChange={(e) => {
                void toggleAutoApprove(e.target.checked);
              }}
            />
            <span>本会话后续计划自动批准执行</span>
          </label>
        ) : null}
        <div className="inbox-note">
          批准后将按分工创建隔离工作树并派发子任务；取消会回收工作树，main 不会被改动。
        </div>
        {dirtyConflict ? (
          <div className="why" role="alert">
            <div>工作区存在未提交改动，请选择工作树基线（原工作区不会改动）：</div>
            <div className="inbox-note">
              纯净 HEAD 基线不带入未提交改动；快照基线会复制当前未提交改动进入集成工作树。
            </div>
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
                runGuardedFromDrawer(() => {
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
                variant="ghost"
                data-act="plan-cancel-abort"
                disabled={busy}
                onClick={() => setConfirmCancel(false)}
              >
                保留
              </Button>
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
            </span>
          ) : (
            <Button
              size="sm"
              variant="danger"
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
            非阻塞提醒：可向当前回合插话补充指令、确认停止，或暂缓 30 分钟（运行结束或恢复输出会自动解除）。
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
        <span className="inbox-card-title">
          {INBOX_KIND_SPECS.escape.cardTitle} · {card.subtaskTitle}
        </span>
        <span className="chip">{INBOX_KIND_SPECS.escape.statusWord}</span>
        {meta ? <span className="meta-line muted">{meta}</span> : null}
      </div>

      <div className="inbox-card-body">
        <div>
          事后事实：{card.adapterLabel ?? '该引擎'}不支持在越界写入前挂起等待批准，以下路径改动<strong>已经发生</strong>。该子任务已判失败，改动未合入主分支。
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
      if (!(cardId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[cardId];
      return next;
    });
  };

  const handleConfirmAccept = (): void => {
    const action = confirmAction;
    setConfirmAction(null);
    if (action === null) {
      return;
    }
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
      focusedCardId !== null
        ? (model.cards.find((c) => c.id === focusedCardId) ?? null)
        : null,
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
                onClick={() => handleNavigateThread(row.channelId!, row.workspaceId ?? null)}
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

  const showCoverageNotice =
    activeRunsCoverage !== null &&
    !activeRunsCoverage.complete &&
    activeRunsCoverage.reason !== null;
  const showLaterSection = model.later.length > 0 || activeSnoozedCardIds.length > 0;
  const showRunningSection = model.running.length > 0 || showCoverageNotice;

  return (
    <Drawer
      open={open}
      onClose={closeTodoDrawer}
      title={title}
      subtitle={subtitle}
      width={560}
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
                runGuardedFromDrawer(() => {
                  createNewThread();
                });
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
                runGuardedFromDrawer(() => {
                  createNewRoom();
                });
              }}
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
                {describeStaleCardId(focusedCardId)}，可能已经过期、完成或被其他操作关闭。不会借用当前会话代为处理。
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
                      onClick={() => {
                        void refresh();
                      }}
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
                      onClick={() => {
                        void refresh();
                      }}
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
                    以下 {INBOX_LATER_PROMISES.length} 类不打断你，仅在「稍后查看」提示（共 {INBOX_PROMISES.length} 类）：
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
                  <div className="run-strip">{model.running.map(renderRunningRow)}</div>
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
