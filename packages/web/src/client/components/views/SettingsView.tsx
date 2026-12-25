import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  useEffect,
  useRef,
} from 'react';
import { useAppStore } from '../../stores/app-store.js';
import type { SettingsSection } from '../../stores/types.js';
import { EnginesView } from '../settings/EnginesView.js';
import { GeneralView } from '../settings/GeneralView.js';
import { RosterView } from '../settings/RosterView.js';

const CATEGORY_TABS: ReadonlyArray<{
  readonly id: SettingsSection;
  readonly label: string;
}> = [
  { id: 'engines', label: '引擎' },
  { id: 'roster', label: '角色工坊' },
  { id: 'general', label: '通用' },
];

export function SettingsView(): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const settingsSection = useAppStore((s) => s.settingsSection);
  const openSettings = useAppStore((s) => s.openSettings);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const tablistRef = useRef<HTMLElement | null>(null);
  const pendingKeyboardFocusTabRef = useRef<SettingsSection | null>(null);

  useEffect(() => {
    if (pendingKeyboardFocusTabRef.current === settingsSection) {
      pendingKeyboardFocusTabRef.current = null;
      tablistRef.current
        ?.querySelector<HTMLButtonElement>(`#settings-tab-${settingsSection}`)
        ?.focus();
    }
  }, [settingsSection]);

  function handleSelectCategory(
    target: SettingsSection,
    options?: { readonly focusOnSwitch?: boolean },
  ): void {
    if (target === settingsSection) {
      return;
    }
    requestGuardedAction(() => {
      if (options?.focusOnSwitch) {
        pendingKeyboardFocusTabRef.current = target;
      }
      openSettings(target);
    });
  }

  return (
    <section
      id="view-settings"
      className={`view-panel settings-shell${activeView !== 'settings' ? ' is-inactive' : ''}`}
      aria-label="工作台配置与设置"
    >
      <div className="settings-category-bar">
        <div className="settings-category-head">设置</div>
        <nav
          ref={tablistRef}
          className="settings-category-tabs"
          role="tablist"
          aria-label="设置分类"
        >
          {CATEGORY_TABS.map(({ id, label }, idx) => {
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
                  handleSelectCategory(next.id, { focusOnSwitch: true });
                }}
              >
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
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
