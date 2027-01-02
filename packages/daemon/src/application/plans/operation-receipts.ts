import { CanonicalAgentEventSchema } from '@agent-delegate/contracts';
import type { DelegationStep } from '../../ports/delegation.js';
import type { DagOrchestratorContext } from './dag-orchestrator-types.js';

// Only independently persisted tool outcomes can release the hold. An agent's
// diagnosis, an identically named call in another session or opaque text cannot.
import { confirmedOperation } from '../../domain/plan/operation-evidence.js';

export function matchingReceipts(ctx: DagOrchestratorContext, step: DelegationStep) {
  const runId = step.driverRunId;
  if (!runId || !step.unresolvedCalls?.length) return false;
  const logged = ctx.store.repos?.eventsLog?.listByRunId(runId, [
    'agent.tool_call_started',
    'agent.tool_call_finished',
  ]);
  if (!logged || logged.truncated) return false;
  const pending = new Map<string, string>();
  const confirmedIds = new Set<string>();
  for (const entry of logged.events) {
    if (
      entry.run_id !== runId ||
      entry.channel_id !== step.channelId ||
      entry.workspace_id !== step.workspaceId
    )
      continue;
    const result = CanonicalAgentEventSchema.safeParse(entry.payload);
    if (!result.success) continue;
    const event = result.data;
    if (
      event.runId !== runId ||
      entry.event_type !== 'agent.' + event.type ||
      (event.type !== 'tool_call_started' && event.type !== 'tool_call_finished') ||
      !step.unresolvedCalls.includes(event.toolCallId)
    )
      continue;
    const { toolCallId: id, sessionId } = event;
    if (event.type === 'tool_call_started') {
      if (pending.has(id) || confirmedIds.has(id)) return false;
      pending.set(id, sessionId);
    } else {
      if (pending.get(id) !== sessionId || event.isError || !confirmedOperation(event.output))
        return false;
      pending.delete(id);
      confirmedIds.add(id);
    }
  }
  return step.unresolvedCalls.every((id) => confirmedIds.has(id));
}
