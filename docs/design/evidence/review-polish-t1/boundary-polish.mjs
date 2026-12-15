// Codex C 批第二轮（修订 63）· C-01 修复后边界独立复验探针
// 基于第一轮 boundary-1024.mjs 扩展：8 宽度 × 双主题 + 1024 交互（最大化/Esc/收起）+ 主题生效断言。
// 从仓库根运行：node docs/design/evidence/ui-3/boundary-r63.mjs
// 输出覆盖本目录 r2- 前缀文件；第一轮 27/28/boundary-1024-result.json 保留不动。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-polish-t1');
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;
const daemon = await startWave2Daemon({ label: 'polish-boundary', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { meta: { timestamp: new Date().toISOString(), revision: 63, method: 'isolated daemon + Chromium; diff pane open; DOM rects vs viewport; assertions on cascade vars, overflow, control reachability' }, widths: {}, interactions: {}, errors: [] };
const fail = (msg) => { result.errors.push(msg); console.error('FAIL:', msg); };
try {
  const repo = daemon.createGitRepo({ name: 'polish-boundary' });
  repo.writeFile('src/alpha.ts', 'export const alpha = 1;\nexport const keep = true;\n');
  repo.git(['add','.']); repo.git(['commit','-m','i']);
  repo.writeFile('src/alpha.ts', 'export const alpha = 11;\nexport const keep = true;\nexport const added = "x";\n');
  const ws = (await daemon.api('POST','/api/workspaces',{repoPath:repo.repoDir,name:'boundary-r63'})).json.workspace;
  const ag = (await daemon.api('POST','/api/roster-agents',{displayName:'执行者',adapterId:'claude-code'})).json.agent;
  const ch = (await daemon.api('POST',`/api/workspaces/${ws.id}/channels`,{type:'planner',title:'边界会话',plannerAgentId:ag.id})).json.channel;
  for (const theme of ['dark','light']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => fail(`pageerror(${theme}): ${e.message}`));
    await page.addInitScript((t) => localStorage.setItem('color-scheme', t), theme);
    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil:'networkidle' });
    await page.locator('button.thread-item',{hasText:'边界会话'}).first().click();
    await page.waitForSelector('#btn-toggle-diff');
    await page.locator('#btn-toggle-diff').click();
    await page.waitForSelector('.diff-file-block .diff-code-table .diff-line', { timeout: 15000 });
    for (const width of [1023, 1024, 1060, 1100, 1280, 1319, 1320, 1440]) {
      await page.setViewportSize({ width, height: width === 1320 || width === 1440 ? 900 : 768 });
      await page.waitForTimeout(450);
      const m = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const pane = document.querySelector('#diff-pane');
        const pr = pane.getBoundingClientRect();
        const rect = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return { hidden: true };
          return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
        };
        const close = document.querySelector('#btn-wb-close');
        const max = document.querySelector('#btn-wb-maximize');
        const revert = [...document.querySelectorAll('.diff-file-block button')].find(b => b.textContent.includes('还原此块'));
        const rs = getComputedStyle(document.documentElement);
        return {
          viewport: vw,
          dataTheme: document.documentElement.getAttribute('data-theme'),
          bgCanvas: rs.getPropertyValue('--bg-canvas').trim().toUpperCase(),
          varDiffpane: rs.getPropertyValue('--diffpane-w').trim(),
          varSidebar: rs.getPropertyValue('--sidebar-w').trim(),
          paneRight: Math.round(pr.right),
          paneOverflowPx: Math.max(0, Math.round(pr.right - vw)),
          rootScrollOverflow: Math.max(0, document.documentElement.scrollWidth - vw),
          closeRect: rect(close),
          maxRect: rect(max),
          revertHunkRect: rect(revert),
          centerWidth: Math.round(document.querySelector('#center-pane').getBoundingClientRect().width),
        };
      });
      result.widths[`${theme}-${width}`] = m;
      const tag = `${theme}-${width}`;
      // 主题必须真实生效（C-01 为暗色特有，须排除"假暗色"）
      const wantBg = theme === 'dark' ? '#0B0C0E' : '#FAFAFB';
      if (m.bgCanvas !== wantBg) fail(`${tag}: --bg-canvas ${m.bgCanvas} != ${wantBg} (theme not applied)`);
      // 级联变量按媒体查询取值
      const compact = width <= 1319;
      const wantSidebar = compact ? '232px' : '260px';
      const wantDiffpane = compact ? '390px' : '460px';
      if (width >= 1024) {
        if (m.varSidebar !== wantSidebar) fail(`${tag}: --sidebar-w ${m.varSidebar} != ${wantSidebar}`);
        if (m.varDiffpane !== wantDiffpane) fail(`${tag}: --diffpane-w ${m.varDiffpane} != ${wantDiffpane}`);
      }
      if (m.paneOverflowPx !== 0) fail(`${tag}: diff pane overflow ${m.paneOverflowPx}px`);
      if (m.rootScrollOverflow !== 0) fail(`${tag}: root scroll overflow ${m.rootScrollOverflow}px`);
      // 可见控件矩形完整在视口内（隐藏控件记录但不判失败）
      for (const [name, r] of [['close', m.closeRect], ['maximize', m.maxRect], ['revertHunk', m.revertHunkRect]]) {
        if (!r || r.hidden) continue;
        if (r.left < 0 || r.right > m.viewport) fail(`${tag}: ${name} rect ${JSON.stringify(r)} outside viewport ${m.viewport}`);
      }
      if (width === 1024 || (theme === 'dark' && [1023, 1060, 1319, 1320].includes(width))) {
        await page.screenshot({ path: path.join(out, `polish-${theme}-${width}.png`) });
      }
    }
    // 1024 交互：最大化 → Esc 退出 → 收起右栏
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.waitForTimeout(450);
    const before = await page.locator('#diff-pane.is-maximized').count();
    await page.locator('#btn-wb-maximize').click();
    await page.waitForTimeout(300);
    const maximized = await page.locator('#diff-pane.is-maximized').count();
    if (maximized !== 1) fail(`${theme}-1024: maximize click did not maximize (count=${maximized})`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const afterEsc = await page.locator('#diff-pane.is-maximized').count();
    if (afterEsc !== 0) fail(`${theme}-1024: Esc did not exit maximize (count=${afterEsc})`);
    await page.locator('#btn-wb-close').click();
    await page.waitForTimeout(300);
    const collapsed = await page.locator('#diff-pane.is-collapsed').count();
    if (collapsed !== 1) fail(`${theme}-1024: close click did not collapse (count=${collapsed})`);
    result.interactions[`${theme}-1024`] = { before, maximized, afterEsc, collapsed };
    await context.close();
  }
  fs.writeFileSync(path.join(out, 'polish-boundary-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ widths: result.widths, interactions: result.interactions, errors: result.errors }, null, 2));
  if (result.errors.length) process.exitCode = 1;
  else console.log('ALL C-01 R2 BOUNDARY CHECKS PASSED');
} finally { await browser.close(); await daemon.dispose(); }