// M4 打磨 E2E（红→绿→变异 的载体）
// 对应 07-FINAL-DESIGN §3.2 动效 / §4 S2 系统日志 / §5.1 输入框三态 / §5.7 键盘 /
// §8.2 #10 #11 #17 #18 #19 #20 / §11.1 #19 #21 / §11.2 #16，以及 M4 完成定义。
// 断言查用户真正看到的 DOM / 几何 / 剪贴板 / 计算样式，不查数据源。
// 截图输出目录可用 AD_SHOT_DIR 指定（默认 evidence/m4-after）；冻结目录只增不改。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startWave2Daemon } from './harness/wave2-client.mjs';
import { launchChromium } from './harness/browser.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = process.env.AD_SHOT_DIR
  ? path.resolve(process.env.AD_SHOT_DIR)
  : path.join(REPO_ROOT, 'docs/design/2026-experience-redesign/evidence/m4-after');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
/** AD_COLLECT=1：只收集不中断（用于全量盘点，例如把四档/明暗的对比度违规一次列全）。 */
const COLLECT_ONLY = process.env.AD_COLLECT === '1';
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 1200) });
  if (!ok) {
    if (COLLECT_ONLY) {
      console.log(`COLLECT-FAIL :: ${name} :: ${String(detail).slice(0, 600)}`);
    } else {
      fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
      throw new Error(`ASSERTION FAILED: ${name} :: ${detail}`);
    }
  }
}

const VIEWPORTS = [900, 1280, 1440, 1920];

// ── 通用走查工具 ──────────────────────────────────────────────────────────────

/** 动效纪律（递归进 @media，M3 的盲区就在这里）：循环动画只允许在场脉冲；transition 只允许白名单属性。 */
async function lintMotion(page, label) {
  const report = await page.evaluate(() => {
    const animated = [];
    const infinite = [];
    const keyframes = [];
    const walk = (rules, depth) => {
      for (const rule of rules) {
        if (rule.cssRules !== undefined) {
          walk(rule.cssRules, depth + 1);
          continue;
        }
        if (rule.type === CSSRule.KEYFRAMES_RULE) {
          keyframes.push(rule.name);
          continue;
        }
        if (!rule.selectorText || !rule.style) continue;
        const transition = rule.style.transitionProperty || '';
        const animation = rule.style.animationName || '';
        if (transition && transition !== 'none') {
          // 只把「属性列表」交给白名单判断（复核 P3-8：选择器里含 color/transform 会误放行）；
          // transition: all 一律视为违规。
          animated.push(`${rule.selectorText} :: transition ${transition}`);
        }
        if (animation && animation !== 'none') {
          animated.push(`${rule.selectorText} :: animation ${animation}`);
          if (/infinite/i.test(rule.style.animationIterationCount || '')) {
            infinite.push(`${rule.selectorText} :: ${animation}`);
          }
        }
      }
    };
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      walk(rules, 0);
    }
    return { animated, infinite, keyframes };
  });
  const ALLOWED_TRANSITION_PROPS = new Set([
    'opacity',
    'transform',
    'grid-template-rows',
    'color',
    'background-color',
    'border-color',
    'box-shadow',
  ]);
  const illegalTransitions = report.animated
    .filter((e) => e.includes(':: transition '))
    .flatMap((e) => {
      const props = e.split(':: transition ')[1]?.split(',').map((x) => x.trim()) ?? [];
      return props
        .filter((prop) => prop.length > 0 && !ALLOWED_TRANSITION_PROPS.has(prop))
        .map((prop) => `${e.split(' :: ')[0]} :: ${prop}`);
    });
  check(`动效 · transition 只动 opacity/transform/grid-template-rows（+着色）· ${label}`, illegalTransitions.length === 0, JSON.stringify(illegalTransitions.slice(0, 6)));
  const illegalInfinite = report.infinite.filter((e) => !/presence-pulse|dot-pulse/.test(e));
  check(`动效 · 循环动画只有在场脉冲 · ${label}`, illegalInfinite.length === 0, JSON.stringify(report.infinite.slice(0, 6)));
  const illegalKeyframes = report.keyframes.filter((n) => !['presence-pulse', 'dot-pulse'].includes(n));
  check(`动效 · 除在场脉冲外无 @keyframes（入场用 @starting-style）· ${label}`, illegalKeyframes.length === 0, JSON.stringify(report.keyframes));
}

/** 字阶：root 内所有可见文本 ≥13px。 */
async function lintFontSizes(page, rootSelector, label) {
  const min = await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) return null;
    let smallest = Number.POSITIVE_INFINITY;
    let worst = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el || !(node.textContent ?? '').trim()) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const size = Number.parseFloat(getComputedStyle(el).fontSize);
      if (Number.isFinite(size) && size < smallest) {
        smallest = size;
        worst = `${el.className || el.tagName}:${(node.textContent ?? '').trim().slice(0, 24)}`;
      }
    }
    return { smallest, worst };
  }, rootSelector);
  check(`字阶 · ≥13px · ${label}`, min !== null && min.smallest >= 13, JSON.stringify(min));
}

/** 竖排文字：writing-mode 非水平，或单列堆叠的几何形状。 */
async function lintVerticalText(page, label) {
  const bad = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (cs.writingMode !== 'horizontal-tb' || cs.textOrientation === 'upright') {
        out.push(`writing-mode:${cs.writingMode}/${cs.textOrientation} ${el.className || el.tagName}`);
        continue;
      }
      const text = (el.textContent ?? '').trim();
      if (el.children.length > 0 || text.length < 2) continue;
      const fs = Number.parseFloat(cs.fontSize) || 13;
      if (/[\u4e00-\u9fff]/.test(text) && r.width <= fs * 1.7 && r.height >= fs * 3) {
        out.push(`geometry ${Math.round(r.width)}x${Math.round(r.height)} ${el.className || el.tagName} :: ${text.slice(0, 12)}`);
      }
    }
    return out;
  });
  check(`视口 · 无竖排文字 · ${label}`, bad.length === 0, JSON.stringify(bad.slice(0, 6)));
}

/**
 * 纯白（07 §11.1 #21「四档视口无 >200px 纯白」）：
 * 在视口内按 8px 分带，统计「这一带既没有任何可见文本块、底色又是纯白」的最长连续高度。
 * 注意：只量「纯白」——卡片落在 sunken 画布上时，空白区域不是纯白，不算死白（层级由背景承担）。
 */
async function lintBlank(page, rootSelector, label) {
  const report = await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (root === null) return null;
    const rootRect = root.getBoundingClientRect();
    const top = Math.max(0, Math.round(rootRect.top));
    const bottom = Math.min(window.innerHeight, Math.round(rootRect.bottom));
    if (bottom <= top) return { run: 0, total: 0 };

    const textRects = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el || !(node.textContent ?? '').trim()) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      textRects.push({ top: r.top, bottom: r.bottom });
    }

    const parse = (str) => {
      const m = /rgba?\(([^)]+)\)/.exec(str);
      if (!m) return null;
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: p[0] ?? 0, g: p[1] ?? 0, b: p[2] ?? 0, a: p[3] ?? 1 };
    };
    const isPureWhite = (x, y) => {
      let el = document.elementFromPoint(x, y);
      while (el !== null) {
        const bg = parse(getComputedStyle(el).backgroundColor);
        if (bg !== null && bg.a >= 0.999) {
          return bg.r >= 250 && bg.g >= 250 && bg.b >= 250;
        }
        el = el.parentElement;
      }
      return false;
    };

    const x = Math.round(rootRect.left + Math.min(rootRect.width / 2, 400));
    let run = 0;
    let maxRun = 0;
    for (let y = top; y + 8 <= bottom; y += 8) {
      const mid = y + 4;
      const hasContent = textRects.some((r) => r.top <= mid && r.bottom >= mid);
      const white = hasContent ? false : isPureWhite(x, mid);
      if (white) {
        run += 8;
        maxRun = Math.max(maxRun, run);
      } else {
        run = 0;
      }
    }
    return { run: maxRun, total: bottom - top };
  }, rootSelector);
  check(
    `视口 · 无 >200px 纯白 · ${label}`,
    report !== null && report.run <= 200,
    JSON.stringify(report),
  );
}

