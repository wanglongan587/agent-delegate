import { activity } from './task-context.js';
import type { PlanServiceContext } from './plan-service-helpers.js';
import { reviewCandidates } from '../routing/delegation-policy.js';
import { taskHistory } from './delegation-record.js';

import { independentReview, pendingReview } from './independent-review.js';
// Recovery only starts a fresh read-only check. Never rerun a writer after a crash.
export function resumePendingReviews(ctx: PlanServiceContext) {
  if (!ctx.messagesRepo || !ctx.routingGroups) return;
  for (const ws of ctx.workspacesRepo.list()) {
    const group = ctx.routingGroups.findPersistedActiveGroup(ws.id);
    if (!group?.classifierConfig.sources) continue;
    const reviewers = reviewCandidates(
      group,
      ctx.rosterAgentsRepo.list(),
      ctx.getDoctorReport?.() ?? null,
      ctx.orchestrator.getRateLimitedRoleIds(),
    );
    if (!reviewers.length) continue;
    for (const ch of ctx.channelsRepo.listByWorkspace(ws.id, 'planner')) {
      if (ch.type !== 'planner' || ch.recoveryHold || ctx.orchestrator.isChannelBusy(ch.id))
        continue;
      const history = activity(ctx.messagesRepo, ch.id);
      const output = pendingReview(history, ch.id);
      const receipt = output?.metadata.routingReceipt;
      const reviewer = reviewers.find((a) => a.id !== output?.senderAgentId);
      if (
        !output ||
        (ch.activePlanId && ch.activePlanId !== output.metadata.planId) ||
        (output.metadata.planId &&
          ctx.executionPlansRepo.findById(output.metadata.planId)?.status !== 'running') ||
        !reviewer ||
        !receipt?.taskMessageId ||
        receipt.routingGroupId !== group.id ||
        receipt.routingRevision !== group.revision
      )
        continue;
      const messages = taskHistory(history, ch.id, receipt.taskMessageId);
      const request = messages.findLast((m) => m.senderType === 'user');
      if (request)
        ctx.orchestrator.enqueueDirectSpecialistTurn(
          independentReview(ch, reviewer, output, request, messages, true),
        );
    }
  }
}
