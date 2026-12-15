// Codex C 批 Step 3 · 1024–1319px 边界布局探针（双主题；发现 C-01 的定量证据）
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/ui-3');
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;
const daemon = await startWave2Daemon({ label: 'step3-boundary', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { meta: { timestamp: new Date().toISOString(), method: 'isolated daemon + Chromium; diff pane open; DOM rects vs viewport' }, widths: {}, errors: [] };
try {
  const repo = daemon.createGitRepo({ name: 'step3-boundary' });
  repo.writeFile('src/alpha.ts', 'export const alpha = 1;\nexport const keep = true;\n');
  repo.git(['add','.']); repo.git(['commit','-m','i']);
  repo.writeFile('src/alpha.ts', 'export const alpha = 11;\nexport const keep = true;\nexport const added = "x";\n');
  const ws = (await daemon.api('POST','/api/workspaces',{repoPath:repo.repoDir,name:'boundary'})).json.workspace;
  const ag = (await daemon.api('POST','/api/roster-agents',{displayName:'执行者',adapterId:'claude-code'})).json.agent;
  const ch = (await daemon.api('POST',`/api/workspaces/${ws.id}/channels`,{type:'planner',title:'边界会话',plannerAgentId:ag.id})).json.channel;
  for (const theme of ['dark','light']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => result.errors.push(e.message));
    await page.addInitScript((t) => localStorage.setItem('color-scheme', t), theme);
    await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil:'networkidle' });
    await page.locator('button.thread-item',{hasText:'边界会话'}).first().click();
    await page.waitForSelector('#btn-toggle-diff');
    await page.locator('#btn-toggle-diff').click();
    await page.waitForSelector('.diff-file-block .diff-code-table .diff-line', { timeout: 15000 });
    for (const width of [1024, 1060, 1100, 1280]) {
      await page.setViewportSize({ width, height: 768 });
      await page.waitForTimeout(450);
      const m = await page.evaluate(() => {
        const vw = document.documentElement.clientWidth;
        const pane = document.querySelector('#diff-pane');
        const pr = pane.getBoundingClientRect();
        const close = document.querySelector('#btn-wb-close');
        const max = document.querySelector('#btn-wb-maximize');
        const revert = [...document.querySelectorAll('.diff-file-block button')].find(b => b.textContent.includes('还原此块'));
        const rect = (el) => el ? { left: Math.round(el.getBoundingClientRect().left), right: Math.round(el.getBoundingClientRect().right) } : null;
        const rs = getComputedStyle(document.documentElement);
        return {
          viewport: vw,
          varDiffpane: rs.getPropertyValue('--diffpane-w').trim(),
          varSidebar: rs.getPropertyValue('--sidebar-w').trim(),
          paneRight: Math.round(pr.right),
          paneOverflowPx: Math.max(0, Math.round(pr.right - vw)),
          closeRect: rect(close), closeFullyOffscreen: close ? close.getBoundingClientRect().left >= vw : null,
          maxRect: rect(max),
          revertHunkRect: rect(revert),
          centerWidth: Math.round(document.querySelector('#center-pane').getBoundingClientRect().width),
        };
      });
      result.widths[`${theme}-${width}`] = m;
      if (theme === 'dark' && width === 1024) await page.screenshot({ path: path.join(out, '27-dark-1024-clipped-controls.png') });
      if (theme === 'light' && width === 1024) await page.screenshot({ path: path.join(out, '28-light-1024-ok.png') });
    }
    await context.close();
  }
  fs.writeFileSync(path.join(out, 'boundary-1024-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result.widths, null, 2));
} finally { await browser.close(); await daemon.dispose(); }
