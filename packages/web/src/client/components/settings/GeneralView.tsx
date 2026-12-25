// 设置 · 通用（07 §4 S7 / §8.2 #10：主题开关从顶栏移到这里；快捷键与版本同页）
// 诚实边界：快捷键是只读清单（不是可编辑的假开关）；版本取 /api/health 的真实值。
// 版式：分组行（inset group），区标题在分组外；行 = 左标签/说明 + 右控件（对齐 Zed settings_ui）。
import { type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from 'react';
import { getStudioShortcuts } from '../../lib/platform.js';
import { useAppStore } from '../../stores/app-store.js';
import type { ThemePreference } from '../../stores/types.js';

const THEME_OPTIONS: ReadonlyArray<{ readonly value: ThemePreference; readonly label: string; readonly hint: string }> = [
  { value: 'system', label: '跟随系统', hint: '随系统外观切换' },
  { value: 'light', label: '亮色', hint: '始终使用亮色' },
  { value: 'dark', label: '暗色', hint: '始终使用暗色' },
];

function detectSystemThemeLabel(): string {
  if (
    typeof globalThis.window !== 'undefined' &&
    typeof globalThis.window.matchMedia === 'function'
  ) {
    return globalThis.window.matchMedia('(prefers-color-scheme: dark)').matches ? '暗色' : '亮色';
  }
  return '亮色';
}

export function GeneralView(): ReactElement {
  const themePreference = useAppStore((s) => s.themePreference);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const health = useAppStore((s) => s.health);
  const loading = useAppStore((s) => s.loading);
  const error = useAppStore((s) => s.error);

  const shortcuts = getStudioShortcuts().map((row) =>
    row.id === 'escape'
      ? { ...row, label: '逐层关闭，按打开的逆序' }
      : row,
  );

  const versionText =
    typeof health?.version === 'string' && health.version.trim().length > 0
      ? health.version
      : loading
        ? '正在读取…'
        : '未知（未获取到守护进程版本）';

  return (
    <div className="full-view">
      <div className="view-header v6-settings-view-header">
        <div className="v6-settings-head-row">
          <h2>通用</h2>
        </div>
        <p className="view-subtitle">外观、快捷键与版本信息。这里只有主题可以修改，其余都是只读清单。</p>
      </div>

      <section className="v6-set-section" data-settings-group="appearance" aria-label="外观">
        <div className="v6-set-section__head">
          <h3 className="v6-set-section__title">外观</h3>
        </div>
        <div className="v6-set-group">
          <div className="v6-set-row">
            <div className="v6-set-row__label">
              <span className="v6-set-row__title">主题</span>
              <span className="v6-set-row__hint">
                跟随系统时随系统外观切换；当前系统外观为{detectSystemThemeLabel()}。
              </span>
            </div>
            <div className="v6-set-row__control">
              <div className="general-theme-group" role="radiogroup" aria-label="主题">
                {THEME_OPTIONS.map((option, idx) => {
                  const isSelected = themePreference === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      tabIndex={isSelected ? 0 : -1}
                      data-theme-option={option.value}
                      title={option.hint}
                      className={`general-theme-option${isSelected ? ' is-active' : ''}`}
                      onClick={() => setThemePreference(option.value)}
                      onKeyDown={(ev: ReactKeyboardEvent<HTMLButtonElement>) => {
                        let nextIdx: number | null = null;
                        if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
                          nextIdx = (idx + 1) % THEME_OPTIONS.length;
                        } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') {
                          nextIdx = (idx - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
                        } else if (ev.key === 'Home') {
                          nextIdx = 0;
                        } else if (ev.key === 'End') {
                          nextIdx = THEME_OPTIONS.length - 1;
                        }
                        if (nextIdx === null) return;
                        ev.preventDefault();
                        const nextOpt = THEME_OPTIONS[nextIdx]!;
                        setThemePreference(nextOpt.value);
                        const group = ev.currentTarget.closest('[role="radiogroup"]');
                        group
                          ?.querySelector<HTMLButtonElement>(`[data-theme-option="${nextOpt.value}"]`)
                          ?.focus();
                      }}
                    >
                      <span className="general-theme-label">{option.label}</span>
                      <span className="general-theme-hint">{option.hint}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="v6-set-section" data-settings-group="shortcuts" aria-label="快捷键">
        <div className="v6-set-section__head">
          <h3 className="v6-set-section__title">快捷键</h3>
          <span className="v6-set-section__hint">只读清单，当前版本不支持自定义</span>
        </div>
        <div className="v6-set-group">
          <ul className="general-shortcuts">
            {shortcuts.map((row) => (
              <li key={row.id} className="general-shortcut-row" data-shortcut={row.keys}>
                <kbd className="kbd">{row.keys}</kbd>
                <span>
                  {row.label}
                  {row.id === 'escape' ? (
                    <span className="general-shortcut-row__note">
                      顺序：对话框/抽屉 → 命令面板 → 快速打开 → 系统日志 → 全宽审阅
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="v6-set-section" data-settings-group="version" aria-label="版本">
        <div className="v6-set-section__head">
          <h3 className="v6-set-section__title">版本</h3>
        </div>
        <div className="v6-set-group">
          <div className="v6-set-row">
            <div className="v6-set-row__label">
              <span className="v6-set-row__title">版本号</span>
              <span className="v6-set-row__hint">本机运行 · 零云端上传</span>
            </div>
            <div className="v6-set-row__control">
              <span className="mono" data-version title={error ?? undefined}>
                {versionText}
              </span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