/** 对比度：所有可见 button/a/chip/badge 文本 ≥4.5:1（disabled 依 WCAG 豁免，单独计数）。 */
async function lintContrast(page, label) {
  const report = await page.evaluate(() => {
    function parse(str) {
      const m = /rgba?\(([^)]+)\)/.exec(str);
      if (!m) return null;
      const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: parts[0] ?? 0, g: parts[1] ?? 0, b: parts[2] ?? 0, a: parts[3] ?? 1 };
    }
    function over(fg, bg) {
      const a = fg.a;
      return {
        r: fg.r * a + bg.r * (1 - a),
        g: fg.g * a + bg.g * (1 - a),
        b: fg.b * a + bg.b * (1 - a),
        a: 1,
      };
    }
    function lum(c) {
      const f = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    }
    function contrast(a, b) {
      const l1 = lum(a);
      const l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }
    function effectiveBg(el) {
      const stack = [];
      let node = el;
      while (node !== null) {
        const bg = parse(getComputedStyle(node).backgroundColor);
        if (bg !== null && bg.a > 0) {
          stack.push(bg);
          if (bg.a >= 0.999) break;
        }
        node = node.parentElement;
      }
      let acc = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        acc = over(stack[i], acc);
      }
      return acc;
    }
    const out = [];
    let disabledSkipped = 0;
    const sel = 'button, a, .chip, .badge, [role="button"], .palette-item, .segmented-btn, .starter-item';
    for (const el of document.querySelectorAll(sel)) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const text = (el.textContent ?? '').trim();
      if (text.length === 0) continue;
      const isDisabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
      if (isDisabled) {
        disabledSkipped += 1;
        continue;
      }
      const fgRaw = parse(cs.color);
      if (fgRaw === null) continue;
      const bg = effectiveBg(el);
      const fg = over(fgRaw, bg);
      const ratio = contrast(fg, bg);
      if (ratio < 4.5) {
        out.push({
          text: text.slice(0, 24),
          cls: (el.className || el.tagName).toString().slice(0, 48),
          ratio: Math.round(ratio * 100) / 100,
          fg: cs.color,
          bg: `rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)})`,
        });
      }
    }
    return { out, disabledSkipped };
  });
  check(
    `对比度 · button/a/chip ≥4.5:1 · ${label}`,
    report.out.length === 0,
    JSON.stringify({ violations: report.out.slice(0, 8), disabledSkipped: report.disabledSkipped }),
  );
}

/** 四档几何：横向溢出 / 页头裁切 / 正文列宽度。 */
async function assertViewportGeometry(page, width, label) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(350);
  const geo = await page.evaluate(() => {
    const doc = document.documentElement;
    // 正文列 = .stream-inner（限宽 880 的正文列），回退到容器
    const stream =
      document.querySelector('#center-stream .stream-inner') ??
      document.querySelector('#center-stream') ??
      document.querySelector('#review-full');
    const head = document.querySelector('#center-header') ?? document.querySelector('.review-head');
    const topbar = document.querySelector('.topbar');
    return {
      overflowX: doc.scrollWidth - doc.clientWidth,
      streamWidth: stream === null ? null : Math.round(stream.getBoundingClientRect().width),
      headClipped: head === null ? null : head.scrollWidth > head.clientWidth + 1,
      topbarClipped: topbar === null ? null : topbar.scrollWidth > topbar.clientWidth + 1,
    };
  });
  check(`视口 ${width} · 无横向溢出 · ${label}`, geo.overflowX <= 1, JSON.stringify(geo));
  // 全宽审阅是独立 surface：没有顶栏（null = 不存在，不算裁切）
  check(
    `视口 ${width} · 页头无裁切 · ${label}`,
    geo.headClipped === false && (geo.topbarClipped === false || geo.topbarClipped === null),
    JSON.stringify(geo),
  );
  check(`视口 ${width} · 正文列 ≥560px · ${label}`, (geo.streamWidth ?? 0) >= 560, JSON.stringify(geo));
}

/** 打开 设置·通用：窄屏下侧栏是抽屉，必须先打开抽屉。 */
async function openSettingsGeneral(page) {
  const narrow = await page.evaluate(() => window.innerWidth <= 1023);
  if (narrow) {
    const open = await page.evaluate(
      () => document.querySelector('#left-sidebar')?.classList.contains('is-drawer-open') ?? false,
    );
    if (!open) {
      await page.locator('#btn-toggle-sidebar').click();
      await page.waitForTimeout(400);
    }
  }
  await page.locator('.sidebar-settings-trigger').first().click();
  await page.waitForTimeout(300);
  // 窄屏：进入设置会关闭抽屉（activeView 切换会关抽屉），需要再打开才能点到设置导航
  if (narrow) {
    const open = await page.evaluate(
      () => document.querySelector('#left-sidebar')?.classList.contains('is-drawer-open') ?? false,
    );
    if (!open) {
      await page.locator('#btn-toggle-sidebar').click();
      await page.waitForTimeout(400);
    }
  }
  await page.locator('[data-settings-section="general"]').first().click();
  await page.locator('#settings-general').waitFor({ timeout: 8_000 });
  await page.waitForTimeout(250);
}

/** 选线程：窄屏（≤1023px）侧栏是抽屉，必须先打开抽屉再点行。 */
async function selectThread(page, title) {
  const narrow = await page.evaluate(() => window.innerWidth <= 1023);
  if (narrow) {
    const open = await page.evaluate(
      () => document.querySelector('#left-sidebar')?.classList.contains('is-drawer-open') ?? false,
    );
    if (!open) {
      await page.locator('#btn-toggle-sidebar').click();
      await page.waitForTimeout(400);
    }
  }
  await page.locator('#left-sidebar .thread-row', { hasText: title }).first().click();
  await page.waitForTimeout(350);
}

