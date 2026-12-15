// Codex C 批 Step 3 · 危险对话框初始焦点独立核验（快照恢复 / 合入回执）
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/ui-3');
const { startWave2Daemon } = await import(pathToFileURL(path.join(root, 'tests/e2e-wave2/harness/wave2-client.mjs')));
const pwPath = path.join(process.env.LOCALAPPDATA, 'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs');
const playwright = (await import(pathToFileURL(pwPath))).default;
const daemon = await startWave2Daemon({ label: 'step3-focus', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { checks: {}, errors: [] };
try {
  const repo = daemon.createGitRepo({ name: 'step3-focus' });
  repo.writeFile('a.ts', '1\n'); repo.git(['add', '.']); repo.git(['commit', '-m', 'i']);
  repo.writeFile('a.ts', '2\n'); // 真实变更，保证标题统计入口可见
  const ws = (await daemon.api('POST', '/api/workspaces', { repoPath: repo.repoDir, name: 'focus' })).json.workspace;
  const ag = (await daemon.api('POST', '/api/roster-agents', { displayName: '执行者', adapterId: 'claude-code' })).json.agent;
  const ch = (await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '焦点会话', plannerAgentId: ag.id })).json.channel;
  const chPlan = (await daemon.api('POST', `/api/workspaces/${ws.id}/channels`, { type: 'planner', title: '焦点计划会话', plannerAgentId: ag.id })).json.channel;
  const snapshot = { id: 'snap_focus_01', workspaceId: ws.id, planId: null, channelId: ch.id, worktreePath: path.join(repo.repoDir, '.wt'), baseCommit: 'aaaaaaa', headCommit: 'bbbbbbb', snapshotRef: 'refs/ad/snap/f', branchName: 'snap/focus', state: 'active', protected: false, protectedReason: null, changedFilesCount: 0, lastUsedAt: '2026-12-14T00:05:00.000Z', createdAt: '2026-12-14T00:04:00.000Z' };
  const planId = 'plan_focus';
  const planObj = { id: planId, workspaceId: ws.id, plannerChannelId: chPlan.id, title: '焦点计划', goal: '', status: 'ready_to_merge', targetBranch: 'main', integrationBranch: 'integration/f', integrationWorktreePath: repo.repoDir, dirtySnapshotCommit: null, createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:01:00.000Z' };
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => result.errors.push(e.message));
  page.on('response', async (r) => {
    if (r.url().includes('/worktrees')) {
      console.log('worktrees', r.status(), r.url());
      try { console.log('worktrees body:', JSON.stringify(await r.json()).slice(0, 200)); } catch {}
    }
  });
  await page.addInitScript(() => localStorage.setItem('color-scheme', 'dark'));
  await page.route(`**/api/workspaces/${ws.id}/worktrees`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspaceId: ws.id, maxSlots: 8, activeCount: 1, worktreeInclude: [], snapshots: [snapshot] }) }));
  await page.route(`**/api/workspaces/${ws.id}/diff*`, async (route) => {
    if (route.request().url().includes('snapshotId=snap_focus_01')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspaceId: ws.id, workspaceKind: 'git', scope: 'working_tree', scopeLabel: '快照 snap/focus', files: [], totalAdditions: 0, totalDeletions: 0, marks: [], generatedAt: '2026-12-14T00:04:00.000Z', targetPath: snapshot.worktreePath, targetBranch: snapshot.branchName, availableRoleCodes: [], truncated: false }) });
    }
    return route.continue();
  });
  await page.route(`**/api/workspaces/${ws.id}/plans`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ plans: [planObj] }) }));
  await page.route(`**/api/plans/${planId}`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ plan: planObj, subtasks: [], runs: [] }) }));
  await page.route(`**/api/plans/${planId}/diff**`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ planId, subtaskId: null, baseRef: 'HEAD', headRef: 'integration/f', dirtySnapshotCommit: null, files: [{ path: 'src/g.ts', status: 'modified', additions: 1, deletions: 1, previousPath: null }], unifiedDiff: ['diff --git a/src/g.ts b/src/g.ts', '--- a/src/g.ts', '+++ b/src/g.ts', '@@ -1,2 +1,2 @@', ' export const g = 1;', '-export const h = 2;', '+export const h = 3;'].join('\n'), truncated: false }) }));
  const decisionsMap = {}; let bulkAccepted = false;
  await page.route(`**/api/plans/${planId}/review`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ planId, decisions: Object.entries(decisionsMap).map(([hunkKey, decision]) => ({ hunkKey, decision, updatedAt: '2026-12-14T00:02:00.000Z' })), bulkAccepted, mergeReadiness: { mainAhead: 0, conflictFiles: [], conflictCheckSupported: true, checkedAt: '2026-12-14T00:02:00.000Z' } }) }));
  await page.route(`**/api/plans/${planId}/hunks/*/decision`, async (route) => {
    const req = route.request(); const body = JSON.parse(req.postData() || '{}');
    const rawKey = Buffer.from(decodeURIComponent(req.url().split('/hunks/')[1].split('/decision')[0]), 'base64url').toString('utf8');
    console.log('decision POST', rawKey, body.decision, body.viaBulk);
    if (body.decision === null) delete decisionsMap[rawKey]; else decisionsMap[rawKey] = body.decision;
    if (body.viaBulk) bulkAccepted = true;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ planId, hunkKey: rawKey, decision: body.decision, decisions: Object.entries(decisionsMap).map(([hunkKey, decision]) => ({ hunkKey, decision, updatedAt: '2026-12-14T00:02:00.000Z' })) }) });
  });
  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#left-sidebar', { timeout: 15000 });
  await page.locator('button.thread-item', { hasText: '焦点会话' }).first().click();
  await page.waitForSelector('#btn-toggle-diff', { timeout: 10000 });
  await page.locator('#btn-toggle-diff').click();
  await page.waitForTimeout(1500);
  console.log('pane scope:', await page.evaluate(() => document.querySelector('.wb-all-changes-pane')?.getAttribute('data-diff-scope') ?? 'no-pane'));
  console.log('snapshot select count:', await page.locator('.wb-snapshot-select').count());
  await page.waitForSelector('.wb-snapshot-select', { timeout: 10000 });
  await page.locator('.wb-snapshot-select').selectOption('snap_focus_01');
  await page.waitForSelector('#btn-open-snapshot-restore', { timeout: 5000 });
  await page.locator('#btn-open-snapshot-restore').click();
  await page.waitForSelector('#snapshot-restore-dialog', { timeout: 5000 });
  await page.waitForTimeout(300);
  result.checks.snapshotInitialFocus = await page.evaluate(() => ({ id: document.activeElement?.id ?? null, text: document.activeElement?.textContent?.trim().slice(0, 20) ?? null }));
  assert.equal(result.checks.snapshotInitialFocus.id, 'btn-snapshot-restore-cancel', 'initial focus must be cancel, not destructive confirm');
  await page.locator('#btn-snapshot-restore-cancel').click();
  // 合入回执对话框初始焦点（切到计划会话）
  await page.locator('button.thread-item', { hasText: '焦点计划会话' }).first().click();
  await page.waitForTimeout(400);
  await page.keyboard.press('Control+Shift+Backslash');
  await page.waitForSelector('.wb-plan-review-foot', { timeout: 10000 });
  await page.waitForSelector('.review-hunk', { timeout: 10000 }); // 确保 diff 已加载
  // 先满足合入闸门：全部接受 + 批量确认
  await page.locator('#btn-review-accept-all').click();
  await page.waitForSelector('.review-hunk button[data-decision="accepted"].is-active, .review-hunk [data-decision="accepted"][aria-pressed="true"]', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(800);
  const ack = page.locator('#review-bulk-ack');
  if (await ack.isVisible().catch(() => false)) await ack.check();
  await page.waitForTimeout(600);
  console.log('merge debug:', JSON.stringify(await page.evaluate(() => ({
    btnTitle: document.querySelector('#btn-review-merge')?.getAttribute('title') ?? null,
    btnDisabled: document.querySelector('#btn-review-merge')?.disabled ?? null,
    footText: document.querySelector('.wb-plan-review-foot')?.textContent?.slice(0, 300) ?? null,
    ackChecked: document.querySelector('#review-bulk-ack')?.checked ?? null,
    hunkDecisions: [...document.querySelectorAll('.review-hunk')].map(h => h.textContent.slice(0, 60)),
  }))));
  await page.waitForSelector('#btn-review-merge:not([disabled])', { timeout: 5000 });
  await page.locator('#btn-review-merge').click();
  await page.waitForSelector('#merge-receipt-dialog', { timeout: 5000 });
  await page.waitForTimeout(300);
  result.checks.mergeInitialFocus = await page.evaluate(() => ({ id: document.activeElement?.id ?? null, text: document.activeElement?.textContent?.trim().slice(0, 20) ?? null }));
  assert.notEqual(result.checks.mergeInitialFocus.id, 'btn-merge-confirm', 'initial focus must not be destructive merge confirm');
  await page.screenshot({ path: path.join(out, '26-merge-dialog-focus-dark.png') });
  fs.writeFileSync(path.join(out, 'focus-dialogs-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally { await browser.close(); await daemon.dispose(); }