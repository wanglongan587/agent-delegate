import { readTaskRecord } from '../../application/plans/executor-record.js';
import { planTask, taskMessagesFor } from '../../application/plans/task-context.js';
import {
  readReviewFile,
  searchWorkspaceReadonly,
} from '../../application/plans/readonly-file-reader.js';
import crypto from 'node:crypto';
import type { PlannerMcpToolHandlersPort as PlannerMcpToolHandlers } from '../../ports/runtime.js';
import {
  handleListRosterAgents,
  handleProposePlan,
  handleUpdatePlanDag,
} from './planner-mcp-plan-handlers.js';
import type { PlannerMcpRuntimeContext, PlannerMcpToolsDeps } from './planner-mcp-shared.js';
import {
  handleDelegateSubtask,
  handleInspectSubtask,
  handleReportSubtaskImpediment,
  handleReviewSubtask,
  handleSubmitFinalDelivery,
} from './planner-mcp-subtask-handlers.js';

export function createPlannerMcpToolHandlers(deps: PlannerMcpToolsDeps): PlannerMcpToolHandlers {
  const ctx: PlannerMcpRuntimeContext = {
    deps,
    now: deps.now ?? (() => new Date().toISOString()),
    idGenerator: deps.idGenerator ?? (() => crypto.randomUUID()),
  };

  return {
    listRosterAgents: (input) => handleListRosterAgents(ctx, input),
    proposePlan: (input, session) => handleProposePlan(ctx, input, session),
    updatePlanDag: (input, session) => handleUpdatePlanDag(ctx, input, session),
    inspectSubtask: (input, session) => handleInspectSubtask(ctx, input, session),
    reviewSubtask: (input, session) => handleReviewSubtask(ctx, input, session),
    submitFinalDelivery: async (input, session) => {
      const result = await handleSubmitFinalDelivery(ctx, input, session);
      if (input.memoryCandidates?.length && deps.memory) {
        // Learning is optional. A local memory failure must not repeat an accepted delivery.
        try {
          const plan = deps.executionPlansRepo.findById(result.planId);
          if (
            plan &&
            plan.workspaceId === session.workspaceId &&
            plan.plannerChannelId === session.channelId
          ) {
            const task = planTask(deps.messagesRepo, plan)?.metadata.sourceTaskId;
            if (task) {
              const users = taskMessagesFor(deps.messagesRepo, plan.plannerChannelId, task).filter(
                (m) => m.senderType === 'user' && !m.metadata.offstage,
              );
              deps.memory.learnFromDelivery(
                plan.workspaceId,
                input.memoryCandidates,
                new Set(users.map((m) => m.id)),
              );
            }
          }
        } catch {
          /* Local intake still consumes the original messages. */
        }
      }
      return result;
    },
    delegateSubtask: (input, session) => handleDelegateSubtask(ctx, input, session),
    readTaskRecord: async (input, session) => readTaskRecord(deps, input, session),
    reportSubtaskImpediment: (input, session) => handleReportSubtaskImpediment(ctx, input, session),
    ...(deps.localFs !== undefined
      ? {
          readReviewFile: async (input, session) =>
            readReviewFile(
              {
                localFs: deps.localFs!,
                ...(deps.onReadonlyFileAudit !== undefined
                  ? { onAudit: deps.onReadonlyFileAudit }
                  : {}),
                ...(deps.getExtraSecrets !== undefined
                  ? { getExtraSecrets: deps.getExtraSecrets }
                  : {}),
              },
              input,
              session,
            ),
          searchWorkspaceReadonly: async (input, session) =>
            searchWorkspaceReadonly(
              {
                localFs: deps.localFs!,
                ...(deps.onReadonlyFileAudit !== undefined
                  ? { onAudit: deps.onReadonlyFileAudit }
                  : {}),
                ...(deps.getExtraSecrets !== undefined
                  ? { getExtraSecrets: deps.getExtraSecrets }
                  : {}),
              },
              input,
              session,
            ),
        }
      : {}),
  };
}
