import { buildChannelSessionIds } from '../application/plans/index.js';
import type { ConfigureM5ServerContext, M5RuntimeBundle } from './runtime-types.js';
export function createIdleSessionDisposer(
  ctx: ConfigureM5ServerContext,
  { runs, orchestrator }: Pick<M5RuntimeBundle, 'runs' | 'orchestrator'>,
) {
  const disposeIdleWorktreeSessions = async (opts: {
    readonly workspaceId?: string | null;
    readonly channelId?: string | null;
    readonly planId?: string | null;
    readonly targetPath?: string | null;
  }): Promise<void> => {
    if (opts.targetPath) {
      await runs.disposeSessionsUnderPath(opts.targetPath);
    }
    const channelsToDispose =
      opts.channelId !== undefined && opts.channelId !== null
        ? [ctx.store.repos.channels.findById(opts.channelId)].filter((c) => c !== null)
        : opts.workspaceId !== undefined && opts.workspaceId !== null
          ? ctx.store.repos.channels.listByWorkspace(opts.workspaceId)
          : [];
    for (const ch of channelsToDispose) {
      if (ch.type !== 'planner') {
        continue;
      }
      if (
        runs.getActiveRunsForChannel(ch.id, { includeSubtasks: true }).length > 0 ||
        orchestrator.isChannelBusy(ch.id)
      ) {
        continue;
      }
      const agentIds = new Set<string>(
        ctx.store.repos.roomAgentSessions.listByChannel(ch.id).map((s) => s.rosterAgentId),
      );
      if (ch.plannerAgentId !== null) {
        agentIds.add(ch.plannerAgentId);
      }
      if (ch.defaultRoleId !== null) {
        agentIds.add(ch.defaultRoleId);
      }
      for (const agentId of agentIds) {
        for (const sessionId of buildChannelSessionIds(ch.id, agentId)) {
          await runs.disposeSession(sessionId);
        }
      }
    }
    if (opts.planId !== undefined && opts.planId !== null) {
      for (const st of ctx.store.repos.subtasks.listByPlan(opts.planId)) {
        await orchestrator.disposeSubtaskSession(st);
      }
    }
  };
  return disposeIdleWorktreeSessions;
}
