import { type ReactElement, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { MemoryDrawer, type MemoryTab } from '../modals/MemoryDrawer.js';
import { AssetsView } from '../settings/AssetsView.js';
import { EnginesView } from '../settings/EnginesView.js';
import { RosterView } from '../settings/RosterView.js';
import { ScenariosView } from '../settings/ScenariosView.js';

export function SettingsView(): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const settingsSection = useAppStore((s) => s.settingsSection);

  const [memoryDrawerOpen, setMemoryDrawerOpen] = useState(false);
  const [memoryInitialTab, setMemoryInitialTab] = useState<MemoryTab>('workspace');
  const [memoryAgentId, setMemoryAgentId] = useState<string | null>(null);

  return (
    <section
      id="view-settings"
      className={`view-panel${activeView !== 'settings' ? ' is-inactive' : ''}`}
      aria-label="工作台配置与设置"
    >
      {settingsSection === 'scenarios' ? (
        <ScenariosView />
      ) : settingsSection === 'assets' ? (
        <AssetsView
          onOpenMemoryDrawer={() => {
            setMemoryInitialTab('workspace');
            setMemoryAgentId(null);
            setMemoryDrawerOpen(true);
          }}
        />
      ) : settingsSection === 'roster' ? (
        <RosterView
          onOpenAgentMemoryDrawer={(agentId) => {
            setMemoryInitialTab('agent');
            setMemoryAgentId(agentId);
            setMemoryDrawerOpen(true);
          }}
        />
      ) : (
        <EnginesView />
      )}

      <MemoryDrawer
        open={memoryDrawerOpen}
        onClose={() => setMemoryDrawerOpen(false)}
        initialTab={memoryInitialTab}
        initialAgentId={memoryAgentId}
      />
    </section>
  );
}
