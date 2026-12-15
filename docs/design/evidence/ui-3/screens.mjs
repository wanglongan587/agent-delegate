// Codex C 批 Step 3 独立验收 · 画面矩阵（隔离 Wave2 daemon + 一次性 Git 仓库 + Chromium）
// 只读审核：不修改产品代码；所有写入仅发生在 daemon 临时目录内的一次性仓库。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/ui-3');
fs.mkdirSync(out, { recursive: true });
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;

const daemon = await startWave2Daemon({ label: 'step3-screens', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { meta: { timestamp: new Date().toISOString(), mode: 'isolated-wave2-daemon + disposable-git-repo + chromium; permissions route-simulated (标注模拟)' }, screens: {}, probes: {}, boundaries: {}, errors: [] };

const GEOM_PROBE = () => {
  const de = document.documentElement;
  const overflowX = de.scrollWidth > de.clientWidth + 1;
  const truncated = [];
  for (const el of document.querySelectorAll('#center-header h1, #center-header .stage-title, .wb-tab-title, .thread-item__title, [data-testid="stage-title"]')) {
    if (el.scrollWidth > el.clientWidth + 2) truncated.push((el.textContent || '').trim().slice(0, 40));
  }
  // 闭合边框嵌套深度（估算：四边 border 且非表格/焦点环）
  const bordered = (el) => {
    const s = getComputedStyle(el);
    const w = ['Top', 'Right', 'Bottom', 'Left'].map((side) => parseFloat(s[`border${side}Width`] || '0'));
    return w.every((x) => x >= 1) && s.borderTopStyle !== 'none' && el.tagName !== 'TABLE' && !el.matches(':focus-visible');
  };
  let maxDepth = 0;
  const walk = (el, depth) => {
    const d = bordered(el) ? depth + 1 : depth;
    if (d > maxDepth) maxDepth = d;
    for (const c of el.children) walk(c, d);
  };
  walk(document.body, 0);
  const controls = document.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [role="menuitem"], [role="tab"]').length;
  const counters = [...document.querySelectorAll('.diff-stat-add, .diff-stat-del, [aria-label="排队消息状态"], .todo-count, .sidebar-count')].map((el) => getComputedStyle(el).fontVariantNumeric);
  return { overflowX, truncated, maxClosedBorderDepthEstimate: maxDepth, visibleControls: controls, counterFontVariantNumeric: counters, activeElement: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null };
};

try {
  const repo = daemon.createGitRepo({ name: 'step3-fixture' });
  repo.writeFile('src/alpha.ts', 'export const alpha = 1;\nexport const keep = true;\n');
  repo.writeFile('src/beta.ts', 'export const beta = 2;\n');
  repo.writeFile('packages/a/index.ts', 'export const same = "a";\n');
  repo.writeFile('packages/b/index.ts', 'export const same = "b";\n');
  repo.writeFile('docs/notes.md', '# Notes\n');
  repo.git(['add', '.']);
  repo.git(['commit', '-m', 'init fixture']);
  repo.writeFile('src/alpha.ts', 'export const alpha = 11;\nexport const keep = true;\nexport const added = "new-line";\n');
  repo.writeFile('src/beta.ts', 'export const beta = 22;\n');
  repo.writeFile('packages/a/index.ts', 'export const same = "a-changed";\n');
  repo.writeFile('packages/b/index.ts', 'export const same = "b-changed";\n');
  repo.writeFile('docs/notes.md', '# Notes\n\n补充一行。\n');

  const workspace = (await daemon.api('POST', '/api/workspaces', { repoPath: repo.repoDir, name: 'step3-fixture' })).json.workspace;
  const sk1 = (await daemon.api('POST', '/api/skills', { name: 'parser-boundary-guard', description: '边界守护', contentMarkdown: '# Guard\n' })).json.skill;
  const sk2 = (await daemon.api('POST', '/api/skills', { name: 'worktree-safe-diff', description: '安全回滚', contentMarkdown: '# Safe\n' })).json.skill;
  const ag1 = (await daemon.api('POST', '/api/roster-agents', { displayName: '主控架构师', adapterId: 'claude-code', personaPrompt: '拆解与评审。', defaultTrustMode: 'sandbox_smart', skillIds: [sk1.id] })).json.agent;
  const ag2 = (await daemon.api('POST', '/api/roster-agents', { displayName: '后端执行者', adapterId: 'codex', personaPrompt: '实现与测试。', defaultTrustMode: 'strict', skillIds: [sk1.id] })).json.agent;
  const ag3 = (await daemon.api('POST', '/api/roster-agents', { displayName: '安全合规审阅', adapterId: 'opencode', personaPrompt: '权限边界。', defaultTrustMode: 'strict', skillIds: [] })).json.agent;
  const chEmpty = (await daemon.api('POST', `/api/workspaces/${workspace.id}/channels`, { type: 'planner', title: '拆分解析与渲染', plannerAgentId: ag1.id })).json.channel;
  const chExec = (await daemon.api('POST', `/api/workspaces/${workspace.id}/channels`, { type: 'planner', title: '边界测试执行', plannerAgentId: ag2.id })).json.channel;
  const chGroup = (await daemon.api('POST', `/api/workspaces/${workspace.id}/channels`, { type: 'group', title: '架构圆桌', defaultResponderMode: 'auto', members: [{ rosterAgentId: ag1.id }, { rosterAgentId: ag2.id }] })).json.channel;
  daemon.setScenario({ default: { scenario: 'midflight-steer', replyText: '隔离运行已完成。' } });

  const permPayload = {
    requestId: 'perm_step3_block', runId: 'run_step3', sessionId: 'sess_step3',
    workspaceId: workspace.id, channelId: chExec.id, agentId: ag2.id,
    toolName: 'write_file', category: 'edit',
    description: '请求修改边界测试', targetPaths: ['tests/boundary.test.ts'],
    status: 'pending', decision: null, createdAt: new Date().toISOString(), resolvedAt: null,
  };

  for (const theme of ['dark', 'light']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => result.errors.push(`[${theme}] ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') result.errors.push(`[${theme}] console: ${m.text()}`); });
    await page.addInitScript((t) => localStorage.setItem('color-scheme', t), theme);
    await page.route(/\/api\/permissions(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: [permPayload] }) });
    });
    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#left-sidebar', { timeout: 15000 });

    // S1 空会话
    await page.locator('button.thread-item', { hasText: '拆分解析与渲染' }).first().click();
    await page.waitForSelector('#composer-input', { timeout: 10000 });
    await page.waitForTimeout(400);
    result.probes[`empty-${theme}`] = await page.evaluate(GEOM_PROBE);
    await page.screenshot({ path: path.join(out, `01-empty-${theme}-1440.png`) });

    // S2 执行与阻塞（真实运行 + 模拟权限列表）
    await page.locator('button.thread-item', { hasText: '边界测试执行' }).first().click();
    await page.locator('#composer-input').fill('补齐边界测试并运行验证');
    await page.locator('.composer-primary-cta').click();
    await page.waitForSelector('#btn-composer-run-actions', { timeout: 10000 });
    await page.waitForSelector('[data-card-id="permission:perm_step3_block"], .perm-surface, [data-request-id="perm_step3_block"]', { timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(800);
    result.probes[`exec-${theme}`] = await page.evaluate(GEOM_PROBE);
    result.screens[`exec-${theme}`] = {
      permissionCardVisible: await page.locator('[data-card-id="permission:perm_step3_block"], [data-request-id="perm_step3_block"]').first().isVisible().catch(() => false),
      spineVisible: await page.locator('.ui-execution-spine, [class*="execution-spine"]').first().isVisible().catch(() => false),
      stopButtonVisible: await page.locator('.composer-primary-cta', { hasText: '停止' }).first().isVisible().catch(() => false),
    };
    await page.screenshot({ path: path.join(out, `02-execution-block-${theme}-1440.png`) });
    // 停止并确认清空（无排队 → 已知零路径）
    await page.locator('.composer-primary-cta').click();
    const stopDialog = page.locator('.modal-dialog');
    if (await stopDialog.isVisible().catch(() => false)) {
      result.screens[`exec-${theme}`].stopConfirmText = (await stopDialog.innerText()).trim().slice(0, 200);
      await stopDialog.locator('button', { hasText: /停止|确认/ }).first().click();
    }
    await page.waitForTimeout(600);

    // S3 可见代码的 Diff（真实工作区 diff）
    await page.locator('button.thread-item', { hasText: '拆分解析与渲染' }).first().click();
    await page.waitForSelector('#btn-toggle-diff', { timeout: 10000 });
    await page.locator('#btn-toggle-diff').click();
    await page.waitForSelector('.diff-file-block .diff-code-table .diff-line', { timeout: 15000 });
    await page.waitForTimeout(500);
    result.probes[`diff-${theme}`] = await page.evaluate(GEOM_PROBE);
    result.screens[`diff-${theme}`] = {
      fileBlocks: await page.locator('.diff-file-block').count(),
      codeLines: await page.locator('.diff-code-table .diff-line').count(),
      explorerDefaultCollapsed: await page.locator('.file-explorer-sidebar.is-open, .file-explorer-sidebar:not(.is-collapsed)').count(),
    };
    await page.screenshot({ path: path.join(out, `03-diff-code-${theme}-1440.png`) });
    await page.locator('#btn-toggle-diff').click();
    await page.waitForTimeout(300);

    // S4 角色设置（非首个角色 + 技能绑定可见）
    await page.locator('#btn-sidebar-settings').click();
    await page.waitForSelector('.settings-category-bar', { timeout: 10000 });
    await page.locator('[data-settings-section="roster"]').click();
    await page.waitForSelector('#roster-name-input', { timeout: 10000 });
    await page.locator('button.roster-role-row').nth(1).click();
    await page.waitForTimeout(400);
    result.probes[`roster-${theme}`] = await page.evaluate(GEOM_PROBE);
    result.screens[`roster-${theme}`] = {
      nameValue: await page.locator('#roster-name-input').inputValue(),
      duplicateLeftNav: await page.locator('#left-sidebar .settings-nav-item').count(),
      skillsSection: await page.locator('#roster-skills-section').count(),
    };
    await page.screenshot({ path: path.join(out, `04-roster-${theme}-1440.png`) });
    await context.close();
  }

  // 边界宽度与缩放（dark）：1280×720 diff、1024 diff、1023 单面板、200% 缩放（720×450 CSS 视口模拟，非浏览器原生缩放）
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => result.errors.push(`[boundary] ${e.message}`));
  await page.addInitScript(() => localStorage.setItem('color-scheme', 'dark'));
  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
  await page.locator('button.thread-item', { hasText: '拆分解析与渲染' }).first().click();
  await page.waitForSelector('#btn-toggle-diff', { timeout: 10000 });
  await page.locator('#btn-toggle-diff').click();
  await page.waitForSelector('.diff-file-block .diff-code-table .diff-line', { timeout: 15000 });
  await page.waitForTimeout(400);
  result.borders = {};
  result.boundaries['1280x720'] = await page.evaluate(GEOM_PROBE);
  await page.screenshot({ path: path.join(out, '05-diff-1280x720-dark.png') });
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(500);
  result.boundaries['1024'] = await page.evaluate(GEOM_PROBE);
  await page.screenshot({ path: path.join(out, '06-diff-1024-dark.png') });
  await page.setViewportSize({ width: 1023, height: 768 });
  await page.waitForTimeout(500);
  result.boundaries['1023'] = await page.evaluate(GEOM_PROBE);
  // 窄窗焦点序列：从 body 起点 Tab 12 次，焦点必须都在视口内
  await page.evaluate(() => document.activeElement?.blur());
  const tabRects = [];
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    tabRects.push(await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return { tag: 'BODY' };
      const r = el.getBoundingClientRect();
      return { id: el.id || null, tag: el.tagName, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), inViewport: r.x >= -1 && r.y >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && r.width > 0 };
    }));
  }
  result.boundaries['1023'].tabFocus = tabRects;
  await page.screenshot({ path: path.join(out, '07-single-panel-1023-dark.png') });
  await context.close();

  // 200% 缩放：720×450 CSS 视口（等效 1440×900 @200%），角色页
  const zContext = await browser.newContext({ viewport: { width: 720, height: 450 } });
  const zPage = await zContext.newPage();
  zPage.on('pageerror', (e) => result.errors.push(`[zoom] ${e.message}`));
  await zPage.addInitScript(() => localStorage.setItem('color-scheme', 'dark'));
  await zPage.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
  await zPage.locator('#btn-toggle-sidebar').click(); // 窄窗先开侧栏抽屉
  await zPage.waitForSelector('#btn-sidebar-settings', { state: 'visible', timeout: 10000 });
  await zPage.locator('#btn-sidebar-settings').click();
  await zPage.waitForSelector('.settings-category-bar', { timeout: 10000 });
  await zPage.locator('[data-settings-section="roster"]').click();
  await zPage.waitForTimeout(500);
  result.boundaries['zoom200-720x450'] = await zPage.evaluate(GEOM_PROBE);
  await zPage.screenshot({ path: path.join(out, '08-roster-zoom200-dark.png') });
  await zContext.close();

  // 无悬停环境（hasTouch，不移动鼠标）：行操作默认隐藏且有可点击更多入口
  const tContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true });
  const tPage = await tContext.newPage();
  await tPage.addInitScript(() => localStorage.setItem('color-scheme', 'dark'));
  await tPage.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
  await tPage.waitForSelector('button.thread-item', { timeout: 10000 });
  await tPage.waitForTimeout(400);
  result.boundaries['no-hover'] = await tPage.evaluate(() => {
    const row = document.querySelector('.thread-row');
    const actions = row ? row.querySelector('.thread-row-actions') : null;
    const more = row ? row.querySelector('.thread-more-btn') : null;
    return {
      actionsOpacity: actions ? getComputedStyle(actions).opacity : 'no-actions-node',
      actionsVisibility: actions ? getComputedStyle(actions).visibility : null,
      moreEntryPresent: !!more,
      moreDisplay: more ? getComputedStyle(more).display : null,
      moreVisible: more ? getComputedStyle(more).opacity : null,
      rowText: row ? row.textContent.trim().slice(0, 40) : null,
    };
  });
  // 触屏路径：点更多按钮能打开行操作（若环境未模拟 coarse pointer，改验键盘焦点路径）
  const moreDisplay = result.boundaries['no-hover'].moreDisplay;
  if (moreDisplay !== 'none') {
    await tPage.locator('.thread-row .thread-more-btn').first().tap();
    await tPage.waitForTimeout(300);
    result.boundaries['no-hover'].actionsOpenAfterTap = await tPage.evaluate(() => {
      const row = document.querySelector('.thread-row.is-actions-open');
      if (!row) return false;
      const actions = row.querySelector('.thread-row-actions');
      return actions ? getComputedStyle(actions).opacity === '1' : false;
    });
  } else {
    await tPage.locator('.thread-row .thread-item').first().focus();
    await tPage.waitForTimeout(200);
    result.boundaries['no-hover'].actionsOpenAfterKeyboardFocus = await tPage.evaluate(() => {
      const row = document.querySelector('.thread-row');
      const actions = row?.querySelector('.thread-row-actions');
      return actions ? getComputedStyle(actions).opacity : null;
    });
  }
  await tPage.screenshot({ path: path.join(out, '09-no-hover-dark.png') });
  await tContext.close();

  fs.writeFileSync(path.join(out, 'screens-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ errors: result.errors, boundariesOverflow: Object.fromEntries(Object.entries(result.boundaries).map(([k, v]) => [k, v.overflowX ?? v])), screens: result.screens }, null, 2));
} finally {
  await browser.close();
  await daemon.dispose();
}