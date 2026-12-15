import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/review-b-r36/narrow');
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;
const daemon = await startWave2Daemon({ label: 'review-b-narrow', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { checks: {}, errors: [] };
try {
  const repo = daemon.createGitRepo({ name: 'narrow-review-fixture' });
  repo.writeFile('src/sample.ts', 'export const ok = 1;\n');
  repo.git(['add', '.']);
  repo.git(['commit', '-m', 'init fixture']);
  const workspace = (await daemon.api('POST', '/api/workspaces', { repoPath: repo.repoDir, name: 'narrow-review-fixture' })).json.workspace;
  const agent = (await daemon.api('POST', '/api/roster-agents', { displayName: '隔离测试执行者', adapterId: 'claude-code' })).json.agent;
  await daemon.api('POST', `/api/workspaces/${workspace.id}/channels`, { type: 'planner', title: '窄窗导航验证', plannerAgentId: agent.id });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => result.errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('color-scheme', 'dark'));
  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
  await page.locator('button.thread-item', { hasText: '窄窗导航验证' }).first().click();
  await page.setViewportSize({ width: 1023, height: 900 });
  await page.waitForTimeout(500);
  const toggle = page.locator('#center-header #btn-toggle-sidebar');
  result.checks.toggleClosed = { ariaExpanded: await toggle.getAttribute('aria-expanded'), drawerOpen: await page.locator('#left-sidebar').evaluate((e) => e.classList.contains('is-drawer-open')) };
  await page.evaluate(() => { document.body.setAttribute('tabindex', '-1'); document.body.focus(); });
  const tabs = [];
  for (let index = 0; index < 12; index++) {
    await page.keyboard.press('Tab');
    tabs.push(await page.evaluate(() => {
      const el = document.activeElement;
      const rect = el.getBoundingClientRect();
      return { tag: el.tagName, id: el.id, label: el.getAttribute('aria-label'), text: (el.innerText || '').trim().slice(0, 100), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom }, offscreen: rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight, insideSidebar: !!el.closest('#left-sidebar') };
    }));
    if (index === 2) await page.screenshot({ path: path.join(out, '01-tab-closed-sidebar.png') });
  }
  result.checks.tabsFromDocumentStart = tabs;
  await toggle.click();
  await page.waitForTimeout(350);
  result.checks.toggleOpen = { ariaExpanded: await toggle.getAttribute('aria-expanded'), drawerOpen: await page.locator('#left-sidebar').evaluate((e) => e.classList.contains('is-drawer-open')) };
  await page.screenshot({ path: path.join(out, '02-sidebar-open.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(350);
  await page.locator('#split-pane-switch button', { hasText: '变更' }).click();
  await page.waitForTimeout(350);
  result.checks.beforeWorkbenchClose = await page.evaluate(() => ({ splitPane: document.querySelector('.app-shell')?.getAttribute('data-split-pane'), closeVisible: (() => { const e = document.querySelector('#btn-wb-close'); return !!e && e.getBoundingClientRect().width > 0; })(), header: document.querySelector('#stage-header')?.innerText }));
  await page.screenshot({ path: path.join(out, '03-file-panel.png') });
  if (result.checks.beforeWorkbenchClose.closeVisible) {
    await page.locator('#btn-wb-close').click();
    await page.waitForTimeout(350);
    result.checks.afterWorkbenchClose = await page.evaluate(() => ({ splitPane: document.querySelector('.app-shell')?.getAttribute('data-split-pane'), header: document.querySelector('#stage-header')?.innerText, workbenchVisible: (() => {const e = document.querySelector('#diff-pane'); const r=e?.getBoundingClientRect(); return !!r && r.width > 0 && r.height > 0;})() }));
    await page.screenshot({ path: path.join(out, '04-after-close.png') });
  }
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
  await daemon.dispose();
}
