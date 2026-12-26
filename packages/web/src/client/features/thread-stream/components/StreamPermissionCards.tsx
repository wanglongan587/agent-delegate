import type {
  ExecutionPlan,
  PermissionDecision,
  PermissionRequestRecord,
  PlanDetailResponse,
  RosterAgent,
  Workspace,
} from '@agent-delegate/contracts';
import { AlertTriangle, ArrowRight, GitBranch, ShieldAlert } from 'lucide-react';
import { Fragment, type MutableRefObject, type ReactElement } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../../shared/lib/format-time.js';
import {
  derivePermissionImpact,
  derivePermissionPathCheck,
  formatTrustModeLabel,
} from '../../../shared/lib/inbox-model.js';
import { permissionCategoryLabel, planStatusWord } from '../../../shared/lib/status-dict.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import { requestInboxRefresh } from '../../../shared/state/inbox-bridge.js';
import { Button } from '../../../shared/ui/index.js';
import { PresenceMark } from '../../../shared/ui/PresenceMark.js';

interface StreamPermissionCardsProps {
  readonly channelPendingPermissions: readonly PermissionRequestRecord[];
  readonly channelNeedsActionItems: readonly {
    readonly id: string;
    readonly kind: string;
    readonly title?: string;
    readonly threadTitle?: string | null;
    readonly subtaskTitle?: string;
  }[];
  readonly permissionLifecycleById: Readonly<
    Record<string, { readonly status: string; readonly message?: string | null }>
  >;
  readonly resolvingPermIds: ReadonlySet<string>;
  readonly permStateById: Readonly<
    Record<string, { readonly message: string; readonly expired: boolean }>
  >;
  readonly highlightedPermissionId: string | null;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly channelWorkspace: Workspace | null;
  readonly activePlannerPlan: ExecutionPlan | null;
  readonly activePlannerPlanDetail: PlanDetailResponse | undefined;
  readonly planDetailsById: Readonly<Record<string, PlanDetailResponse>>;
  readonly permissionCardRefs: MutableRefObject<Map<string, HTMLElement>>;
  readonly handleResolvePermission: (requestId: string, decision: PermissionDecision) => Promise<void>;
  readonly openTodoDrawer: (cardId: string) => void;
}

