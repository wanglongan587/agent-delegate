// Codex C 批 Step 3 独立验收 · 写入边界（隔离 daemon + 一次性仓库；真实磁盘写入仅限临时仓库）
// 计划审阅 / 快照 / 409 / 守卫为路由模拟（报告中明确标注）；块级还原/撤销与技能持久化走真实 daemon。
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

const daemon = await startWave2Daemon({ label: 'step3-writes', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = {
  meta: { timestamp: new Date().toISOString(), mode: 'isolated-wave2-daemon + disposable-git-repo + chromium; real-disk hunk revert/undo & skills persistence; route-simulated plan-review/snapshot/409/guards' },
  checks: {}, requests: { revert: [], undo: [], planDecisions: [], planMerge: [], planCancel: [], snapshotRestore: [] }, errors: [],
};

try {
  // ---- 一次性仓库：两个独立 hunk ----
  const repo = daemon.createGitRepo({ name: 'step3-two-hunk' });
  const baseLines = ['// header', 'export const NAME = "step3";', 'export const HEAD_VAL = "base-head";', 'export const HEAD_NOTE = "note";'];
  for (let i = 5; i <= 34; i++) baseLines.push(`export const MID_${i} = ${i};`);
  baseLines.push('// tail', 'export const TAIL_PRE = "pre";', 'export const TAIL_VAL = "base-tail";', 'export const TAIL_POST = "post";');
  const original = baseLines.join('\n') + '\n';
  repo.writeFile('src/two-hunk.ts', original);
  repo.git(['add', '.']); repo.git(['commit', '-m', 'baseline']);
  const modLines = [...baseLines];
  modLines[2] = 'export const HEAD_VAL = "edited-head-step3";';
  modLines[36] = 'export const TAIL_VAL = "edited-tail-step3";';
  const modified = modLines.join('\n') + '\n';
  repo.writeFile('src/two-hunk.ts', modified);
  const diskPath = path.join(repo.repoDir, 'src/two-hunk.ts');

  const workspace = (await daemon.api('POST', '/api/workspaces', { repoPath: repo.repoDir, name: 'step3-two-hunk' })).json.workspace;
  const sk1 = (await daemon.api('POST', '/api/skills', { name: 'guard-a', description: 'A', contentMarkdown: '# A\n' })).json.skill;
  const sk2 = (await daemon.api('POST', '/api/skills', { name: 'guard-b', description: 'B', contentMarkdown: '# B\n' })).json.skill;
  const agent = (await daemon.api('POST', '/api/roster-agents', { displayName: '主控架构师', adapterId: 'claude-code', skillIds: [sk1.id] })).json.agent;
  const agent2 = (await daemon.api('POST', '/api/roster-agents', { displayName: '后端执行者', adapterId: 'codex', defaultTrustMode: 'strict', skillIds: [sk1.id] })).json.agent;
  const chReg = (await daemon.api('POST', `/api/workspaces/${workspace.id}/channels`, { type: 'planner', title: '实盘块级还原', plannerAgentId: agent.id })).json.channel;
  const chPlan = (await daemon.api('POST', `/api/workspaces/${workspace.id}/channels`, { type: 'planner', title: '计划决策分离', plannerAgentId: agent.id })).json.channel;

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => result.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') result.errors.push(`console: ${m.text()}`); });
  page.on('request', (req) => {
    const url = req.url();
    if (req.method() !== 'POST') return;
    if (url.includes(`/api/workspaces/${workspace.id}/diff/revert`)) result.requests.revert.push(JSON.parse(req.postData() || '{}'));
    if (url.includes(`/api/workspaces/${workspace.id}/diff/undo`)) result.requests.undo.push(JSON.parse(req.postData() || '{}'));
    if (url.includes('/restore')) result.requests.snapshotRestore.push(url);
  });

  // ---- 模拟计划 / 快照 / 409 / 守卫数据 ----
  const planId = 'plan_step3';
  const decisionsMap = {}; let bulkAccepted = false; let conflictMode = false; let guardMode = false; let snapshotFailMode = false;
  const snapshot = { id: 'snap_step3_01', workspaceId: workspace.id, planId: null, channelId: chReg.id, worktreePath: path.join(repo.repoDir, '.wt-snap'), baseCommit: 'aaaaaaa', headCommit: 'bbbbbbb', snapshotRef: 'refs/ad/snap/step3', branchName: 'snap/step3-safe', state: 'active', protected: false, protectedReason: null, changedFilesCount: 1, lastUsedAt: '2026-12-14T00:05:00.000Z', createdAt: '2026-12-14T00:04:00.000Z' };
  const planObj = { id: planId, workspaceId: workspace.id, plannerChannelId: chPlan.id, title: 'Step3 审阅收口', goal: '验证写入边界', status: 'ready_to_merge', targetBranch: 'main', integrationBranch: 'integration/step3', integrationWorktreePath: repo.repoDir, dirtySnapshotCommit: null, createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:01:00.000Z' };
  const planDiffFiles = [{ path: 'src/gate.ts', status: 'modified', additions: 2, deletions: 1, previousPath: null }];
  const planUnified = ['diff --git a/src/gate.ts b/src/gate.ts', '--- a/src/gate.ts', '+++ b/src/gate.ts', '@@ -1,3 +1,4 @@', ' export function gate() {', '-  return false;', '+  return true;', '+  // step3', ' }', '@@ -20,2 +21,3 @@', ' export function sum() {', '+  return "ok";', ' }'].join('\n');
  // 守卫模式：取真实 diff 载荷变形——首文件 hunkKey 置空白，另加二进制文件（结构来自真实 daemon）
  const realDiff = (await daemon.api('GET', `/api/workspaces/${workspace.id}/diff?scope=working_tree&channelId=${chReg.id}&statOnly=false`)).json;
  const guardDiff = {
    ...realDiff,
    files: [
      { ...realDiff.files[0], hunks: realDiff.files[0].hunks.map((h) => ({ ...h, hunkKey: '   ' })) },
      { filePath: 'assets/logo.png', status: 'modified', oldPath: null, additions: 0, deletions: 0, isBinary: true, hunks: [], fileDecision: null },
    ],
  };
  const reviewPayload = () => ({ planId, decisions: Object.entries(decisionsMap).map(([hunkKey, decision]) => ({ hunkKey, decision, updatedAt: '2026-12-14T00:02:00.000Z' })), bulkAccepted, mergeReadiness: { mainAhead: 0, conflictFiles: [], conflictCheckSupported: true, checkedAt: '2026-12-14T00:02:00.000Z' } });

  await page.route(`**/api/workspaces/${workspace.id}/diff*`, async (route) => {
    const url = route.request().url();
    if (url.includes('snapshotId=snap_step3_01')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspaceId: workspace.id, workspaceKind: 'git', scope: 'working_tree', scopeLabel: '快照 snap/step3-safe', files: [], totalAdditions: 0, totalDeletions: 0, marks: [], generatedAt: '2026-12-14T00:04:00.000Z', targetPath: snapshot.worktreePath, targetBranch: snapshot.branchName, availableRoleCodes: [], truncated: false }) });
    }
    if (guardMode && route.request().method() === 'GET') {
      // 缺 hunkKey + 二进制文件：块级写操作必须禁用
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(guardDiff) });
    }
    return route.continue();
  });
  await page.route(`**/api/workspaces/${workspace.id}/diff/revert`, async (route) => {
    if (conflictMode) {
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '版本冲突', code: 'REVERT_CONFLICT', message: '文件已被其他回合修改，请刷新后重试' }) });
    }
    return route.continue();
  });
  await page.route(`**/api/workspaces/${workspace.id}/worktrees`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspaceId: workspace.id, maxSlots: 8, activeCount: 1, worktreeInclude: [], snapshots: [snapshot] }) }));
  await page.route(`**/api/workspaces/${workspace.id}/worktrees/*/restore`, async (route) => {
    if (snapshotFailMode) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '恢复失败', message: '快照分支已被清理' }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.route(`**/api/workspaces/${workspace.id}/plans`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ plans: [planObj] }) }));
  await page.route(`**/api/plans/${planId}`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ plan: planObj, subtasks: [{ id: 'sub_step3_1', planId, seq: 1, title: '决策条迁移', description: '', roleCode: 'FE', status: 'completed', dependsOn: [], verifyStatus: 'passed', assignedAgentId: agent.id, createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:01:00.000Z' }], runs: [] }) }));
  await page.route(`**/api/plans/${planId}/diff**`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ planId, subtaskId: null, baseRef: 'HEAD', headRef: 'integration/step3', dirtySnapshotCommit: null, files: planDiffFiles, unifiedDiff: planUnified, truncated: false }) }));
  await page.route(`**/api/plans/${planId}/review`, async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(reviewPayload()) }));
  await page.route(`**/api/plans/${planId}/hunks/*/decision`, async (route) => {
    const req = route.request(); const body = JSON.parse(req.postData() || '{}');
    const rawKey = Buffer.from(decodeURIComponent(req.url().split('/hunks/')[1].split('/decision')[0]), 'base64url').toString('utf8');
    result.requests.planDecisions.push({ hunkKey: rawKey, decision: body.decision, viaBulk: body.viaBulk });
    if (body.decision === null) delete decisionsMap[rawKey]; else decisionsMap[rawKey] = body.decision;
    if (body.viaBulk) bulkAccepted = true;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ planId, hunkKey: rawKey, decision: body.decision, decisions: reviewPayload().decisions }) });
  });
  await page.route(`**/api/plans/${planId}/merge`, async (route) => {
    result.requests.planMerge.push(JSON.parse(route.request().postData() || '{}'));
    await new Promise((r) => setTimeout(r, 700)); // 延迟回执，验证防重复
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ plan: { ...planObj, status: 'merged' }, mergedCommit: 'ccccccc', targetBranch: 'main', cleanedWorktreePaths: [], skippedHunkCount: 1, retainedIntegrationWorktreePath: repo.repoDir }) });
  });
  await page.route(`**/api/plans/${planId}/cancel`, async (route) => {
    result.requests.planCancel.push(JSON.parse(route.request().postData() || '{}'));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await page.addInitScript(() => { localStorage.setItem('color-scheme', 'dark'); localStorage.removeItem('ad_workbench_explorer_open'); });
  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#left-sidebar', { timeout: 15000 });

  // ---- 1. 真实块级还原 + 撤销（真实 daemon、真实磁盘） ----
  await page.locator('#left-sidebar button', { hasText: '实盘块级还原' }).first().click();
  await page.waitForSelector('#btn-toggle-diff', { timeout: 10000 });
  await page.locator('#btn-toggle-diff').click();
  await page.waitForSelector('.diff-file-block[data-diff-path="src/two-hunk.ts"]', { timeout: 15000 });
  const hunks = page.locator('.diff-file-block[data-diff-path="src/two-hunk.ts"] .diff-hunk-block');
  const hunkCount = await hunks.count();
  assert.ok(hunkCount >= 2, `expect >=2 hunks, got ${hunkCount}`);
  const hunk1Key = await hunks.nth(0).getAttribute('data-hunk-key');
  const hunk2Key = await hunks.nth(1).getAttribute('data-hunk-key');
  assert.ok(hunk1Key && hunk1Key !== '__file__' && hunk2Key && hunk2Key !== '__file__');
  await page.screenshot({ path: path.join(out, '10-two-hunk-before-revert-dark.png') });
  await hunks.nth(0).locator('button[data-act="revert-hunk"]').click();
  await page.waitForSelector(`.diff-file-block[data-diff-path="src/two-hunk.ts"] .diff-hunk-block[data-hunk-key="${hunk1Key}"] button[data-act="undo-hunk"]`, { timeout: 10000 });
  await page.waitForTimeout(800);
  const afterRevert = fs.readFileSync(diskPath, 'utf8');
  result.checks.realRevert = {
    posts: result.requests.revert.length,
    payload: result.requests.revert[0] ?? null,
    diskHunk1Restored: afterRevert.includes('export const HEAD_VAL = "base-head";'),
    diskHunk2StillEdited: afterRevert.includes('export const TAIL_VAL = "edited-tail-step3";'),
  };
  assert.equal(result.requests.revert.length, 1);
  assert.equal(result.requests.revert[0].hunkKey, hunk1Key);
  assert.equal(result.requests.revert[0].diffScope, 'working_tree');
  assert.ok(result.requests.revert[0].expectedSha, 'expectedSha must be present');
  assert.ok(result.checks.realRevert.diskHunk1Restored && result.checks.realRevert.diskHunk2StillEdited);
  await page.screenshot({ path: path.join(out, '11-hunk1-reverted-hunk2-intact-dark.png') });
  // 撤销此块 → 磁盘逐字节恢复
  await page.locator(`.diff-file-block[data-diff-path="src/two-hunk.ts"] .diff-hunk-block[data-hunk-key="${hunk1Key}"] button[data-act="undo-hunk"]`).click();
  await page.waitForTimeout(1500);
  const afterUndo = fs.readFileSync(diskPath, 'utf8');
  result.checks.realUndo = { posts: result.requests.undo.length, payload: result.requests.undo[0] ?? null, byteExactRestore: afterUndo === modified };
  assert.equal(result.requests.undo.length, 1);
  assert.equal(result.requests.undo[0].hunkKey, hunk1Key);
  assert.ok(afterUndo === modified, 'undo must restore byte-exact modified content');

  // ---- 2. 409 冲突：提示 + 刷新原范围 + 不自动重试（路由模拟） ----
  conflictMode = true;
  const revertBefore409 = result.requests.revert.length;
  await hunks.nth(1).locator('button[data-act="revert-hunk"]').click();
  await page.waitForTimeout(1800);
  const conflictText = await page.locator('#diff-pane').innerText();
  result.checks.conflict409 = {
    newRevertPosts: result.requests.revert.length - revertBefore409,
    conflictShown: /冲突|已被|刷新/.test(conflictText),
    diskUntouched: fs.readFileSync(diskPath, 'utf8') === modified,
  };
  assert.equal(result.checks.conflict409.newRevertPosts, 1, '409 must not auto-retry');
  assert.ok(result.checks.conflict409.conflictShown);
  assert.ok(result.checks.conflict409.diskUntouched);
  await page.screenshot({ path: path.join(out, '12-revert-409-conflict-dark.png') });
  conflictMode = false;

  // ---- 3. 守卫：缺 hunkKey / 二进制 → 块写禁用且零请求（路由模拟） ----
  guardMode = true;
  await page.reload({ waitUntil: 'networkidle' }); // 清内存缓存，确保拉取守卫载荷
  await page.waitForSelector('#left-sidebar', { timeout: 15000 });
  await page.locator('#left-sidebar button', { hasText: '实盘块级还原' }).first().click();
  await page.waitForSelector('#btn-toggle-diff', { timeout: 10000 });
  await page.locator('#btn-toggle-diff').click();
  await page.waitForSelector(`.diff-file-block[data-diff-path="${realDiff.files[0].filePath}"]`, { timeout: 10000 });
  await page.waitForTimeout(500);
  const revertBeforeGuard = result.requests.revert.length;
  const nokeyBtn = page.locator(`.diff-file-block[data-diff-path="${realDiff.files[0].filePath}"] button[data-act="revert-hunk"]`).first();
  const binaryBtn = page.locator('.diff-file-block[data-diff-path="assets/logo.png"] button[data-act="revert-hunk"]').first();
  result.checks.writeGuards = {
    nokeyDisabled: await nokeyBtn.isDisabled().catch(() => 'absent'),
    binaryDisabled: await binaryBtn.isDisabled().catch(() => 'absent'),
  };
  if (await nokeyBtn.isEnabled().catch(() => false)) await nokeyBtn.click({ force: true }).catch(() => {});
  await page.waitForTimeout(500);
  result.checks.writeGuards.zeroPosts = result.requests.revert.length - revertBeforeGuard;
  assert.equal(result.checks.writeGuards.zeroPosts, 0);
  guardMode = false;

  // ---- 4. 计划审阅：拒绝 ≠ 磁盘回滚；批量闸门；合入/放弃取消零写入；单击 Esc 退最大化 ----
  await page.locator('#left-sidebar button', { hasText: '计划决策分离' }).first().click();
  await page.keyboard.press('Control+Shift+Backslash');
  await page.waitForSelector('.wb-plan-review-foot', { timeout: 10000 });
  assert.ok(await page.locator('#diff-pane.is-maximized').count() > 0);
  const revertBeforePlan = result.requests.revert.length;
  await page.locator('.review-hunk button[data-decision="rejected"]').first().click();
  await page.waitForTimeout(600);
  result.checks.planRejectNoDisk = { decisionPosts: result.requests.planDecisions.length, diskRevertPosts: result.requests.revert.length - revertBeforePlan };
  assert.ok(result.requests.planDecisions.length >= 1);
  assert.equal(result.checks.planRejectNoDisk.diskRevertPosts, 0, 'reject must NOT call disk revert');
  await page.locator('#btn-review-accept-all').click();
  await page.waitForTimeout(600);
  const mergeDisabledBeforeAck = await page.locator('#btn-review-merge').isDisabled();
  await page.locator('#review-bulk-ack').check();
  await page.waitForTimeout(300);
  const mergeEnabledAfterAck = !(await page.locator('#btn-review-merge').isDisabled());
  result.checks.bulkGate = { mergeDisabledBeforeAck, mergeEnabledAfterAck };
  assert.ok(mergeDisabledBeforeAck && mergeEnabledAfterAck);
  await page.screenshot({ path: path.join(out, '13-plan-decisions-gate-dark.png') });
  // 合入回执：取消零写入；再开后双击确认只发一次（延迟回执防重复）
  await page.locator('#btn-review-merge').click();
  await page.waitForSelector('#merge-receipt-dialog', { timeout: 5000 });
  await page.screenshot({ path: path.join(out, '14-merge-receipt-dialog-dark.png') });
  await page.locator('#merge-receipt-dialog button', { hasText: '再看一遍' }).click();
  await page.waitForTimeout(300);
  assert.equal(result.requests.planMerge.length, 0, 'cancel must emit zero merge');
  // 放弃取消零写入（先于真实合入，避免合入后状态变化）
  await page.locator('#btn-review-drop').click();
  await page.waitForSelector('#drop-delivery-dialog', { timeout: 5000 });
  await page.locator('#drop-delivery-dialog button', { hasText: '取消' }).click();
  await page.waitForTimeout(300);
  result.checks.dropCancelZero = result.requests.planCancel.length;
  assert.equal(result.requests.planCancel.length, 0);
  // 合入确认：延迟回执下双击只发一次
  await page.locator('#btn-review-merge').click();
  await page.waitForSelector('#merge-receipt-dialog', { timeout: 5000 });
  const confirmBtn = page.locator('#btn-merge-confirm');
  await confirmBtn.click();
  await confirmBtn.click({ force: true, timeout: 1000 }).catch(() => {});
  await page.waitForTimeout(1800);
  result.checks.mergeDedupe = { mergePosts: result.requests.planMerge.length };
  assert.equal(result.requests.planMerge.length, 1, 'double click must emit exactly one merge');
  const escDebugBefore = await page.evaluate(() => ({ maxed: !!document.querySelector('#diff-pane.is-maximized'), modals: [...document.querySelectorAll('[aria-modal="true"], .modal-dialog, .receipt-dialog')].map((e) => e.id || e.className), active: document.activeElement?.id || document.activeElement?.tagName }));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  const escDebugAfter = await page.evaluate(() => ({ maxed: !!document.querySelector('#diff-pane.is-maximized'), modals: [...document.querySelectorAll('[aria-modal="true"], .modal-dialog, .receipt-dialog')].map((e) => e.id || e.className), active: document.activeElement?.id || document.activeElement?.tagName }));
  result.checks.escDebug = { before: escDebugBefore, after: escDebugAfter };
  result.checks.singleEscExitMax = !escDebugAfter.maxed;
  assert.ok(result.checks.singleEscExitMax);

  // ---- 5. 快照恢复：字段齐全；取消零写入；失败保留对话框（路由模拟） ----
  await page.reload({ waitUntil: 'networkidle' }); // 清守卫缓存
  await page.waitForSelector('#left-sidebar', { timeout: 15000 });
  await page.locator('#left-sidebar button', { hasText: '实盘块级还原' }).first().click();
  await page.waitForTimeout(400);
  if ((await page.locator('#diff-pane.is-collapsed').count()) > 0) await page.locator('#btn-toggle-diff').click();
  await page.waitForSelector('.wb-snapshot-select', { timeout: 10000 });
  await page.locator('.wb-snapshot-select').selectOption('snap_step3_01');
  await page.waitForSelector('#btn-open-snapshot-restore', { timeout: 5000 });
  await page.locator('#btn-open-snapshot-restore').click();
  await page.waitForSelector('#snapshot-restore-dialog', { timeout: 5000 });
  const snapText = await page.locator('#snapshot-restore-dialog').innerText();
  result.checks.snapshotDialog = {
    hasWorkspace: snapText.includes('step3-two-hunk'),
    hasBranch: snapText.includes('snap/step3-safe'),
    hasTarget: snapText.includes('.wt-snap'),
    hasOverwriteWarning: /覆盖|丢弃|不可|后果/.test(snapText),
  };
  await page.screenshot({ path: path.join(out, '15-snapshot-restore-confirm-dark.png') });
  await page.locator('#btn-snapshot-restore-cancel').click();
  await page.waitForTimeout(300);
  result.checks.snapshotCancelZero = result.requests.snapshotRestore.length;
  assert.equal(result.requests.snapshotRestore.length, 0);
  // 失败路径
  snapshotFailMode = true;
  await page.locator('#btn-open-snapshot-restore').click();
  await page.waitForSelector('#snapshot-restore-dialog', { timeout: 5000 });
  await page.locator('#btn-snapshot-restore-confirm').click();
  await page.waitForTimeout(1200);
  const dlgStill = await page.locator('#snapshot-restore-dialog').count();
  const dlgText = dlgStill > 0 ? await page.locator('#snapshot-restore-dialog').innerText() : '';
  result.checks.snapshotFailure = { dialogStaysOpen: dlgStill > 0, alertShown: /失败|清理|错误/.test(dlgText), restorePosts: result.requests.snapshotRestore.length };
  assert.ok(dlgStill > 0 && result.checks.snapshotFailure.alertShown);
  await page.screenshot({ path: path.join(out, '16-snapshot-restore-failure-dark.png') });
  await page.locator('#btn-snapshot-restore-cancel').click();
  snapshotFailMode = false;

  // ---- 6. 角色技能绑定持久化（真实 daemon）：绑定/解除 → 保存 → 整页重载 → API 核实 ----
  await page.keyboard.press('Escape');
  await page.locator('#btn-sidebar-settings').click();
  await page.waitForSelector('.settings-category-bar', { timeout: 10000 });
  await page.locator('[data-settings-section="roster"]').click();
  await page.waitForSelector('#roster-name-input', { timeout: 10000 });
  await page.locator(`button.roster-role-row[data-agent-id="${agent2.id}"]`).click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#roster-name-input').inputValue(), '后端执行者');
  await page.locator('#roster-skill-add-select').selectOption(sk2.id);
  await page.waitForSelector(`[data-bound-skill-id="${sk2.id}"]`, { timeout: 5000 });
  await page.locator(`button[data-unbind-skill-id="${sk1.id}"]`).click();
  await page.waitForTimeout(300);
  const saveResponse = page.waitForResponse((r) => r.url().includes(`/api/roster-agents/${agent2.id}`) && r.request().method() === 'PATCH' && r.status() === 200);
  await page.locator('#btn-roster-save').click();
  await saveResponse;
  await page.waitForTimeout(400);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('#left-sidebar', { timeout: 15000 });
  const persisted = (await daemon.api('GET', `/api/roster-agents/${agent2.id}`)).json;
  const persistedSkills = (persisted.agent ?? persisted).skillIds;
  result.checks.skillsPersistence = { persistedSkills, expected: [sk2.id] };
  assert.deepEqual([...persistedSkills].sort(), [sk2.id].sort());

  fs.writeFileSync(path.join(out, 'writes-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ checks: result.checks, errors: result.errors }, null, 2));
} finally {
  await browser.close();
  await daemon.dispose();
}