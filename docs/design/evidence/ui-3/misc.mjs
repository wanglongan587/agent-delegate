// Codex C 批 Step 3 · 补充路径：Mod+N、最大化返回保留滚动/草稿/选区、命令面板待办分组
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/ui-3');
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;
const daemon = await startWave2Daemon({ label: 'step3-misc', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { checks: {}, errors: [] };
try {
  const repo = daemon.createGitRepo({ name: 'step3-misc' });
  repo.writeFile('src/m.ts', 'export const m = 1;\n'); repo.git(['add','.']); repo.git(['commit','-m','i']);
  repo.writeFile('src/m.ts', 'export const m = 2;\n');
  const ws = (await daemon.api('POST','/api/workspaces',{repoPath:repo.repoDir,name:'misc'})).json.workspace;
  const ag = (await daemon.api('POST','/api/roster-agents',{displayName:'执行者',adapterId:'claude-code'})).json.agent;
  const ch = (await daemon.api('POST',`/api/workspaces/${ws.id}/channels`,{type:'planner',title:'补充会话',plannerAgentId:ag.id})).json.channel;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => result.errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('color-scheme','dark'));
  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil:'networkidle' });
  await page.locator('button.thread-item',{hasText:'补充会话'}).first().click();
  // Mod+N 新建会话
  const threadsBefore = await page.locator('button.thread-item').count();
  await page.keyboard.press('Control+n');
  await page.waitForTimeout(1200);
  const threadsAfter = await page.locator('button.thread-item').count();
  result.checks.modN = { threadsBefore, threadsAfter, created: threadsAfter > threadsBefore };
  assert.ok(result.checks.modN.created, 'Mod+N must create a new thread');
  // 回到原会话，发多条消息制造可滚动内容
  await page.locator('button.thread-item',{hasText:'补充会话'}).first().click();
  await page.waitForTimeout(300);
  // 最大化返回保留滚动/草稿/选区（2C-1a 声明）
  await page.locator('#composer-input').fill('2C-1a 保留草稿与光标选区验证文本');
  await page.evaluate(() => {
    const ta = document.querySelector('#composer-input');
    ta.focus(); ta.setSelectionRange(5, 11);
    const sc = document.querySelector('.stream-scroll');
    if (sc) { sc.scrollTop = 0; }
  });
  // 先制造滚动内容：发送一条消息（真实运行）
  daemon.setScenario({ default: { scenario: 'happy-tools', replyText: '收到。' } });
  for (let i = 1; i <= 4; i++) {
    await page.locator('#composer-input').fill('滚动内容消息 ' + i + '：用于制造可上滚的阅读位置。');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1800);
  }
  await page.locator('#composer-input').fill('2C-1a 保留草稿与光标选区验证文本');
  await page.evaluate(() => {
    const ta = document.querySelector('#composer-input');
    ta.focus(); ta.setSelectionRange(5, 11);
    const sc = document.querySelector('.stream-scroll');
    if (sc) sc.scrollTop = Math.max(0, Math.floor((sc.scrollHeight - sc.clientHeight) / 2));
  });
  const before = await page.evaluate(() => ({ scrollTop: document.querySelector('.stream-scroll')?.scrollTop ?? null, selStart: document.querySelector('#composer-input')?.selectionStart, selEnd: document.querySelector('#composer-input')?.selectionEnd }));
  await page.locator('#btn-toggle-diff').click();
  await page.waitForSelector('.diff-file-block', { timeout: 10000 });
  await page.locator('#btn-wb-maximize').click();
  await page.waitForTimeout(500);
  result.checks.maximized = await page.locator('#diff-pane.is-maximized').count() > 0;
  await page.screenshot({ path: path.join(out, '29-maximized-dark.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  const after = await page.evaluate(() => ({ scrollTop: document.querySelector('.stream-scroll')?.scrollTop ?? null, draft: document.querySelector('#composer-input')?.value ?? '', selStart: document.querySelector('#composer-input')?.selectionStart, selEnd: document.querySelector('#composer-input')?.selectionEnd, maxed: !!document.querySelector('#diff-pane.is-maximized') }));
  result.checks.maximizeReturn = { before, after, draftKept: after.draft === '2C-1a 保留草稿与光标选区验证文本', selectionKept: after.selStart === 5 && after.selEnd === 11, scrollKept: before.scrollTop === after.scrollTop, scrollWasNonZero: before.scrollTop > 0 };
  assert.ok(result.checks.maximizeReturn.draftKept && result.checks.maximizeReturn.selectionKept, 'maximize return must keep draft + selection');
  assert.ok(result.checks.maximizeReturn.scrollWasNonZero && result.checks.maximizeReturn.scrollKept, 'maximize return must keep non-zero reading position');
  // 命令面板待办分组
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(500);
  await page.waitForSelector('.ui-command-dialog', { timeout: 5000 });
  await page.waitForTimeout(400);
  result.checks.paletteTodoGroup = await page.evaluate(() => {
    const headings = [...document.querySelectorAll('.palette-group')].map(e => e.textContent.trim());
    const bodyText = document.querySelector('.ui-command-dialog')?.textContent ?? '';
    return { headings, itemCount: document.querySelectorAll('[role="option"]').length, hasTodoEntry: bodyText.includes('待办与后台运行'), hasTodoGroup: bodyText.includes('待你处理') };
  });
  assert.ok(result.checks.paletteTodoGroup.hasTodoEntry, 'palette must keep todo entry even with zero attention');
  await page.screenshot({ path: path.join(out, '30-palette-todo-group-dark.png') });
  await page.keyboard.press('Escape');
  fs.writeFileSync(path.join(out, 'misc-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally { await browser.close(); await daemon.dispose(); }
