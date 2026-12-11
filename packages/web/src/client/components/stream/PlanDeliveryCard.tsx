import { AlertTriangle, CheckCircle2, Expand, RefreshCw } from 'lucide-react';
import { type ReactElement, useEffect, useMemo } from 'react';
import type { ExecutionPlan, PlanDetailResponse } from '@agent-delegate/shared';
import { getSharedApiClient } from '../../stores/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import {
  computeReviewTotals,
  countVerifyFailures,
  resolveFullMergeGate,
  verifySummaryLabel,
} from '../../lib/merge-gate.js';
import { useReviewStore } from '../../stores/review-store.js';

export interface PlanDeliveryCardProps {
  readonly plan: ExecutionPlan;
  readonly detail: PlanDetailResponse | undefined;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly onOpenReview: () => void;
  readonly onOpenSubtaskDrawer: (subtaskId: string) => void;
}

/** 线程交付卡（07 §4 S2）：证据三件套 + 失败行动 + gate + 全宽审阅 + 合入…；交付三态回执。 */
export function PlanDeliveryCard({
  plan,
  detail,
  workspaceId,
  channelId,
  onOpenReview,
  onOpenSubtaskDrawer,
}: PlanDeliveryCardProps): ReactElement {
  const prepare = useReviewStore((s) => s.prepare);
  const diff = useReviewStore((s) => s.diff);
  const decisions = useReviewStore((s) => s.decisions);
  const readiness = useReviewStore((s) => s.readiness);
  const readinessKnown = useReviewStore((s) => s.readinessKnown);
  const bulkAccepted = useReviewStore((s) => s.bulkAccepted);
  const bulkAck = useReviewStore((s) => s.bulkAck);
  const forceMerge = useReviewStore((s) => s.forceMerge);
  const applying = useReviewStore((s) => s.applying);
  const setForceMerge = useReviewStore((s) => s.setForceMerge);
  const openMergeDialog = useReviewStore((s) => s.openMergeDialog);
  const openDropDialog = useReviewStore((s) => s.openDropDialog);
  const refreshReadiness = useReviewStore((s) => s.refreshReadiness);
  const lastMergeResult = useReviewStore((s) => s.lastMergeResult);

  useEffect(() => {
    void prepare(plan.id, workspaceId, channelId);
  }, [plan.id, workspaceId, channelId, prepare]);

  const totals = useMemo(() => computeReviewTotals(diff?.files ?? [], decisions), [diff, decisions]);
  const subtasks = detail?.subtasks ?? [];
  const runs = detail?.runs ?? [];
  const verifyFailedCount = useMemo(() => countVerifyFailures(subtasks, runs), [subtasks, runs]);
  const doneCount = subtasks.filter((s) => s.status === 'merged').length;

  const failedSubtasks = useMemo(() => {
    const out: { id: string; title: string }[] = [];
    for (const st of subtasks) {
      if (st.status === 'merged') continue;
      const stRuns = runs.filter((r) => r.subtaskId === st.id).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const latest = stRuns[stRuns.length - 1];
      if (latest !== undefined && latest.verifyExitCode !== null && latest.verifyExitCode !== 0) {
        out.push({ id: st.id, title: st.title });
      }
    }
    return out;
  }, [subtasks, runs]);

  const conflictFiles = readiness?.conflictFiles ?? [];
  const gate = resolveFullMergeGate({
    delivery: plan.status === 'merged' ? 'merged' : plan.status === 'cancelled' ? 'dropped' : 'pending',
    planStatus: plan.status,
    readinessKnown,
    conflictCheckSupported: readiness?.conflictCheckSupported ?? false,
    conflictFiles,
    totals,
    verifyFailedCount,
    forceMerge,
    bulkAccepted,
    bulkAck,
    truncated: diff?.truncated === true,
  });

  // 交付三态回执
  if (plan.status === 'merged') {
    return (
      <div className="delivery-receipt delivery-receipt--merged" role="status">
        <CheckCircle2 size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="mono">main ← {plan.integrationBranch ?? 'integration'}</span>
        <span>
          · 已合入 main{lastMergeResult && lastMergeResult.skippedHunkCount > 0 ? ` · 跳过 ${lastMergeResult.skippedHunkCount} 个被拒 hunk` : ''} · merge commit
          {lastMergeResult ? ` ${lastMergeResult.mergedCommit.slice(0, 7)}` : ''}
        </span>
      </div>
    );
  }
  if (plan.status === 'cancelled') {
    return (
      <div className="delivery-receipt delivery-receipt--dropped" role="status">
        <span className="mono">{plan.integrationBranch ?? 'integration'} 已删除</span>
        <span>· 改动已丢弃 · main 未被改动</span>
        <span className="muted">· 不可恢复（除非让 agent 重做）</span>
      </div>
    );
  }

  async function askAgentResolveConflict(): Promise<void> {
    await getSharedApiClient().postMessage(channelId, {
      content: `集成工作树与 main 有冲突（${conflictFiles.join('、') || '未知文件'}）。请解决冲突后重新提交交付。`,
    });
  }

  // 与收件箱交付卡同源（merge-gate.verifySummaryLabel）：没跑过验证就不写「验证通过」。
  const verifyLabel = verifySummaryLabel(subtasks, runs);

  return (
    <section id="plan-delivery-card" className="delivery-card" aria-label={`交付验收：${plan.title}`}>
      <div className="delivery-head">
        <span className="mark mark--attend" aria-label="需要你" />
        <span className="delivery-title">{plan.title}</span>
        <span className="chip chip--attend">待你验收</span>
        <span className="delivery-totals">
          <span className="diff-stat-add">+{totals.add}</span>
          <span className="diff-stat-del">-{totals.del}</span>
        </span>
        <button
          type="button"
          id="btn-delivery-refresh-readiness"
          className="btn btn-sm btn-ghost"
          title="刷新冲突检测"
          aria-label="刷新冲突检测"
          onClick={() => { void refreshReadiness(); }}
        >
          <RefreshCw size={13} strokeWidth={1.6} />
        </button>
      </div>

      <div className="delivery-evidence">
        <span className="delivery-evidence-item"><b>改动</b> +{totals.add} −{totals.del}</span>
        <span className="delivery-evidence-item"><b>子任务</b> {doneCount}/{subtasks.length} 完成</span>
        <span className="delivery-evidence-item"><b>验证</b> {verifyLabel}</span>
      </div>

      {failedSubtasks.length > 0 ? (
        <div className="delivery-fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{verifyFailedCount} 个子任务验证失败</span>
          <span className="delivery-fail-actions">
            <label className="delivery-check muted">
              <input id="delivery-override-verify" type="checkbox" checked={forceMerge} onChange={(e) => setForceMerge(e.target.checked)} />
              我知道测试没过，仍要合入
            </label>
          </span>
        </div>
      ) : null}
      {failedSubtasks.map((st) => (
        <div className="delivery-fail-subrow" key={st.id}>
          <span className="delivery-fail-subtitle">{st.title}</span>
          <span className="delivery-fail-actions">
            <button type="button" className="btn btn-sm" onClick={() => { void usePlanStore.getState().continueSubtask(st.id); }}>重跑验证</button>
            <button type="button" className="btn btn-sm" onClick={() => onOpenSubtaskDrawer(st.id)}>换人</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => onOpenSubtaskDrawer(st.id)}>看终端</button>
          </span>
        </div>
      ))}

      {conflictFiles.length > 0 ? (
        <div className="delivery-fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>与 main 有冲突（{conflictFiles.join('、')}）</span>
          <span className="delivery-fail-actions">
            <button type="button" className="btn btn-sm" onClick={() => { void askAgentResolveConflict(); }}>让 agent 解冲突</button>
            <button type="button" className="btn btn-sm" onClick={onOpenReview}>看冲突</button>
            <button type="button" className="btn btn-sm btn-danger" onClick={openDropDialog}>放弃这次交付</button>
          </span>
        </div>
      ) : null}

      <div className="delivery-foot">
        <button type="button" id="btn-delivery-review" className="btn btn--verify" onClick={onOpenReview}>
          <Expand size={14} strokeWidth={1.6} />
          <span>全宽审阅</span>
        </button>
        <button
          type="button"
          id="btn-delivery-merge"
          className={`btn${gate.canMerge ? ' btn--verify' : ''}`}
          disabled={!gate.canMerge || applying}
          title={gate.canMerge ? undefined : gate.reason ?? undefined}
          onClick={openMergeDialog}
        >
          合入 main…
        </button>
        <span className="gate-why">{gate.canMerge ? '' : `不能合入：${gate.reason}`}</span>
      </div>

      <div className="delivery-note muted">
        合入 = 在 main 上生成 1 个 merge commit。<b>合入前</b>可按 hunk 接受/拒绝（部分合入）；<b>合入后</b>只能整批 <span className="mono">git revert -m 1</span>，不能单独撤掉某个子任务。
      </div>
    </section>
  );
}