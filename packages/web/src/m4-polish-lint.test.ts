// M4 打磨 · 静态纪律 lint（07-FINAL-DESIGN §3.2 / §8.2 #10 #11 #17 #18 #20 + 工程铁律）
// 这些是「能自动化的全部自动化」里最便宜的一层：不需要浏览器，直接扫生产 CSS / TSX 源码。
// 红→绿：M4 开工时本文件应当失败（圆角 14 种写法、shimmer 循环动画、keyframe 入场、width/rotate 过渡、
// 渐变、已移除形态仍在源码里）。
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(resolve(testDir, '../src/client'))
  ? resolve(testDir, '../src/client')
  : resolve(testDir, './client');
const stylesDir = join(clientDir, 'styles');

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function readCssFiles(): Array<{ name: string; text: string }> {
  return readdirSync(stylesDir)
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((name) => ({ name, text: stripCssComments(readFileSync(join(stylesDir, name), 'utf8')) }));
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir)) {
    const abs = join(dir, ent);
    const st = statSync(abs);
    if (st.isDirectory()) {
      walkFiles(abs, out);
    } else if (ent.endsWith('.tsx') || ent.endsWith('.ts')) {
      out.push(abs);
    }
  }
  return out;
}

// 圆角阶梯：前 5 档是 v4 起的同心阶梯；后 4 档是 Presence v6 原型确认的大圆角（卡片 14/16、
// 输入框 18、对话框/命令面板 20），仍然只允许 token，裸 px 一律禁止。
const ALLOWED_RADIUS_TOKENS = [
  '--r-2xs',
  '--r-xs',
  '--r-sm',
  '--r-md',
  '--r-lg',
  '--r-xl',
  '--r-2xl',
  '--r-3xl',
  '--r-4xl',
];
const ALLOWED_TRANSITION_PROPS = new Set([
  'opacity',
  'transform',
  'grid-template-rows',
  // C4（M4-WORKNOTES §4）：着色过渡不产生位移/布局变化，M3 冻结口径已允许
  'color',
  'background-color',
  'border-color',
  'box-shadow',
]);
const ALLOWED_KEYFRAMES = new Set(['presence-pulse', 'dot-pulse']);

