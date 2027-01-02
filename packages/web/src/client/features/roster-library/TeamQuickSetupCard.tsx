import { useEffect } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button } from '../../shared/ui/index.js';
import { ModelTeamSetup } from './ModelTeamSetup.js';

export function TeamQuickSetupCard({ workspaceId }: { workspaceId: string }) {
  const entry = useAppStore((s) => s.activeRoutingGroupByScope[workspaceId]);
  const load = useAppStore((s) => s.loadActiveRoutingGroup);
  const open = useAppStore((s) => s.openRoutingStudio);
  useEffect(() => {
    if (!entry) void load(workspaceId);
  }, [workspaceId, entry, load]);
  if (entry?.persisted)
    return (
      <div className="team-quick-strip" data-testid="team-quick-strip">
        <strong>新任务 · {entry.group.name}</strong>
        <Button size="sm" variant="ghost" onClick={open}>
          调整分工
        </Button>
      </div>
    );
  return (
    <section data-testid="team-quick-setup-card" aria-label="确认两组模型">
      <h3 className="team-quick-card__title">确认两组模型</h3>
      <ModelTeamSetup workspaceId={workspaceId} group={null} onSaved={() => {}} />
    </section>
  );
}
