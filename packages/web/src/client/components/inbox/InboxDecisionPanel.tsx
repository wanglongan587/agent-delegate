import type { PermissionDecision, Workspace } from '@agent-delegate/contracts';
import {
  AlertTriangle,
  Check,
  Copy,
  Expand,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Lock,
  RefreshCw,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import type { ReactElement } from 'react';
import { formatRelativeTime } from '../../shared/lib/format-time.js';
import {
  deriveBlockedReasonFallback,
  derivePermissionConsequence,
  derivePermissionPathCheck,
  formatTrustModeLabel,
  permissionWhatRepeatsCommand,
  type ConflictInboxCard,
  type DeliveryInboxCard,
  type EscapeInboxCard,
  type InboxCard,
  type PermissionInboxCard,
  type PlanInboxCard,
  type StalledInboxCard,
} from '../../shared/lib/inbox-model.js';
import type { PermissionLifecycleEntry } from '../../stores/inbox-store.js';
import { Button } from '../../shared/ui/index.js';
import { SteerInline } from './SteerInline.js';
import {
  CardKindIcon,
  cardDecisionQuestion,
  cardKindLabel,
  cardQueueSubject,
  monogramFor,
  PermissionGuardIllustration,
  type ConfirmAction,
  type DeskQueueItem,
} from './inbox-desk-helpers.js';

export interface InboxDecisionPanelProps {
  readonly item: DeskQueueItem;
  readonly workspaces: readonly Workspace[];
  readonly workspaceNameById: ReadonlyMap<string, string>;
  readonly monogramByName: ReadonlyMap<string, string>;
  readonly blockingCards: readonly InboxCard[];
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
  readonly clockDate?: Date;
  readonly autoApproveByChannelId?: Readonly<Record<string, boolean>>;
  readonly isBusy: boolean;
  readonly detailError: string | null;
  readonly dirtyConflictPlanId: string | null;
  readonly copiedCmd: boolean;
  readonly stalledSteerOpen: boolean;
  readonly onClearDetailErrorAndRefresh: () => void;
  readonly onCopyCommand: (cmd: string) => void;
  readonly onNavigateToThread: (card: InboxCard) => void;
  readonly onRequestConfirm: (action: ConfirmAction) => void;
  readonly onPermissionDecision: (card: PermissionInboxCard, decision: PermissionDecision) => void;
  readonly onPlanApprove: (
    card: PlanInboxCard,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ) => void;
  readonly onPlanAdjust: (card: PlanInboxCard) => void;
  readonly onToggleAutoApprove?: (channelId: string, enabled: boolean) => void;
  readonly onSelectItem: (id: string) => void;
  readonly onOpenReview: (card: DeliveryInboxCard | ConflictInboxCard) => void;
  readonly onOpenDropDialog: (card: DeliveryInboxCard | ConflictInboxCard) => void;
  readonly onConflictDelegate: (card: ConflictInboxCard) => void;
  readonly onToggleStalledSteer: () => void;
  readonly onCancelStalledSteer: () => void;
  readonly onSteerChannel: (channelId: string, prompt: string) => Promise<void>;
  readonly onDismissCard: (cardId: string) => void;
}

export function InboxDecisionPanel({
  item,
  workspaces,
  workspaceNameById,
  monogramByName,
  blockingCards,
  permissionLifecycleById,
  clockDate,
  autoApproveByChannelId,
  isBusy,
  detailError,
  dirtyConflictPlanId,
  copiedCmd,
  stalledSteerOpen,
  onClearDetailErrorAndRefresh,
  onCopyCommand,
  onNavigateToThread,
  onRequestConfirm,
  onPermissionDecision,
  onPlanApprove,
  onPlanAdjust,
  onToggleAutoApprove,
  onSelectItem,
  onOpenReview,
  onOpenDropDialog,
  onConflictDelegate,
  onToggleStalledSteer,
  onCancelStalledSteer,
  onSteerChannel,
  onDismissCard,
}: InboxDecisionPanelProps): ReactElement {
  const { card, outcome } = item;
  const wsName = card.workspaceId !== null ? workspaceNameById.get(card.workspaceId) : undefined;
  const threadLabel = card.threadTitle ?? (card.channelId === null ? '后台独立任务' : '所属线程');

  const renderPermissionBody = (
    perm: PermissionInboxCard,
  ): { body: ReactElement; footer: ReactElement } => {
    const lifecycle = permissionLifecycleById[perm.requestId];
    const expired = lifecycle?.status === 'expired';
    const resolved = lifecycle?.status === 'resolved';
    const pendingSubmit = lifecycle?.status === 'pending_submit';
    const disabled = isBusy || expired || resolved || pendingSubmit;
    const linkedWs = workspaces.find((w) => w.id === perm.workspaceId) ?? null;
    const trustLabel = perm.trustModeLabel ?? formatTrustModeLabel(linkedWs?.defaultTrustMode);
    const pathCheck = derivePermissionPathCheck(
      perm.targetPaths,
      perm.allowPaths,
      linkedWs?.repoPath ?? null,
    );
    const repoPath = linkedWs?.repoPath ?? null;
    const blockedReason =
      perm.blockedReason ??
      deriveBlockedReasonFallback({ command: perm.command, repoPath });
    const consequence = derivePermissionConsequence({ command: perm.command });
    // 请求描述只是把命令重说一遍时不重复上屏（命令已在命令块里）。
    const showRequestWhat =
      perm.command === null || !permissionWhatRepeatsCommand(perm.what, perm.command);

    return {
      body: (
        <>
          {perm.command !== null ? (
            <div className="desk-shell">
              <Terminal
                size={17}
                strokeWidth={1.7}
                className="desk-shell-icon"
                aria-hidden="true"
              />
              <code className="mono">{perm.command}</code>
              <button
                type="button"
                className="desk-shell-copy"
                title={copiedCmd ? '已复制命令' : '复制命令'}
                aria-label={copiedCmd ? '已复制命令' : '复制命令'}
                onClick={() => onCopyCommand(perm.command!)}
              >
                {copiedCmd ? (
                  <Check size={15} strokeWidth={1.7} />
                ) : (
                  <Copy size={15} strokeWidth={1.7} />
                )}
              </button>
            </div>
          ) : null}

          <dl className="desk-risks">
            <dt>
              <Lock size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>拦截原因</span>
            </dt>
            <dd>{blockedReason}</dd>

            {showRequestWhat ? (
              <>
                <dt>
                  <Terminal size={14} strokeWidth={1.6} aria-hidden="true" />
                  <span>请求内容</span>
                </dt>
                <dd>{perm.what}</dd>
              </>
            ) : null}

            {perm.targetPaths.length > 0 ? (
              <>
                <dt>
                  <FolderGit2 size={14} strokeWidth={1.6} aria-hidden="true" />
                  <span>目标路径</span>
                </dt>
                <dd>
                  {perm.targetPaths.map((p) => (
                    <code key={p} className="mono">
                      {p}
                    </code>
                  ))}
                </dd>
              </>
            ) : null}

            {perm.allowPaths !== null && perm.allowPaths.length > 0 ? (
              <>
                <dt>
                  <ShieldAlert size={14} strokeWidth={1.6} aria-hidden="true" />
                  <span>允许范围</span>
                </dt>
                <dd>
                  {perm.allowPaths.map((p) => (
                    <code key={p} className="mono">
                      {p}
                    </code>
                  ))}
                </dd>
              </>
            ) : null}

            <dt>
              <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>影响范围</span>
            </dt>
            <dd>
              <strong>{perm.impact}</strong>
              {trustLabel ? <span className="muted">（当前策略：{trustLabel}）</span> : null}
            </dd>

            <dt>
              <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
              <span>执行后果</span>
            </dt>
            <dd>{consequence}</dd>
          </dl>

          {pathCheck !== null ? (
            <div
              className="why desk-path-why"
              data-outside={pathCheck.relation === 'outside_allow_paths' ? 'true' : 'false'}
              role="note"
            >
              路径检查：{pathCheck.summary}
            </div>
          ) : null}

          <p className="desk-consequence">
            {perm.planStatusWord !== null
              ? `所属计划${perm.planTitle ? `「${perm.planTitle}」` : ''}当前状态：${perm.planStatusWord}。`
              : ''}
            本次只批准这一项；本会话允许则同类不再询问。
          </p>
        </>
      ),
      footer: (
        <>
          <button
            type="button"
            className="btn btn--ghost desk-minor"
            data-act="desk-perm-allow-session"
            disabled={disabled}
            onClick={() => onRequestConfirm({ kind: 'session', card: perm })}
          >
            本会话允许…
          </button>
          <Button
            size="sm"
            data-act="desk-perm-deny"
            disabled={disabled}
            onClick={() => onPermissionDecision(perm, 'deny')}
          >
            拒绝
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-act="desk-perm-allow-once"
            disabled={disabled}
            loading={isBusy}
            onClick={() => onPermissionDecision(perm, 'allow_once')}
          >
            <Check size={14} strokeWidth={1.8} />
            <span>仅允许本次</span>
          </Button>
        </>
      ),
    };
  };

  const renderPlanBody = (
    planCard: PlanInboxCard,
  ): { body: ReactElement; footer: ReactElement } => {
    const hasDirtyConflict =
      planCard.planId !== null && dirtyConflictPlanId === planCard.planId;
    const autoApproveChecked =
      planCard.channelId !== null && autoApproveByChannelId !== undefined && planCard.channelId in autoApproveByChannelId
        ? Boolean(autoApproveByChannelId[planCard.channelId])
        : Boolean(planCard.autoApprovePlans);
    return {
      body: (
        <>
          {planCard.summary ? <p className="desk-lead">{planCard.summary}</p> : null}
          {planCard.steps.length > 0 ? (
            <div className="desk-steps">
              {planCard.steps.map((step) => (
                <div key={step.subtaskId} className="desk-step-row">
                  <span className="desk-mono-badge">
                    {monogramFor(step.agentLabel, monogramByName)}
                  </span>
                  <div className="desk-step-info">
                    <strong>{step.title}</strong>
                    <code className="mono">
                      {step.allowPaths.length > 0 ? step.allowPaths.join(' · ') : '未限定路径'}
                    </code>
                    <code className="mono muted">
                      {step.verifyCommand ?? '未设验证命令'}
                    </code>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {planCard.channelId !== null && onToggleAutoApprove !== undefined ? (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={autoApproveChecked}
                disabled={isBusy}
                onChange={(e) => onToggleAutoApprove(planCard.channelId!, e.target.checked)}
              />
              <span>本会话后续计划自动批准执行</span>
            </label>
          ) : null}
          <p className="desk-consequence">
            批准后才会按分工创建隔离工作树并派发子任务；取消会回收工作树，main 不会被改动。
          </p>
          {hasDirtyConflict ? (
            <div className="why desk-path-why" role="alert">
              <div>工作区存在未提交改动，请选择工作树基线（原工作区不会改动）：</div>
              <p className="desk-consequence">
                纯净 HEAD 基线不带入本地未提交改动；快照基线会将未提交改动复制进集成工作树。
              </p>
              <div className="row-wrap" style={{ marginTop: 8 }}>
                <Button
                  size="sm"
                  data-act="desk-plan-baseline-clean"
                  disabled={isBusy}
                  onClick={() => onPlanApprove(planCard, 'clean_head')}
                >
                  使用纯净 HEAD 基线
                </Button>
                <Button
                  size="sm"
                  data-act="desk-plan-baseline-dirty"
                  disabled={isBusy}
                  onClick={() => onPlanApprove(planCard, 'dirty_snapshot')}
                >
                  使用当前改动快照基线
                </Button>
              </div>
            </div>
          ) : null}
        </>
      ),
      footer: (
        <>
          <button
            type="button"
            className="btn btn--ghost desk-minor"
            data-act="desk-plan-cancel"
            disabled={isBusy}
            onClick={() => onRequestConfirm({ kind: 'cancel-plan', card: planCard })}
          >
            取消计划…
          </button>
          <Button
            size="sm"
            data-act="desk-plan-adjust"
            disabled={isBusy || planCard.channelId === null}
            onClick={() => onPlanAdjust(planCard)}
          >
            要求调整
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-act="desk-plan-approve"
            disabled={isBusy}
            loading={isBusy}
            onClick={() => onPlanApprove(planCard)}
          >
            批准执行
          </Button>
        </>
      ),
    };
  };

  const renderDeliveryBody = (
    deliv: DeliveryInboxCard,
  ): { body: ReactElement; footer: ReactElement } => {
    const matchingConflict = blockingCards.find(
      (c) => c.kind === 'conflict' && c.planId === deliv.planId,
    );
    return {
      body: (
        <>
          <div className="desk-outcome-bar">
            {deliv.evidenceReady ? (
              <>
                <span className="diff-stat-add">+{deliv.totals.add}</span>
                <span className="diff-stat-del">−{deliv.totals.del}</span>
                <span className="muted">·</span>
                <span>{deliv.totals.pending} 个改动块待审</span>
                <span className="muted">·</span>
              </>
            ) : (
              <span>正在读取改动统计 · </span>
            )}
            <span>
              {deliv.subtaskDone}/{deliv.subtaskTotal} 子任务完成
            </span>
            <span className="muted">·</span>
            <span>{deliv.verifyLabel}</span>
          </div>
          <p className="desk-lead">
            {deliv.conflictFiles.length > 0
              ? `与目标分支存在冲突（${deliv.conflictFiles.join('、')}），需先解决冲突。`
              : '分支改动已汇流至集成工作树。'}
            {deliv.verifyFailedCount > 0 ? ` 有 ${deliv.verifyFailedCount} 个子任务验证失败。` : ''}
          </p>
          <p className="desk-consequence">
            只有在全宽审阅中逐项确认后，才能合入 main。本次协作共叫你 {deliv.calledCount} 次。
          </p>
        </>
      ),
      footer: (
        <>
          <button
            type="button"
            className="btn btn--ghost desk-minor"
            data-act="desk-delivery-drop"
            disabled={isBusy || deliv.planId === null || deliv.workspaceId === null}
            onClick={() => onOpenDropDialog(deliv)}
          >
            放弃交付…
          </button>
          {matchingConflict !== undefined ? (
            <Button size="sm" onClick={() => onSelectItem(matchingConflict.id)}>
              处理冲突
            </Button>
          ) : null}
          <button
            type="button"
            className="btn btn--verify"
            data-act="desk-delivery-review"
            disabled={isBusy || deliv.planId === null || deliv.workspaceId === null}
            onClick={() => onOpenReview(deliv)}
          >
            <Expand size={14} strokeWidth={1.7} />
            <span>全宽审阅</span>
          </button>
        </>
      ),
    };
  };

  const renderConflictBody = (
    conf: ConflictInboxCard,
  ): { body: ReactElement; footer: ReactElement } => ({
    body: (
      <>
        <p className="desk-lead">
          集成工作树 <code className="mono">{conf.integrationBranch}</code> 与主分支存在冲突
          {conf.mainAhead > 0 ? `（main 已前进 ${conf.mainAhead} 次提交）` : ''}。
        </p>
        {conf.conflictFiles.length > 0 ? (
          <div className="desk-changes-box">
            {conf.conflictFiles.map((file) => (
              <code key={file} className="mono">
                {file}
              </code>
            ))}
          </div>
        ) : null}
        <p className="desk-consequence">
          委派解决后仍需在全宽审阅中逐项确认，修改不会自动合入 main。
        </p>
      </>
    ),
    footer: (
      <>
        <button
          type="button"
          className="btn btn--ghost desk-minor"
          data-act="desk-conflict-drop"
          disabled={isBusy}
          onClick={() => onOpenDropDialog(conf)}
        >
          放弃交付…
        </button>
        <Button
          size="sm"
          data-act="desk-conflict-review"
          disabled={isBusy}
          onClick={() => onOpenReview(conf)}
        >
          查看改动
        </Button>
        <Button
          size="sm"
          variant="primary"
          data-act="desk-conflict-delegate"
          disabled={isBusy || conf.channelId === null}
          loading={isBusy}
          onClick={() => onConflictDelegate(conf)}
        >
          委派解决冲突
        </Button>
      </>
    ),
  });

  const renderStalledBody = (
    stalled: StalledInboxCard,
  ): { body: ReactElement; footer: ReactElement } => ({
    body: (
      <>
        <p className="desk-lead">
          {stalled.agentLabel ?? '当前执行者'} 已连续 {stalled.idleMinutes}{' '}
          分钟没有新的输出。可以补充指引继续推进，或停止本轮并保留工作树中已完成的改动。
        </p>
        {stalledSteerOpen && stalled.channelId !== null ? (
          <div style={{ marginTop: 12 }}>
            <SteerInline
              channelId={stalled.channelId}
              defaultOpen
              onCancel={onCancelStalledSteer}
              onSteer={onSteerChannel}
            />
          </div>
        ) : null}
      </>
    ),
    footer: (
      <>
        {stalled.channelId !== null ? (
          <button
            type="button"
            className="btn btn--ghost desk-minor"
            onClick={() =>
              onRequestConfirm({
                kind: 'stop-run',
                channelId: stalled.channelId!,
                title: threadLabel,
              })
            }
          >
            停止…
          </button>
        ) : null}
        <Button size="sm" data-act="stalled-dismiss" onClick={() => onDismissCard(stalled.id)}>
          暂缓 30 分钟
        </Button>
        {stalled.channelId !== null ? (
          <Button size="sm" variant="primary" onClick={onToggleStalledSteer}>
            插话
          </Button>
        ) : null}
      </>
    ),
  });

  const renderEscapeBody = (
    esc: EscapeInboxCard,
  ): { body: ReactElement; footer: ReactElement } => ({
    body: (
      <>
        <p className="desk-lead">
          事后事实：{esc.adapterLabel ?? '当前引擎'}不支持在越界写入前挂起等待批准，以下越界写入已经发生。该子任务已判失败，改动未合入主分支。
        </p>
        <div className="desk-changes-box">
          {esc.paths.map((p) => (
            <code key={p} className="mono">
              {p}
            </code>
          ))}
        </div>
        <p className="desk-consequence">
          所属计划：{esc.planTitle} · 子任务：{esc.subtaskTitle}
        </p>
      </>
    ),
    footer: (
      <>
        {esc.channelId !== null ? (
          <Button size="sm" onClick={() => onNavigateToThread(esc)}>
            查看线程
          </Button>
        ) : null}
        <Button size="sm" variant="primary" onClick={() => onDismissCard(esc.id)}>
          知道了
        </Button>
      </>
    ),
  });

  let body: ReactElement;
  let footer: ReactElement;

  if (outcome !== undefined) {
    const resolvedCommand = card.kind === 'permission' ? card.command : null;
    const outcomeRejected = /拒绝|放弃|取消/.test(outcome);
    body = (
      <>
        <div
          className={`desk-outcome-bar desk-outcome-bar--done${
            outcomeRejected ? ' desk-outcome-bar--rejected' : ''
          }`}
        >
          {outcomeRejected ? (
            <X size={15} strokeWidth={1.8} aria-hidden="true" />
          ) : (
            <Check size={15} strokeWidth={1.8} aria-hidden="true" />
          )}
          <strong>{outcome}</strong>
        </div>
        {resolvedCommand !== null ? (
          <div className="desk-shell">
            <Terminal size={17} strokeWidth={1.7} className="desk-shell-icon" aria-hidden="true" />
            <code className="mono">{resolvedCommand}</code>
            <button
              type="button"
              className="desk-shell-copy"
              title={copiedCmd ? '已复制命令' : '复制命令'}
              aria-label={copiedCmd ? '已复制命令' : '复制命令'}
              onClick={() => onCopyCommand(resolvedCommand)}
            >
              {copiedCmd ? (
                <Check size={15} strokeWidth={1.7} />
              ) : (
                <Copy size={15} strokeWidth={1.7} />
              )}
            </button>
          </div>
        ) : (
          <p className="desk-lead">{cardQueueSubject(card)}</p>
        )}
      </>
    );
    footer =
      card.channelId !== null ? (
        <Button size="sm" onClick={() => onNavigateToThread(card)}>
          打开线程
        </Button>
      ) : (
        <span className="muted text-xs">已记录本次会话的处理结果</span>
      );
  } else if (card.kind === 'permission') {
    ({ body, footer } = renderPermissionBody(card));
  } else if (card.kind === 'plan') {
    ({ body, footer } = renderPlanBody(card));
  } else if (card.kind === 'delivery') {
    ({ body, footer } = renderDeliveryBody(card));
  } else if (card.kind === 'conflict') {
    ({ body, footer } = renderConflictBody(card));
  } else if (card.kind === 'stalled') {
    ({ body, footer } = renderStalledBody(card));
  } else {
    ({ body, footer } = renderEscapeBody(card));
  }

  return (
    <article
      className="desk-decision inbox-card"
      data-kind={card.kind}
      data-card-id={card.id}
      aria-label={cardKindLabel(card.kind)}
    >
      <div key={`top:${item.id}`} className="desk-decision-top">
        <div className="desk-decision-title">
          <div className="desk-eyebrow">
            <span
              className={`chip${card.blocking && outcome === undefined ? ' chip--attend' : ''}`}
            >
              <CardKindIcon kind={card.kind} />
              <span>{cardKindLabel(card.kind)}</span>
            </span>
            <span className="muted text-xs">
              {outcome !== undefined
                ? `已处理 · ${formatRelativeTime(item.resolvedAt ?? card.createdAt, clockDate)}`
                : formatRelativeTime(card.createdAt, clockDate)}
            </span>
          </div>
          <h2>{cardDecisionQuestion(card)}</h2>
          <div className="desk-origin">
            <span className="desk-mono-badge">
              {monogramFor(card.agentLabel, monogramByName)}
            </span>
            <span>{card.agentLabel ?? '系统编排'}</span>
            <span className="desk-sep" aria-hidden="true">
              /
            </span>
            {card.channelId !== null ? (
              <button
                type="button"
                className="desk-origin-link"
                onClick={() => onNavigateToThread(card)}
              >
                <span>
                  {wsName ? `${wsName} · ` : ''}
                  {threadLabel}
                </span>
                <ExternalLink size={13} strokeWidth={1.6} aria-hidden="true" />
              </button>
            ) : (
              <span className="muted">{threadLabel}</span>
            )}
          </div>
        </div>
        {card.kind === 'permission' && outcome === undefined ? (
          <PermissionGuardIllustration />
        ) : null}
      </div>

      <div key={`body:${item.id}`} className="desk-decision-body">
        {body}
        {card.kind === 'permission' &&
        permissionLifecycleById[card.requestId]?.status === 'expired' &&
        detailError === null ? (
          <div className="fail-line" role="status" style={{ marginTop: 12 }}>
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>
              {permissionLifecycleById[card.requestId]?.message ??
                '该权限请求已过期或已处理，请刷新列表。'}
            </span>
            <Button size="sm" variant="ghost" onClick={onClearDetailErrorAndRefresh}>
              <RefreshCw size={13} strokeWidth={1.6} />
              <span>刷新</span>
            </Button>
          </div>
        ) : null}
        {detailError !== null ? (
          <div className="fail-line" role="alert" style={{ marginTop: 12 }}>
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{detailError}</span>
            <Button size="sm" variant="ghost" onClick={onClearDetailErrorAndRefresh}>
              <RefreshCw size={13} strokeWidth={1.6} />
              <span>刷新</span>
            </Button>
          </div>
        ) : null}
      </div>

      <footer className="desk-decision-foot">{footer}</footer>
    </article>
  );
}
