import type { PermissionDecision } from '@agent-delegate/contracts';
import { AlertTriangle, ArrowUpRight, Check, RefreshCw, ShieldAlert } from 'lucide-react';
import { type ReactElement, useRef, useState } from 'react';
import { INBOX_KIND_SPECS, isInboxKind } from '../../shared/lib/inbox-kinds.js';
import {
  derivePermissionPathCheck,
  formatTrustModeLabel,
  type InboxCard,
  type PermissionInboxCard,
  type PlanInboxCard,
} from '../../shared/lib/inbox-model.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { rememberNavigationOrigin } from '../../shared/state/navigation-origin.js';
import { Button } from '../../shared/ui/index.js';
import { useChatStore } from '../../features/thread-stream/model.js';
import type { ConfirmAction } from './inbox-desk-helpers.js';
import { isExpiredOrStaleError, useInboxStore } from './inbox-store.js';

export function describeStaleCardId(cardId: string): string {
  const colonIdx = cardId.indexOf(':');
  const prefix = colonIdx > 0 ? cardId.slice(0, colonIdx) : '';
  if (isInboxKind(prefix)) {
    return `该${INBOX_KIND_SPECS[prefix].cardTitle}已不在当前待处理列表中`;
  }
  return '该待办事项已不在当前待处理列表中';
}

export function formatTargetContext(
  card: InboxCard,
  workspaceNameById: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [];
  if (card.workspaceId !== null) {
    const wsName = workspaceNameById.get(card.workspaceId);
    if (wsName !== undefined) parts.push(wsName);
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

export function runGuardedFromDrawer(action: () => void): void {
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

export interface TodoCardItemProps {
  readonly card: InboxCard;
  readonly workspaceNameById: ReadonlyMap<string, string>;
  readonly onNavigateThread: (channelId: string, workspaceId: string | null) => void;
  readonly onNavigateSubtask: (subtaskId: string, planId?: string | null) => void;
  readonly onCloseDrawer: () => void;
  readonly onRequestConfirm: (action: ConfirmAction) => void;
  readonly externalError?: string | null;
  readonly onClearExternalError?: (cardId: string) => void;
}

export function PermissionTodoCard({
  card,
  workspaceNameById,
  onRequestConfirm,
  externalError = null,
  onClearExternalError,
}: TodoCardItemProps & { readonly card: PermissionInboxCard }): ReactElement {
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
    card.workspaceId !== null ? (workspaces.find((w) => w.id === card.workspaceId) ?? null) : null;
  const repoPath = linkedWorkspace?.repoPath ?? null;
  const effectiveTrustModeLabel =
    card.trustModeLabel ?? formatTrustModeLabel(linkedWorkspace?.defaultTrustMode);
  const pathCheck = derivePermissionPathCheck(card.targetPaths, card.allowPaths, repoPath);
  const redundantImpactText =
    card.targetPaths.length > 0 ? `目标路径：${card.targetPaths.join('、')}` : null;
  const showImpactRow = card.targetPaths.length === 0 || card.impact !== redundantImpactText;

  async function decide(decision: Exclude<PermissionDecision, 'allow_session'>): Promise<void> {
    if (inFlightRef.current || disabledActions) return;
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
              <Button size="sm" variant="ghost" onClick={() => void refresh()}>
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
          onClick={() => void decide('deny')}
        >
          拒绝
        </Button>
        <Button
          size="sm"
          variant="primary"
          data-act="perm-allow-once"
          disabled={disabledActions}
          loading={busy}
          onClick={() => void decide('allow_once')}
        >
          仅允许本次
        </Button>
        <Button
          size="sm"
          data-act="perm-allow-session"
          disabled={disabledActions}
          onClick={() => onRequestConfirm({ kind: 'session', card })}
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

export function PlanTodoCard({
  card,
  workspaceNameById,
  onNavigateThread,
}: TodoCardItemProps & { readonly card: PlanInboxCard }): ReactElement {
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
    if (card.channelId === null || autoApproveBusy || busy || expired) return;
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
    if (card.planId === null || inFlightRef.current || busy || expired) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const outcome = await approvePlan(card.planId, baselineMode);
      setDirtyConflict(!outcome.ok);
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
    if (card.planId === null || inFlightRef.current || busy || expired) return;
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
              onChange={(e) => void toggleAutoApprove(e.target.checked)}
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
                onClick={() => void runApprove('clean_head')}
              >
                使用纯净 HEAD 基线
              </Button>
              <Button
                size="sm"
                data-act="plan-baseline-dirty"
                disabled={busy}
                onClick={() => void runApprove('dirty_snapshot')}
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
              <Button size="sm" variant="ghost" onClick={() => void refresh()}>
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
            onClick={() => void runApprove()}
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
                onClick={() => void runCancel()}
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
