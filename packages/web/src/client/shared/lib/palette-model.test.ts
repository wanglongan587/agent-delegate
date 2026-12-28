// M4 命令面板 · 纯模型单测（07 §5.7 / §13 ① / §11.1 #16）
// 断言全部针对「用户看到/键盘走到的项」，不针对实现细节。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyRecents,
  buildPaletteItems,
  filterPaletteItems,
  groupPaletteItems,
  isActivatable,
  moveActiveIndex,
  pushRecent,
  type PaletteItem,
  type PaletteSource,
} from './palette-model.js';

function baseSource(overrides: Partial<PaletteSource> = {}): PaletteSource {
  return {
    hasPlan: true,
    planFiles: ['src/engine/parser.ts', 'src/engine/parser.test.ts'],
    threads: [
      { id: 'ch_1', title: '渲染管线归一化重构' },
      { id: 'ch_2', title: '登录跳转修复' },
    ],
    rooms: [{ id: 'ch_room', title: '架构红蓝评审' }],
    roles: [
      { id: 'agent_mp', name: 'Main Planner', engine: 'Pi' },
      { id: 'agent_ar', name: 'Architect', engine: 'Codex' },
    ],
    evidenceOpen: false,
    canCreateThread: true,
    ...overrides,
  };
}

function byLabel(items: readonly PaletteItem[], label: string): PaletteItem | undefined {
  return items.find((i) => i.label === label);
}

