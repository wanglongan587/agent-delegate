import { BookOpen, SlidersHorizontal, Terminal, Users } from 'lucide-react';
import type { ReactElement } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import type { SettingsSection } from '../../stores/types.js';
import { EnginesView } from '../settings/EnginesView.js';
import { GeneralView } from '../settings/GeneralView.js';
import { RosterView } from '../settings/RosterView.js';

const CATEGORY_TABS: ReadonlyArray<{
  readonly id: SettingsSection | 'assets';
  readonly label: string;
  readonly Icon: typeof Terminal;
}> = [
  { id: 'engines', label: '引擎管理', Icon: Terminal },
  { id: 'roster', label: '智能体角色', Icon: Users },
  { id: 'assets', label: '记忆与规则', Icon: BookOpen },
  { id: 'general', label: '通用', Icon: SlidersHorizontal },
];

export function SettingsView(): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const settingsSection = useAppStore((s) => s.settingsSection);
  const openSettings = useAppStore((s) => s.openSettings);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);

  function handleSelectCategory(target: SettingsSection | 'assets'): void {
    if (target === 'assets') {
      requestGuardedAction(() => {
        setActiveView('assets');
      });
      return;
    }
    if (target === settingsSection) {
      return;
    }
    requestGuardedAction(() => {
      openSettings(target);
    });
  }

  return (
    <section
      id="view-settings"
      className={`view-panel settings-shell${activeView !== 'settings' ? ' is-inactive' : ''}`}
      aria-label="工作台配置与设置"
    >
      <nav className="settings-category-bar" role="tablist" aria-label="设置分类">
        {CATEGORY_TABS.map(({ id, label, Icon }) => {
          const isActive = id !== 'assets' && settingsSection === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-settings-section={id}
              className={`settings-category-tab${isActive ? ' is-active' : ''}`}
              onClick={() => handleSelectCategory(id)}
            >
              <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="settings-content-body">
        {activeView === 'settings' ? (
          settingsSection === 'roster' ? (
            <RosterView />
          ) : settingsSection === 'general' ? (
            <div id="settings-general" className="settings-general-wrap">
              <GeneralView />
            </div>
          ) : (
            <EnginesView />
          )
        ) : null}
      </div>
    </section>
  );
}
