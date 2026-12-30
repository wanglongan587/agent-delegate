import { z } from 'zod/v4';
import {
  type AdapterId,
  allowPathsOverlap,
  type DoctorReport,
  type EngineQuotaStatus,
  type ExecutionPlan,
  getEngineAvailability,
  type QuotaGovernorDecision,
  type RosterAgent,
  type SafeSessionId,
  SafeSessionIdSchema,
  type Subtask,
} from '@agent-delegate/contracts';
import { evaluateHighRiskDiffFuse } from '../../domain/plans/high-risk-diff-fuse.js';
import { formatDeliberateDecisionsPromptBlock } from '../../domain/plan/spec-trace-policy.js';
import { evaluateQuotaGovernorDecision } from '../../domain/runs/quota-governor-policy.js';
import { inferModelFamily, type ModelFamily } from '../../domain/routing/model-family.js';
import type {
  DeliberateDecisionsRepositoryPort,
  EventsLogRepositoryPort,
  ExecutionPlansRepositoryPort,
  PermissionRequestsRepositoryPort,
  RequirementCardsRepositoryPort,
  RosterAgentsRepositoryPort,
  SubtaskRunsRepositoryPort,
  SubtasksRepositoryPort,
} from '../../ports/repositories.js';
import type { EventBusFullPort } from '../../ports/runtime.js';
import type { WorktreeManagerPort } from '../../ports/worktree.js';

const CORE_PATH_RE =
  /(?:^|\/)(?:auth|security|permission|migration|schema|sqlite|merge-gate|policy|crypto|secret|token)[^/]*\.(?:ts|tsx|js|mjs|sql)$/i;

const VerdictSchema = z
  .object({
    verdict: z.enum(['approved', 'blocked']),
    blockers: z.array(
      z.object({
        category: z.string().trim().min(1),
        file: z.string().trim().min(1),
        line: z.number().int().min(1),
        narrowFix: z.string().trim().min(1),
      }),
    ),
  })
  .superRefine((v, ctx) => {
    if (v.verdict === 'blocked' && v.blockers.length === 0)
      ctx.addIssue({ code: 'custom', path: ['blockers'], message: 'Needs >=1 blocker.' });
  });

type Blocker = z.infer<typeof VerdictSchema>['blockers'][number];

export interface ColdStartReviewInvocation {
  readonly reviewer: RosterAgent;
  readonly reviewerFamily: ModelFamily;
  readonly sessionId: SafeSessionId;
  readonly prompt: string;
  readonly cwd: string;
  readonly readOnly: true;
  readonly round: number;
  readonly stepIndex: number;
}

interface ReviewerOutcome {
  readonly reviewerId: string;
  readonly adapterId: AdapterId;
  readonly family: ModelFamily;
  readonly stepIndex: number;
  readonly sessionId: SafeSessionId;
  readonly runId: string | null;
  readonly verdict: 'approved' | 'blocked' | 'invalid';
  readonly blockers: readonly Blocker[];
}

interface RunGateDeps {
  readonly executionPlansRepo: ExecutionPlansRepositoryPort;
  readonly subtasksRepo: SubtasksRepositoryPort;
  readonly subtaskRunsRepo: SubtaskRunsRepositoryPort;
  readonly requirementCardsRepo?: RequirementCardsRepositoryPort;
  readonly deliberateDecisionsRepo?: DeliberateDecisionsRepositoryPort;
  readonly rosterAgentsRepo: RosterAgentsRepositoryPort;
  readonly eventsLogRepo: EventsLogRepositoryPort;
  readonly permissionRequestsRepo?: PermissionRequestsRepositoryPort;
  readonly worktreeManager: Pick<WorktreeManagerPort, 'getPlanDiff'>;
  readonly eventBus: EventBusFullPort;
  readonly eligibleReviewers?: readonly RosterAgent[];
  readonly isReviewCurrent?: (head: string, reviewers: readonly string[]) => Promise<boolean>;
  readonly invokeColdStartReviewer: (
    inv: ColdStartReviewInvocation,
  ) => Promise<{ readonly rawText: string; readonly runId?: string | null }>;
  readonly enqueueWakeup: (input: {
    readonly plannerChannelId: string;
    readonly trigger: 'merge_conflict_or_error';
    readonly planId?: string | null;
    readonly note?: string;
  }) => void;
  readonly scheduleReadySubtasks?: (planId: string) => Promise<unknown>;
  readonly getDoctorReport?: () => DoctorReport | null;
  readonly getQuotaGovernorDecision?: () =>
    Promise<QuotaGovernorDecision | null> | QuotaGovernorDecision | null;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
  readonly maxAutoRejectRounds?: number;
}

