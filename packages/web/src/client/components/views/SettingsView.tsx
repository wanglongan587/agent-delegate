import { BookOpen, SlidersHorizontal, Terminal, Users } from 'lucide-react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import type { SettingsSection } from '../../stores/types.js';
import { EnginesView } from '../settings/EnginesView.js';
import { GeneralView } from '../settings/GeneralView.js';
import { RosterView } from '../settings/RosterView.js';

const CATEGORY_TABS: ReadonlyArray<{
  readonly id: SettingsSection;
  readonly label: string;
  readonly Icon: typeof Terminal;
}> = [
  { id: 'engines', label: '引擎管理', Icon: Terminal },
  { id: 'roster', label: '智能体角色', Icon: Users },
  { id: 'general', label: '通用', Icon: SlidersHorizontal },
];

export function SettingsView(): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const settingsSection = useAppStore((s) => s.settingsSection);
  const openSettings = useAppStore((s) => s.openSettings);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);

  function handleSelectCategory(target: SettingsSection): void {
    if (target === settingsSection) {
      return;
    }
    requestGuardedAction(() => {
      openSettings(target);
    });
  }

  function handleNavigateAssets(): void {
    requestGuardedAction(() => {
      setActiveView('assets');
    });
  }

  return (
    <section
      id="view-settings"
      className={`view-panel settings-shell${activeView !== 'settings' ? ' is-inactive' : ''}`}
      aria-label="工作台配置与设置"
    >
      <div className="settings-category-bar">
        <nav className="settings-category-tabs" role="tablist" aria-label="设置分类">
          {CATEGORY_TABS.map(({ id, label, Icon }, idx) => {
            const isActive = settingsSection === id;
            return (
              <button
                key={id}
                id={`settings-tab-${id}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls={`settings-panel-${id}`}
                tabIndex={isActive ? 0 : -1}
                data-settings-section={id}
                className={`settings-category-tab${isActive ? ' is-active' : ''}`}
                onClick={() => handleSelectCategory(id)}
                onKeyDown={(ev: ReactKeyboardEvent<HTMLButtonElement>) => {
                  let nextIdx: number | null = null;
                  if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
                    nextIdx = (idx + 1) % CATEGORY_TABS.length;
                  } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') {
                    nextIdx = (idx - 1 + CATEGORY_TABS.length) % CATEGORY_TABS.length;
                  } else if (ev.key === 'Home') nextIdx = 0;
                  else if (ev.key === 'End') nextIdx = CATEGORY_TABS.length - 1;
                  if (nextIdx === null) return;
                  ev.preventDefault();
                  const next = CATEGORY_TABS[nextIdx]!;
                  const tablist = ev.currentTarget.closest('[role="tablist"]');
                  handleSelectCategory(next.id);
                  tablist?.querySelector<HTMLButtonElement>(`#settings-tab-${next.id}`)?.focus();
                }}
              >
                <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
        <button
          type="button"
          data-settings-section="assets"
          className="settings-category-tab settings-category-nav"
          onClick={handleNavigateAssets}
        >
          <BookOpen size={14} strokeWidth={1.5} aria-hidden="true" />
          <span>记忆与规则</span>
        </button>
      </div>

      <div
        className="settings-content-body"
        role="tabpanel"
        id={`settings-panel-${settingsSection}`}
        aria-labelledby={`settings-tab-${settingsSection}`}
      >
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
