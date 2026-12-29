import type {
  ExecutionPlan,
  HighRiskDiffFuseReport,
  PlanDetailResponse,
} from '@agent-delegate/contracts';
import type { ReactElement } from 'react';
import type { MergeGate } from '../../../shared/lib/merge-gate.js';
import { isBulkAckSatisfied } from '../../../shared/lib/merge-gate.js';

interface PlanReviewFooterProps {
  readonly activePlan: ExecutionPlan | null;
  readonly activePlanId: string | null;
  readonly activePlanDetail: PlanDetailResponse | undefined;
  readonly planDelivery: 'pending' | 'merged' | 'dropped';
  readonly planMergeGate: MergeGate;
  readonly planReceipts: Readonly<
    Record<
      string,
      {
        readonly kind: string;
        readonly targetBranch?: string | null;
        readonly skippedHunkCount?: number;
        readonly retainedIntegrationWorktreePath?: string | null;
        readonly cleanedWorktreePaths?: readonly string[] | null;
        readonly worktreeCleanedAt?: string | null;
      }
    >
  >;
  readonly worktreeCleanedByPlanId: Readonly<Record<string, unknown>>;
  readonly reviewBindsActivePlan: boolean;
  readonly reviewLastMergeResult: {
    readonly skippedHunkCount: number;
    readonly retainedIntegrationWorktreePath: string | null;
  } | null;
  readonly reviewApplying: boolean;
  readonly reviewDataReady: boolean;
  readonly reviewDataFailed: boolean;
  readonly reviewError: string | null;
  readonly reviewForceMerge: boolean;
  readonly reviewForceMergeReason: string;
  readonly reviewHighRiskFuse: HighRiskDiffFuseReport | null;
  readonly reviewHighRiskFuseAck: boolean;
  readonly reviewHighRiskFuseAckFingerprint: string | null;
  readonly reviewBulkAccepted: boolean;
  readonly reviewBulkAck: boolean;
  readonly reviewDecisionFingerprint: string | null;
  readonly reviewBulkAckFingerprint: string | null;
  readonly reviewPendingWriteCount: number;
  readonly verifyFailedCount: number;
  readonly onOpenMergeDialog: () => void;
  readonly onOpenDropDialog: () => void;
  readonly onSetForceMerge: (checked: boolean) => void;
  readonly onSetForceMergeReason: (value: string) => void;
  readonly onSetHighRiskFuseAck: (checked: boolean) => void;
  readonly onSetBulkAck: (checked: boolean) => void;
}

