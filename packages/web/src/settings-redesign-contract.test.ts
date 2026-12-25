// Settings Redesign（Presence v6 · SETTINGS-REDESIGN-PLAN.md）源码契约守卫。
// 真机行为断言由 scripts/desktop-e2e/settings-e2e.mjs 在真实 Tauri WebView2 中执行；
// 这里只锁住「改了但会被静默回退」的结构与 CSS 契约，成本低、无 DOM 依赖。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// 测试以编译后的 dist/*.test.js 运行：优先回到源码目录，保证读的是 TS/CSS 源文件。
const clientDir = existsSync(join(here, '..', 'src', 'client'))
  ? join(here, '..', 'src', 'client')
  : join(here, 'client');
const stylesDir = join(clientDir, 'styles');

function readCss(name: string): string {
  return readFileSync(join(stylesDir, name), 'utf8');
}
function readTsx(rel: string): string {
  return readFileSync(join(clientDir, rel), 'utf8');
}

describe('Settings Redesign · 源码契约', () => {
  it('presence-settings.css 在 main.tsx 中紧随 presence-surfaces.css 加载（L2 层）', () => {
    const main = readFileSync(join(clientDir, 'main.tsx'), 'utf8');
    const surfaces = main.indexOf("./styles/presence-surfaces.css");
    const settings = main.indexOf("./styles/presence-settings.css");
    const fix = main.indexOf("./styles/fix-navigation.css");
    assert.ok(surfaces >= 0 && settings > surfaces && fix > settings);
  });

  it('设置样式已从 presence-surfaces.css 迁出，不再双写', () => {
    const surfaces = readCss('presence-surfaces.css');
    assert.equal(/\.settings-shell\s+\.v6-engine-card/.test(surfaces), false);
    assert.equal(/\.settings-shell\s+\.settings-category-tab\s*\{/.test(surfaces), false);
    const settingsCss = readCss('presence-settings.css');
    assert.match(settingsCss, /\.settings-shell:not\(\.is-inactive\)\s*\{[^}]*grid-template-columns:\s*200px minmax\(0,\s*1fr\)/s);
    assert.match(settingsCss, /\.settings-shell\s+\.v6-set-group\s*\{[^}]*border:\s*1px solid var\(--border-hairline\)[^}]*border-radius:\s*var\(--r-xl\)/s);
    assert.match(settingsCss, /\.settings-shell\s+\.v6-set-row\s*\{[^}]*grid-template-columns:\s*180px minmax\(0,\s*1fr\)/s);
  });

  it('分类导航保持纯文字、选中态为 surface + hairline + paper shadow', () => {
    const settingsCss = readCss('presence-settings.css');
    assert.match(settingsCss, /\.settings-category-tab\.is-active\s*\{[^}]*background:\s*var\(--bg-surface\)[^}]*box-shadow:\s*var\(--v6-paper-shadow\)/s);
    const view = readTsx('components/views/SettingsView.tsx');
    assert.equal(/<button[\s\S]*?<svg/.test(view), false, '设置分类 tab 不得出现图标（prototype-parity 契约）');
  });

  it('引擎页：单列分组行 + 状态胶囊 + 诚实额度说明 + 共享注释', () => {
    const engines = readTsx('components/settings/EnginesView.tsx');
    assert.match(engines, /data-engine-status=\{availability\.reason\}/);
    assert.match(engines, /data-engine-pill=\{availability\.reason\}/);
    assert.match(engines, /data-quota-contradiction="true"/);
    assert.match(engines, /data-engines-shared-note="true"/);
    assert.match(engines, /role="progressbar"/);
    assert.match(engines, /<EngineBrandIcon adapterId=\{engine\.adapterId\}/);
    // 2×2 卡片网格被单列分组行取代：容器为 inset group 包裹的 engine-list
    assert.match(engines, /className="v6-set-group"[\s\S]{0,120}className="engine-list" role="list"/);
  });

  it('角色工坊：过滤输入 + 4 个分组 + 多行适用任务范围 + 堆叠行 + 粘性动作条', () => {
    const roster = readTsx('components/settings/RosterView.tsx');
    assert.match(roster, /id="roster-filter-input"[\s\S]{0,200}aria-label="搜索角色"/);
    assert.equal((roster.match(/data-settings-group="/g) ?? []).length, 4, '角色表单必须有 4 个分组');
    assert.match(roster, /<textarea[\s\S]{0,160}id="roster-specialty-input"/);
    assert.match(roster, /className="roster-save-bar"/);
    assert.match(roster, /className="roster-save-bar__left"/);

    const settingsCss = readCss('presence-settings.css');
    assert.match(settingsCss, /\.settings-shell\s+\.roster-editor-form\s+\.v6-set-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
    assert.match(settingsCss, /\.settings-shell\s+\.roster-save-bar\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*0;[^}]*margin-bottom:\s*64px;/s);
    assert.match(settingsCss, /\.settings-shell\s+\.roster-split-view\s*\{[^}]*overflow:\s*visible;/s);
  });

  it('通用页：三组 + 固定键帽列 + 等宽主题分段 + 去开发术语', () => {
    const general = readTsx('components/settings/GeneralView.tsx');
    assert.equal((general.match(/data-settings-group="/g) ?? []).length, 3);
    assert.equal(general.includes('低频设置放这里'), false);
    assert.equal(general.includes('本轮不支持'), false);
    assert.equal(general.includes('来自本地守护进程'), false);
    assert.equal(/当前\$\{detectSystemThemeLabel\(\)\}）/.test(general), false, '主题选项文案不得塞入动态状态');
    const settingsCss = readCss('presence-settings.css');
    assert.match(settingsCss, /\.settings-shell\s+\.general-shortcut-row\s*\{[^}]*grid-template-columns:\s*200px minmax\(0,\s*1fr\)/s);
    assert.match(settingsCss, /\.settings-shell\s+\.general-shortcut-row\s+\.kbd\s*\{[^}]*width:\s*112px;/s);
  });

  it('真机 E2E 资产齐备（计划 + 断言模块 + 运行器）', () => {
    const root = join(clientDir, '..', '..', '..', '..');
    const plan = JSON.parse(readFileSync(join(root, 'scripts/desktop-e2e/settings-plan.json'), 'utf8')) as {
      expect: { shell: { navWidth: number } };
    };
    assert.equal(plan.expect.shell.navWidth, 200);
    for (const file of ['settings-e2e.mjs', 'settings-plan-checks.mjs', 'run-desktop-e2e.mjs', 'probe.mjs']) {
      const src = readFileSync(join(root, 'scripts/desktop-e2e', file), 'utf8');
      assert.ok(src.length > 200, `${file} missing or empty`);
    }
  });
});
