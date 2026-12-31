import type {
  ClauseTraceRow,
  ExecutionPlan,
  PlanDetailResponse,
  RequirementCard,
  VerificationGateStatus,
} from '@agent-delegate/contracts';
import { getLatestSubtaskRun, verifyStatusSummary } from '../../../shared/lib/merge-gate.js';

interface HonestEvidenceGateRow {
  readonly id:
    | 'verify'
    | 'red_check'
    | 'holdout'
    | 'characterization'
    | 'adversarial_review'
    | 'browser_receipt';
  readonly label: string;
  readonly status: VerificationGateStatus;
  readonly statusLabel: string;
  readonly detail: string;
}

interface ClauseTraceSummary {
  readonly coveragePercent: number;
  readonly rows: readonly ClauseTraceRow[];
  readonly unmappedClauseIds: readonly string[];
  readonly excludedScope: readonly string[];
}

const labelFor = (s: VerificationGateStatus, passed: string): string =>
  s === 'passed' ? passed : s === 'failed' ? 'Failed' : s === 'skipped' ? 'Skipped' : 'Not run';

export function deriveHonestEvidenceGates(
  plan: ExecutionPlan | null,
  detail: PlanDetailResponse | undefined,
): readonly HonestEvidenceGateRow[] {
  const vs = detail !== undefined ? verifyStatusSummary(detail.subtasks, detail.runs) : null;
  const vSt: VerificationGateStatus =
    vs !== null && (vs.kind === 'passed' || vs.kind === 'failed') ? vs.kind : 'not_run';
  const ev = plan?.verificationEvidence ?? null;
  const redSt = ev?.redCheck.status ?? 'not_run';
  const holdSt = ev?.holdoutSuite.status ?? 'not_run';
  const charSt = ev?.characterization.status ?? 'not_run';
  const adv = ev?.adversarialReview;
  const advSt = adv?.status ?? 'not_run';
  const br = ev?.browserReceipt;
  const brSt = br?.status ?? 'not_run';
  const ch = ev?.characterization;
  const charDetail = !ch
    ? '未运行特征快照比对'
    : charSt === 'failed' && ch.mismatches.length > 0
      ? `${ch.mismatches.length} 处不一致：${ch.mismatches[0]}`
      : ch.totalSnapshots > 0 && charSt === 'passed'
        ? `${ch.totalSnapshots} 个快照全部匹配`
        : ch.reason;
  const advDetail = !adv
    ? '未运行跨家族对抗审阅'
    : adv.status === 'passed' && adv.reviewerFamilies.length > 0
      ? `家族 ${adv.reviewerFamilies.join(' + ')} · Round ${adv.round}${adv.earlyStopped ? '（early-stop）' : ''}`
      : adv.summary || '未运行跨家族对抗审阅';
  const brDiff =
    br?.screenshot?.mismatchRatio !== null && br?.screenshot?.mismatchRatio !== undefined
      ? ` · 差异 ${(br.screenshot.mismatchRatio * 100).toFixed(2)}%`
      : '';
  const brDetail = !br
    ? '未启用可选无头浏览器回执'
    : br.status === 'passed'
      ? `console ${br.consoleErrorCount} / page ${br.pageErrorCount} / HTTP≥400 ${br.httpErrorCount}${brDiff}`
      : br.reason || '未启用可选无头浏览器回执';
  return [
    {
      id: 'verify',
      label: '命令验证',
      status: vSt,
      statusLabel: labelFor(vSt, 'Verified (exit 0)'),
      detail: vs?.label ?? '计划详情尚未加载',
    },
    {
      id: 'red_check',
      label: 'Red Check',
      status: redSt,
      statusLabel: labelFor(redSt, 'Red-Checked'),
      detail: ev?.redCheck.reason ?? '尚未运行 Red Check',
    },
    {
      id: 'holdout',
      label: 'Holdout 测试集',
      status: holdSt,
      statusLabel: labelFor(holdSt, 'Holdout-Passed'),
      detail: ev?.holdoutSuite.reason ?? '未运行 Holdout 测试集',
    },
    {
      id: 'characterization',
      label: '特征快照',
      status: charSt,
      statusLabel: labelFor(charSt, 'Characterization-Matched'),
      detail: charDetail,
    },
    {
      id: 'adversarial_review',
      label: '跨家族对抗审阅',
      status: advSt,
      statusLabel: labelFor(advSt, 'Cross-Family Approved'),
      detail: advDetail,
    },
    {
      id: 'browser_receipt',
      label: '浏览器回执',
      status: brSt,
      statusLabel: labelFor(brSt, 'Browser-Verified'),
      detail: brDetail,
    },
  ];
}

export function deriveClauseTraceSummary(
  plan: ExecutionPlan | null,
  detail: PlanDetailResponse | undefined,
  latestCard: RequirementCard | null,
): ClauseTraceSummary | null {
  const m = plan?.clauseTraceMatrix ?? null;
  if (m !== null) {
    return {
      coveragePercent: Math.round(m.coverageRatio * 100),
      rows: m.rows,
      unmappedClauseIds: m.unmappedClauseIds,
      excludedScope: m.restatement?.excludedScope ?? latestCard?.excludedScope ?? [],
    };
  }
  if (latestCard === null) return null;
  const fb = latestCard.sourceMessageIds;
  const clauses =
    latestCard.clauses && latestCard.clauses.length > 0
      ? latestCard.clauses.filter((c) => c.kind !== 'excluded')
      : [
          ...(latestCard.acceptanceCriteria ?? []).map((t, i) => ({
            id: `cl_acc_${i + 1}`,
            kind: 'acceptance' as const,
            text: t,
            sourceMessageIds: fb,
          })),
          ...latestCard.agreedDecisions.map((t, i) => ({
            id: `cl_inv_${i + 1}`,
            kind: 'invariant' as const,
            text: t,
            sourceMessageIds: fb,
          })),
        ];
  if (clauses.length === 0 && latestCard.excludedScope.length === 0) return null;
  const subtasks = detail?.subtasks ?? [];
  const runs = detail?.runs ?? [];
  const rows: ClauseTraceRow[] = clauses.map((cl) => {
    const matched = subtasks.filter((st) =>
      (st.clauseIds ?? []).length > 0
        ? st.clauseIds!.includes(cl.id)
        : `${st.title} ${st.prompt}`.includes(cl.id),
    );
    const subtaskIds = matched.map((st) => st.id);
    const verifiedBySubtaskIds = matched
      .filter(
        (st) =>
          st.status === 'merged' ||
          ((r) => r?.status === 'completed' && r.verifyExitCode === 0)(
            getLatestSubtaskRun(runs, st.id),
          ),
      )
      .map((st) => st.id);
    return {
      clauseId: cl.id,
      kind: cl.kind,
      text: cl.text,
      sourceMessageIds: cl.sourceMessageIds,
      subtaskIds,
      verifiedBySubtaskIds,
      covered: subtaskIds.length > 0,
    };
  });
  const unmappedClauseIds = rows.filter((r) => !r.covered).map((r) => r.clauseId);
  return {
    coveragePercent: rows.length
      ? Math.round(((rows.length - unmappedClauseIds.length) / rows.length) * 100)
      : 100,
    rows,
    unmappedClauseIds,
    excludedScope: latestCard.excludedScope,
  };
}
