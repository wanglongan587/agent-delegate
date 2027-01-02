import { activity } from './task-context.js';
import type { PlanServiceContext } from './plan-service-helpers.js';
import { reviewCandidates } from '../routing/delegation-policy.js';
import { taskHistory } from './delegation-record.js';

import { reviewAfterRecovery, pendingReview } from './independent-review.js';
// Recovery only starts a fresh read-only check. Never rerun a writer after a crash.
export function resumePendingReviews(ctx: PlanServiceContext) {
  if (!ctx.messagesRepo || !ctx.routingGroups) return;
  for (const ws of ctx.workspacesRepo.list()) {
    for (const ch of ctx.channelsRepo.listByWorkspace(ws.id, 'planner')) {
      if (ch.type !== 'planner' || ch.recoveryHold || ctx.orchestrator.isChannelBusy(ch.id))
        continue;
      const tasks = new Set<number>();
      for (const m of activity(ctx.messagesRepo, ch.id)) {
        const r = m.metadata.routingReceipt;
        if (
          m.senderType === 'agent' &&
          r?.taskMessageId &&
          r.reviewState === 'pending' &&
          !r.readOnly
        )
          tasks.add(r.taskMessageId);
      }
      for (const taskId of tasks) {
        const history = taskHistory(activity(ctx.messagesRepo, ch.id, { taskId }), ch.id, taskId);
        const output = pendingReview(history, ch.id);
        if (
          !output ||
          (ch.activePlanId && ch.activePlanId !== output.metadata.planId) ||
          (output.metadata.planId &&
            ctx.executionPlansRepo.findById(output.metadata.planId)?.status !== 'running')
        )
          continue;
        const group = ctx.routingGroups.findPersistedActiveGroup(ws.id, taskId);
        if (!group?.classifierConfig.sources) continue;
        const request = reviewAfterRecovery(
          ch,
          history,
          output,
          group,
          reviewCandidates(
            group,
            ctx.rosterAgentsRepo.list(),
            ctx.getDoctorReport?.() ?? null,
            ctx.orchestrator.getRateLimitedRoleIds(),
          ),
        );
        if (request) ctx.orchestrator.enqueueDirectSpecialistTurn(request);
      }
    }
  }
}
