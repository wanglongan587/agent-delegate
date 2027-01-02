import type { Message, PlannerChannel, TaskRoutingReceipt } from '@agent-delegate/contracts';
import type {
  DagOrchestratorContext as Context,
  DirectSpecialistTurnInput,
  WakeupChannelState,
} from './dag-orchestrator-types.js';
import type { DelegationStep } from '../../ports/delegation.js';
import type { DriverRunCompletion } from '../runs/index.js';
import { independentReview, isIndependent } from './independent-review.js';
import {
  handoffRequest,
  nextCandidate,
  preserveFailure,
  testRequest,
} from './delegation-handoff.js';
import { reviewCandidates } from '../routing/delegation-policy.js';

// A user stop also applies to a queued test or repair. Persist it against the
// source run so startup recovery cannot mistake it for an interrupted review.
export function stopPendingCheck(ctx: Context, req: DirectSpecialistTurnInput) {
  const r = req.routingReceipt;
  const reviewedRunId = r?.reviewedRunId ?? r?.testOf ?? r?.repairOf;
  if (!r?.taskMessageId || !reviewedRunId || !ctx.isStoreOpen() || ctx.isDisposed()) return;
  const reason = '用户已停止后续检查，未自动重启。';
  const message = ctx.messagesRepo.create({
    channelId: req.channel.id,
    senderType: 'system',
    senderAgentId: null,
    content: reason,
    metadata: {
      routingReceipt: { ...r, reviewedRunId, reviewState: 'pending', waitingReason: reason },
    },
    createdAt: ctx.now(),
  });
  ctx.safePublish({
    event_type: 'message.created',
    workspace_id: req.channel.workspaceId,
    channel_id: req.channel.id,
    payload: { message },
  });
}

function schedule(
  ctx: Context,
  state: WakeupChannelState,
  next: DirectSpecialistTurnInput,
  messageId: number,
) {
  const { channel, routingReceipt } = next;
  if (!routingReceipt) return;
  ctx.safePublish({
    event_type: 'routing.decided',
    workspace_id: channel.workspaceId,
    channel_id: channel.id,
    payload: {
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      messageId,
      receipt: routingReceipt,
    },
  });
  state.pendingDirectTurns.unshift(next);
}

export async function specialistFailure(
  ctx: Context,
  req: DirectSpecialistTurnInput,
  state: WakeupChannelState,
  step: DelegationStep | undefined,
  completion: DriverRunCompletion,
  messages: readonly Message[],
  cancelled: () => boolean,
) {
  const route = req.routingReceipt;
  if (!route?.taskMessageId || cancelled()) return;
  let follow: DirectSpecialistTurnInput | undefined;
  if (step) {
    const next = await preserveFailure(ctx, step, completion, cancelled);
    if (next && !cancelled()) follow = handoffRequest(ctx, req, messages, step, next);
  } else if (route.readOnly && !completion.policyFailureKind && completion.status === 'failed') {
    const rule = route.isVerificationTurn ? 'team_review' : route.matchedRuleId;
    const source = messages.find((m) => m.metadata.runId === route.reviewedRunId)?.metadata
      .routingReceipt;
    const next =
      rule &&
      nextCandidate(
        ctx,
        req.channel,
        route,
        completion.runId,
        rule,
        source ? [source.selectedRoleId, ...(source.attemptedRoleIds ?? [])] : [],
      );
    if (next && (!route.isVerificationTurn || (source && isIndependent(next.agent.id, source)))) {
      follow = {
        ...req,
        ...next,
        adapterOverride: null,
        modelOverride: null,
        effortOverride: null,
        freshCleanSession: true,
        readOnlyOverride: true,
      };
    }
  }
  if (follow) {
    schedule(ctx, state, follow, route.taskMessageId);
    return true;
  }
  return false;
}

export function scheduleChecks(
  ctx: Context,
  req: DirectSpecialistTurnInput,
  state: WakeupChannelState,
  channel: PlannerChannel,
  output: Message,
  messages: readonly Message[],
  managed: boolean,
) {
  const receipt = output.metadata.routingReceipt;
  const group = ctx.currentGroup?.(channel.workspaceId, receipt?.taskMessageId);
  const chosen = req.verifyReviewerAgent;
  let review;
  if (managed) {
    if (!receipt || !group?.classifierConfig.sources || !receipt.changeDigest) return;
    const test = testRequest(ctx, channel, output, messages);
    if (test) return schedule(ctx, state, test, output.id);
    const reviewer = reviewCandidates(
      group,
      ctx.rosterAgentsRepo.list(),
      ctx.doctorSnapshot?.() ?? null,
      ctx.getRateLimitedRoleIds?.(),
    ).find((a) => isIndependent(a.id, receipt));
    if (!reviewer) return;
    const bound: TaskRoutingReceipt = {
      ...receipt,
      routingGroupId: group.id,
      routingRevision: group.revision,
    };
    review = independentReview(
      channel,
      reviewer,
      { ...output, metadata: { ...output.metadata, routingReceipt: bound } },
      req.message,
      messages,
      true,
    );
  } else {
    if (!chosen) return;
    const reviewer = ctx.rosterAgentsRepo.findById(chosen.id);
    if (
      !reviewer?.enabled ||
      reviewer.adapterId !== chosen.adapterId ||
      reviewer.model !== chosen.model
    )
      return;
    review = independentReview(channel, reviewer, output, req.message, messages, false);
  }
  schedule(ctx, state, review, output.id);
}
