import type {
  DiffFileEntry,
  ExecutionPlan,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  WorkspaceLesson,
} from '@agent-delegate/contracts';
import type { BroMorningBrief } from './inbox-types.js';
import { countVerifyFailures, getLatestSubtaskRun, verifyStatusSummary } from './merge-gate.js';

export const BRO_HIGH_NET_CHURN_THRESHOLD = 400;

interface BroBriefInputs {
  readonly plans?: readonly ExecutionPlan[];
  readonly planDetails?: Readonly<Record<string, PlanDetailResponse>>;
  readonly reviewByPlanId?: Readonly<Record<string, PlanReviewStateResponse>>;
  readonly diffFilesByPlanId?: Readonly<Record<string, readonly DiffFileEntry[]>>;
  readonly permissions?: readonly PermissionRequestRecord[];
  readonly lessonsByWorkspaceId?: Readonly<Record<string, readonly WorkspaceLesson[]>>;
  readonly adversarialConflictPlanIds?: readonly string[];
}

export function hasBroBriefContent(bro: BroMorningBrief | null | undefined): boolean {
  if (!bro) return false;
  return (
    bro.collapsedGreenSubtaskCount > 0 ||
    bro.highRiskFuses.length > 0 ||
    bro.crossFamilyDisagreements.length > 0 ||
    bro.highNetChurn.length > 0 ||
    bro.seen3xLessons.length > 0 ||
    bro.notRunItems.length > 0
  );
}

export function deriveBroMorningBrief(args: BroBriefInputs): BroMorningBrief | null {
  const {
    plans = [],
    planDetails = {},
    reviewByPlanId = {},
    diffFilesByPlanId = {},
    permissions = [],
    lessonsByWorkspaceId = {},
    adversarialConflictPlanIds = [],
  } = args;
  const conflictSet = new Set(adversarialConflictPlanIds);
  const fusePerms = permissions.filter(
    (p) => p.status === 'pending' && p.toolName === 'high_risk_diff_fuse',
  );

  const highRiskFuses: BroMorningBrief['highRiskFuses'][number][] = [];
  const crossFamilyDisagreements: BroMorningBrief['crossFamilyDisagreements'][number][] = [];
  const highNetChurn: BroMorningBrief['highNetChurn'][number][] = [];
  const notRunItems: BroMorningBrief['notRunItems'][number][] = [];
  let collapsedGreenSubtaskCount = 0;

  for (const plan of plans) {
    const detail = planDetails[plan.id];
    const subtasks = detail?.subtasks ?? [];
    const runs = detail?.runs ?? [];
    const subtaskIds = new Set(subtasks.map((s) => s.id));
    const review = reviewByPlanId[plan.id];
    const matchedFuse = fusePerms.filter(
      (p) =>
        p.runId === `fuse_${plan.id}` ||
        (p.subtaskId && subtaskIds.has(p.subtaskId)) ||
        p.channelId === plan.plannerChannelId,
    );
    const hasHighRiskFuse = review?.highRiskFuse?.triggered === true || matchedFuse.length > 0;
    const adv = plan.verificationEvidence?.adversarialReview;
    const hasDisagreement =
      adv?.status === 'failed' ||
      (adv?.round ?? 0) > 1 ||
      conflictSet.has(plan.id) ||
      subtasks.some(
        (st) =>
          st.status === 'changes_requested' ||
          Boolean(st.latestReviewFeedback?.includes('[MAKER Round')),
      );
    if (!hasHighRiskFuse && !hasDisagreement && countVerifyFailures(subtasks, runs) === 0) {
      for (const st of subtasks) {
        if (st.status === 'merged' || getLatestSubtaskRun(runs, st.id)?.verifyExitCode === 0)
          collapsedGreenSubtaskCount += 1;
      }
    }
    if (plan.status === 'merged' || plan.status === 'cancelled') continue;

    if (hasHighRiskFuse) {
      const cats = new Set<string>(review?.highRiskFuse?.hits.map((h) => h.category) ?? []);
      if (cats.size === 0 && matchedFuse.length > 0) cats.add('high_risk_diff_fuse');
      highRiskFuses.push({ planId: plan.id, title: plan.title, categories: [...cats] });
    }
    if (hasDisagreement) {
      crossFamilyDisagreements.push({
        planId: plan.id,
        title: plan.title,
        detail:
          adv?.status === 'failed'
            ? adv.summary || '跨家族对抗审阅未通过'
            : (adv?.round ?? 0) > 1
              ? `经历 ${adv!.round} 轮对抗返工`
              : '存在跨家族审阅分歧或返工意见',
      });
    }
    const diffFiles = diffFilesByPlanId[plan.id];
    if (diffFiles !== undefined) {
      let additions = 0;
      let deletions = 0;
      for (const f of diffFiles) {
        additions += f.additions;
        deletions += f.deletions;
      }
      const netChurn = additions - deletions;
      if (netChurn >= BRO_HIGH_NET_CHURN_THRESHOLD)
        highNetChurn.push({ planId: plan.id, title: plan.title, additions, deletions, netChurn });
    }
    const reasons: string[] = [];
    if (detail !== undefined) {
      const vs = verifyStatusSummary(subtasks, runs);
      if (vs.kind === 'unrun' || vs.kind === 'none') reasons.push(vs.label);
    }
    const ev = plan.verificationEvidence ?? null;
    if (ev === null && plan.status === 'ready_to_merge') reasons.push('缺少机器证据包');
    else if (ev !== null) {
      if (ev.redCheck.status === 'not_run') reasons.push('Red Check Not run');
      if (ev.holdoutSuite.status === 'not_run') reasons.push('Holdout Not run');
      if (ev.characterization.status === 'not_run') reasons.push('Characterization Not run');
      if (ev.adversarialReview?.status === 'not_run') reasons.push('Adversarial Not run');
    }
    if (reasons.length > 0) notRunItems.push({ planId: plan.id, title: plan.title, reasons });
  }

  const seen3xLessons: BroMorningBrief['seen3xLessons'][number][] = [];
  for (const [workspaceId, list] of Object.entries(lessonsByWorkspaceId)) {
    for (const l of list) {
      if (l.status === 'promotion_ready')
        seen3xLessons.push({
          lessonId: l.id,
          workspaceId,
          title: l.title,
          distinctDaysCount: l.distinctDays.length,
          observationCount: l.observationCount,
        });
    }
  }

  const bro: BroMorningBrief = {
    collapsedGreenSubtaskCount,
    highRiskFuses,
    crossFamilyDisagreements,
    highNetChurn,
    seen3xLessons,
    notRunItems,
  };
  return hasBroBriefContent(bro) ? bro : null;
}