describe('M4 命令面板 · 模型', () => {
  it('动作组：必备动作齐全，快捷键与设计一致（⌘N / ⌘\\ / ⌘⇧\\）', () => {
    const items = buildPaletteItems(baseSource());
    const actions = items.filter((i) => i.group === '动作').map((i) => i.label);
    for (const label of ['新对话', '新圆桌', '打开证据台', '全宽审阅', '系统日志', '切换主题']) {
      assert.ok(actions.includes(label), `动作组缺少 ${label}`);
    }
    assert.equal(byLabel(items, '新对话')?.shortcut, '⌘N');
    assert.equal(byLabel(items, '打开证据台')?.shortcut, '⌘\\');
    assert.equal(byLabel(items, '全宽审阅')?.shortcut, '⌘⇧\\');
  });

  it('证据台动作随状态改文案（打开/收起），不写死', () => {
    const closed = buildPaletteItems(baseSource({ evidenceOpen: false }));
    const open = buildPaletteItems(baseSource({ evidenceOpen: true }));
    assert.ok(byLabel(closed, '打开证据台') !== undefined);
    assert.ok(byLabel(open, '收起证据台') !== undefined);
  });

  it('全宽审阅：无计划线程 disabled 且写明原因；有计划可用', () => {
    const noPlan = buildPaletteItems(baseSource({ hasPlan: false, planFiles: [] }));
    const item = byLabel(noPlan, '全宽审阅');
    assert.ok(item !== undefined);
    assert.equal(item.disabled, true);
    assert.match(item.disabledReason ?? '', /还没有计划/);
    assert.equal(isActivatable(item), false);

    const withPlan = buildPaletteItems(baseSource());
    assert.equal(byLabel(withPlan, '全宽审阅')?.disabled ?? false, false);
  });

  it('文件组：只在有计划的线程出现，且只列该计划的文件（07 §11.1 #16）', () => {
    const withPlan = buildPaletteItems(baseSource());
    const files = withPlan.filter((i) => i.group === '文件').map((i) => i.label);
    assert.deepEqual(files, ['src/engine/parser.ts', 'src/engine/parser.test.ts']);

    const noPlan = buildPaletteItems(baseSource({ hasPlan: false, planFiles: [] }));
    assert.equal(noPlan.filter((i) => i.group === '文件').length, 0);

    // 防御：即使上游错误地传了别的线程文件，无计划时也不得上屏
    const bogus = buildPaletteItems(baseSource({ hasPlan: false, planFiles: ['other/thread.ts'] }));
    assert.equal(bogus.filter((i) => i.group === '文件').length, 0);
  });

  it('线程 / 圆桌 / 角色分组来源正确，不串组', () => {
    const items = buildPaletteItems(baseSource());
    assert.deepEqual(
      items.filter((i) => i.group === '线程').map((i) => i.label),
      ['渲染管线归一化重构', '登录跳转修复'],
    );
    assert.deepEqual(
      items.filter((i) => i.group === '圆桌').map((i) => i.label),
      ['架构红蓝评审'],
    );
    assert.deepEqual(
      items.filter((i) => i.group === '角色').map((i) => i.label),
      ['Main Planner · Pi', 'Architect · Codex'],
    );
  });

  it('没有工作区时：新建类动作 disabled 并写明原因（不假装能做）', () => {
    const items = buildPaletteItems(baseSource({ canCreateThread: false }));
    assert.equal(byLabel(items, '新对话')?.disabled, true);
    assert.match(byLabel(items, '新对话')?.disabledReason ?? '', /工作区|项目/);
    assert.equal(byLabel(items, '新圆桌')?.disabled, true);
  });

  it('搜索：大小写不敏感，匹配标签与分组名；空查询返回全部', () => {
    const items = buildPaletteItems(baseSource());
    assert.equal(filterPaletteItems(items, '').length, items.length);
    assert.deepEqual(
      filterPaletteItems(items, 'PARSER').map((i) => i.label),
      ['src/engine/parser.ts', 'src/engine/parser.test.ts'],
    );
    assert.deepEqual(
      filterPaletteItems(items, '圆桌').map((i) => i.label),
      ['新圆桌', '架构红蓝评审'],
    );
    assert.equal(filterPaletteItems(items, 'zzz-不存在').length, 0);
  });

  it('最近使用：置顶、按动作与目标去重、只保留仍存在的项、上限 5（07 §5.7 / M17-018）', () => {
    const items = buildPaletteItems(baseSource());
    const withRecents = applyRecents(items, [
      'thread:ch_2',
      'action:theme',
      'action:syslog',
      'ghost:已删除',
    ]);
    const first = withRecents[0];
    assert.equal(first?.group, '最近');
    assert.deepEqual(
      withRecents.filter((i) => i.group === '最近').map((i) => i.label),
      ['登录跳转修复', '切换主题', '系统日志'],
    );
    // 已置顶到「最近」的条目不再在原分组重复出现（如「系统日志」只出现 1 次）
    assert.equal(
      withRecents.some((i) => i.group === '线程' && i.label === '登录跳转修复'),
      false,
    );
    assert.equal(
      withRecents.some((i) => i.group === '动作' && i.label === '切换主题'),
      false,
    );
    assert.equal(withRecents.filter((i) => i.id === 'action:syslog').length, 1);

    const ids = Array.from({ length: 8 }, (_, i) => `thread:ch_${i}`);
    const capped = applyRecents(items, ids);
    assert.ok(capped.filter((i) => i.group === '最近').length <= 5);
  });

  it('最近使用：pushRecent 最新在前、去重、截断', () => {
    let recents: string[] = [];
    recents = pushRecent(recents, 'a');
    recents = pushRecent(recents, 'b');
    recents = pushRecent(recents, 'a');
    assert.deepEqual(recents, ['a', 'b']);
    let many: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      many = pushRecent(many, `id_${i}`);
    }
    assert.equal(many.length, 5);
    assert.equal(many[0], 'id_8');
  });

  it('分组顺序固定：最近 → 动作 → 线程 → 圆桌 → 文件 → 角色；空组不渲染', () => {
    const items = applyRecents(buildPaletteItems(baseSource()), ['thread:ch_1']);
    const groups = groupPaletteItems(items).map((g) => g.group);
    assert.deepEqual(groups, ['最近', '动作', '线程', '圆桌', '文件', '角色']);

    const noRooms = groupPaletteItems(buildPaletteItems(baseSource({ rooms: [] })));
    assert.equal(
      noRooms.some((g) => g.group === '圆桌'),
      false,
    );
  });

  it('键盘导航：上下移动夹紧在两端；disabled 项仍可走位（理由可读）但不可激活', () => {
    const items = buildPaletteItems(baseSource({ hasPlan: false, planFiles: [] }));
    assert.equal(moveActiveIndex(items, 0, -1), 0);
    assert.equal(moveActiveIndex(items, items.length - 1, 1), items.length - 1);
    assert.equal(moveActiveIndex(items, 0, 1), 1);
    const disabled = byLabel(items, '全宽审阅');
    assert.ok(disabled !== undefined);
    assert.equal(isActivatable(disabled), false);
    // disabled 项仍占据一个可导航位置
    assert.ok(items.some((i) => i.id === disabled.id));
  });
});
