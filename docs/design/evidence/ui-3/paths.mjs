// Codex C 批 Step 3 独立验收 · 六条验收路径 + 快捷键 + 竞态（隔离 daemon + Chromium）
// 权限列表/doctor 故障为路由模拟（标注）；其余走真实隔离 daemon。中文组字用 CDP Input.imeSetComposition（模拟，非系统输入法）。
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

const daemon = await startWave2Daemon({ label: 'step3-paths', seedAuth: true });
const browser = await playwright.chromium.launch();
const result = { meta: { timestamp: new Date().toISOString(), mode: 'isolated-wave2-daemon + chromium; permissions/doctor route-simulated; IME via CDP (模拟)' }, checks: {}, errors: [] };

try {
  const repoA = daemon.createGitRepo({ name: 'step3-paths-a' });
  repoA.writeFile('src/a-file.ts', 'export const a = 1;\n');
  repoA.git(['add', '.']); repoA.git(['commit', '-m', 'init a']);
  repoA.writeFile('src/a-file.ts', 'export const a = 2;\n');
  const repoB = daemon.createGitRepo({ name: 'step3-paths-b' });
  repoB.writeFile('src/b-file.ts', 'export const b = 1;\n');
  repoB.git(['add', '.']); repoB.git(['commit', '-m', 'init b']);
  repoB.writeFile('src/b-file.ts', 'export const b = 2;\n');

  const wsA = (await daemon.api('POST', '/api/workspaces', { repoPath: repoA.repoDir, name: 'paths-a' })).json.workspace;
  const wsB = (await daemon.api('POST', '/api/workspaces', { repoPath: repoB.repoDir, name: 'paths-b' })).json.workspace;
  const ag1 = (await daemon.api('POST', '/api/roster-agents', { displayName: '主控架构师', adapterId: 'claude-code' })).json.agent;
  const ag2 = (await daemon.api('POST', '/api/roster-agents', { displayName: '后端执行者', adapterId: 'codex', defaultTrustMode: 'strict' })).json.agent;
  const ag3 = (await daemon.api('POST', '/api/roster-agents', { displayName: '安全合规审阅', adapterId: 'opencode', defaultTrustMode: 'strict' })).json.agent;
  const chA = (await daemon.api('POST', `/api/workspaces/${wsA.id}/channels`, { type: 'planner', title: '拆分解析与渲染', plannerAgentId: ag1.id })).json.channel;
  const chA2 = (await daemon.api('POST', `/api/workspaces/${wsA.id}/channels`, { type: 'planner', title: '边界测试执行', plannerAgentId: ag2.id })).json.channel;
  const chGroup = (await daemon.api('POST', `/api/workspaces/${wsA.id}/channels`, { type: 'group', title: '架构圆桌', defaultResponderMode: 'auto', members: [{ rosterAgentId: ag1.id }, { rosterAgentId: ag2.id }] })).json.channel;
  const chB = (await daemon.api('POST', `/api/workspaces/${wsB.id}/channels`, { type: 'planner', title: 'B区会话', plannerAgentId: ag1.id })).json.channel;
  daemon.setScenario({ default: { scenario: 'midflight-steer', replyText: '隔离运行已完成。' } });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => result.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') result.errors.push(`console: ${m.text()}`); });
  await page.addInitScript(() => localStorage.setItem('color-scheme', 'dark'));

  // ---- P1a 鉴权门 ----
  await page.goto(`${daemon.baseUrl}/`, { waitUntil: 'networkidle' });
  result.checks.tokenGate = { visible: await page.locator('.token-gate-card, [data-testid="token-gate"], #token-gate').first().isVisible().catch(() => false), bodyText: (await page.locator('body').innerText()).slice(0, 80) };
  await page.goto(`${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#left-sidebar', { timeout: 15000 });

  // ---- P1b 空会话示例 → 草稿（不发送）；已有草稿不被覆盖 ----
  await page.locator('button.thread-item', { hasText: '拆分解析与渲染' }).first().click();
  await page.waitForSelector('.starter-item', { timeout: 10000 });
  const msgCountBefore = await page.locator('.turn-entry, [data-turn-id]').count();
  await page.locator('.starter-item').first().click();
  await page.waitForTimeout(300);
  const draftAfterSample = await page.locator('#composer-input').inputValue();
  result.checks.sampleDraft = { filled: draftAfterSample.length > 0, notSent: (await page.locator('.turn-entry, [data-turn-id]').count()) === msgCountBefore };
  assert.ok(result.checks.sampleDraft.filled && result.checks.sampleDraft.notSent);
  await page.locator('#composer-input').fill('我的既有草稿 MUST KEEP');
  await page.locator('.starter-item').first().click();
  await page.waitForTimeout(200);
  result.checks.sampleNoOverwrite = (await page.locator('#composer-input').inputValue()) === '我的既有草稿 MUST KEEP';
  assert.ok(result.checks.sampleNoOverwrite);

  // ---- P1c 中文组字（CDP 模拟）：组字中 Enter 不发送，确认后文本落位 ----
  await page.locator('#composer-input').fill('');
  await page.locator('#composer-input').click();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'chai', selectionStart: 4, selectionEnd: 4 });
  await page.waitForTimeout(150);
  await cdp.send('Input.imeSetComposition', { text: '拆分', selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(150);
  const duringComposition = await page.locator('#composer-input').inputValue();
  await page.keyboard.press('Enter'); // 组字中的 Enter 应交给输入法（提交候选），不得发送
  await page.waitForTimeout(300);
  const afterCommit = await page.locator('#composer-input').inputValue();
  const sentDuringIme = (await page.locator('.turn-entry, [data-turn-id]').count()) > msgCountBefore;
  await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }).catch(() => {});
  result.checks.ime = { duringComposition, afterCommit, sentDuringIme };
  assert.ok(!sentDuringIme, 'IME composing Enter must not send');
  // 正常发送
  await page.locator('#composer-input').fill('拆分解析器，并补齐边界测试。');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1200);
  result.checks.sendAfterIme = { draftCleared: (await page.locator('#composer-input').inputValue()) === '', turnVisible: (await page.locator('.turn-entry, [data-turn-id]').count()) > msgCountBefore };
  assert.ok(result.checks.sendAfterIme.draftCleared && result.checks.sendAfterIme.turnVisible);
  await page.screenshot({ path: path.join(out, '17-first-send-dark.png') });

  // ---- P3 排队 → 取消停止 → 插话 → 停止确认 → 切会话草稿隔离 ----
  await page.waitForSelector('#btn-composer-run-actions', { timeout: 10000 });
  await page.locator('#composer-input').fill('排队消息一');
  await page.locator('#btn-composer-run-actions').click();
  await page.locator('.composer-run-menu button[role="menuitem"]', { hasText: '排队' }).click();
  await page.waitForSelector('[aria-label="排队消息状态"]', { timeout: 10000 });
  // 停止 → 确认文案含清空 1 条 → 取消保留队列（先于插话，避免 midflight-steer 场景插话后回合即完成）
  await page.locator('.composer-primary-cta').click();
  await page.waitForSelector('.modal-dialog', { timeout: 5000 });
  const stopText = (await page.locator('.modal-dialog').innerText()).trim();
  result.checks.stopConfirm = { text: stopText.slice(0, 200), mentionsQueue: /清空.*1.*待发|1 条待发/.test(stopText) };
  await page.screenshot({ path: path.join(out, '18-stop-confirm-queue-dark.png') });
  await page.locator('.modal-dialog button', { hasText: '取消' }).click();
  await page.waitForTimeout(300);
  result.checks.stopCancelKeepsQueue = await page.locator('[aria-label="排队消息状态"]').isVisible();
  assert.ok(result.checks.stopConfirm.mentionsQueue && result.checks.stopCancelKeepsQueue);
  // Mod+Enter 插话（运行仍活跃）
  await page.locator('#composer-input').fill('插话：优先核对边界');
  const steerResponse = page.waitForResponse((r) => r.url().includes(`/api/channels/${chA.id}/steer`) && r.request().method() === 'POST');
  await page.keyboard.press('Control+Enter');
  const steerRes = await steerResponse;
  result.checks.steer = { status: steerRes.status(), body: await steerRes.json() };
  await page.waitForTimeout(400);
  // 切到另一会话：草稿不串
  await page.locator('button.thread-item', { hasText: '边界测试执行' }).first().click();
  await page.waitForTimeout(400);
  const otherDraft = await page.locator('#composer-input').inputValue();
  await page.locator('#composer-input').fill('B会话草稿');
  await page.locator('button.thread-item', { hasText: '拆分解析与渲染' }).first().click();
  await page.waitForTimeout(400);
  result.checks.draftIsolation = { otherSessionDraft: otherDraft, backDraft: await page.locator('#composer-input').inputValue() };
  // 停止（插话后场景可能已完成原回合，排队消息可能已自动开新回合；队列已知零时按契约无需确认直接 abort）
  const ctaText = (await page.locator('.composer-primary-cta').innerText()).trim();
  result.checks.ctaAfterSteer = ctaText;
  if (ctaText.includes('停止')) {
    const abortPromise = page.waitForResponse((r) => r.url().includes(`/api/channels/${chA.id}/abort`) && r.request().method() === 'POST', { timeout: 10000 });
    await page.locator('.composer-primary-cta').click();
    const modalAppeared = await page.waitForSelector('.modal-dialog', { timeout: 1500 }).then(() => true).catch(() => false);
    if (modalAppeared) {
      result.checks.stopConfirmSecond = (await page.locator('.modal-dialog').innerText()).trim().slice(0, 160);
      await page.locator('.modal-dialog button', { hasText: /停止并清空|停止并可能|停止/ }).first().click();
    } else {
      result.checks.stopConfirmSecond = 'no-modal (known-zero queue → direct abort per contract)';
    }
    const abortRes = await abortPromise;
    result.checks.abort = { status: abortRes.status(), body: await abortRes.json() };
    await page.waitForTimeout(600);
  }

  // ---- P2 跨会话待办：阅读位置 + 权限处理 + 返回；无会话权限独立详情 ----
  // 模拟 chA2 的一条权限 + 一条无会话权限
  await page.route(/\/api\/permissions(\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ requests: [
      { requestId: 'perm_paths_x', runId: 'run_x', sessionId: 'sess_x', workspaceId: wsA.id, channelId: chA2.id, agentId: ag2.id, toolName: 'write_file', category: 'edit', description: '请求修改边界测试', targetPaths: ['tests/boundary.test.ts'], status: 'pending', decision: null, createdAt: new Date().toISOString(), resolvedAt: null },
      { requestId: 'perm_paths_orphan', runId: 'run_o', sessionId: 'sess_o', workspaceId: wsA.id, channelId: null, agentId: null, toolName: 'bash', category: 'bash', description: '无会话的运行命令请求', command: 'pnpm test', status: 'pending', decision: null, createdAt: new Date().toISOString(), resolvedAt: null },
    ] }) });
  });
  await page.route('**/api/permissions/*/resolve', async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }));
  // 在当前会话输入草稿并上滚（制造阅读位置）
  await page.locator('#composer-input').fill('跨区返回草稿验证');
  await page.evaluate(() => { const sc = document.querySelector('.stream-scroll'); if (sc) sc.scrollTop = 0; });
  await page.keyboard.press('Control+1');
  await page.waitForSelector('.todo-drawer', { timeout: 8000 });
  // 触发刷新拉取模拟权限列表
  const refreshBtn = page.locator('[data-act="todo-refresh"]');
  if (await refreshBtn.isVisible().catch(() => false)) {
    await refreshBtn.click();
  }
  await page.waitForSelector('[data-card-id="permission:perm_paths_x"]', { timeout: 8000 });
  const drawerText = await page.locator('[data-card-id="permission:perm_paths_x"]').innerText();
  result.checks.todoCrossSession = { cardVisible: true, statesTarget: drawerText.includes('tests/boundary.test.ts'), noBlockedReasonWording: !drawerText.includes('被拦原因') };
  await page.screenshot({ path: path.join(out, '19-todo-cross-session-dark.png') });
  await page.locator('[data-card-id="permission:perm_paths_x"] [data-act="perm-allow-once"]').click();
  await page.waitForTimeout(600);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  result.checks.returnFromTodo = { draftKept: (await page.locator('#composer-input').inputValue()) === '跨区返回草稿验证', drawerClosed: (await page.locator('.todo-drawer').count()) === 0 };
  assert.ok(result.checks.returnFromTodo.draftKept);
  // 无会话权限：独立详情可达，不借用当前会话
  await page.keyboard.press('Control+1');
  await page.waitForSelector('.todo-drawer', { timeout: 8000 });
  const refreshBtn2 = page.locator('[data-act="todo-refresh"]');
  if (await refreshBtn2.isVisible().catch(() => false)) {
    await refreshBtn2.click();
    await page.waitForTimeout(500);
  }
  const orphanCard = page.locator('[data-card-id="permission:perm_paths_orphan"]');
  result.checks.orphanPermission = { visible: await orphanCard.isVisible().catch(() => false) };
  if (result.checks.orphanPermission.visible) {
    await orphanCard.click();
    await page.waitForTimeout(400);
    result.checks.orphanPermission.detailText = (await page.locator('.todo-drawer').innerText()).slice(0, 300);
    await page.screenshot({ path: path.join(out, '23-orphan-permission-dark.png') });
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // ---- P3b 群聊：路由脉冲条 + 点名预填 ----
  await page.locator('button.thread-item', { hasText: '架构圆桌' }).first().click();
  await page.waitForTimeout(600);
  result.checks.room = {
    routingSpine: await page.locator('#room-routing, .room-routing-inline').first().isVisible().catch(() => false),
    predictionLabeled: await page.locator('#room-next-prediction').isVisible().catch(() => false),
  };
  const pickOpen = page.locator('#room-pick-open');
  if (await pickOpen.isVisible().catch(() => false)) {
    await pickOpen.click();
    await page.waitForSelector('#room-pick-bar', { timeout: 5000 });
    await page.locator('#room-pick-bar button').first().click();
    await page.waitForTimeout(300);
    result.checks.room.mentionPrefill = await page.locator('#composer-input').inputValue();
    await page.screenshot({ path: path.join(out, '24-room-mention-dark.png') });
    await page.locator('#composer-input').fill('');
  }

  // ---- P6 Ctrl+K 角色精准定位 + 未保存守卫 + 嵌套 Esc ----
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.command-dialog, [role="dialog"] input', { timeout: 5000 });
  await page.keyboard.type('安全合规审阅');
  await page.waitForTimeout(400);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#roster-name-input', { timeout: 8000 });
  result.checks.paletteRoleTarget = await page.locator('#roster-name-input').inputValue();
  assert.equal(result.checks.paletteRoleTarget, '安全合规审阅');
  // 编辑 → Esc → 未保存确认；先验一次保存失败 + 重试（一次性 500）
  let rosterSaveFailOnce = true;
  await page.route(`**/api/roster-agents/${ag3.id}`, async (route) => {
    if (route.request().method() === 'PATCH' && rosterSaveFailOnce) {
      rosterSaveFailOnce = false;
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '保存失败', message: '隔离模拟一次性故障' }) });
    }
    return route.continue();
  });
  await page.locator('#roster-prompt-input').fill('修改后的职责说明');
  await page.locator('#btn-roster-save').click();
  await page.waitForSelector('#btn-roster-retry-save', { timeout: 5000 });
  result.checks.rosterSaveFailure = { retryVisible: true, draftKept: (await page.locator('#roster-prompt-input').inputValue()) === '修改后的职责说明' };
  await page.screenshot({ path: path.join(out, '25-roster-save-failure-dark.png') });
  await page.locator('#btn-roster-retry-save').click();
  await page.waitForTimeout(1000);
  result.checks.rosterSaveRetry = { retryGone: (await page.locator('#btn-roster-retry-save').count()) === 0 };
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  // 若仍有未保存守卫（重试成功后应已保存）则留下
  if (await page.locator('#unsaved-changes-dialog').isVisible().catch(() => false)) {
    await page.locator('#btn-unsaved-stay').click();
    await page.waitForTimeout(200);
  }
  // 保存成功后 Esc 可能已返回工作区；重新经 Ctrl+K 精准定位同一角色，再验未保存守卫
  if ((await page.locator('#roster-prompt-input').count()) === 0) {
    await page.keyboard.press('Control+k');
    await page.waitForSelector('.command-dialog, [role="dialog"] input', { timeout: 5000 });
    await page.keyboard.type('安全合规审阅');
    await page.waitForTimeout(400);
    await page.keyboard.press('Enter');
    await page.waitForSelector('#roster-name-input', { timeout: 8000 });
  }
  // 再改一次 → Esc → 未保存确认 → 留下 → 保存 → Esc 干净返回
  await page.locator('#roster-prompt-input').fill('再次修改的职责说明');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#unsaved-changes-dialog', { timeout: 5000 });
  result.checks.unsavedGuard = true;
  await page.screenshot({ path: path.join(out, '20-unsaved-guard-dark.png') });
  await page.locator('#btn-unsaved-stay').click();
  await page.waitForTimeout(300);
  await page.locator('#btn-roster-save').click();
  await page.waitForTimeout(800);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  result.checks.settingsReturn = { settingsGone: !(await page.locator('.settings-category-bar').first().isVisible().catch(() => false)) };
  // Mod+4 记忆与规则 → Esc 返回
  await page.keyboard.press('Control+4');
  await page.waitForTimeout(500);
  result.checks.mod4 = { assetsVisible: await page.locator('#assets-view, [data-view="assets"]').first().isVisible().catch(() => false) };
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  // 嵌套 Esc：角色菜单 → Ctrl+K → Esc 只关面板 → Esc 关菜单还焦点
  await page.locator('button.thread-item', { hasText: '拆分解析与渲染' }).first().click();
  await page.waitForTimeout(400);
  await page.locator('.composer-role-trigger').click();
  await page.waitForSelector('.composer-role-menu', { timeout: 5000 });
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.command-dialog, [role="dialog"]', { timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const afterFirstEsc = { menu: await page.locator('.composer-role-menu').count(), palette: await page.locator('.command-dialog, [role="dialog"]').count() };
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const afterSecondEsc = { menu: await page.locator('.composer-role-menu').count(), active: await page.evaluate(() => document.activeElement?.className ?? '') };
  result.checks.nestedEsc = { afterFirstEsc, afterSecondEsc };
  assert.ok(afterFirstEsc.menu > 0 && afterFirstEsc.palette === 0, 'first Esc closes only palette');
  assert.ok(afterSecondEsc.menu === 0, 'second Esc closes menu');

  // ---- P6b 引擎不可用 → 输入区直达恢复 → 返回原会话 ----
  // 输入区引擎可用性来自 /api/drivers/models（driversModels.engines）
  await page.route('**/api/drivers/models**', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    if (Array.isArray(body.engines)) {
      body.engines = body.engines.map((a) => a.adapterId === 'claude-code' ? { ...a, installed: false } : a);
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.reload({ waitUntil: 'networkidle' }); // 启动时拉取故障 doctor
  await page.waitForSelector('#left-sidebar', { timeout: 15000 });
  await page.locator('button.thread-item', { hasText: '拆分解析与渲染' }).first().click();
  await page.waitForTimeout(800);
  await page.locator('#composer-input').fill('引擎故障前的草稿');
  await page.waitForTimeout(1500);
  const enginesBtnVisible = await page.locator('#btn-composer-open-engines').isVisible().catch(() => false);
  result.checks.engineRecovery = { composerLinkVisible: enginesBtnVisible };
  assert.ok(enginesBtnVisible, 'unavailable bound engine must expose composer recovery link');
  await page.locator('#btn-composer-open-engines').click();
  await page.waitForTimeout(800);
  result.checks.engineRecovery.enginesView = await page.locator('.settings-category-bar, [data-settings-section="engines"]').first().isVisible().catch(() => false);
  await page.screenshot({ path: path.join(out, '21-engine-recovery-dark.png') });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  result.checks.engineRecovery.returnDraft = await page.locator('#composer-input').inputValue().catch(() => '');
  assert.equal(result.checks.engineRecovery.returnDraft, '引擎故障前的草稿');

  // ---- 竞态：A 区 diff 迟到不得污染 B 区 ----
  const selectWs = async (wsName, threadTitle) => {
    const header = page.locator('.ws-header', { hasText: wsName });
    await header.click();
    await page.waitForTimeout(250);
    const thread = page.locator('button.thread-item', { hasText: threadTitle }).first();
    if (!(await thread.isVisible().catch(() => false))) {
      await header.click(); // 首次点击收起了已展开的块，再点展开
      await page.waitForTimeout(250);
    }
    await thread.click();
    await page.waitForTimeout(300);
  };
  let releaseADiff = null;
  await page.route(`**/api/workspaces/${wsA.id}/diff**`, async (route) => {
    if (route.request().url().includes('statOnly=true')) return route.continue();
    await new Promise((r) => { releaseADiff = r; });
    return route.continue();
  });
  // 回到 A 区会话并打开 diff（full 请求被挂起）
  await selectWs('paths-a', '拆分解析与渲染');
  if ((await page.locator('#diff-pane.is-collapsed').count()) > 0) {
    await page.locator('#btn-toggle-diff').click();
  }
  await page.waitForTimeout(600);
  // 快速切到 B 区并打开 B 的 diff
  await selectWs('paths-b', 'B区会话');
  if ((await page.locator('#diff-pane.is-collapsed').count()) > 0) {
    await page.locator('#btn-toggle-diff').click();
  }
  await page.waitForSelector('.diff-file-block[data-diff-path="src/b-file.ts"]', { timeout: 10000 });
  if (releaseADiff) releaseADiff(); // 放行 A 的迟到响应
  await page.waitForTimeout(1500);
  const paneText = await page.locator('#diff-pane').innerText().catch(() => '');
  result.checks.lateDiffRace = { paneShowsAFile: paneText.includes('a-file.ts'), paneShowsBFile: paneText.includes('b-file.ts'), paneSnippet: paneText.slice(0, 120) };
  assert.ok(result.checks.lateDiffRace.paneShowsBFile && !result.checks.lateDiffRace.paneShowsAFile, 'late A diff must not overwrite B');
  await page.screenshot({ path: path.join(out, '22-late-diff-race-dark.png') });

  // ---- 快捷键覆盖记录 ----
  const shortcuts = {};
  await page.keyboard.press('Control+b');
  await page.waitForTimeout(300);
  shortcuts['Mod+B'] = await page.evaluate(() => ({ collapsed: document.querySelector('#left-sidebar')?.classList.contains('is-collapsed') ?? null }));
  await page.keyboard.press('Control+b');
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+\\');
  await page.waitForTimeout(400);
  shortcuts['Mod+\\'] = { diffCollapsed: await page.locator('#diff-pane.is-collapsed').count() };
  await page.keyboard.press('Control+\\');
  await page.waitForTimeout(400);
  await page.keyboard.press('Control+2');
  await page.waitForTimeout(400);
  shortcuts['Mod+2'] = await page.evaluate(() => document.querySelector('#center-pane') !== null);
  await page.keyboard.press('Control+3');
  await page.waitForTimeout(400);
  shortcuts['Mod+3'] = { settings: await page.locator('.settings-category-bar').count() };
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  result.checks.shortcuts = shortcuts;

  fs.writeFileSync(path.join(out, 'paths-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ checks: result.checks, errors: result.errors }, null, 2));
} finally {
  await browser.close();
  await daemon.dispose();
}