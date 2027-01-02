import { createTaskClassifier } from '../application/routing/task-classifier.js';
import { isolatedMemoryExtractor } from '../application/workspaces/memory-extractor.js';
import { dutyCandidates } from '../application/routing/delegation-policy.js';
import { ChannelTasks } from '../application/routing/channel-tasks.js';
import type { ConfigureM5ServerContext, M5RuntimeBundle } from './runtime-types.js';
export function wireChannelTasks(
  ctx: ConfigureM5ServerContext,
  {
    runs,
    doctor,
    mounter,
    routingGroups,
    orchestrator,
  }: Pick<M5RuntimeBundle, 'runs' | 'doctor' | 'mounter' | 'routingGroups' | 'orchestrator'>,
) {
  return new ChannelTasks(
    ctx.store.repos.routingGroups,
    ctx.store.repos.channels,
    createTaskClassifier(
      (ws) => {
        const group = routingGroups.findPersistedActiveGroup(ws);
        const health = doctor.getCachedReport();
        if (!group || !health) return;
        const role = dutyCandidates(
          group,
          'team_execute',
          ctx.store.repos.rosterAgents.list(),
          health,
          orchestrator.getRateLimitedRoleIds(),
        )[0];
        const binding = group.classifierConfig.sources?.find((s) => s.roleId === role?.id);
        if (
          !binding?.model ||
          !binding.purposes?.includes('classification') ||
          binding.billing !== 'subscription' ||
          !health.adapters.some((a) => a.adapterId === binding.adapterId)
        )
          return;
        return {
          roleId: binding.roleId,
          model: binding.model,
          adapterId: binding.adapterId,
          authorized: true,
          billing: binding.billing,
          available: true,
          connectionId: binding.connectionId ?? binding.adapterId,
        };
      },
      isolatedMemoryExtractor(runs, (id) => mounter.disposeOverlay(id)),
    ),
  );
}