export function StreamPermissionCards(props: StreamPermissionCardsProps): ReactElement {
  const {
    channelPendingPermissions,
    channelNeedsActionItems,
    permissionLifecycleById,
    resolvingPermIds,
    permStateById,
    highlightedPermissionId,
    rosterMap,
    channelWorkspace,
    activePlannerPlan,
    activePlannerPlanDetail,
    planDetailsById,
    permissionCardRefs,
    handleResolvePermission,
    openTodoDrawer,
  } = props;

  return (
    <Fragment>
            {channelPendingPermissions.map((req, permIdx) => {
              const reqId =
                typeof req.requestId === 'string' && req.requestId.length > 0
                  ? req.requestId
                  : typeof (req as unknown as { readonly id?: unknown }).id === 'string' &&
                      ((req as unknown as { readonly id: string }).id).length > 0
                    ? (req as unknown as { readonly id: string }).id
                    : `perm-fallback-${permIdx}`;
              const sharedLifecycle = permissionLifecycleById[reqId];
              const isResolving =
                resolvingPermIds.has(reqId) ||
                sharedLifecycle?.status === 'pending_submit';
              const isResolved = sharedLifecycle?.status === 'resolved';
              const permFeedback = permStateById[reqId];
              const isExpired =
                permFeedback?.expired === true || sharedLifecycle?.status === 'expired';
              const feedbackMessage =
                permFeedback?.message ??
                (sharedLifecycle?.status === 'expired'
                  ? (sharedLifecycle.message ??
                    '该权限请求已过期或已处理，不可重复操作。请刷新同步状态。')
                  : null);
              const linkedAgent =
                req.agentId !== null && req.agentId !== undefined
                  ? rosterMap.get(req.agentId)
                  : undefined;
              const agentLabel =
                req.agentId !== null && req.agentId !== undefined
                  ? (linkedAgent?.displayName ?? req.agentId)
                  : null;
              const trustModeLabel = formatTrustModeLabel(
                linkedAgent?.defaultTrustMode ?? channelWorkspace?.defaultTrustMode,
              );
              let linkedSubtask =
                req.subtaskId !== null && req.subtaskId !== undefined
                  ? activePlannerPlanDetail?.subtasks.find((s) => s.id === req.subtaskId)
                  : undefined;
              let linkedPlan: ExecutionPlan | undefined =
                linkedSubtask !== undefined && activePlannerPlan !== null
                  ? activePlannerPlan
                  : undefined;
              if (
                linkedSubtask === undefined &&
                req.subtaskId !== null &&
                req.subtaskId !== undefined
              ) {
                for (const detail of Object.values(planDetailsById)) {
                  const found = detail.subtasks.find((s) => s.id === req.subtaskId);
                  if (found !== undefined) {
                    linkedSubtask = found;
                    linkedPlan = detail.plan;
                    break;
                  }
                }
              }
              const targetPaths = req.targetPaths ?? [];
              const allowPaths = linkedSubtask !== undefined ? linkedSubtask.allowPaths : null;
              const pathCheck = derivePermissionPathCheck(
                targetPaths,
                allowPaths,
                channelWorkspace?.repoPath ?? null,
              );
              const impactText = derivePermissionImpact({
                targetPaths,
                command: req.command ?? null,
                repoPath: channelWorkspace?.repoPath ?? null,
              });
              const isTargeted = highlightedPermissionId === reqId;
              const disabledActions = isResolving || isExpired || isResolved;
              return (
                <section
                  key={reqId}
                  ref={(el) => {
                    if (el !== null) {
                      permissionCardRefs.current.set(reqId, el);
                    } else {
                      permissionCardRefs.current.delete(reqId);
                    }
                  }}
                  tabIndex={-1}
                  className={`perm-surface${isTargeted ? ' is-targeted' : ''}`}
                  data-request-id={reqId}
                  data-card-id={`permission:${reqId}`}
                  data-targeted={isTargeted ? 'true' : undefined}
                  aria-label={`权限请求：${req.toolName}`}
                >
                  <div className="row-between-wrap">
                    <div className="row-wrap">
                      <PresenceMark state="attend" />
                      <ShieldAlert size={14} strokeWidth={1.5} className="text-warning" />
                      <strong>需要权限审批：{req.toolName}</strong>
                      <span className="chip chip--attend">{permissionCategoryLabel(req.category)}</span>
                      {agentLabel ? <span className="chip">{agentLabel}</span> : null}
                      {isResolved ? <span className="chip">已处理</span> : null}
                      {isExpired ? <span className="chip">已失效</span> : null}
                    </div>
                    <time
                      className="muted mono text-xs"
                      dateTime={req.createdAt}
                      title={formatFullTimestamp(req.createdAt)}
                    >
                      {formatRelativeTime(req.createdAt)}
                    </time>
                  </div>
                  <div className="inbox-kv">
                    <span>实际请求</span>
                    <b>{req.description}</b>
                  </div>
                  <div className="inbox-kv">
                    <span>请求方</span>
                    <b>
                      {agentLabel !== null
                        ? trustModeLabel
                          ? `${agentLabel} · ${trustModeLabel}`
                          : agentLabel
                        : trustModeLabel
                          ? `未提供（工作区默认：${trustModeLabel}）`
                          : '未提供（后端未附带请求方标识）'}
                    </b>
                  </div>
                  {req.command ? <div className="perm-cmd">{req.command}</div> : null}
                  {targetPaths.length > 0 ? (
                    <div className="inbox-kv">
                      <span>目标路径</span>
                      <b className="mono">{targetPaths.join('、')}</b>
                    </div>
                  ) : null}
                  <div className="inbox-kv">
                    <span>影响范围</span>
                    <b>{impactText}</b>
                  </div>
                  {allowPaths !== null && allowPaths.length > 0 ? (
                    <div className="inbox-kv">
                      <span>子任务允许范围</span>
                      <b className="mono">{allowPaths.join('、')}</b>
                    </div>
                  ) : null}
                  {pathCheck !== null ? (
                    <div
                      className="why"
                      role="note"
                      data-outside={pathCheck.relation === 'outside_allow_paths' ? 'true' : 'false'}
                    >
                      路径检查：{pathCheck.summary}
                    </div>
                  ) : null}
                  {linkedPlan !== undefined ? (
                    <div className="inbox-note">
                      所属计划「{linkedPlan.title}」· {planStatusWord(linkedPlan.status)}
                    </div>
                  ) : null}
                  <div className="inbox-note">
                    授权后果：「仅允许本次」只批准当前这一项请求；「本会话允许」在本会话内可复用与本次授权范围匹配的请求，其他文件或操作仍可能需要确认，且不扩大子任务允许路径。
                  </div>
                  {feedbackMessage !== null ? (
                    <div className="fail-line" role="alert">
                      <span>{feedbackMessage}</span>
                      {isExpired ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void useAppStore.getState().refreshPendingPermissions();
                            void requestInboxRefresh();
                          }}
                        >
                          刷新
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="row-end">
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={disabledActions}
                      onClick={() => {
                        void handleResolvePermission(reqId, 'deny');
                      }}
                    >
                      拒绝
                    </Button>
                    {/* M2 D6（07 §4 S1 / §11.2 #18）：默认选择是「仅允许本次」；三选一保留（K6）。 */}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={disabledActions}
                      loading={isResolving}
                      onClick={() => {
                        void handleResolvePermission(reqId, 'allow_once');
                      }}
                    >
                      仅允许本次
                    </Button>
                    <Button
                      size="sm"
                      disabled={disabledActions}
                      onClick={() => {
                        void handleResolvePermission(reqId, 'allow_session');
                      }}
                    >
                      本会话允许（后续同类不再问）
                    </Button>
                  </div>
                </section>
              );
            })}

            {channelNeedsActionItems.map((card) => {
              const label =
                card.kind === 'conflict'
                  ? `合并冲突 · ${card.title}`
                  : card.kind === 'stalled'
                    ? `无进展 · ${card.threadTitle ?? '当前会话'}`
                    : card.kind === 'escape'
                      ? `越界写入 · ${card.subtaskTitle}`
                      : '需要你处理';
              return (
                <button
                  key={card.id}
                  type="button"
                  className="btn needs-action inbox-card--needs-action"
                  data-needs-action-kind={card.kind}
                  onClick={() => openTodoDrawer(card.id)}
                >
                  {card.kind === 'conflict' ? (
                    <GitBranch size={16} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                  ) : (
                    <AlertTriangle size={16} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                  )}
                  <span className="v6-needs-action-label">{label}</span>
                  <ArrowRight
                    size={15}
                    strokeWidth={1.7}
                    className="v6-needs-action-arrow"
                    aria-hidden="true"
                  />
                </button>
              );
            })}
    </Fragment>
  );
}
