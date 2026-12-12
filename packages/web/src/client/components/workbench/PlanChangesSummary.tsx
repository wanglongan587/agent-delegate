import { Expand, GitBranch } from 'lucide-react';
import { type ReactElement, useEffect, useMemo } from 'react';
import type { ExecutionPlan, PlanDetailResponse, RosterAgent } from '@agent-delegate/shared';
import { planStatusWord, subtaskStatusWord } from '../../lib/status-dict.js';
import { computeReviewTotals, fileDecisionState } from '../../lib/merge-gate.js';
import { useReviewStore } from '../../stores/review-store.js';

export interface PlanChangesSummaryProps {
  readonly plan: ExecutionPlan;
  readonly detail: PlanDetailResponse | undefined;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly onOpenReview: () => void;
  readonly onOpenSubtaskDrawer: (subtaskId: string) => void;
}

const FILE_STATE_LABEL = {
  accepted: '已接受',
  rejected: '已拒绝',
  partial: '部分',
  pending: '未看',
} as const;

/** 侧栏「变更」摘要（07 §4 S4 / §8.2 #7/#13）：只做摘要与跳转 + 三层 DAG；不渲染 diff 行/hunk 按钮/合入按钮。 */
export function PlanChangesSummary({
  plan,
  detail,
  workspaceId,
  channelId,
  rosterMap,
  onOpenReview,
  onOpenSubtaskDrawer,
}: PlanChangesSummaryProps): ReactElement {
  const prepare = useReviewStore((s) => s.prepare);
  const diff = useReviewStore((s) => s.diff);
  const decisions = useReviewStore((s) => s.decisions);
  const readiness = useReviewStore((s) => s.readiness);

  useEffect(() => {
    void prepare(plan.id, workspaceId, channelId);
  }, [plan.id, workspaceId, channelId, prepare]);

  const totals = useMemo(() => computeReviewTotals(diff?.files ?? [], decisions), [diff, decisions]);
  const files = diff?.files ?? [];
  const subtasks = detail?.subtasks ?? [];

  return (
    <div id="plan-changes-summary" className="plan-changes-summary">
      <div className="diff-header">
        <div className="row-sm min-w-0">
          <strong>变更 · 计划总计</strong>
          <span className="diff-stat-add">+{totals.add}</span>
          <span className="diff-stat-del">-{totals.del}</span>
        </div>
        <button type="button" id="btn-summary-review" className="btn btn-sm btn--verify" onClick={onOpenReview}>
          <Expand size={14} strokeWidth={1.6} />
          <span>全宽审阅</span>
        </button>
      </div>

      <div className="summary-file-list">
        {files.length === 0 ? (
          <div className="muted summary-empty">计划还没有产生文件改动。</div>
        ) : (
          files.map((f) => {
            const st = fileDecisionState(f, decisions);
            const ft = computeReviewTotals([f], decisions);
            const chipCls = st === 'accepted' ? 'chip chip--add' : st === 'rejected' ? 'chip chip--del' : 'chip';
            return (
              <div className="summary-file-row" key={f.filePath} data-state={st}>
                <span className="summary-file-path mono" title={f.filePath}>{f.filePath}</span>
                <span className="diff-stat-add">+{ft.add}</span>
                <span className="diff-stat-del">-{ft.del}</span>
                <span className={chipCls}>{FILE_STATE_LABEL[st]}</span>
              </div>
            );
          })
        )}
      </div>

      {/* M5 ②（07 §11.1 #6）：证据台与收件箱 / gate 显示同一组数字。 */}
      {readiness !== null && readiness.conflictCheckSupported && readiness.conflictFiles.length > 0 ? (
        <div className="delivery-fail-line" role="alert" id="summary-conflict">
          <span>
            与 main 有冲突（{readiness.conflictFiles.join('、')}）
            {readiness.mainAhead > 0 ? `，main 已前进 ${readiness.mainAhead} 个 commit` : ''}
          </span>
        </div>
      ) : null}

      <div className="summary-note muted">侧栏只做摘要与跳转。逐 hunk 决定必须在「全宽审阅」里做（代码行不折行）。</div>

      <div className="plan-dag" aria-label="计划三层 DAG">
        <div className="plan-dag-tier"><span className="plan-dag-tier-label">并行子任务 · 各自独立工作树</span></div>
        {subtasks.map((st) => {
          const assignee = st.assigneeRosterId !== null ? rosterMap.get(st.assigneeRosterId) : undefined;
          const mono = assignee?.monogram ?? (assignee?.displayName ?? st.ephemeralSpec?.displayName ?? 'EX').slice(0, 2).toUpperCase();
          const failed = st.status === 'failed' || st.status === 'merge_conflict';
          return (
            <button
              type="button"
              key={st.id}
              className={`plan-dag-node${failed ? ' plan-dag-node--failed' : ''}`}
              data-subtask-id={st.id}
              onClick={() => onOpenSubtaskDrawer(st.id)}
            >
              <span className="plan-dag-node-top">
                <span className={`status-dot ${failed ? 'status-dot--err' : st.status === 'merged' ? 'status-dot--ok' : st.status === 'running' ? 'status-dot--run status-dot--pulse' : 'status-dot--muted'}`} />
                <span className="monogram monogram--specialist monogram--sm">{mono}</span>
                <span className="plan-dag-node-name">{st.title}</span>
              </span>
              <span className="plan-dag-node-meta muted">
                <span>{subtaskStatusWord(st.status)}</span>
                {st.allowPaths.length > 0 ? <span className="mono">允许 {st.allowPaths.join(', ')}</span> : null}
                {st.verifyCommand ? <span className="mono">验收 {st.verifyCommand}</span> : null}
              </span>
            </button>
          );
        })}
        <div className="plan-dag-join" />
        <div className="plan-dag-tier"><span className="plan-dag-tier-label">汇流 · 集成工作树</span></div>
        <div className="plan-dag-node plan-dag-node--merge">
          <span className="plan-dag-node-top">
            <GitBranch size={13} strokeWidth={1.6} aria-hidden="true" />
            <span className="plan-dag-node-name mono">{plan.integrationBranch ?? 'integration'}</span>
            <span className="diff-stat-add">+{totals.add}</span>
            <span className="diff-stat-del">-{totals.del}</span>
          </span>
        </div>
        <div className="plan-dag-join" />
        <div className="plan-dag-tier"><span className="plan-dag-tier-label">交付</span></div>
        <div className="plan-dag-node plan-dag-node--main">
          <span className="plan-dag-node-top">
            <GitBranch size={13} strokeWidth={1.6} aria-hidden="true" />
            <span className="plan-dag-node-name mono">{plan.targetBranch ?? 'main'}</span>
            <span className={`chip ${plan.status === 'merged' ? 'chip--add' : plan.status === 'ready_to_merge' ? 'chip--attend' : ''}`}>
              {plan.status === 'merged' ? '已合入' : plan.status === 'ready_to_merge' ? '待你验收' : planStatusWord(plan.status)}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}