describe('M4 打磨 · 静态纪律 lint', () => {
  it('圆角：严格同心圆角阶梯（--r-2xs 4 / --r-xs 6 / --r-sm 8 / --r-md 10 / --r-lg 12 + v6 大圆角 --r-xl 14 / --r-2xl 16 / --r-3xl 18 / --r-4xl 20），裸 px 一律不允许', () => {
    const tokens = readCssFiles().find((f) => f.name === 'tokens.css');
    assert.ok(tokens !== undefined, 'tokens.css 必须存在');
    for (const [name, value] of [
      ['--r-2xs', '4px'],
      ['--r-xs', '6px'],
      ['--r-sm', '8px'],
      ['--r-md', '10px'],
      ['--r-lg', '12px'],
      ['--r-xl', '14px'],
      ['--r-2xl', '16px'],
      ['--r-3xl', '18px'],
      ['--r-4xl', '20px'],
    ] as const) {
      assert.match(tokens.text, new RegExp(`${name}:\\s*${value}\\s*;`), `${name} 必须是 ${value}`);
    }
    assert.equal(
      /--radius-(sm|md|lg|bubble)\s*:/.test(tokens.text),
      false,
      '旧 --radius-* token 必须删除（07 §8.2 #11：11 种圆角收敛到 token）',
    );

    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      for (const m of file.text.matchAll(/border-radius:\s*([^;{}]+);/g)) {
        const raw = (m[1] ?? '').trim();
        const parts = raw.split(/\s+/);
        for (const part of parts) {
          if (part === '0' || part === '50%') {
            continue; // 0 = 直角；50% = 圆（形状，不是圆角档位，见 M4-WORKNOTES C5）
          }
          const token = /^var\((--[a-z0-9-]+)\)$/.exec(part);
          if (token === null || !ALLOWED_RADIUS_TOKENS.includes(token[1] ?? '')) {
            offenders.push(`${file.name}: ${raw}`);
            break;
          }
        }
      }
    }
    assert.deepEqual(offenders, [], `圆角必须只用 token：${offenders.join(' | ')}`);
  });

  it('字阶：CSS 与内联样式都不得出现 <13px', () => {
    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      for (const m of file.text.matchAll(/font-size:\s*([0-9]+(?:\.[0-9]+)?)px/g)) {
        if (Number(m[1]) < 13) {
          offenders.push(`${file.name}: ${m[0]}`);
        }
      }
    }
    for (const abs of walkFiles(clientDir)) {
      const text = readFileSync(abs, 'utf8');
      for (const m of text.matchAll(/fontSize:\s*['"]?([0-9]+(?:\.[0-9]+)?)px/g)) {
        if (Number(m[1]) < 13) {
          offenders.push(`${abs.slice(clientDir.length + 1)}: ${m[0]}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `UI 文本一律 ≥13px：${offenders.join(' | ')}`);
  });

  it('动效：循环动画只有在场脉冲；除脉冲外不得再有 @keyframes；入场用 @starting-style', () => {
    const offenders: string[] = [];
    const keyframes: string[] = [];
    let startingStyle = 0;
    let reducedMotion = 0;
    for (const file of readCssFiles()) {
      for (const m of file.text.matchAll(/@keyframes\s+([a-z0-9-]+)/gi)) {
        keyframes.push(`${file.name}:${m[1]}`);
      }
      for (const m of file.text.matchAll(/animation:\s*([^;{}]+);/g)) {
        const decl = (m[1] ?? '').trim();
        const name = decl.split(/\s+/)[0] ?? '';
        if (name === 'none') {
          continue; // reduced-motion 退化：显式关掉动画
        }
        if (!ALLOWED_KEYFRAMES.has(name)) {
          offenders.push(`${file.name}: animation ${decl}`);
        }
        if (/infinite/i.test(decl) && !ALLOWED_KEYFRAMES.has(name)) {
          offenders.push(`${file.name}: infinite ${decl}`);
        }
      }
      startingStyle += (file.text.match(/@starting-style/g) ?? []).length;
      reducedMotion += (file.text.match(/prefers-reduced-motion/g) ?? []).length;
    }
    assert.deepEqual(
      keyframes.filter((k) => !ALLOWED_KEYFRAMES.has(k.split(':')[1] ?? '')),
      [],
      `除在场脉冲外不得再有 @keyframes（入场一律 @starting-style）：${keyframes.join(' | ')}`,
    );
    assert.deepEqual(offenders, [], `动效违规：${offenders.join(' | ')}`);
    assert.ok(startingStyle > 0, '入场必须使用 @starting-style');
    assert.ok(reducedMotion > 0, '必须存在 prefers-reduced-motion 退化');
  });

  it('动效：transition 只允许 opacity / transform / grid-template-rows（+ 着色过渡，见 C4）', () => {
    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      for (const m of file.text.matchAll(/transition(?:-property)?:\s*([^;{}]+);/g)) {
        const decl = (m[1] ?? '').trim();
        for (const chunk of decl.split(',')) {
          const prop = (chunk.trim().split(/\s+/)[0] ?? '').toLowerCase();
          if (prop.length === 0 || prop === 'none') continue; // none = 显式关掉过渡
          if (!ALLOWED_TRANSITION_PROPS.has(prop)) {
            offenders.push(`${file.name}: ${prop}`);
          }
        }
      }
    }
    assert.deepEqual(offenders, [], `transition 违规属性：${offenders.join(' | ')}`);
  });

  it('禁止渐变（07 §8.1：无紫渐变；铁律：禁止引入渐变）', () => {
    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      if (/(linear|radial|conic)-gradient\s*\(/i.test(file.text)) {
        offenders.push(file.name);
      }
    }
    assert.deepEqual(offenders, [], `渐变违规：${offenders.join(' | ')}`);
  });

  it('语法高亮用 token，不写裸 hex（07 §3.2）', () => {
    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      const blocks = file.text.split('}');
      for (const block of blocks) {
        const selector = (block.split('{')[0] ?? '').trim();
        if (!/(^|[\s,.])(tok-[a-z]+|hljs)/.test(selector)) continue;
        if (/#[0-9a-f]{3,8}\b/i.test(block)) {
          offenders.push(`${file.name}: ${selector.slice(0, 60)}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `语法高亮裸 hex：${offenders.join(' | ')}`);
  });

  it('红线：零 font-smoothing / 零 emoji / 零 Tailwind / 零 Vite', () => {
    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      if (/font-smoothing/.test(file.text)) offenders.push(`${file.name}: font-smoothing`);
    }
    for (const abs of walkFiles(clientDir)) {
      const text = readFileSync(abs, 'utf8');
      if (/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u.test(text)) {
        offenders.push(`${abs.slice(clientDir.length + 1)}: emoji`);
      }
    }
    const webPkg = JSON.parse(readFileSync(resolve(clientDir, '../../package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...(webPkg.dependencies ?? {}), ...(webPkg.devDependencies ?? {}) };
    for (const name of Object.keys(deps)) {
      if (/tailwind|vite/i.test(name)) offenders.push(`package.json: ${name}`);
    }
    assert.deepEqual(offenders, [], `红线违规：${offenders.join(' | ')}`);
  });

  it('移除项已从源码消失（07 §8.2 #10 #17 #18 #20）', () => {
    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      if (/scroll-to-bottom-btn/.test(file.text)) offenders.push(`${file.name}: 回到底部按钮样式`);
      if (/shimmer/i.test(file.text)) offenders.push(`${file.name}: shimmer 循环动画`);
      if (/brand-version/.test(file.text)) offenders.push(`${file.name}: v4 徽标样式`);
    }
    const stageHeader = readFileSync(join(clientDir, 'components/layout/StageHeader.tsx'), 'utf8');
    if (/brand-version|>v4</.test(stageHeader)) offenders.push('StageHeader.tsx: v4 徽标');
    if (/btn-toggle-theme/.test(stageHeader)) offenders.push('StageHeader.tsx: 主题切换占顶栏（应移到设置·通用）');
    const engines = readFileSync(join(clientDir, 'components/settings/EnginesView.tsx'), 'utf8');
    if (/运行态总览/.test(engines)) offenders.push('EnginesView.tsx: 运行态总览裸指标行（§8.2 #17 / A12）');
    if (/WebSocket:/.test(engines)) offenders.push('EnginesView.tsx: WebSocket 裸指标（§8.2 #17 / A12）');
    const starter = readFileSync(join(clientDir, 'components/stream/EmptyThreadStarter.tsx'), 'utf8');
    if (/引擎就绪/.test(starter)) offenders.push('EmptyThreadStarter.tsx: 第二处引擎状态行（§8.2 #20）');
    const stream = readFileSync(join(clientDir, 'components/stream/CenterEditorialStream.tsx'), 'utf8');
    if (/scroll-to-bottom-btn/.test(stream)) offenders.push('CenterEditorialStream.tsx: 悬浮回到底部（§8.2 #18）');
    // §8.2 #19：侧栏顶部不再是「新建对话」，改为「搜索 ⌘K」（工作区菜单里的新建入口保留，A6）
    // 注释里会写「新建对话」的字样（例如移除说明），先剥掉 JSX/行注释再查
    const sidebar = readFileSync(join(clientDir, 'components/layout/LeftSidebar.tsx'), 'utf8')
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
      .replace(/\/\/[^\n]*/g, '');
    // 组件里有两处 #sidebar-top（设置导航分支 / 主导航分支），两处都要查
    const sidebarTops = [...sidebar.matchAll(/<div id="sidebar-top"[\s\S]*?<\/div>\s*<div id="sidebar-content"/g)].map(
      (m) => m[0],
    );
    if (sidebarTops.length === 0) offenders.push('LeftSidebar.tsx: 找不到 #sidebar-top');
    for (const top of sidebarTops) {
      if (/新建对话/.test(top)) offenders.push('LeftSidebar.tsx: 侧栏顶部仍有常驻「新建对话」（§8.2 #19）');
    }
    if (!sidebarTops.some((top) => /id="btn-sidebar-search"/.test(top))) {
      offenders.push('LeftSidebar.tsx: 侧栏顶部缺少「搜索 ⌘K」入口（§2 信息架构）');
    }
    assert.deepEqual(offenders, [], `移除项残留：${offenders.join(' | ')}`);
  });

  it('CSS 不许引用未定义的 token（防止「改了但其实是无效声明」的假改动）', () => {
    const files = readCssFiles();
    const defined = new Set<string>();
    for (const file of files) {
      for (const m of file.text.matchAll(/(?:^|[;\s{])(--[a-z0-9-]+)\s*:/gi)) {
        defined.add(m[1] ?? '');
      }
    }
    // 允许两类例外：① 带 fallback 的 var(--x, 0)；② 由组件内联 style 注入的变量（Modal/Drawer 的宽度）
    const inlineInjected = new Set(['--modal-max-width', '--drawer-width']);
    const offenders: string[] = [];
    for (const file of files) {
      for (const m of file.text.matchAll(/var\((--[a-z0-9-]+)(\s*,)?/gi)) {
        const name = m[1] ?? '';
        const hasFallback = (m[2] ?? '') !== '';
        if (name.length === 0 || hasFallback || inlineInjected.has(name) || defined.has(name)) {
          continue;
        }
        offenders.push(`${file.name}: ${name}`);
      }
    }
    assert.deepEqual([...new Set(offenders)], [], `引用了未定义的 token：${[...new Set(offenders)].join(' | ')}`);
  });

  it('语义色：--sig-attend / --sig-attend-ink 只出现在「需要你」相关选择器（07 §3.1 白名单）', () => {
    // 07 §3.1 的显式白名单 + M4 新增的两个选择器（显式登记，不靠模糊正则放行）
    const allowed = [
      '.mark--attend',
      '.attend-count',
      '.inbox-card',
      '.perm-',
      '.why',
      '.unresolved',
      '.chip--attend',
      '.fail-line',
      ".toast[data-level='attend']",
      '.gate-why', // M4：不能合入的原因
      ".delivery-subtask-chip[data-status='attention']", // M4：交付仪式里需要你的子任务
      '.delivery-card', // M1：待你验收的交付卡描边（需要你）
      '.inbox-card--attend', // M2：收件箱需要你卡
    ];
    const offenders: string[] = [];
    for (const file of readCssFiles()) {
      for (const m of file.text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = (m[1] ?? '').trim();
        if (selector.length === 0 || /^:root/.test(selector) || selector.startsWith('@')) continue;
        const body = m[2] ?? '';
        if (
          !/var\(--(sig-attend(-ink|-soft)?|semantic-warn-(fg|bg|border)|dot-warn|status-warning(-bg|-border)?)[),]/.test(
            body,
          )
        ) {
          continue;
        }
        if (!allowed.some((prefix) => selector.includes(prefix))) {
          offenders.push(`${file.name}: ${selector.slice(0, 60)}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `语义色越界：${offenders.join(' | ')}`);
  });

  it('对比度 token：文字用 --sig-attend-ink（不是 --sig-attend）；实心蓝按钮白字 ≥4.5:1', () => {
    const tokens = readCssFiles().find((f) => f.name === 'tokens.css');
    assert.ok(tokens !== undefined);
    // 文字色一律走 ink 派生值（owner 裁决 2A）
    for (const file of readCssFiles()) {
      for (const m of file.text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const body = m[2] ?? '';
        if (/(^|[\s;{])color:\s*var\(--(sig-attend|semantic-warn-fg|dot-warn|status-warning)\)/.test(body)) {
          assert.fail(`${file.name}: ${(m[1] ?? '').trim().slice(0, 50)} 文字色仍在用 --sig-attend（应使用 --sig-attend-ink）`);
        }
      }
    }
    // 实心蓝按钮底色（owner 裁决 1A：#2B63F2，白字 5.04:1）
    assert.match(tokens.text, /--sig-verify-solid:\s*#2B63F2\s*;/);
    assert.match(tokens.text, /--sig-attend-ink-light:\s*#9A4A06\s*;/);
  });

  it('空态：活代码里不许再出现裸「暂无 / 无匹配 / 未找到匹配」（白名单式检查会漏，改成全量禁令）', () => {
    const offenders: string[] = [];
    for (const abs of walkFiles(clientDir)) {
      const rel = abs.slice(clientDir.length + 1);
      const text = readFileSync(abs, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '')
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
      const m = /(暂无|无匹配|未找到匹配)/.exec(text);
      if (m !== null) {
        offenders.push(`${rel}: ${m[0]}`);
      }
    }
    assert.deepEqual(offenders, [], `空态仍用裸占位词：${offenders.join(' | ')}`);
  });

  it('空态文案：每处空态都说明「这里会出现什么 + 你可以做什么」（07 §11.1 #21 / M4 完成定义 ⑥）', () => {
    const expectations: ReadonlyArray<readonly [string, RegExp]> = [
      ['components/stream/SystemLogDock.tsx', /这里会出现守护进程内部事件/],
      ['components/workbench/FileWorkbenchViewer.tsx', /这里会列出这个计划触碰的每个文件/],
      ['components/stream/SubtaskDetailDrawer.tsx', /这里会出现这个子任务的运行日志/],
      ['components/modals/RoomMembersModal.tsx', /这里会出现这个圆桌的成员与分工/],
      ['components/workbench/FileExplorerSidebar.tsx', /这里会列出本轮改动过的文件/],
      ['components/workbench/QuickFilePickerPopover.tsx', /这里会出现可以打开的文件/],
      ['components/stream/EmptyThreadStarter.tsx', /开始新协作|开始对话|开始群聊协作/],
    ];
    const offenders: string[] = [];
    for (const [rel, pattern] of expectations) {
      const text = readFileSync(join(clientDir, rel), 'utf8');
      if (!pattern.test(text)) {
        offenders.push(`${rel} 缺少 ${pattern.source}`);
      }
    }
    assert.deepEqual(offenders, [], `空态文案缺口：${offenders.join(' | ')}`);
  });

  it('死代码守卫：DiffReviewPane 已删除且不得回流（M0 F8 / M1 P3-9 / M5 P1-2）', () => {
    // M5 P1-2：expectedSha + 409 REVERT_CONFLICT 的网页覆盖已迁到活路径
    // （m2-ws-diff-remediation AD-14 与 m5-revert-conflict.test.tsx），组件本体删除。
    const offenders: string[] = [];
    const panePath = join(clientDir, 'components/diff/DiffReviewPane.tsx');
    if (existsSync(panePath)) {
      offenders.push('components/diff/DiffReviewPane.tsx 仍然存在');
    }
    for (const abs of walkFiles(clientDir)) {
      if (abs.endsWith('DiffReviewPane.tsx')) continue;
      const text = readFileSync(abs, 'utf8');
      if (/from\s+['"][^'"]*DiffReviewPane(\.js)?['"]/.test(text)) {
        offenders.push(abs.slice(clientDir.length + 1));
      }
    }
    assert.deepEqual(offenders, [], `DiffReviewPane 死代码回流：${offenders.join(' | ')}`);
  });
});