async function main() {
  const browser = await launchChromium();
  let pageRef = null;
  const pageErrors = [];
  const consoleErrors = [];

  const d = await startWave2Daemon({
    label: 'm4-polish',
    seedAuth: true,
    initialScenario: { pi: { scenario: 'happy-chat', replyText: '收到。' } },
  });

  try {
    const aEdited = 'export const a = 2;\\n// 120 列压力行：' + 'x'.repeat(96);
    const repo = d.createGitRepo({
      label: 'm4-polish',
      files: {
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'export const b = 1;\n',
        'README.md': '# m4\n',
      },
    });

    const apiJson = async (method, p, body) => {
      const res = await d.api(method, p, body);
      if (res.status >= 400) {
        throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(res.json).slice(0, 400)}`);
      }
      return res.json;
    };

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: `http://127.0.0.1:${d.port}`,
    });
    const page = await context.newPage();
    pageRef = page;
    const apiLog = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      const u = res.url();
      if (u.includes('/api/')) {
        apiLog.push(`${res.request().method()} ${u.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')} ${res.status()}`);
      }
    });

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#first-run').waitFor({ timeout: 20_000 });
    await page.locator('#btn-firstrun-paste').click();
    await page.locator('input.mono').first().fill(repo.repoDir);
    await page.locator('button[type="submit"], .modal button.btn--primary').first().click();
    await page.waitForTimeout(1500);

    const ws = (await apiJson('GET', '/api/workspaces')).workspaces[0];
    const roster = (await apiJson('GET', '/api/roster-agents')).agents;
    const planner = roster.find((a) => a.id === 'preset_main_planner');
    const codexWorker = (
      await apiJson('POST', '/api/roster-agents', { displayName: 'Codex 执行者', adapterId: 'codex' })
    ).agent;
    const sr = (
      await apiJson('POST', '/api/roster-agents', { displayName: 'Security Reviewer', adapterId: 'claude-code' })
    ).agent;

    // ── 计划线程：真实 propose → 批准 → ready_to_merge ─────────────────────────
    d.setScenario({
      'claude-code': {
        scenario: 'planner-mcp',
        proposePlan: {
          title: '归一化重构',
          summary: '把行尾归一化收敛到 parser。',
          subtasks: [
            {
              id: 'st_a',
              title: '改 a.ts',
              prompt: `[scenario:worktree-edit] [edit:src/a.ts] [content:${aEdited}] 改 a`,
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/a.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
            {
              id: 'st_b',
              title: '改 b.ts',
              prompt: '[scenario:worktree-edit] [edit:src/b.ts] [content:export const b = 2; // done] 改 b',
              assigneeRosterId: codexWorker.id,
              allowPaths: ['src/b.ts'],
              verifyCommand: 'node -e "process.exit(0)"',
            },
          ],
        },
      },
      default: { scenario: 'worktree-edit' },
    });

    const planChannel = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '归一化重构',
        plannerAgentId: planner.id,
      })
    ).channel;

    const noPlanChannel = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '只读探查线程',
        plannerAgentId: planner.id,
      })
    ).channel;

    const roomChannel = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'group',
        title: '架构红蓝评审',
        defaultResponderMode: 'member',
        defaultResponderMemberId: planner.id,
        members: [
          { rosterAgentId: planner.id, roleInRoom: '主规划者' },
          { rosterAgentId: sr.id, roleInRoom: '安全' },
        ],
      })
    ).channel;

    const hangChannel = (
      await apiJson('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: '长跑线程',
        plannerAgentId: planner.id,
      })
    ).channel;

    // 圆桌：先真实跑一轮（默认回复者发言），再留一条未被回应的点名 → 「下一位 + 理由」有真实来源
    await apiJson('POST', `/api/channels/${roomChannel.id}/messages`, { content: '先各自说一句。' });
    {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const msgs = (await apiJson('GET', `/api/channels/${roomChannel.id}/messages`)).messages ?? [];
        if (msgs.some((m) => m.senderType === 'agent')) break;
        if (Date.now() > deadline) throw new Error('圆桌首轮未产生 agent 发言');
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    await apiJson('POST', `/api/channels/${roomChannel.id}/messages`, {
      content: '@Security Reviewer 这条你怎么看？',
      triggerTurnLoop: false,
    });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#left-sidebar').waitFor({ timeout: 20_000 });

    // 打开计划线程并触发计划
    await selectThread(page, '归一化重构');
    await apiJson('POST', `/api/channels/${planChannel.id}/messages`, { content: '出一份执行计划' });
    await page.getByRole('button', { name: /批准执行计划/ }).waitFor({ timeout: 40_000 });
    await page.getByRole('button', { name: /批准执行计划/ }).click();

    let plan = null;
    const deadline = Date.now() + 150_000;
    while (Date.now() < deadline) {
      const plans = (await apiJson('GET', `/api/workspaces/${ws.id}/plans`)).plans;
      plan = plans.find((p) => p.plannerChannelId === planChannel.id) ?? null;
      if (plan?.status === 'ready_to_merge') break;
      await page.waitForTimeout(1000);
    }
    check('前置 · 计划到达待你验收（真实后端状态）', plan?.status === 'ready_to_merge', String(plan?.status));

    await page.locator('#plan-delivery-card').waitFor({ timeout: 20_000 });
    await page.waitForFunction(
      () => !(document.querySelector('#plan-delivery-card .delivery-evidence')?.textContent ?? '').includes('改动 +0'),
      null,
      { timeout: 25_000 },
    );

    // ══ ⑤ 打开待验收线程不滚动即见交付卡主按钮（四档）══════════════════════════
    for (const width of VIEWPORTS) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(250);
      await selectThread(page, '只读探查线程');
      await page.waitForTimeout(250);
      await selectThread(page, '归一化重构');
      await page.waitForSelector('#btn-delivery-review', { state: 'attached', timeout: 15_000 });
      await page.waitForTimeout(400);
      const box = await page.evaluate(() => {
        const el = document.querySelector('#btn-delivery-review');
        if (el === null) return null;
        const r = el.getBoundingClientRect();
        return {
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          vh: window.innerHeight,
          visible: r.width > 0 && r.height > 0,
        };
      });
      check(
        `⑤ 视口 ${width} · 打开待验收线程不滚动即见交付卡主按钮`,
        box !== null && box.visible && box.top >= 0 && box.bottom <= box.vh,
        JSON.stringify(box),
      );
      await assertViewportGeometry(page, width, '待验收线程');
      await lintVerticalText(page, `待验收线程 ${width}`);
      await lintBlank(page, '#center-stream', `待验收线程 ${width}`);
      await lintFontSizes(page, '#center-pane', `待验收线程 ${width}`);
      await page.screenshot({ path: path.join(OUT, `thread-${width}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    // ══ ① 命令面板 ════════════════════════════════════════════════════════════
    await page.keyboard.press('Control+k');
    await page.locator('#cmd-palette').waitFor({ timeout: 8_000 });
    const paletteShape = await page.evaluate(() => {
      const root = document.querySelector('#cmd-palette');
      const input = document.querySelector('#cmd-palette-input');
      return {
        role: root?.getAttribute('role') ?? null,
        modal: root?.getAttribute('aria-modal') ?? null,
        label: root?.getAttribute('aria-label') ?? null,
        focused: document.activeElement?.id ?? null,
        groups: [...document.querySelectorAll('#cmd-palette .palette-group')].map((g) => (g.textContent ?? '').trim()),
        items: [...document.querySelectorAll('#cmd-palette .palette-item')].map((el) => ({
          label: (el.querySelector('.palette-item__label')?.textContent ?? '').trim(),
          disabled: el.getAttribute('aria-disabled') === 'true',
          active: el.getAttribute('data-active') === 'true',
        })),
      };
    });
    check('命令面板 · ⌘K 打开（dialog + aria-modal + 输入框聚焦）', paletteShape.role === 'dialog' && paletteShape.modal === 'true' && paletteShape.focused === 'cmd-palette-input', JSON.stringify(paletteShape).slice(0, 400));
    check('命令面板 · 分组渲染（动作/线程/圆桌/文件/角色）', ['动作', '线程', '圆桌', '文件', '角色'].every((g) => paletteShape.groups.includes(g)), paletteShape.groups.join(','));
    check('命令面板 · 有计划线程里「全宽审阅」可用', paletteShape.items.some((i) => i.label === '全宽审阅' && !i.disabled), JSON.stringify(paletteShape.items.slice(0, 12)));
    check('命令面板 · 初始高亮项存在', paletteShape.items.some((i) => i.active), JSON.stringify(paletteShape.items.slice(0, 4)));

    // 键盘全导航
    const firstActive = await page.evaluate(() => document.querySelector('#cmd-palette .palette-item[data-active="true"] .palette-item__label')?.textContent?.trim() ?? '');
    await page.keyboard.press('ArrowDown');
    const secondActive = await page.evaluate(() => document.querySelector('#cmd-palette .palette-item[data-active="true"] .palette-item__label')?.textContent?.trim() ?? '');
    check('命令面板 · ↓ 移动高亮', firstActive !== secondActive && secondActive.length > 0, `${firstActive} -> ${secondActive}`);
    await page.keyboard.press('ArrowUp');
    const backActive = await page.evaluate(() => document.querySelector('#cmd-palette .palette-item[data-active="true"] .palette-item__label')?.textContent?.trim() ?? '');
    check('命令面板 · ↑ 回到上一项', backActive === firstActive, `${secondActive} -> ${backActive}`);
    await page.keyboard.press('End');
    const lastActive = await page.evaluate(() => document.querySelector('#cmd-palette .palette-item[data-active="true"] .palette-item__label')?.textContent?.trim() ?? '');
    await page.keyboard.press('Home');
    const homeActive = await page.evaluate(() => document.querySelector('#cmd-palette .palette-item[data-active="true"] .palette-item__label')?.textContent?.trim() ?? '');
    check('命令面板 · Home/End 可达首末项', lastActive.length > 0 && homeActive === firstActive, `${lastActive} / ${homeActive}`);

    // 搜索过滤
    const planFiles = await page.evaluate(() =>
      [...document.querySelectorAll('#cmd-palette .palette-group-wrap')]
        .filter((g) => (g.querySelector('.palette-group')?.textContent ?? '').trim() === '文件')
        .flatMap((g) => [...g.querySelectorAll('.palette-item__label')].map((el) => (el.textContent ?? '').trim())),
    );
    check('命令面板 · 文件组只列当前计划触碰的文件', planFiles.length > 0 && planFiles.every((t) => /^src\//.test(t)), JSON.stringify(planFiles));
    await page.locator('#cmd-palette-input').fill(planFiles[0] ?? 'src/');
    await page.waitForTimeout(150);
    const filtered = await page.evaluate(() => [...document.querySelectorAll('#cmd-palette .palette-item .palette-item__label')].map((el) => (el.textContent ?? '').trim()));
    check('命令面板 · 搜索按关键词过滤', filtered.length > 0 && filtered.every((t) => t.includes(planFiles[0] ?? '')), JSON.stringify(filtered));
    await page.locator('#cmd-palette-input').fill('zzz-不存在');
    await page.waitForTimeout(150);
    const emptyText = await page.evaluate(() => document.querySelector('#cmd-palette .palette-empty')?.textContent?.trim() ?? '');
    check('命令面板 · 无匹配时给出空态文案', emptyText.length > 0, emptyText);
    await page.locator('#cmd-palette-input').fill('');
    await page.waitForTimeout(150);

    // Esc 只关面板，不动别的层
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    const afterEsc = await page.evaluate(() => ({
      palette: document.querySelector('#cmd-palette') !== null,
      review: document.querySelector('#review-full') !== null,
      view: document.querySelector('#inbox-view') !== null,
    }));
    check('Esc · 只关闭命令面板（逐层关闭）', afterEsc.palette === false && afterEsc.review === false && afterEsc.view === false, JSON.stringify(afterEsc));

    // 无计划线程：全宽审阅 disabled + 原因可读 + 文件组不出现
    await selectThread(page, '只读探查线程');
    await page.waitForTimeout(400);
    await page.keyboard.press('Control+k');
    await page.locator('#cmd-palette').waitFor({ timeout: 8_000 });
    const noPlanPalette = await page.evaluate(() => {
      const items = [...document.querySelectorAll('#cmd-palette .palette-item')];
      const review = items.find((el) => (el.querySelector('.palette-item__label')?.textContent ?? '').trim() === '全宽审阅');
      const groups = [...document.querySelectorAll('#cmd-palette .palette-group')].map((g) => (g.textContent ?? '').trim());
      return {
        groups,
        disabled: review?.getAttribute('aria-disabled') ?? null,
        reason: review?.querySelector('.palette-item__reason')?.textContent?.trim() ?? review?.getAttribute('title') ?? '',
        disabledStyle: review === null ? null : {
          color: getComputedStyle(review).color,
          cursor: getComputedStyle(review).cursor,
          opacity: getComputedStyle(review).opacity,
        },
        enabledColor: (() => {
          const other = items.find((el) => el.getAttribute('aria-disabled') !== 'true');
          return other === null ? null : getComputedStyle(other).color;
        })(),
      };
    });
    check('命令面板 · 无计划线程「全宽审阅」disabled', noPlanPalette.disabled === 'true', JSON.stringify(noPlanPalette));
    check('命令面板 · disabled 项写明原因', /还没有计划/.test(noPlanPalette.reason), noPlanPalette.reason);
    check('命令面板 · disabled 有视觉样式（与可用项不同 + not-allowed）', noPlanPalette.disabledStyle !== null && noPlanPalette.disabledStyle.cursor === 'not-allowed' && noPlanPalette.disabledStyle.color !== noPlanPalette.enabledColor, JSON.stringify(noPlanPalette.disabledStyle));
    check('命令面板 · 无计划线程不列文件组（07 §11.1 #16）', !noPlanPalette.groups.includes('文件'), noPlanPalette.groups.join(','));

    // Enter 激活 disabled 项 → 什么都不发生（面板仍开、未进全宽审阅）
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('#cmd-palette .palette-item')];
      const idx = items.findIndex((el) => (el.querySelector('.palette-item__label')?.textContent ?? '').trim() === '全宽审阅');
      const input = document.querySelector('#cmd-palette-input');
      if (idx >= 0 && input) {
        // 用真实键盘走位：先 Home，再 ↓ idx 次
        input.focus();
        for (let i = 0; i < idx; i += 1) {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        }
      }
    });
    await page.waitForTimeout(150);
    const activeIsDisabled = await page.evaluate(() => document.querySelector('#cmd-palette .palette-item[data-active="true"]')?.getAttribute('aria-disabled') ?? null);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    const afterDisabledEnter = await page.evaluate(() => ({
      palette: document.querySelector('#cmd-palette') !== null,
      review: document.querySelector('#review-full') !== null,
    }));
    check('命令面板 · disabled 项可走位但不可激活', activeIsDisabled === 'true' && afterDisabledEnter.palette === true && afterDisabledEnter.review === false, JSON.stringify({ activeIsDisabled, afterDisabledEnter }));

    // 最近使用置顶：激活「切换主题」后面板重开应把它置顶
    await page.locator('#cmd-palette-input').fill('切换主题');
    await page.waitForTimeout(150);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    await page.keyboard.press('Control+k');
    await page.locator('#cmd-palette').waitFor({ timeout: 8_000 });
    const recents = await page.evaluate(() => {
      const groups = [...document.querySelectorAll('#cmd-palette .palette-group')].map((g) => (g.textContent ?? '').trim());
      const firstGroupItems = [...document.querySelectorAll('#cmd-palette .palette-item')].slice(0, 3).map((el) => (el.querySelector('.palette-item__label')?.textContent ?? '').trim());
      return { groups, firstGroupItems };
    });
    check('命令面板 · 最近使用置顶', recents.groups[0] === '最近' && recents.firstGroupItems.includes('切换主题'), JSON.stringify(recents));
    await page.keyboard.press('Escape');

    // 侧栏顶部入口 = 搜索 ⌘K（移除 #19：不再有常驻「新建对话」）
    const sidebarTop = await page.evaluate(() => {
      const top = document.querySelector('#sidebar-top');
      return {
        text: (top?.textContent ?? '').replace(/\s+/g, ' ').trim(),
        hasSearch: top?.querySelector('#btn-sidebar-search') !== null,
      };
    });
    check('移除 #19 · 侧栏顶部不再有常驻「新建对话」', !/新建对话/.test(sidebarTop.text), sidebarTop.text);
    check('侧栏顶部 · 搜索 ⌘K 入口', sidebarTop.hasSearch && /⌘K/.test(sidebarTop.text), sidebarTop.text);
    await page.locator('#btn-sidebar-search').click();
    await page.locator('#cmd-palette').waitFor({ timeout: 8_000 });
    await page.keyboard.press('Escape');

    // ══ ② 键盘 ════════════════════════════════════════════════════════════════
    await page.keyboard.press('Control+1');
    await page.locator('#inbox-view').waitFor({ timeout: 8_000 });
    const inboxVisible = await page.evaluate(() => {
      const el = document.querySelector('#inbox-view');
      return el !== null && el.getBoundingClientRect().height > 0;
    });
    check('键盘 · ⌘1 → 收件箱', inboxVisible === true);
    await page.keyboard.press('Control+4');
    await page.locator('#assets-view').waitFor({ timeout: 8_000 });
    const assetsVisible = await page.evaluate(() => {
      const el = document.querySelector('#assets-view');
      return el !== null && el.getBoundingClientRect().height > 0;
    });
    check('键盘 · ⌘4 → 记忆与规则', assetsVisible === true);
    await page.keyboard.press('Control+3');
    await page.waitForTimeout(500);
    const roomHeader = await page.evaluate(() => document.querySelector('#center-header')?.textContent ?? '');
    check('键盘 · ⌘3 → 圆桌（切到真实圆桌频道）', /架构红蓝评审/.test(roomHeader), roomHeader.slice(0, 120));
    await page.keyboard.press('Control+2');
    await page.waitForTimeout(500);
    const threadHeader = await page.evaluate(() => document.querySelector('#center-header')?.textContent ?? '');
    check('键盘 · ⌘2 → 线程', /只读探查线程|归一化重构|长跑线程/.test(threadHeader), threadHeader.slice(0, 120));

    // ⌘N 新对话
    const channelsBefore = (await apiJson('GET', `/api/workspaces/${ws.id}/channels`)).channels.length;
    await page.keyboard.press('Control+n');
    await page.waitForTimeout(1500);
    const channelsAfter = (await apiJson('GET', `/api/workspaces/${ws.id}/channels`)).channels.length;
    check('键盘 · ⌘N 新建对话（真实创建）', channelsAfter === channelsBefore + 1, `${channelsBefore} -> ${channelsAfter}`);

    // ⌘B 侧栏 / ⌘\ 证据台
    const sidebarBefore = await page.evaluate(() => document.querySelector('#left-sidebar')?.className ?? '');
    await page.keyboard.press('Control+b');
    await page.waitForTimeout(300);
    const sidebarAfter = await page.evaluate(() => document.querySelector('#left-sidebar')?.className ?? '');
    check('键盘 · ⌘B 切换侧栏', sidebarBefore !== sidebarAfter, `${sidebarBefore} -> ${sidebarAfter}`);
    await page.keyboard.press('Control+b');
    await page.waitForTimeout(300);

    // Esc 逐层：系统日志停靠面板
    await selectThread(page, '归一化重构');
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /系统日志/ }).first().click();
    await page.locator('#system-log-dock').waitFor({ timeout: 8_000 });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    check('Esc · 关闭系统日志停靠面板', (await page.locator('#system-log-dock').count()) === 0);

    // 输入框：运行中 Enter 排队 / ⌘Enter 插话
    await selectThread(page, '长跑线程');
    await page.waitForTimeout(400);
    await apiJson('POST', '/api/driver-runs', {
      adapterId: 'claude-code',
      prompt: '[scenario:hang] 长跑',
      cwd: repo.repoDir,
      workspaceId: ws.id,
      channelId: hangChannel.id,
    });
    await page.waitForFunction(
      () => document.querySelector('#composer-mount')?.textContent?.includes('停止') ?? false,
      null,
      { timeout: 25_000 },
    );
    await page.locator('#composer-input').fill('排队第一条');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1200);
    const queueState = await page.evaluate(() => ({
      strip: document.querySelector('.rfc-strip')?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
      draft: document.querySelector('#composer-input')?.value ?? '',
    }));
    check('输入框 · 运行中 Enter 排队（可见已排队 N 条）', /已排队/.test(queueState.strip) && queueState.draft === '', JSON.stringify(queueState));
    check('输入框 · 排队真的写了队列契约', apiLog.some((l) => l.includes(`/api/channels/${hangChannel.id}/queue`) && l.endsWith('201')), apiLog.slice(-8).join(' | '));

    const before = apiLog.length;
    await page.locator('#composer-input').fill('现在插话');
    await page.keyboard.press('Control+Enter');
    await page.waitForTimeout(1500);
    const steerLog = apiLog.slice(before).filter((l) => l.includes('/steer'));
    check('输入框 · ⌘Enter 插话（真走 steer 契约）', steerLog.some((l) => l.endsWith('200')), steerLog.join(' | ') || apiLog.slice(-6).join(' | '));
    const afterSteer = await page.evaluate(() => ({
      draft: document.querySelector('#composer-input')?.value ?? '',
      queueStrip: document.querySelector('.rfc-strip')?.textContent ?? '',
    }));
    check('输入框 · 插话不进队列', afterSteer.draft === '' && !/现在插话/.test(afterSteer.queueStrip), JSON.stringify(afterSteer));

    // 停止长跑，避免污染后续断言
    await d.api('POST', `/api/channels/${hangChannel.id}/abort`, {}).catch(() => {});

    // ══ ③ 系统日志 ════════════════════════════════════════════════════════════
    await selectThread(page, '归一化重构');
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: /系统日志/ }).first().click();
    await page.locator('#system-log-dock').waitFor({ timeout: 8_000 });
    const dockInitial = await page.evaluate(() => ({
      rows: document.querySelectorAll('#system-log-dock .system-log-row').length,
      count: document.querySelector('#system-log-count')?.textContent?.trim() ?? '',
      copyLabel: document.querySelector('#btn-system-log-copy')?.textContent?.trim() ?? '',
      dockRect: (() => {
        const r = document.querySelector('#system-log-dock')?.getBoundingClientRect();
        return r === undefined ? null : { top: Math.round(r.top), bottom: Math.round(r.bottom) };
      })(),
      composerRect: (() => {
        const r = document.querySelector('#composer-mount')?.getBoundingClientRect();
        return r === undefined ? null : { top: Math.round(r.top), bottom: Math.round(r.bottom) };
      })(),
    }));
    check('系统日志 · 停靠面板有真实内部事件', dockInitial.rows > 0, JSON.stringify(dockInitial));
    check('系统日志 · 显示条数写明', /共\s*\d+\s*条/.test(dockInitial.count), dockInitial.count);
    check('系统日志 · 停靠不遮挡输入框（07 §11.1 #11）', dockInitial.dockRect !== null && dockInitial.composerRect !== null && dockInitial.dockRect.bottom <= dockInitial.composerRect.top + 1, JSON.stringify({ dockInitial }));

    // 搜索
    const firstRowText = await page.evaluate(() => document.querySelector('#system-log-dock .system-log-row .system-log-text')?.textContent?.trim() ?? '');
    const needle = firstRowText.slice(0, 6);
    await page.locator('#system-log-dock .system-log-search').fill(needle);
    await page.waitForTimeout(250);
    const searched = await page.evaluate(() => ({
      rows: [...document.querySelectorAll('#system-log-dock .system-log-row .system-log-text')].map((el) => (el.textContent ?? '').trim()),
      count: document.querySelector('#system-log-count')?.textContent?.trim() ?? '',
      copyLabel: document.querySelector('#btn-system-log-copy')?.textContent?.trim() ?? '',
    }));
    check('系统日志 · 搜索按关键词过滤', searched.rows.length > 0 && searched.rows.every((t) => t.includes(needle)), JSON.stringify(searched).slice(0, 300));
    check('系统日志 · 过滤时计数与复制按钮文案如实', /显示\s*\d+\s*\/\s*共\s*\d+\s*条/.test(searched.count) && /复制当前/.test(searched.copyLabel), `${searched.count} | ${searched.copyLabel}`);

    // 复制（真复制：读剪贴板）
    await page.locator('#btn-system-log-copy').click();
    await page.waitForTimeout(400);
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    check('系统日志 · 复制全部真写剪贴板（含时间戳与类型）', clipboard.includes(needle) && /\[\d{2}:\d{2}:\d{2}\]/.test(clipboard), clipboard.slice(0, 200));

    // 类型过滤
    await page.locator('#system-log-dock .system-log-search').fill('');
    await page.waitForTimeout(200);
    const kindOptions = await page.evaluate(() => [...document.querySelectorAll('#system-log-dock select option')].map((o) => (o.textContent ?? '').trim()));
    check('系统日志 · 类型过滤下拉有中文类型', kindOptions.length > 1 && kindOptions.includes('全部类型'), kindOptions.join(','));

    // 空态（搜索无匹配）
    await page.locator('#system-log-dock .system-log-search').fill('zzz-不存在的内部事件');
    await page.waitForTimeout(250);
    const dockEmpty = await page.evaluate(() => {
      const el = document.querySelector('#system-log-dock .system-log-empty');
      return {
        text: el?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        actions: el?.querySelectorAll('button').length ?? 0,
      };
    });
    check('空态 · 系统日志说明「这里会出现什么 + 可以做什么」', /会出现|这里会/.test(dockEmpty.text) && dockEmpty.actions > 0, JSON.stringify(dockEmpty));
    await page.locator('#system-log-dock .system-log-search').fill('');
    await page.waitForTimeout(200);
    await page.keyboard.press('Escape');

    // ══ ④ 动效 ════════════════════════════════════════════════════════════════
    await lintMotion(page, '线程');
    const ceremony = await page.evaluate(() => {
      const card = document.querySelector('#plan-delivery-card');
      return {
        state: card?.getAttribute('data-ceremony') ?? null,
        plays: card?.getAttribute('data-ceremony-plays') ?? null,
      };
    });
    check('动效 · 交付仪式已播过一次', ceremony.plays === '1', JSON.stringify(ceremony));
    // 离开再回来：不再重播
    await selectThread(page, '只读探查线程');
    await page.waitForTimeout(400);
    await selectThread(page, '归一化重构');
    await page.waitForSelector('#plan-delivery-card', { state: 'attached', timeout: 15_000 });
    await page.waitForTimeout(400);
    const ceremonyAgain = await page.evaluate(() => {
      const card = document.querySelector('#plan-delivery-card');
      return {
        state: card?.getAttribute('data-ceremony') ?? null,
        plays: card?.getAttribute('data-ceremony-plays') ?? null,
      };
    });
    check('动效 · 交付仪式只播一次', ceremonyAgain.plays === '1' && ceremonyAgain.state === 'done', JSON.stringify(ceremonyAgain));

    // reduced-motion：全部退化为静态或 ≤100ms 淡入
    const reducedContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
    });
    const reducedPage = await reducedContext.newPage();
    reducedPage.on('pageerror', (err) => pageErrors.push(String(err)));
    await reducedPage.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
    await reducedPage.locator('#left-sidebar').waitFor({ timeout: 20_000 });
    await selectThread(reducedPage, '归一化重构');
    await reducedPage.waitForSelector('#plan-delivery-card', { state: 'attached', timeout: 20_000 });
    await reducedPage.waitForTimeout(500);
    const reduced = await reducedPage.evaluate(() => {
      const offenders = [];
      for (const el of document.querySelectorAll('body *')) {
        const cs = getComputedStyle(el);
        if (cs.animationName !== 'none' && cs.animationIterationCount === 'infinite') {
          offenders.push(`infinite ${cs.animationName} ${el.className || el.tagName}`);
        }
        const durations = cs.transitionDuration.split(',').map((d) => Number.parseFloat(d) * (d.includes('ms') ? 1 : 1000));
        for (const d of durations) {
          if (Number.isFinite(d) && d > 100) {
            offenders.push(`transition ${cs.transitionProperty} ${d}ms ${el.className || el.tagName}`);
          }
        }
      }
      const card = document.querySelector('#plan-delivery-card');
      return {
        offenders: offenders.slice(0, 8),
        ceremony: card?.getAttribute('data-ceremony') ?? null,
      };
    });
    check('动效 · reduced-motion 退化为静态/≤100ms', reduced.offenders.length === 0, JSON.stringify(reduced.offenders));
    check('动效 · reduced-motion 下交付仪式不播放', reduced.ceremony === 'static' || reduced.ceremony === 'done', JSON.stringify(reduced));
    await reducedContext.close();

    // ══ ⑥ 明暗对比度 + 空态 ════════════════════════════════════════════════════
    await lintContrast(page, '亮色 · 线程');
    await selectThread(page, '只读探查线程');
    await page.waitForTimeout(500);
    const emptyThreadState = await page.evaluate(() => {
      const el = document.querySelector('.empty-composer-state');
      return {
        text: el?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        hasEngineRow: /引擎就绪|引擎可用/.test(el?.textContent ?? ''),
      };
    });
    check('移除 #20 · 空线程不再有第二处引擎状态行', emptyThreadState.hasEngineRow === false, emptyThreadState.text.slice(0, 200));
    check('空态 · 空线程说明可以做什么（starter）', /开始|概览|定位/.test(emptyThreadState.text), emptyThreadState.text.slice(0, 200));

    // 全宽审阅空态（筛选无匹配）
    await selectThread(page, '归一化重构');
    await page.waitForTimeout(500);
    await page.locator('#btn-delivery-review').click();
    await page.locator('#review-full').waitFor({ timeout: 10_000 });
    await lintMotion(page, '全宽审阅');
    await lintContrast(page, '亮色 · 全宽审阅');
    await page.locator('#review-file-filter').fill('zzz-不存在');
    await page.waitForTimeout(300);
    const reviewEmpty = await page.evaluate(() => {
      const el = document.querySelector('#review-full .review-empty');
      return {
        text: el?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
        actions: el?.querySelectorAll('button').length ?? 0,
      };
    });
    check('空态 · 全宽审阅筛选无匹配时说明 + 可操作', /会出现|这里会|清除/.test(reviewEmpty.text) && reviewEmpty.actions > 0, JSON.stringify(reviewEmpty));
    await page.locator('#review-file-filter').fill('');
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(OUT, 'review-1440-light.png') });
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8_000 });

    // 深色主题（设置·通用）
    await page.locator('.sidebar-settings-trigger').first().click();
    await page.waitForTimeout(400);
    await page.locator('[data-settings-section="general"]').first().click();
    await page.locator('#settings-general').waitFor({ timeout: 8_000 });
    const generalText = await page.evaluate(() => document.querySelector('#settings-general')?.textContent?.replace(/\s+/g, ' ').trim() ?? '');
    check('设置 · 通用页有主题 / 快捷键 / 版本', /主题/.test(generalText) && /快捷键/.test(generalText) && /版本/.test(generalText), generalText.slice(0, 300));
    const shortcutText = await page.evaluate(() => [...document.querySelectorAll('#settings-general [data-shortcut]')].map((el) => (el.textContent ?? '').trim()));
    check('设置 · 快捷键清单覆盖 ⌘K/⌘\\/⌘⇧\\/⌘B/⌘1–4/⌘N/Esc', ['⌘K', '⌘\\', '⌘⇧\\', '⌘B', '⌘N', 'Esc'].every((k) => shortcutText.some((t) => t.includes(k))), shortcutText.join(' | '));
    const versionText = await page.evaluate(() => document.querySelector('#settings-general [data-version]')?.textContent?.trim() ?? '');
    check('设置 · 版本是真实值（不编造）', /^\d+\.\d+\.\d+/.test(versionText), versionText);
    const runtimeRow = await page.evaluate(() => document.querySelector('.full-view')?.textContent ?? '');
    check('移除 #17 · 设置页不再有运行态裸指标行', !/WebSocket:/.test(runtimeRow) && !/运行态总览/.test(runtimeRow), runtimeRow.slice(0, 200));
    check('移除 #10 · 顶栏不再有 v4 徽标与主题开关', await page.evaluate(() => !document.querySelector('.brand-version') && document.querySelector('#btn-toggle-theme') === null));

    const themeStates = await page.evaluate(() => {
      const opts = [...document.querySelectorAll('[data-theme-option]')];
      const active = opts.find((el) => el.getAttribute('aria-checked') === 'true');
      const inactive = opts.find((el) => el.getAttribute('aria-checked') !== 'true');
      if (active === undefined || inactive === undefined) return null;
      const cs = (el) => {
        const c = getComputedStyle(el);
        return {
          border: c.borderTopColor,
          background: c.backgroundColor,
          labelWeight: getComputedStyle(el.querySelector('.general-theme-label')).fontWeight,
          borderWidth: c.borderTopWidth,
        };
      };
      return { active: cs(active), inactive: cs(inactive), optionCount: opts.length };
    });
    check(
      '设置 · 通用 · 主题选中态可辨（描边/底色/字重与未选中不同）',
      themeStates !== null &&
        themeStates.optionCount === 3 &&
        (themeStates.active.border !== themeStates.inactive.border ||
          themeStates.active.background !== themeStates.inactive.background) &&
        themeStates.active.labelWeight !== themeStates.inactive.labelWeight,
      JSON.stringify(themeStates),
    );
    const shortcutStyle = await page.evaluate(() => {
      const row = document.querySelector('#settings-general .general-shortcut-row');
      const list = document.querySelector('#settings-general .general-shortcuts');
      if (row === null || list === null) return null;
      return {
        listStyle: getComputedStyle(list).listStyleType,
        display: getComputedStyle(row).display,
        gap: getComputedStyle(row).columnGap,
      };
    });
    check(
      '设置 · 通用 · 快捷键清单有样式（无列表符号 + 行内对齐）',
      shortcutStyle !== null && shortcutStyle.listStyle === 'none' && shortcutStyle.display === 'flex',
      JSON.stringify(shortcutStyle),
    );
    await page.screenshot({ path: path.join(OUT, 'settings-general-1440-light.png') });

    await page.locator('[data-theme-option="dark"]').first().click();
    await page.waitForTimeout(400);
    const themeAttr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    check('设置 · 通用页可切深色', themeAttr === 'dark', String(themeAttr));
    await page.screenshot({ path: path.join(OUT, 'settings-general-1440-dark.png') });
    // Esc 逐层关闭：从设置退回工作区（此时侧栏变回主导航）
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    const backInWorkspace = await page.evaluate(
      () => document.querySelector('#left-sidebar')?.getAttribute('aria-label') ?? '',
    );
    check('Esc · 从设置退回工作区', /主导航/.test(backInWorkspace), backInWorkspace);
    await selectThread(page, '归一化重构');
    await page.waitForTimeout(600);
    await lintContrast(page, '暗色 · 线程');
    await page.screenshot({ path: path.join(OUT, 'thread-1440-dark.png') });
    await page.locator('#btn-delivery-review').click();
    await page.locator('#review-full').waitFor({ timeout: 10_000 });
    await lintContrast(page, '暗色 · 全宽审阅');
    await page.screenshot({ path: path.join(OUT, 'review-1440-dark.png') });
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8_000 });

    // ══ 四档视口：收件箱 / 全宽审阅 / 命令面板 ════════════════════════════════
    for (const width of VIEWPORTS) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(350);
      await page.keyboard.press('Control+1');
      await page.locator('#inbox-view').waitFor({ timeout: 8_000 });
      await lintVerticalText(page, `收件箱 ${width}`);
      await lintBlank(page, '#inbox-view', `收件箱 ${width}`);
      await lintFontSizes(page, '#inbox-view', `收件箱 ${width}`);
      await page.screenshot({ path: path.join(OUT, `inbox-${width}.png`) });

      await selectThread(page, '归一化重构');
      await page.waitForTimeout(400);
      await page.locator('#btn-delivery-review').click();
      await page.locator('#review-full').waitFor({ timeout: 10_000 });
      await assertViewportGeometry(page, width, '全宽审阅');
      await lintVerticalText(page, `全宽审阅 ${width}`);
      await lintBlank(page, '#review-full', `全宽审阅 ${width}`);
      await lintFontSizes(page, '#review-full', `全宽审阅 ${width}`);
      const codeInfo = await page.evaluate(() => {
        const scroll = document.querySelector('#review-full .review-diff-scroll');
        const code = document.querySelector('#review-full .review-diff .diff-code');
        if (scroll === null || code === null) return null;
        const cs = getComputedStyle(scroll);
        return {
          overflowX: cs.overflowX,
          whiteSpace: getComputedStyle(code).whiteSpace,
          scrollWidth: scroll.scrollWidth,
          clientWidth: scroll.clientWidth,
        };
      });
      check(
        `视口 ${width} · 代码行不折行且可横向滚动（非 overflow:hidden）`,
        codeInfo !== null && codeInfo.whiteSpace === 'pre' && codeInfo.overflowX !== 'hidden',
        JSON.stringify(codeInfo),
      );
      await page.screenshot({ path: path.join(OUT, `review-${width}.png`) });
      await page.keyboard.press('Escape');
      await page.locator('#center-pane').waitFor({ timeout: 8_000 });

      // 圆桌「下一位 + 理由」在四档都必须完整可读（理由 nowrap 变异必须在这里变红）
      await selectThread(page, '架构红蓝评审');
      await page.locator('#room-next-reason').waitFor({ timeout: 15_000 });
      const reason = await page.evaluate(() => {
        const el = document.querySelector('#room-next-reason');
        if (el === null) return null;
        const cs = getComputedStyle(el);
        return {
          text: (el.textContent ?? '').trim(),
          fits: el.scrollWidth <= el.clientWidth + 1,
          clipped:
            cs.overflow === 'hidden' || cs.textOverflow === 'ellipsis' || cs.whiteSpace === 'nowrap',
        };
      });
      check(
        `视口 ${width} · 圆桌理由可完整阅读（不截断 / 不 nowrap）`,
        reason !== null && reason.fits && reason.clipped === false && reason.text.length > 0,
        JSON.stringify(reason),
      );
      await page.screenshot({ path: path.join(OUT, `room-${width}.png`) });

      await page.keyboard.press('Control+k');
      await page.locator('#cmd-palette').waitFor({ timeout: 8_000 });
      // 入场用 @starting-style 淡入（140/160ms）：等它结束再断言「完全可见」，避免截图抓到中间帧
      await page.waitForTimeout(450);
      const paletteVisible = await page.evaluate(() => {
        const overlay = document.querySelector('.palette-overlay');
        const panel = document.querySelector('#cmd-palette');
        if (overlay === null || panel === null) return null;
        const r = panel.getBoundingClientRect();
        return {
          overlayOpacity: getComputedStyle(overlay).opacity,
          panelOpacity: getComputedStyle(panel).opacity,
          inViewport:
            r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth,
        };
      });
      check(
        `视口 ${width} · 命令面板入场后完全可见（在视口内）`,
        paletteVisible !== null &&
          paletteVisible.overlayOpacity === '1' &&
          paletteVisible.panelOpacity === '1' &&
          paletteVisible.inViewport,
        JSON.stringify(paletteVisible),
      );
      const paletteGeo = await page.evaluate(() => {
        const el = document.querySelector('#cmd-palette');
        const r = el?.getBoundingClientRect();
        const list = document.querySelector('#cmd-palette-list');
        return {
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          width: r === undefined ? null : Math.round(r.width),
          clipped: list === null ? null : list.scrollWidth > list.clientWidth + 1,
        };
      });
      check(`视口 ${width} · 命令面板无横向溢出 / 无裁切`, paletteGeo.overflowX <= 1 && paletteGeo.clipped === false, JSON.stringify(paletteGeo));
      await lintFontSizes(page, '#cmd-palette', `命令面板 ${width}`);
      await page.screenshot({ path: path.join(OUT, `palette-${width}.png`) });
      await page.keyboard.press('Escape');
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // ══ 亮色四档走查截图（上面的四档循环跑在深色；这里补亮色，供逐张人看）══════
    await openSettingsGeneral(page);
    await page.locator('[data-theme-option="light"]').first().click();
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    for (const width of VIEWPORTS) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(350);
      await page.keyboard.press('Control+1');
      await page.locator('#inbox-view').waitFor({ timeout: 8_000 });
      await page.waitForTimeout(250);
      await lintBlank(page, '#inbox-view', `亮色收件箱 ${width}`);
      await lintVerticalText(page, `亮色收件箱 ${width}`);
      await lintFontSizes(page, '#inbox-view', `亮色收件箱 ${width}`);
      await page.screenshot({ path: path.join(OUT, `light-inbox-${width}.png`) });

      await selectThread(page, '归一化重构');
      await page.waitForTimeout(350);
      await lintBlank(page, '#center-stream', `亮色线程 ${width}`);
      await page.screenshot({ path: path.join(OUT, `light-thread-${width}.png`) });

      await page.locator('#btn-delivery-review').click();
      await page.locator('#review-full').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(450);
      await lintBlank(page, '#review-full', `亮色全宽审阅 ${width}`);
      await page.screenshot({ path: path.join(OUT, `light-review-${width}.png`) });
      await page.keyboard.press('Escape');
      await page.locator('#center-pane').waitFor({ timeout: 8_000 });

      await selectThread(page, '架构红蓝评审');
      await page.waitForTimeout(450);
      await lintBlank(page, '#center-stream', `亮色圆桌 ${width}`);
      await page.screenshot({ path: path.join(OUT, `light-room-${width}.png`) });

      await page.keyboard.press('Control+k');
      await page.locator('#cmd-palette').waitFor({ timeout: 8_000 });
      await page.waitForTimeout(450);
      await lintContrast(page, `亮色命令面板 ${width}`);
      await page.screenshot({ path: path.join(OUT, `light-palette-${width}.png`) });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);

      // 设置·通用四档（复核 P2-1：设置页此前没有截图）
      await openSettingsGeneral(page);
      await lintFontSizes(page, '#settings-general', `亮色设置通用 ${width}`);
      await lintVerticalText(page, `亮色设置通用 ${width}`);
      await page.screenshot({ path: path.join(OUT, `light-settings-${width}.png`) });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    // ══ 移除项 #18：悬浮「回到底部」═══════════════════════════════════════════
    await selectThread(page, '归一化重构');
    await page.waitForSelector('#plan-delivery-card', { state: 'attached', timeout: 15_000 });
    const scrollBtn = await page.evaluate(() => document.querySelector('.scroll-to-bottom-btn') !== null);
    check('移除 #18 · 不再有悬浮「回到底部」按钮', scrollBtn === false);
    // 真正滚上去，验证输入框上沿的细条提示出现（且在布局流内，不遮挡内容）
    await page.setViewportSize({ width: 1440, height: 520 });
    await page.waitForTimeout(400);
    const scrollable = await page.evaluate(() => {
      const el = document.querySelector('#center-stream');
      return el === null ? null : { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    });
    check('前置 · 线程内容可滚动（否则无法验证细条提示）', scrollable !== null && scrollable.scrollHeight > scrollable.clientHeight + 40, JSON.stringify(scrollable));
    await page.evaluate(() => {
      const el = document.querySelector('#center-stream');
      if (el !== null) {
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll', { bubbles: true }));
      }
    });
    await page.waitForTimeout(500);
    const hint = await page.evaluate(() => {
      const el = document.querySelector('#composer-new-messages');
      if (el === null) return null;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const composer = document.querySelector('#composer-mount')?.getBoundingClientRect();
      return {
        text: (el.textContent ?? '').trim(),
        height: Math.round(r.height),
        position: cs.position,
        hintRect: { top: Math.round(r.top), bottom: Math.round(r.bottom) },
        composerRect:
          composer === undefined
            ? null
            : { top: Math.round(composer.top), bottom: Math.round(composer.bottom) },
        aboveComposer: composer === undefined ? null : r.bottom <= composer.top + 1,
        parentChain: (() => {
          const out = [];
          let node = el.parentElement;
          while (node !== null && out.length < 5) {
            out.push(`${node.tagName}.${node.className}`);
            node = node.parentElement;
          }
          return out;
        })(),
        layout: (() => {
          const rect = (sel) => {
            const node = document.querySelector(sel);
            if (node === null) return null;
            const rr = node.getBoundingClientRect();
            const cs = getComputedStyle(node);
            return {
              top: Math.round(rr.top),
              bottom: Math.round(rr.bottom),
              height: Math.round(rr.height),
              overflow: cs.overflow,
              display: cs.display,
              flex: cs.flex,
              minHeight: cs.minHeight,
              position: cs.position,
            };
          };
          return {
            pane: rect('#center-pane'),
            header: rect('#center-header'),
            wrap: rect('.stream-scroll-wrap'),
            stream: rect('#center-stream'),
            hint: rect('#composer-new-messages'),
            composer: rect('#composer-mount'),
          };
        })(),
      };
    });
    check(
      '移除 #18 · 输入框上沿细条提示在布局流内（非悬浮、不遮挡）',
      hint !== null &&
        hint.height > 0 &&
        hint.height <= 32 &&
        hint.position !== 'fixed' &&
        hint.position !== 'absolute' &&
        hint.aboveComposer === true,
      JSON.stringify(hint),
    );
    await page.evaluate(() => {
      const el = document.querySelector('#center-stream');
      if (el !== null) {
        el.scrollTop = el.scrollHeight;
      }
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);

    // ══ 冲突 gate（四档）═══════════════════════════════════════════════════════
    // 先把其余四道满足（全部 hunk 接受 + 批量确认），确认 gate 本来是放行的；
    // 再让 main 前进制造真实冲突 → 冲突这一道必须把合入按钮关上，并写明原因。
    await selectThread(page, '归一化重构');
    await page.waitForSelector('#plan-delivery-card', { state: 'attached', timeout: 15_000 });
    await page.locator('#btn-delivery-review').click();
    await page.locator('#review-full').waitFor({ timeout: 10_000 });
    await page.locator('#btn-review-accept-all').click();
    await page.waitForTimeout(1200);
    const bulkAck = page.locator('#review-bulk-ack');
    if ((await bulkAck.count()) > 0) {
      await bulkAck.check();
      await page.waitForTimeout(500);
    }
    const gateBefore = await page.evaluate(() => ({
      disabled: document.querySelector('#btn-review-merge')?.hasAttribute('disabled') ?? null,
      why: document.querySelector('#review-gate-why')?.textContent?.trim() ?? '',
    }));
    check(
      '冲突 gate · 前置：其余四道已满足（无冲突时合入可用）',
      gateBefore.disabled === false,
      JSON.stringify(gateBefore),
    );
    await page.keyboard.press('Escape');
    await page.locator('#center-pane').waitFor({ timeout: 8_000 });

    // main 前进并制造真实冲突
    repo.writeFile('src/a.ts', 'export const a = 999; // main ahead conflict');
    repo.git(['add', '-A']);
    repo.git(['commit', '-m', 'feat: main ahead on a.ts']);
    await page.waitForTimeout(800);
    const refreshBtn = page.locator('#btn-delivery-refresh-readiness');
    if ((await refreshBtn.count()) > 0) {
      await refreshBtn.click();
    }
    await page.waitForTimeout(2000);

    for (const width of VIEWPORTS) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(350);
      await page.locator('#btn-delivery-review').click();
      await page.locator('#review-full').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(600);
      const conflictGate = await page.evaluate(() => ({
        disabled: document.querySelector('#btn-review-merge')?.hasAttribute('disabled') ?? null,
        why: document.querySelector('#review-gate-why')?.textContent?.trim() ?? '',
      }));
      check(
        `视口 ${width} · 冲突 gate：合入被拦且原因上屏`,
        conflictGate.disabled === true && /冲突/.test(conflictGate.why),
        JSON.stringify(conflictGate),
      );
      await page.screenshot({ path: path.join(OUT, `conflict-${width}.png`) });
      await page.keyboard.press('Escape');
      await page.locator('#center-pane').waitFor({ timeout: 8_000 });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // ══ 收尾 ═════════════════════════════════════════════════════════════════
    check('运行期 · pageerror = 0', pageErrors.length === 0, pageErrors.join(' | '));
    check('运行期 · console.error = 0', consoleErrors.length === 0, consoleErrors.join(' | '));

    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    fs.writeFileSync(path.join(OUT, 'network-log.txt'), apiLog.join('\n'));
    console.log(`M4 E2E PASS · ${results.length} assertions`);
  } catch (err) {
    // 失败现场冻结：截图 + 可见状态（避免「只看到超时」的不可诊断失败）
    await pageRef?.screenshot({ path: path.join(OUT, 'ZZ-failure.png') }).catch(() => {});
    const state = await pageRef
      .evaluate(() => ({
        url: location.href,
        activeView: document.querySelector('#inbox-view') !== null
          ? 'inbox'
          : document.querySelector('#review-full') !== null
            ? 'review'
            : document.querySelector('#assets-view') !== null
              ? 'assets'
              : document.querySelector('#view-settings.is-inactive') === null
                ? 'settings?'
                : 'workspaces',
        sidebarClass: document.querySelector('#left-sidebar')?.className ?? null,
        hasSettingsTrigger: document.querySelector('.sidebar-settings-trigger') !== null,
        bodyHead: document.body.innerHTML.slice(0, 1500),
      }))
      .catch(() => null);
    fs.writeFileSync(
      path.join(OUT, 'failure-state.json'),
      JSON.stringify({ error: String(err).slice(0, 800), state }, null, 2),
    );
    throw err;
  } finally {
    fs.writeFileSync(path.join(OUT, 'ASSERTIONS.json'), JSON.stringify(results, null, 2));
    await browser.close().catch(() => {});
    await d.dispose?.();
  }
}

await main();
