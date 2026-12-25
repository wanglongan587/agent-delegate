import type { Channel, ExecutionPlan, PlanDetailResponse } from '@agent-delegate/contracts';

export interface ResolveChannelPlanInput {
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly channelsByWorkspace: Readonly<Record<string, readonly Channel[]>>;
  readonly plansByWorkspace: Readonly<Record<string, readonly ExecutionPlan[]>>;
  readonly planDetailsById?: Readonly<Record<string, PlanDetailResponse>>;
}

export interface ResolvedChannelPlan {
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly channel: Channel | null;
  readonly planId: string | null;
  readonly plan: ExecutionPlan | null;
  readonly detail: PlanDetailResponse | undefined;
  readonly isPlannerChannel: boolean;
  readonly isPlanReviewable: boolean;
  readonly planReviewReadOnly: boolean;
}

/**
 * Canonical `(workspaceId, channelId, planId)` plan ownership selector.
 * - Only `planner` channels can own a plan.
 * - Prioritizes `activeChannel.activePlanId` ONLY when ownership in `(workspaceId, channelId)`
 *   is positively verified via `plansByWorkspace[workspaceId]` or `planDetailsById`.
 * - Rejects foreign, unknown, or unverified `activePlanId` values (fail-closed).
 * - Falls back ONLY to the latest valid plan in `plansByWorkspace[workspaceId]` owned by `channelId`.
 * - Never falls back to `selectedPlanId`, `workspacePlans[0]`, or cross-channel `reviewStore`.
 * - Only `ready_to_merge` plans are review-writable (`isPlanReviewable = true`, `planReviewReadOnly = false`).
 */
export function resolveChannelPlan(input: ResolveChannelPlanInput): ResolvedChannelPlan {
  const { workspaceId, channelId, channelsByWorkspace, plansByWorkspace, planDetailsById } = input;
  if (workspaceId === null || channelId === null) {
    return {
      workspaceId,
      channelId,
      channel: null,
      planId: null,
      plan: null,
      detail: undefined,
      isPlannerChannel: false,
      isPlanReviewable: false,
      planReviewReadOnly: true,
    };
  }

  const rawChannels = channelsByWorkspace[workspaceId];
  const wsChannels = Array.isArray(rawChannels) ? rawChannels : [];
  const channel =
    wsChannels.find((c) => c.id === channelId && c.workspaceId === workspaceId) ?? null;
  if (channel === null || channel.type !== 'planner') {
    return {
      workspaceId,
      channelId,
      channel,
      planId: null,
      plan: null,
      detail: undefined,
      isPlannerChannel: false,
      isPlanReviewable: false,
      planReviewReadOnly: true,
    };
  }

  const rawPlans = plansByWorkspace[workspaceId];
  const wsPlans = Array.isArray(rawPlans) ? rawPlans : [];
  const ownedPlans = wsPlans.filter(
    (p) => p.workspaceId === workspaceId && p.plannerChannelId === channel.id,
  );

  let planId: string | null = null;
  let plan: ExecutionPlan | null = null;
  let detail: PlanDetailResponse | undefined;

  if (channel.activePlanId !== null) {
    const ownedMatch = ownedPlans.find((p) => p.id === channel.activePlanId);
    const detailCandidate = planDetailsById?.[channel.activePlanId];
    const detailMatches =
      detailCandidate !== undefined &&
      detailCandidate.plan.workspaceId === workspaceId &&
      detailCandidate.plan.plannerChannelId === channel.id;

    if (ownedMatch !== undefined || detailMatches) {
      planId = channel.activePlanId;
      detail = detailMatches ? detailCandidate : undefined;
      plan = detail?.plan ?? ownedMatch ?? null;
    }
  }

  if (planId === null) {
    const latestOwned = ownedPlans[ownedPlans.length - 1] ?? null;
    if (latestOwned !== null) {
      planId = latestOwned.id;
      const detailCandidate = planDetailsById?.[latestOwned.id];
      detail =
        detailCandidate !== undefined &&
        detailCandidate.plan.workspaceId === workspaceId &&
        detailCandidate.plan.plannerChannelId === channel.id
          ? detailCandidate
          : undefined;
      plan = detail?.plan ?? latestOwned;
    }
  }

  const isPlanReviewable = plan !== null && plan.status === 'ready_to_merge';

  return {
    workspaceId,
    channelId,
    channel,
    planId,
    plan,
    detail,
    isPlannerChannel: true,
    isPlanReviewable,
    planReviewReadOnly: !isPlanReviewable,
  };
}
