// 设置 · 通用（07 §4 S7 / §8.2 #10：主题开关从顶栏移到这里；快捷键与版本同页）
// 诚实边界：快捷键是只读清单（不是可编辑的假开关）；版本取 /api/health 的真实值。
import { type ReactElement } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import type { ThemePreference } from '../../stores/types.js';

const THEME_OPTIONS: ReadonlyArray<{ readonly value: ThemePreference; readonly label: string; readonly hint: string }> = [
  { value: 'system', label: '跟随系统', hint: '随系统外观切换' },
  { value: 'light', label: '亮色', hint: '始终使用亮色' },
  { value: 'dark', label: '暗色', hint: '始终使用暗色' },
];

const SHORTCUTS: ReadonlyArray<{ readonly keys: string; readonly label: string }> = [
  { keys: '⌘K', label: '命令面板（最近使用置顶）' },
  { keys: '↑ / ↓', label: '收件箱：在待办队列间上下切换事项' },
  { keys: '⌘\\', label: '证据台' },
  { keys: '⌘⇧\\', label: '全宽审阅（只在有计划的线程可用）' },
  { keys: '⌘B', label: '侧栏' },
  { keys: '⌘1–4', label: '切换 surface：待办抽屉 / 线程 / 圆桌 / 记忆与规则' },
  { keys: '⌘N', label: '新对话' },
  { keys: 'Esc', label: '逐层关闭（对话框 → 全宽审阅 → 命令面板 → 系统日志 → …）' },
  { keys: 'Enter', label: '输入框：空闲时发送；运行中排队' },
  { keys: '⌘Enter', label: '输入框：运行中插话（steer）' },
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

  return (
    <div className="full-view">
      <div className="view-header">
        <div>
          <h2>通用</h2>
          <div className="view-subtitle">外观、键盘与版本</div>
        </div>
      </div>

      <div className="scroller" style={{ flex: 1 }}>
        <div className="studio-content">
          <section className="studio-section" aria-label="外观">
            <div className="studio-section-head">
              <h3>主题</h3>
              <span className="muted text-xs">明暗双主题；语义色只承担语义，不承担身份</span>
            </div>
            <div className="general-theme-group" role="radiogroup" aria-label="主题">
              {THEME_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={themePreference === option.value}
                  data-theme-option={option.value}
                  className={`general-theme-option${themePreference === option.value ? ' is-active' : ''}`}
                  onClick={() => setThemePreference(option.value)}
                >
                  <span className="general-theme-label">
                    {option.value === 'system'
                      ? `${option.label}（当前${detectSystemThemeLabel()}）`
                      : option.label}
                  </span>
                  <span className="general-theme-hint">{option.hint}</span>
                </button>
              ))}
            </div>
          </section>

          <section className="studio-section" aria-label="快捷键">
            <div className="studio-section-head">
              <h3>快捷键</h3>
              <span className="muted text-xs">只读清单：本轮不支持自定义</span>
            </div>
            <ul className="general-shortcuts">
              {SHORTCUTS.map((row) => (
                <li key={row.keys} className="general-shortcut-row" data-shortcut={row.keys}>
                  <kbd className="kbd">{row.keys}</kbd>
                  <span>{row.label}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="studio-section" aria-label="版本">
            <div className="studio-section-head">
              <h3>版本</h3>
              <span className="muted text-xs">来自守护进程 /api/health</span>
            </div>
            <div className="general-version">
              <span className="mono" data-version>
                {health?.version ?? '正在读取…'}
              </span>
              <span className="muted text-xs">本地运行 · 零云端上传</span>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
