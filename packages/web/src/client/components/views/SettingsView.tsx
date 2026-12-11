import type { ReactElement } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { EnginesView } from '../settings/EnginesView.js';
import { GeneralView } from '../settings/GeneralView.js';
import { RosterView } from '../settings/RosterView.js';

export function SettingsView(): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const settingsSection = useAppStore((s) => s.settingsSection);

  return (
    <section
      id="view-settings"
      className={`view-panel${activeView !== 'settings' ? ' is-inactive' : ''}`}
      aria-label="工作台配置与设置"
    >
      {settingsSection === 'roster' ? (
        <RosterView />
      ) : settingsSection === 'general' ? (
        <div id="settings-general" className="settings-general-wrap">
          <GeneralView />
        </div>
      ) : (
        <EnginesView />
      )}
    </section>
  );
}