export function PlanReviewFooter({
  activePlan,
  activePlanId,
  activePlanDetail,
  planDelivery,
  planMergeGate,
  planReceipts,
  worktreeCleanedByPlanId,
  reviewBindsActivePlan,
  reviewLastMergeResult,
  reviewApplying,
  reviewDataReady,
  reviewDataFailed,
  reviewError,
  reviewForceMerge,
  reviewForceMergeReason,
  reviewHighRiskFuse,
  reviewHighRiskFuseAck,
  reviewHighRiskFuseAckFingerprint,
  reviewBulkAccepted,
  reviewBulkAck,
  reviewDecisionFingerprint,
  reviewBulkAckFingerprint,
  reviewPendingWriteCount,
  verifyFailedCount,
  onOpenMergeDialog,
  onOpenDropDialog,
  onSetForceMerge,
  onSetForceMergeReason,
  onSetHighRiskFuseAck,
  onSetBulkAck,
}: PlanReviewFooterProps): ReactElement {
  return (
    <div className="wb-plan-review-foot" role="region" aria-label="计划审阅与交付动作">
      {planDelivery === 'merged' ? (
        (() => {
          const receipt = activePlanId !== null ? planReceipts[activePlanId] : undefined;
          const mergeInfo =
            receipt !== undefined && receipt.kind === 'merged'
              ? receipt
              : reviewBindsActivePlan && reviewLastMergeResult !== null
                ? reviewLastMergeResult
                : null;
          const targetLabel = receipt?.targetBranch ?? activePlan?.targetBranch ?? 'main';
          const isFolder = targetLabel === 'local';
          return (
            <div className="review-foot-note muted">
              {isFolder ? (
                '已完成本地目录交付。'
              ) : (
                <>
                  已合入 {targetLabel}（1 个 merge commit
                  {mergeInfo && (mergeInfo.skippedHunkCount ?? 0) > 0
                    ? ` · 跳过 ${mergeInfo.skippedHunkCount} 个被拒 hunk`
                    : ''}
                  ）。要撤销只能整批 <span className="mono">git revert -m 1</span>
                  ，不能单独撤掉某个子任务。
                </>
              )}
              {mergeInfo?.retainedIntegrationWorktreePath ? '被拒 hunk 仍留在集成工作树。' : ''}
            </div>
          );
        })()
      ) : planDelivery === 'dropped' ? (
        (() => {
          const receipt = activePlanId !== null ? planReceipts[activePlanId] : undefined;
          const targetLabel = receipt?.targetBranch ?? activePlan?.targetBranch ?? 'main';
          const isPreApproval =
            receipt?.kind === 'cancelled_pre_approval' ||
            (activePlan?.approvedAt === null &&
              activePlan?.integrationBranch === null &&
              activePlan?.integrationWorktreePath === null &&
              worktreeCleanedByPlanId[activePlan?.id ?? ''] === undefined);
          const cleanedConfirmed =
            (receipt?.cleanedWorktreePaths?.length ?? 0) > 0 ||
            receipt?.worktreeCleanedAt != null ||
            (activePlanId !== null && worktreeCleanedByPlanId[activePlanId] !== undefined) ||
            activePlanDetail?.integrationWorktree?.status === 'cleaned';
          return (
            <div className="review-foot-note muted">
              {isPreApproval
                ? `该计划在批准前已取消，未创建工作树，${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`
                : cleanedConfirmed
                  ? `这次交付已放弃，工作树已回收，${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`
                  : `这次交付已放弃，工作树清理状态未知或尚未清理，${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`}
            </div>
          );
        })()
      ) : (
        <>
          <div className="review-foot-row">
            <button
              type="button"
              id="btn-review-merge"
              className={`btn btn-sm${planMergeGate.canMerge ? ' btn--verify' : ''}`}
              disabled={!planMergeGate.canMerge || reviewApplying}
              title={planMergeGate.canMerge ? undefined : (planMergeGate.reason ?? undefined)}
              onClick={onOpenMergeDialog}
            >
              合入 {activePlan?.targetBranch ?? 'main'}…
            </button>
            <span id="review-gate-why" className="gate-why">
              {planMergeGate.canMerge ? '' : `不能合入：${planMergeGate.reason}`}
            </span>
            <span className="review-head-spacer" />
            {activePlan?.status === 'ready_to_merge' ? (
              <button
                type="button"
                id="btn-review-drop"
                className="btn btn-sm btn-danger"
                disabled={reviewApplying || !reviewDataReady}
                title={
                  reviewDataFailed
                    ? `审阅数据加载失败，请先重试加载后再操作（${reviewError ?? '未知错误'}）`
                    : !reviewDataReady
                      ? '审阅数据加载中，就绪后可操作'
                      : undefined
                }
                onClick={onOpenDropDialog}
              >
                放弃这次交付
              </button>
            ) : null}
          </div>
          {verifyFailedCount > 0 ? (
            <div className="review-foot-row">
              <label className="review-check muted">
                <input
                  id="review-override-verify"
                  type="checkbox"
                  checked={reviewBindsActivePlan ? reviewForceMerge : false}
                  onChange={(ev) => onSetForceMerge(ev.target.checked)}
                />
                我知道有 {verifyFailedCount} 个子任务验证失败，仍要合入
              </label>
              {reviewBindsActivePlan && reviewForceMerge ? (
                <input
                  id="review-force-merge-reason"
                  type="text"
                  className="input input-sm"
                  placeholder="填写强制合入原因（必填）"
                  aria-label="强制合入原因"
                  value={reviewForceMergeReason}
                  onChange={(ev) => onSetForceMergeReason(ev.target.value)}
                />
              ) : null}
            </div>
          ) : null}
          {reviewBindsActivePlan && reviewHighRiskFuse?.triggered === true ? (
            <label className="review-check text-del">
              <input
                id="review-high-risk-fuse-ack"
                type="checkbox"
                disabled={reviewApplying}
                checked={
                  reviewHighRiskFuseAck &&
                  reviewHighRiskFuseAckFingerprint === reviewHighRiskFuse.fingerprint
                }
                onChange={(ev) => onSetHighRiskFuseAck(ev.target.checked)}
              />
              高危 Diff 熔断（
              {reviewHighRiskFuse.hits.map((h) => `${h.category}:${h.filePath}`).join('、')}
              ），我已逐项核对并签字放行
            </label>
          ) : null}
          {reviewBindsActivePlan && reviewBulkAccepted ? (
            <label
              className="review-check muted"
              title={
                reviewPendingWriteCount > 0 ? '审阅决定正在保存，请等待保存完成后再确认' : undefined
              }
            >
              <input
                id="review-bulk-ack"
                type="checkbox"
                disabled={reviewPendingWriteCount > 0 || reviewApplying}
                checked={isBulkAckSatisfied({
                  bulkAccepted: reviewBulkAccepted,
                  bulkAck: reviewBulkAck,
                  decisionFingerprint: reviewDecisionFingerprint,
                  bulkAckFingerprint: reviewBulkAckFingerprint,
                })}
                onChange={(ev) => onSetBulkAck(ev.target.checked)}
              />
              有 hunk 是批量接受的，我没有逐个看过
            </label>
          ) : null}
          <div className="review-foot-note muted">
            合入 = 在 {activePlan?.targetBranch ?? 'main'} 上生成 1 个 merge commit（保留子任务
            commit）。
            <b>合入前</b>：按 hunk 接受/拒绝，只合入接受的部分；被拒绝的 hunk
            仍留在工作树（不丢弃），下一轮可再处理。
            <b>合入后</b>：只能整批 <span className="mono">git revert -m 1</span>
            ，不能单独撤掉某个子任务。
          </div>
        </>
      )}
    </div>
  );
}
