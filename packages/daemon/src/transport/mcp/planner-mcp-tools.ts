import { readTaskRecord } from '../../application/plans/executor-record.js';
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
    submitFinalDelivery: (input, session) => handleSubmitFinalDelivery(ctx, input, session),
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
