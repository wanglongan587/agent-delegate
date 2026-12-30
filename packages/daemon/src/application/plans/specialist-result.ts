import type {
  MessageChangedFileRef,
  MessageMetadata,
  PlannerChannel,
  ReasoningEffort,
  RosterAgent,
  TaskRoutingReceipt,
  Workspace,
} from '@agent-delegate/contracts';
import type { DriverRunCompletion } from '../runs/index.js';
import type { DagOrchestratorContext, WakeupChannelState } from './dag-orchestrator-types.js';
import { extractFallbackChangedFilesFromEvents } from './turn-timeline.js';
export function recordSpecialistFailure(
  ctx: DagOrchestratorContext,
  rawChannel: PlannerChannel,
  agent: RosterAgent,
  detail: string,
  runId: string | null,
  effectiveReceipt: TaskRoutingReceipt | undefined,
  effectiveModel: string | undefined,
  effectiveEffort: ReasoningEffort | undefined,
) {
  const cleanDetail = detail.trim().length > 0 ? detail.trim() : 'Specialist run did not complete.';
  const metadata: MessageMetadata = {
    adapterId: agent.adapterId,
    ...(runId !== null ? { runId } : {}),
    ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
    ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
    ...(effectiveReceipt !== undefined ? { routingReceipt: effectiveReceipt } : {}),
  };
  const sysMessage = ctx.messagesRepo.create({
    channelId: rawChannel.id,
    senderType: 'system',
    senderAgentId: null,
    content: `[system] ${agent.displayName} (${agent.adapterId}) failed: ${cleanDetail}`,
    metadata,
    createdAt: ctx.now(),
  });
  ctx.safePublish({
    event_type: 'message.created',
    workspace_id: rawChannel.workspaceId,
    channel_id: rawChannel.id,
    ...(runId !== null ? { run_id: runId } : {}),
    payload: { message: sysMessage },
  });
}
export async function specialistChanges(
  ctx: DagOrchestratorContext,
  rawChannel: PlannerChannel,
  workspace: Workspace,
  agent: RosterAgent,
  completion: DriverRunCompletion,
  traceRepoPath: string | null,
  directReadOnly: boolean,
) {
  const roleCode = agent.monogram?.trim() ? agent.monogram.trim() : null;
  const lastTurnChangedFilesGetter = ctx.getLastTurnChangedFiles();
  let changedFiles: readonly MessageChangedFileRef[] = [];
  if (!directReadOnly && lastTurnChangedFilesGetter !== undefined && workspace.kind !== 'virtual') {
    try {
      changedFiles = await lastTurnChangedFilesGetter({
        workspaceId: rawChannel.workspaceId,
        channelId: rawChannel.id,
        runId: completion.runId,
        roleCode,
      });
    } catch {
      changedFiles = [];
    }
  } else if (!directReadOnly && workspace.kind !== 'virtual') {
    changedFiles = extractFallbackChangedFilesFromEvents(
      completion.events,
      traceRepoPath,
      roleCode,
    );
  }

  return changedFiles;
}

export async function waitForSpecialist(
  ctx: DagOrchestratorContext,
  runId: string,
  state: WakeupChannelState,
  signal: AbortSignal,
) {
  const onAbort = () => {
    void ctx.driverRunService.abort(runId).catch(() => {});
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    const completion = await ctx.driverRunService.waitForRun(runId);
    return { completion, runId, error: null };
  } catch (err) {
    return { completion: null, runId, error: err instanceof Error ? err.message : String(err) };
  } finally {
    state.activeRunId = null;
    signal.removeEventListener('abort', onAbort);
  }
}