export function parseAdversarialReviewVerdict(rawText: string): z.infer<typeof VerdictSchema> {
  const t = rawText.trim();
  let c = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(t)?.[1]?.trim() ?? t;
  if (!(c.startsWith('{') && c.endsWith('}'))) {
    const s = c.indexOf('{');
    const e = c.lastIndexOf('}');
    if (s >= 0 && e > s) c = c.slice(s, e + 1);
  }
  return VerdictSchema.parse(JSON.parse(c) as unknown);
}

function dedupeBlockers(outcomes: readonly ReviewerOutcome[]): Blocker[] {
  const seen = new Set<string>();
  const out: Blocker[] = [];
  for (const o of outcomes)
    for (const b of o.blockers) {
      const k = `${b.category}|${b.file}|${String(b.line)}|${b.narrowFix}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(b);
      }
    }
  return out;
}

export function evaluateMakerConsensus(
  outcomes: readonly ReviewerOutcome[],
  lowRiskSmallDiff: boolean,
): { readonly decided: boolean; readonly approved: boolean; readonly blockers: Blocker[] } {
  if (outcomes.length === 0) return { decided: false, approved: false, blockers: [] };
  const okCount = outcomes.filter((o) => o.verdict === 'approved').length;
  const blocked = outcomes.filter((o) => o.verdict === 'blocked');
  if (lowRiskSmallDiff && outcomes.length === 1 && okCount === 1)
    return { decided: true, approved: true, blockers: [] };
  if (outcomes.length >= 2 && okCount >= 2 && blocked.length === 0)
    return { decided: true, approved: true, blockers: [] };
  if (outcomes.length >= 2 && blocked.length >= 2 && okCount === 0)
    return { decided: true, approved: false, blockers: dedupeBlockers(blocked) };
  if (outcomes.length >= 3) {
    const ok = okCount > blocked.length && okCount >= 2;
    return { decided: true, approved: ok, blockers: ok ? [] : dedupeBlockers(blocked) };
  }
  return { decided: false, approved: false, blockers: dedupeBlockers(blocked) };
}

function selectCrossFamilyReviewers(
  plan: ExecutionPlan,
  subtasks: readonly Subtask[],
  agents: readonly RosterAgent[],
  doctor: DoctorReport | null,
  opts?: {
    readonly offloadReadOnlyReviewTo?: AdapterId | null;
    readonly maxReviewers?: number;
  },
) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const planner = byId.get(plan.plannerAgentId);
  const primary = inferModelFamily(planner?.adapterId ?? null, planner?.model ?? null);
  const makers = new Set<ModelFamily>([primary]);
  for (const st of subtasks) {
    const ag = st.assigneeRosterId ? byId.get(st.assigneeRosterId) : undefined;
    if (st.ephemeralSpec)
      makers.add(inferModelFamily(st.ephemeralSpec.adapterId, st.ephemeralSpec.model ?? null));
    else if (ag) makers.add(inferModelFamily(ag.adapterId, ag.model ?? null));
  }
  const offloadTarget = opts?.offloadReadOnlyReviewTo ?? null;
  const maxReviewers = Math.max(1, opts?.maxReviewers ?? 3);
  const scored = agents
    .filter((a) => {
      if (!a.enabled || a.id === plan.plannerAgentId) return false;
      const st = doctor?.adapters.find((e) => e.adapterId === a.adapterId);
      return st === undefined || getEngineAvailability(st).usable;
    })
    .map((agent) => {
      const family = inferModelFamily(agent.adapterId, agent.model ?? null);
      const tier =
        (offloadTarget !== null && agent.adapterId === offloadTarget ? -10 : 0) +
        (!makers.has(family) && family !== 'other' ? 0 : family !== primary ? 10 : 20) +
        ((agent.permissionMode ?? 'workspace_write') === 'readonly_review' ? 0 : 2) +
        (agent.canDelegate ? 1 : 0);
      return { agent, family, tier };
    })
    .sort((a, b) => a.tier - b.tier || a.agent.id.localeCompare(b.agent.id));

  const selected: Array<{ readonly agent: RosterAgent; readonly family: ModelFamily }> = [];
  const usedIds = new Set<string>();
  const usedFamilies = new Set<ModelFamily>();
  for (const pass of [true, false])
    for (const item of scored) {
      if (selected.length >= maxReviewers) break;
      if (usedIds.has(item.agent.id)) continue;
      if (pass && item.family !== 'other' && usedFamilies.has(item.family)) continue;
      selected.push({ agent: item.agent, family: item.family });
      usedIds.add(item.agent.id);
      usedFamilies.add(item.family);
    }
  return selected;
}

function findAffectedSubtasks(
  subtasks: readonly Subtask[],
  blockers: readonly Blocker[],
): Subtask[] {
  const cand = subtasks.filter(
    (st) => !st.optional && (st.status === 'merged' || st.status === 'awaiting_review'),
  );
  if (cand.length === 0) return [];
  const matched = cand.filter(
    (st) =>
      st.allowPaths.length > 0 &&
      blockers.some((b) => st.allowPaths.some((ap) => allowPathsOverlap(b.file, ap))),
  );
  if (matched.length > 0) return matched;
  const open = cand.filter((st) => st.allowPaths.length === 0);
  return open.length > 0 ? open : [cand[cand.length - 1]!];
}

export async function runAdversarialReviewGate(
  deps: RunGateDeps,
  input: {
    readonly plan: ExecutionPlan;
    readonly repoPath: string;
    readonly deliverySummary?: string | null;
    readonly verificationNotes?: string | null;
  },
) {
  const idGen =
    deps.idGenerator ??
    (() => `adv_${String(Date.now())}_${Math.random().toString(36).slice(2, 10)}`);
  const maxRounds = Math.max(1, deps.maxAutoRejectRounds ?? 2);
  const { plan } = input;
  const round =
    deps.eventsLogRepo
      .listAfterSeq(0, {
        workspaceId: plan.workspaceId,
        channelId: plan.plannerChannelId,
        eventType: 'plan.adversarial_review_rejected',
      })
      .filter((ev) => (ev.payload as { readonly planId?: unknown } | null)?.planId === plan.id)
      .length + 1;
  const subtasks = deps.subtasksRepo.listByPlan(plan.id);
  const hasWt =
    plan.integrationBranch !== null && plan.targetBranch !== null && plan.baseRef !== null;
  const diff = hasWt
    ? await deps.worktreeManager.getPlanDiff({
        repoPath: input.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        baseRef: plan.baseRef!,
        dirtySnapshotCommit: plan.dirtySnapshotCommit,
        integrationBranch: plan.integrationBranch!,
        statOnly: false,
      })
    : { baseRef: 'local', headRef: 'local', files: [], unifiedDiff: null, truncated: false };
  const changedLines = diff.files.reduce((acc, f) => acc + f.additions + f.deletions, 0);
  const fuse = evaluateHighRiskDiffFuse({
    diffRevisionKey: `${diff.baseRef}..${diff.headRef}`,
    files: diff.files.map((f) => ({
      path: f.path,
      ...(diff.unifiedDiff !== null ? { unifiedDiff: diff.unifiedDiff } : {}),
    })),
  });
  const lowRiskSmallDiff =
    !fuse.triggered &&
    !diff.files.some((f) => CORE_PATH_RE.test(f.path)) &&
    !diff.truncated &&
    diff.files.length <= 3 &&
    changedLines <= 120;
  const agents = deps.rosterAgentsRepo.list();
  const doctorReport = deps.getDoctorReport?.() ?? null;
  const engSts: EngineQuotaStatus[] = [];
  for (const e of doctorReport?.adapters ?? []) {
    const q = e.quota;
    if (!q) continue;
    const u = Math.max(
      q.primary?.usedPercent ?? -1,
      q.secondary?.usedPercent ?? -1,
      q.blocked ? 100 : 0,
    );
    const resetsAt = q.primary?.resetsAt ?? q.secondary?.resetsAt ?? null;
    engSts.push({
      adapterId: e.adapterId,
      usedPercent5h: u,
      source: 'native_probe',
      resetsAt,
      headroomPercent: 100 - u,
      blocked: q.blocked === true,
    });
  }
  const governorDecision =
    (await deps.getQuotaGovernorDecision?.()) ??
    evaluateQuotaGovernorDecision({
      engineStatuses: engSts,
      highRiskOrCoreTask: !lowRiskSmallDiff,
    });
  const isEcoMode = governorDecision.mode === 'eco';
  const allowSingleEarlyStop =
    isEcoMode || (lowRiskSmallDiff && governorDecision.mode !== 'max_flywheel');
  // The governor can reduce the number of reviews, never extend a confirmed team's allowlist.
  const reviewers =
    deps.eligibleReviewers?.slice(0, isEcoMode ? 1 : 3).map((agent) => ({
      agent,
      family: inferModelFamily(agent.adapterId, agent.model ?? null),
    })) ??
    selectCrossFamilyReviewers(plan, subtasks, agents, doctorReport, {
      offloadReadOnlyReviewTo: governorDecision.offloadReadOnlyReviewTo,
      maxReviewers: isEcoMode ? 1 : 3,
    });
  if (deps.eligibleReviewers && !reviewers.length)
    return {
      outcome: 'waiting_for_review' as const,
      round,
      reviews: [],
      summary: '当前没有可用且已授权的复核者。',
    };
  if (reviewers.length === 0)
    return {
      outcome: 'approved' as const,
      round,
      earlyStopped: true,
      lowRiskSmallDiff,
      reviews: [],
      summary: 'No eligible reviewer; skipped.',
    };

  const card =
    (plan.requirementCardId ? deps.requirementCardsRepo?.findById(plan.requirementCardId) : null) ??
    deps.requirementCardsRepo?.listByTargetChannel(plan.plannerChannelId).at(-1) ??
    null;
  const cardText = card
    ? `Title: ${card.title}\nGoal: ${card.backgroundGoal}\nDecisions: ${card.agreedDecisions.join('; ') || '(none)'}\nExcluded: ${card.excludedScope.join('; ') || '(none)'}`
    : '(None)';
  const verifyText = subtasks
    .map(
      (st) =>
        `- [${st.id}] ${st.title} (${st.status}, verifyExitCode=${String(deps.subtaskRunsRepo.listBySubtask(st.id).at(-1)?.verifyExitCode ?? null)})`,
    )
    .join('\n');
  const decisionsText = formatDeliberateDecisionsPromptBlock(
    deps.deliberateDecisionsRepo?.listByWorkspace(plan.workspaceId, { status: 'active' }),
  );
  const prompt = [
    '[MAKER Cold-Start Cross-Family Adversarial Review]',
    'Output ONLY JSON: {"verdict":"approved"|"blocked","blockers":[{"category":string,"file":string,"line":number,"narrowFix":string}]}.',
    `### Plan: ${plan.title} (${plan.id})`,
    input.deliverySummary ? `Delivery Summary: ${input.deliverySummary.slice(0, 1200)}` : '',
    input.verificationNotes ? `Verification Notes: ${input.verificationNotes.slice(0, 800)}` : '',
    `### RequirementCard\n${cardText}`,
    decisionsText,
    `### Subtask Verification\n${verifyText || '(None)'}`,
    `### Changed Files\n${diff.files.map((f) => `- ${f.path} (+${String(f.additions)}/-${String(f.deletions)})`).join('\n') || '(None)'}`,
    `### Git Diff (baseRef...HEAD)\n${(diff.unifiedDiff ?? '(diff unavailable)').slice(0, 24_000)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const { workspaceId, plannerChannelId: channelId, plannerAgentId } = plan;
  const cwd = plan.integrationWorktreePath ?? input.repoPath;
  const outcomes: ReviewerOutcome[] = [];
  let consensus = evaluateMakerConsensus(outcomes, allowSingleEarlyStop);

  for (let idx = 0; idx < reviewers.length; idx += 1) {
    const candidate = reviewers[idx]!;
    const stepIndex = idx + 1;
    const nonce =
      idGen()
        .replace(/[^A-Za-z0-9_-]/g, '')
        .slice(0, 12) || 's';
    const sessionId = SafeSessionIdSchema.parse(
      `adv_${plan.id}_r${String(round)}_s${String(stepIndex)}_${nonce}`.slice(0, 256),
    );
    let verdict: 'approved' | 'blocked' | 'invalid';
    let blockers: Blocker[] = [];
    let runId: string | null = null;
    try {
      const invoked = await deps.invokeColdStartReviewer({
        reviewer: candidate.agent,
        reviewerFamily: candidate.family,
        sessionId,
        prompt,
        cwd,
        readOnly: true,
        round,
        stepIndex,
      });
      runId = invoked.runId ?? null;
      ({ verdict, blockers } = parseAdversarialReviewVerdict(invoked.rawText));
    } catch {
      verdict = 'invalid';
    }
    outcomes.push({
      reviewerId: candidate.agent.id,
      adapterId: candidate.agent.adapterId,
      family: candidate.family,
      stepIndex,
      sessionId,
      runId,
      verdict,
      blockers,
    });
    consensus = evaluateMakerConsensus(outcomes, allowSingleEarlyStop);
    if (consensus.decided) break;
  }

  if (
    deps.isReviewCurrent &&
    !(await deps.isReviewCurrent(
      diff.headRef,
      outcomes.map((o) => o.reviewerId),
    ))
  ) {
    return {
      outcome: 'waiting_for_review' as const,
      round,
      reviews: outcomes,
      summary: '审核期间文件、执行批次或授权已变更。',
    };
  }
  const finalApproved = consensus.decided
    ? consensus.approved
    : outcomes.every((o) => o.verdict === 'approved') && outcomes.length > 0;
  if (finalApproved) {
    const earlyStopped = allowSingleEarlyStop && outcomes.length === 1;
    return {
      outcome: 'approved' as const,
      round,
      earlyStopped,
      lowRiskSmallDiff,
      reviewedHead: diff.headRef,
      reviews: outcomes,
      summary: earlyStopped
        ? `MAKER early-stop green via ${outcomes[0]!.family}.`
        : `MAKER consensus approved (${outcomes.map((o) => o.family).join(' + ')}).`,
    };
  }

  const deduped = dedupeBlockers(outcomes);
  if (deps.eligibleReviewers && !deduped.length)
    return {
      outcome: 'waiting_for_review' as const,
      round,
      reviews: outcomes,
      summary: '没有可核实的审核结论，等待复核。',
    };
  const fb = {
    category: 'review_inconclusive',
    file: diff.files[0]?.path ?? 'plan',
    line: 1,
    narrowFix: 'Reviewer output invalid or inconclusive.',
  };
  const finalBlockers =
    consensus.blockers.length > 0 ? consensus.blockers : deduped.length > 0 ? deduped : [fb];
  const ts = (deps.now ?? (() => new Date().toISOString()))();
  const lines = finalBlockers
    .map((b) => `- [${b.category}] ${b.file}:${String(b.line)} -> ${b.narrowFix}`)
    .join('\n');
  const pub = (event_type: string, payload: unknown) =>
    deps.eventBus.publish({
      event_type,
      workspace_id: workspaceId,
      channel_id: channelId,
      created_at: ts,
      payload,
    });

  if (round <= maxRounds) {
    const affectedIds: string[] = [];
    for (const st of findAffectedSubtasks(subtasks, finalBlockers)) {
      const updated =
        deps.subtasksRepo.update(st.id, {
          status: 'changes_requested',
          latestReviewFeedback: `[MAKER Round ${String(round)}]\n${lines}`,
          updatedAt: ts,
        }) ?? st;
      affectedIds.push(updated.id);
      pub('subtask.review_recorded', {
        planId: plan.id,
        subtask: updated,
        verdict: 'request_changes',
        reviewerFeedback: updated.latestReviewFeedback,
        mergedCommit: null,
      });
      pub('subtask.status_changed', {
        planId: plan.id,
        subtask: updated,
        previousStatus: st.status,
      });
    }
    pub('plan.adversarial_review_rejected', {
      planId: plan.id,
      round,
      blockers: finalBlockers,
      affectedSubtaskIds: affectedIds,
    });
    deps.enqueueWakeup({
      plannerChannelId: channelId,
      trigger: 'merge_conflict_or_error',
      planId: plan.id,
      note: `MAKER round ${String(round)}/${String(maxRounds)} blocked:\n${lines}`,
    });
    if (deps.scheduleReadySubtasks !== undefined) await deps.scheduleReadySubtasks(plan.id);
    return {
      outcome: 'rejected_for_rework' as const,
      round,
      maxAutoRejectRounds: maxRounds,
      lowRiskSmallDiff,
      blockers: finalBlockers,
      affectedSubtaskIds: affectedIds,
      reviews: outcomes,
      summary: `MAKER round ${String(round)}/${String(maxRounds)} requested changes.`,
    };
  }

  const targetPaths = [...new Set(finalBlockers.map((b) => b.file))];
  const escId = `adv_esc_${plan.id}`;
  const existing = deps.permissionRequestsRepo
    ?.list({ status: 'pending', sessionId: escId })
    .find((r) => r.toolName === 'adversarial_review_escalation');
  const permissionRequestId = existing?.id ?? idGen();
  if (existing === undefined) {
    const base = {
      runId: escId,
      sessionId: escId,
      toolName: 'adversarial_review_escalation',
      category: 'other' as const,
      description: `[MAKER Escalation Round ${String(round)}] Still blocked after ${String(maxRounds)} auto-reject rounds:\n${lines}`,
    };
    deps.permissionRequestsRepo?.create({
      id: permissionRequestId,
      ...base,
      processRunId: null,
      workspaceId,
      channelId,
      subtaskId: null,
      agentId: plannerAgentId,
      adapterId: deps.rosterAgentsRepo.findById(plannerAgentId)?.adapterId ?? 'claude-code',
      targetPaths,
      command: null,
      status: 'pending',
      createdAt: ts,
    });
    deps.eventBus.publishCanonicalAgentEvent(
      {
        type: 'permission_requested',
        requestId: permissionRequestId,
        ...base,
        ...(targetPaths.length > 0 ? { targetPaths } : {}),
        timestamp: ts,
      },
      { workspace_id: workspaceId, channel_id: channelId },
    );
  }
  const paused =
    deps.executionPlansRepo.update(plan.id, { status: 'paused', updatedAt: ts }) ?? plan;
  pub('plan.status_changed', {
    planId: paused.id,
    workspaceId,
    plannerChannelId: channelId,
    previousStatus: plan.status,
    status: paused.status,
    reason: 'Escalated to Inbox after max MAKER auto-reject rounds.',
  });
  pub('plan.adversarial_review_escalated', {
    planId: plan.id,
    round,
    permissionRequestId,
    blockers: finalBlockers,
  });
  return {
    outcome: 'escalated_to_inbox' as const,
    round,
    permissionRequestId,
    lowRiskSmallDiff,
    blockers: finalBlockers,
    reviews: outcomes,
    summary: `Escalated to Inbox after ${String(maxRounds)} automatic MAKER reject rounds.`,
  };
}
