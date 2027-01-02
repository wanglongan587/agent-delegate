import { SqliteMemoryRepository } from '../adapters/sqlite/repositories/automatic-memory.js';
import { dutyCandidates } from '../application/routing/delegation-policy.js';
import { AutomaticMemoryService } from '../application/workspaces/automatic-memory-service.js';
import { isolatedMemoryExtractor } from '../application/workspaces/memory-extractor.js';
import type { MemorySource } from '../ports/automatic-memory.js';
import type { ConfigureM5ServerContext, M5RuntimeBundle } from './runtime-types.js';

export function wireAutomaticMemory(
  ctx: ConfigureM5ServerContext,
  {
    runs,
    mounter,
    doctor,
    routingGroups,
    orchestrator,
    registry,
  }: Pick<
    M5RuntimeBundle,
    'runs' | 'mounter' | 'doctor' | 'routingGroups' | 'orchestrator' | 'registry'
  >,
) {
  const repos = ctx.store.repos;
  const sources = (ws: string): MemorySource[] => {
    const group = routingGroups.findPersistedActiveGroup(ws);
    if (!group?.classifierConfig.sources) return [];
    const roster = repos.rosterAgents.list();
    const health = doctor.getCachedReport();
    const active = dutyCandidates(
      group,
      'team_execute',
      roster,
      health,
      orchestrator.getRateLimitedRoleIds(),
    );
    return dutyCandidates(group, 'team_execute', roster, null).flatMap((agent) => {
      const { id: roleId, adapterId, model } = agent;
      if ((adapterId !== 'pi' && adapterId !== 'claude-code') || !model) return [];
      const bound = group.classifierConfig.sources?.find(
        (s) => s.roleId === roleId && s.model === model && s.adapterId === adapterId,
      );
      if (!bound) return [];
      const available =
        registry.has(adapterId) &&
        !!health?.adapters.some((a) => a.adapterId === adapterId) &&
        active.some((a) => a.id === roleId);
      return [
        {
          roleId,
          adapterId,
          model,
          connectionId: bound.connectionId ?? adapterId,
          available,
          billing: bound.billing ?? 'unknown',
          authorized: bound.purposes?.includes('memory') === true,
        },
      ];
    });
  };
  const service = new AutomaticMemoryService({
    repo: new SqliteMemoryRepository(ctx.store),
    workspaces: repos.workspaces,
    now: () => new Date(),
    sources,
    extract: isolatedMemoryExtractor(runs, (id) => mounter.disposeOverlay(id)),
    busy: () => runs.getRuntimeSummary().activeRuns > 0,
    notify: (workspaceId, entryId, resolved = false) =>
      ctx.eventBus.publish({
        event_type: 'workspace.memory_conflict',
        workspace_id: workspaceId,
        payload: { workspaceId, entryId, resolved },
      }),
  });
  const unsubscribe = ctx.eventBus.addListener((e) => {
    if (e.event_type !== 'message.created' || !e.workspace_id || !ctx.store.isOpen) return;
    if (repos.workspaces.findById(e.workspace_id)) service.sync(e.workspace_id);
  });
  return {
    service,
    dispose: async () => {
      unsubscribe();
      await service.scheduler.dispose();
    },
  };
}
