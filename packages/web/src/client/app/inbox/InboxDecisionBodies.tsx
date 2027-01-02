import type { PermissionDecision, Workspace } from '@agent-delegate/contracts';
import {
  AlertTriangle,
  Check,
  Copy,
  Expand,
  FolderGit2,
  GitBranch,
  Lock,
  ShieldAlert,
  Terminal,
  X,
} from 'lucide-react';
import type { ReactElement } from 'react';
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
import { Button } from '../../shared/ui/index.js';
import { cardQueueSubject, monogramFor, type ConfirmAction } from './inbox-desk-helpers.js';
import type { PermissionLifecycleEntry } from './inbox-store.js';
import { SteerInline } from './SteerInline.js';

interface DecisionRenderContext {
  readonly card: InboxCard;
  readonly outcome: string | undefined;
  readonly workspaces: readonly Workspace[];
  readonly monogramByName: ReadonlyMap<string, string>;
  readonly blockingCards: readonly InboxCard[];
  readonly permissionLifecycleById: Readonly<Record<string, PermissionLifecycleEntry>>;
  readonly autoApproveByChannelId: Readonly<Record<string, boolean>> | undefined;
  readonly isBusy: boolean;
  readonly dirtyConflictPlanId: string | null;
  readonly copiedCmd: boolean;
  readonly stalledSteerOpen: boolean;
  readonly threadLabel: string;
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

export function renderInboxDecisionContent(ctx: DecisionRenderContext): {
  readonly body: ReactElement;
  readonly footer: ReactElement;
} {
  const { card, outcome, isBusy, copiedCmd } = ctx;

  if (outcome !== undefined) {
    const resolvedCommand = card.kind === 'permission' ? card.command : null;
    const outcomeRejected = /拒绝|放弃|取消/.test(outcome);
    return {
      body: (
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
              <Terminal
                size={17}
                strokeWidth={1.7}
                className="desk-shell-icon"
                aria-hidden="true"
              />
              <code className="mono">{resolvedCommand}</code>
              <button
                type="button"
                className="desk-shell-copy"
                title={copiedCmd ? '已复制命令' : '复制命令'}
                aria-label={copiedCmd ? '已复制命令' : '复制命令'}
                onClick={() => ctx.onCopyCommand(resolvedCommand)}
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
      ),
      footer:
        card.channelId !== null ? (
          <Button size="sm" onClick={() => ctx.onNavigateToThread(card)}>
            打开线程
          </Button>
        ) : (
          <span className="muted text-xs">已记录本次会话的处理结果</span>
        ),
    };
  }

  if (card.kind === 'permission') {
    const perm: PermissionInboxCard = card;
    const lifecycle = ctx.permissionLifecycleById[perm.requestId];
    const expired = lifecycle?.status === 'expired';
    const resolved = lifecycle?.status === 'resolved';
    const pendingSubmit = lifecycle?.status === 'pending_submit';
    const disabled = isBusy || expired || resolved || pendingSubmit;
    const isHighRiskFuse = perm.toolName === 'high_risk_diff_fuse';
    const linkedWs = ctx.workspaces.find((w) => w.id === perm.workspaceId) ?? null;
    const trustLabel = perm.trustModeLabel ?? formatTrustModeLabel(linkedWs?.defaultTrustMode);
    const repoPath = linkedWs?.repoPath ?? null;
    const pathCheck = derivePermissionPathCheck(perm.targetPaths, perm.allowPaths, repoPath);
    const blockedReason = isHighRiskFuse
      ? '触发高危改动熔断（涉及敏感配置、可执行脚本、CI/部署流程或锁文件改动），必须人工显式确认。'
      : (perm.blockedReason ?? deriveBlockedReasonFallback({ command: perm.command, repoPath }));
    const consequence = isHighRiskFuse
      ? '拒绝将保持拦截并写入拒签审计；签字放行将记录本次人类确认并解除熔断等待。'
      : derivePermissionConsequence({ command: perm.command });
    const showRequestWhat =
      isHighRiskFuse ||
      perm.command === null ||
      !permissionWhatRepeatsCommand(perm.what, perm.command);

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
                onClick={() => ctx.onCopyCommand(perm.command!)}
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
            {isHighRiskFuse
              ? '高危熔断仅支持单次签字放行或拒绝拦截，不支持「本会话自动允许」。'
              : '本次只批准这一项；本会话允许则同类不再询问。'}
          </p>
        </>
      ),
      footer: (
        <>
          {!isHighRiskFuse ? (
            <button
              type="button"
              className="btn btn--ghost desk-minor"
              data-act="desk-perm-allow-session"
              disabled={disabled}
              onClick={() => ctx.onRequestConfirm({ kind: 'session', card: perm })}
            >
              本会话允许…
            </button>
          ) : null}
          <Button
            size="sm"
            data-act="desk-perm-deny"
            disabled={disabled}
            onClick={() => ctx.onPermissionDecision(perm, 'deny')}
          >
            {isHighRiskFuse ? '拒绝并拦截' : '拒绝'}
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-act="desk-perm-allow-once"
            disabled={disabled}
            loading={isBusy}
            onClick={() => ctx.onPermissionDecision(perm, 'allow_once')}
          >
            <Check size={14} strokeWidth={1.8} />
            <span>{isHighRiskFuse ? '签字放行' : '仅允许本次'}</span>
          </Button>
        </>
      ),
    };
  }

  if (card.kind === 'plan') {
    const planCard: PlanInboxCard = card;
    const hasDirtyConflict =
      planCard.planId !== null && ctx.dirtyConflictPlanId === planCard.planId;
    const autoApproveChecked =
      planCard.channelId !== null &&
      ctx.autoApproveByChannelId !== undefined &&
      planCard.channelId in ctx.autoApproveByChannelId
        ? Boolean(ctx.autoApproveByChannelId[planCard.channelId])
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
                    {monogramFor(step.agentLabel, ctx.monogramByName)}
                  </span>
                  <div className="desk-step-info">
                    <strong>{step.title}</strong>
                    <code className="mono">
                      {step.allowPaths.length > 0 ? step.allowPaths.join(' · ') : '未限定路径'}
                    </code>
                    <code className="mono muted">{step.verifyCommand ?? '未设验证命令'}</code>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {planCard.channelId !== null && ctx.onToggleAutoApprove !== undefined ? (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={autoApproveChecked}
                disabled={isBusy}
                onChange={(e) => ctx.onToggleAutoApprove!(planCard.channelId!, e.target.checked)}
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
                  onClick={() => ctx.onPlanApprove(planCard, 'clean_head')}
                >
                  使用纯净 HEAD 基线
                </Button>
                <Button
                  size="sm"
                  data-act="desk-plan-baseline-dirty"
                  disabled={isBusy}
                  onClick={() => ctx.onPlanApprove(planCard, 'dirty_snapshot')}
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
            onClick={() => ctx.onRequestConfirm({ kind: 'cancel-plan', card: planCard })}
          >
            取消计划…
          </button>
          <Button
            size="sm"
            data-act="desk-plan-adjust"
            disabled={isBusy || planCard.channelId === null}
            onClick={() => ctx.onPlanAdjust(planCard)}
          >
            要求调整
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-act="desk-plan-approve"
            disabled={isBusy}
            loading={isBusy}
            onClick={() => ctx.onPlanApprove(planCard)}
          >
            批准执行
          </Button>
        </>
      ),
    };
  }

  if (card.kind === 'delivery') {
    const deliv: DeliveryInboxCard = card;
    const matchingConflict = ctx.blockingCards.find(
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
            onClick={() => ctx.onOpenDropDialog(deliv)}
          >
            放弃交付…
          </button>
          {matchingConflict !== undefined ? (
            <Button size="sm" onClick={() => ctx.onSelectItem(matchingConflict.id)}>
              处理冲突
            </Button>
          ) : null}
          <button
            type="button"
            className="btn btn--verify"
            data-act="desk-delivery-review"
            disabled={isBusy || deliv.planId === null || deliv.workspaceId === null}
            onClick={() => ctx.onOpenReview(deliv)}
          >
            <Expand size={14} strokeWidth={1.7} />
            <span>全宽审阅</span>
          </button>
        </>
      ),
    };
  }

  if (card.kind === 'conflict') {
    const conf: ConflictInboxCard = card;
    return {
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
            onClick={() => ctx.onOpenDropDialog(conf)}
          >
            放弃交付…
          </button>
          <Button
            size="sm"
            data-act="desk-conflict-review"
            disabled={isBusy}
            onClick={() => ctx.onOpenReview(conf)}
          >
            查看改动
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-act="desk-conflict-delegate"
            disabled={isBusy || conf.channelId === null}
            loading={isBusy}
            onClick={() => ctx.onConflictDelegate(conf)}
          >
            委派解决冲突
          </Button>
        </>
      ),
    };
  }

  if (card.kind === 'stalled') {
    const stalled: StalledInboxCard = card;
    return {
      body: (
        <>
          <p className="desk-lead">
            {stalled.agentLabel ?? '当前执行者'} 已连续 {stalled.idleMinutes}{' '}
            分钟没有新的输出。可以补充指引继续推进，或停止本轮并保留工作树中已完成的改动。
          </p>
          {ctx.stalledSteerOpen && stalled.channelId !== null ? (
            <div style={{ marginTop: 12 }}>
              <SteerInline
                channelId={stalled.channelId}
                defaultOpen
                onCancel={ctx.onCancelStalledSteer}
                onSteer={ctx.onSteerChannel}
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
                ctx.onRequestConfirm({
                  kind: 'stop-run',
                  channelId: stalled.channelId!,
                  title: ctx.threadLabel,
                })
              }
            >
              停止…
            </button>
          ) : null}
          <Button
            size="sm"
            data-act="stalled-dismiss"
            onClick={() => ctx.onDismissCard(stalled.id)}
          >
            暂缓 30 分钟
          </Button>
          {stalled.channelId !== null ? (
            <Button size="sm" variant="primary" onClick={ctx.onToggleStalledSteer}>
              插话
            </Button>
          ) : null}
        </>
      ),
    };
  }

  const esc: EscapeInboxCard = card;
  return {
    body: (
      <>
        <p className="desk-lead">
          事后事实：{esc.adapterLabel ?? '当前引擎'}
          不支持在越界写入前挂起等待批准，以下越界写入已经发生。该子任务已判失败，改动未合入主分支。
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
          <Button size="sm" onClick={() => ctx.onNavigateToThread(esc)}>
            查看线程
          </Button>
        ) : null}
        <Button size="sm" variant="primary" onClick={() => ctx.onDismissCard(esc.id)}>
          知道了
        </Button>
      </>
    ),
  };
}
