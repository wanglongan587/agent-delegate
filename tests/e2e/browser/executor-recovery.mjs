import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchChromium } from '../harness/browser.mjs';
import { waitForCreatedChannelReady } from '../harness/channel-sync.mjs';
import { startWave2Daemon } from '../harness/journey-client.mjs';

const OUT_DIR = path.join(os.tmpdir(), 'ad-executor-recovery-e2e');
fs.mkdirSync(OUT_DIR, { recursive: true });

function blockedScenario() {
  return {
    codex: {
      scenario: 'rate-limit',
      quota: {
        primary: {
          usedPercent: 100,
          windowDurationMins: 300,
          resetsAt: '2030-01-01T00:00:00.000Z',
        },
        secondary: null,
        ordinaryUsageAllowed: false,
        rateLimitReachedType: 'usage_limit',
      },
    },
  };
}

async function waitForTurnIdle(page) {
  await page.waitForFunction(
    () => {
      const composer = document.querySelector('#composer-mount')?.textContent ?? '';
      const stream = document.querySelector('#center-stream')?.textContent ?? '';
      return (
        !composer.includes('停止') && !stream.includes('生成中') && !stream.includes('正在保存')
      );
    },
    null,
    { timeout: 30000 },
  );
}

async function waitForGlobalIdle(page) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const rt = await d.api('GET', '/api/runtime/status');
    if (rt.status === 200 && rt.json?.activeRuns === 0) {
      break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  await waitForTurnIdle(page);
}

async function newChannel(page) {
  // 07 §8.2 #19：侧栏常驻「新建对话」已移除；新建对话改走 ⌘N（与命令面板/收件箱同源）。
  await page.waitForFunction(() => {
    const status = document.querySelector('button.v6-engine-pill')?.textContent ?? '';
    return status.length > 0 && !status.includes('加载');
  });
  return waitForCreatedChannelReady(page, () => page.keyboard.press('Control+n'), {
    timeoutMs: 15_000,
  });
}

async function sendHello(page) {
  await page.locator('#composer-input').fill('你好');
  await page.locator('#composer-mount button', { hasText: '发送' }).click();
  await page.waitForFunction(
    () => (document.querySelector('#center-stream')?.textContent ?? '').includes('你好'),
    null,
    { timeout: 10000 },
  );
  await waitForTurnIdle(page);
}

async function openRoleMenu(page) {
  await page.locator('#composer-mount button.capsule-btn').first().click();
  const menu = page.locator('[role="menu"][aria-label="选择角色与模型"]');
  await menu.waitFor({ state: 'visible' });
  return menu;
}

let d;
let browser;
let page;
let releaseWorkspacesGate = null;
let workspacesGatePromise = null;
const armWorkspacesGate = () => {
  workspacesGatePromise = new Promise((resolve) => {
    releaseWorkspacesGate = resolve;
  });
};
const releaseWorkspaces = () => {
  const release = releaseWorkspacesGate;
  releaseWorkspacesGate = null;
  workspacesGatePromise = null;
  release?.();
};
const report = { status: 'running', checks: [] };
try {
  d = await startWave2Daemon({
    label: 'executor-recovery',
    seedAuth: true,
    initialScenario: blockedScenario(),
    env: { FAKE_PI_RPC: '1' },
  });
  const repo = d.createGitRepo({ label: 'executor-recovery' });
  // Wait for any background startup Doctor/Pi-RPC scan to settle first, then isolate auth
  // strictly to blocked Codex + healthy Pi and pin every preset agent to Codex.
  await d.api('POST', '/api/doctor/scan', { includeQuota: true });
  fs.rmSync(path.join(d.fakeHome, '.claude', '.credentials.json'), { force: true });
  fs.rmSync(path.join(d.fakeHome, '.local', 'share', 'opencode', 'auth.json'), { force: true });
  fs.rmSync(path.join(d.fakeHome, '.gemini', 'antigravity-cli', 'auth.json'), { force: true });
  const scan = await d.api('POST', '/api/doctor/scan', { includeQuota: true });
  assert.equal(scan.status, 200);
  const roster = await d.api('GET', '/api/roster-agents');
  assert.equal(roster.status, 200);
  for (const agent of roster.json.agents) {
    const updated = await d.api('PATCH', `/api/roster-agents/${agent.id}`, {
      adapterId: 'codex',
      model: null,
    });
    assert.equal(updated.status, 200, `Failed to bind ${agent.id} to Codex: ${updated.text}`);
  }
  const modelRefresh = await d.api('GET', '/api/drivers/models?refresh=1');
  assert.equal(modelRefresh.status, 200);
  report.fixtureEngines = modelRefresh.json.engines.map((engine) => ({
    adapterId: engine.adapterId,
    authStatus: engine.authStatus,
    quotaBlocked: engine.quota?.blocked === true,
  }));

  browser = await launchChromium();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  // Cold-start gate: hold GET /api/workspaces deterministically while verifying that an
  // in-flight initial request never flashes a legacy sidebar create button or import dialog.
  const workspacesRouteHandler = async (route) => {
    const req = route.request();
    const isListWorkspaces =
      req.method() === 'GET' && new URL(req.url()).pathname === '/api/workspaces';
    const pendingGate = isListWorkspaces ? workspacesGatePromise : null;
    if (pendingGate !== null) {
      await pendingGate;
    }
    await route.continue();
  };
  await page.route('**/api/workspaces', workspacesRouteHandler);
  armWorkspacesGate();
  await page.goto(`${d.baseUrl}/#token=${d.token}`, { waitUntil: 'domcontentloaded' });
  await page.locator('aside#left-sidebar').waitFor({ state: 'visible' });
  // 07 §8.2 #19：侧栏常驻「新建对话」已移除（入口 = 收件箱头部 / ⌘N / 命令面板）；
  // 冷启动竞态的断言改为：侧栏顶部是搜索入口，且不得弹出导入对话框。
  assert.equal(
    await page.locator('#left-sidebar .sidebar-action-btn', { hasText: '新建对话' }).count(),
    0,
    '侧栏不得再有常驻「新建对话」',
  );
  await page.locator('#btn-sidebar-search').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0);
  releaseWorkspaces();
  // M2 真首启（07 §4 S8）：加载完成后没有工作空间 → 首屏换成真首启（无侧栏 / 无仓库 / 无引擎数），
  // 且同样不得弹出导入对话框（冷启动竞态仍然被拦）。
  await page.locator('#first-run').waitFor({ state: 'visible', timeout: 20_000 });
  assert.equal(await page.locator('aside#left-sidebar').count(), 0, '真首启首屏不得渲染侧栏');
  assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0);

  // 导入走真首启的粘贴路径（首启导入入口），然后从「先进入工作台」回到壳层。
  await page.locator('#btn-firstrun-paste').click();
  await page.locator('#firstrun-path').fill(repo.repoDir);
  await page.locator('[data-act="firstrun-import"]').click();
  await page.locator('#firstrun-found').waitFor({ state: 'visible', timeout: 20_000 });
  await page.locator('#firstrun-found [data-act="firstrun-skip"]').click();
  await page.locator('#topbar-breadcrumb').getByText('main').waitFor({ state: 'visible' });

  // Reload with an existing workspace and hold the initial request deterministically to
  // reproduce the original cold-start race at the moment the sidebar first appears.
  armWorkspacesGate();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('aside#left-sidebar').waitFor({ state: 'visible' });
  // 创建入口的冷启动门禁改由命令面板「新对话」项验证（07 §8.2 #19 + §5.7）。
  const paletteNewThreadDisabled = async () => {
    await page.keyboard.press('Control+k');
    await page.locator('#cmd-palette').waitFor({ state: 'visible', timeout: 10_000 });
    const disabled = await page.evaluate(() => {
      const item = [...document.querySelectorAll('#cmd-palette .palette-item')].find(
        (el) => el.querySelector('.palette-item__label')?.textContent === '新对话',
      );
      return item?.getAttribute('aria-disabled') ?? null;
    });
    await page.keyboard.press('Escape');
    return disabled;
  };
  assert.equal(
    await paletteNewThreadDisabled(),
    'true',
    '初始加载期「新建对话」必须被门禁（没有工作区）',
  );
  releaseWorkspaces();
  await page.locator('#left-sidebar .ws-header').first().waitFor({ state: 'visible' });
  assert.equal(await paletteNewThreadDisabled(), 'false');
  assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0);
  await page.unroute('**/api/workspaces', workspacesRouteHandler);
  report.checks.push('cold-start new-chat race blocked');

  await newChannel(page);
  const firstCapsule = (
    await page.locator('#composer-mount button.capsule-btn').first().innerText()
  ).trim();
  const debugRoster = await d.api('GET', '/api/roster-agents');
  report.rosterAtFirstChannel = debugRoster.json.agents.map((a) => ({
    id: a.id,
    adapterId: a.adapterId,
  }));
  const debugWorkspaces = await d.api('GET', '/api/workspaces');
  const debugWsId = debugWorkspaces.json.workspaces[0]?.id;
  const debugChannels = await d.api('GET', `/api/workspaces/${debugWsId}/channels`);
  report.channelsAtFirstChannel = debugChannels.json.channels;
  assert.match(
    firstCapsule,
    /Pi/i,
    `Blocked Codex must not be the new-chat default: ${firstCapsule}`,
  );
  assert.ok(
    typeof report.channelsAtFirstChannel[0]?.sessionModelOverride === 'string' &&
      report.channelsAtFirstChannel[0].sessionModelOverride.length > 0,
    'New-chat engine fallback must pin an explicit model',
  );
  const menu = await openRoleMenu(page);
  const codexRole = menu.locator('[data-role-id]', { hasText: 'Codex' }).first();
  assert.equal(await codexRole.isDisabled(), true);
  assert.match(await codexRole.innerText(), /额度耗尽/);
  await menu.getByRole('menuitem', { name: '指定模型' }).click();
  await menu.getByRole('group', { name: '选择模型' }).waitFor();
  assert.equal(await menu.locator('[data-adapter-id="codex"]').count(), 0);
  const piChoice = menu.locator('[data-adapter-id="pi"][aria-checked="true"]');
  assert.equal(await piChoice.isEnabled(), true);
  assert.equal(
    await piChoice.getAttribute('data-model-id'),
    report.channelsAtFirstChannel[0].sessionModelOverride,
  );
  await page.screenshot({ path: path.join(OUT_DIR, '01-new-chat-pi.png'), fullPage: true });
  await page.keyboard.press('Escape');
  await codexRole.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await sendHello(page);
  await waitForGlobalIdle(page);
  assert.equal(await page.locator('#center-stream .turn-entry--system').count(), 0);
  assert.match(await page.locator('#center-stream').innerText(), /你好/);
  const selectedChannel = await page.evaluate(
    () => document.querySelector('#center-header h1')?.textContent,
  );
  assert.ok(selectedChannel);
  report.checks.push('new chat avoids blocked Codex and Pi completes 你好');

  // Restore Codex probe health and refresh the daemon cache before reloading the UI. This
  // creates a clean explicit-Codex conversation without relying on a scan-button race.
  d.setScenario({});
  await d.api('POST', '/api/doctor/scan', { includeQuota: true });
  await d.api('GET', '/api/drivers/models?refresh=1');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#left-sidebar .ws-header').first().waitFor({ state: 'visible' });
  await newChannel(page);
  assert.doesNotMatch(
    await page.locator('#composer-mount button.capsule-btn').first().innerText(),
    /Pi/i,
  );

  // The provider discovers the hard block only during the real turn. The rate_limited event
  // must refresh the cached probe and expose a working Pi recovery action.
  d.setScenario(blockedScenario());
  await sendHello(page);
  const failure = page.locator('.execution-failure-card');
  await failure
    .getByText('Codex 额度已用完或触发限流', { exact: true })
    .waitFor({ state: 'visible', timeout: 30000 });
  const runtimeDuringFailure = await d.api('GET', '/api/runtime/status');
  report.runtimeDuringFailure = runtimeDuringFailure.json;
  report.uiHealthDuringFailure = await page.locator('button.v6-engine-pill').innerText();
  const eventsDuringFailure = await d.api('GET', '/api/events?after_seq=0&limit=500');
  report.runEventsDuringFailure = eventsDuringFailure.json.events
    .filter((event) => event.event_type.startsWith('run.'))
    .map((event) => ({
      seq: event.seq_id,
      type: event.event_type,
      runId: event.run_id,
      status: event.payload?.status,
    }));
  const alternativeRetry = page.getByRole('button', { name: /使用 (Pi|OpenCode) 重试/ });
  await alternativeRetry.waitFor({ state: 'visible', timeout: 20000 });
  await waitForGlobalIdle(page);
  const alternativeLabel = await alternativeRetry.innerText();
  const expectedAdapter = alternativeLabel.includes('OpenCode') ? 'opencode' : 'pi';
  assert.equal((await page.getByRole('button', { name: '重试', exact: true }).count()) > 0, true);
  await page.screenshot({
    path: path.join(OUT_DIR, '02-codex-failure-recovery.png'),
    fullPage: true,
  });
  report.checks.push('runtime rate-limit refreshes quota and renders actionable failure');

  d.setScenario({});
  await alternativeRetry.click();
  const workspaces = await d.api('GET', '/api/workspaces');
  const wsId = workspaces.json.workspaces.find((w) => w.repoPath === repo.repoDir)?.id;
  let current = null;
  let messages = null;
  let agentMessages = [];
  const recoveryDeadline = Date.now() + 30_000;
  while (Date.now() < recoveryDeadline) {
    const channelList = await d.api('GET', `/api/workspaces/${wsId}/channels`);
    current = channelList.json.channels.at(-1);
    if (current) {
      messages = await d.api('GET', `/api/channels/${current.id}/messages?limit=50`);
      agentMessages = (messages.json?.messages ?? []).filter((m) => m.senderType === 'agent');
      if (agentMessages.length >= 1) {
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  await waitForGlobalIdle(page);
  assert.ok(current, 'Expected recovered channel');
  assert.equal(current.sessionAdapterOverride, expectedAdapter);
  assert.ok(current.sessionModelOverride, 'Engine retry must pin a model for the selected engine');
  report.recoveredMessages = messages.json.messages.map((m) => ({
    senderType: m.senderType,
    content: m.content.slice(0, 80),
    metadata: m.metadata,
  }));
  assert.equal(agentMessages.at(-1)?.metadata.adapterId, expectedAdapter);
  await waitForGlobalIdle(page);
  await page.screenshot({ path: path.join(OUT_DIR, '03-pi-retry-success.png'), fullPage: true });
  report.checks.push('one-click Pi retry persists override and executes through Pi');

  // The same blocked default must not prevent a turn with an authorized Pi executor.
  const pi = await d.api('POST', '/api/roster-agents', {
    displayName: 'Pi 文档执行',
    adapterId: 'pi',
    canDelegate: false,
    permissionMode: 'workspace_write',
  });
  assert.equal(pi.status, 201, pi.text);
  const worker = pi.json.agent;
  const lead = roster.json.agents.find((a) => a.enabled && a.canDelegate);
  const configured = await d.api('PUT', '/api/routing-groups/active', {
    workspaceId: wsId,
    name: '自动派工回归',
    mainPlannerRoleId: lead.id,
    classifierConfig: {
      mode: 'cli_rpc',
      model: null,
      confidenceThreshold: 0.45,
      sources: [
        { roleId: lead.id, adapterId: 'codex', model: null },
        { roleId: worker.id, adapterId: 'pi', model: null },
      ],
    },
    candidateRolePoolIds: [worker.id],
    rules: [
      {
        id: 'team_execute',
        priority: 1,
        name: '文档快修',
        conditions: [{ kind: 'category', values: ['docs_ops', 'quick_edit'] }],
        targetRoleIds: [worker.id],
        executionMode: 'direct_specialist',
      },
    ],
  });
  assert.equal(configured.status, 200, configured.text);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('#left-sidebar .ws-header').first().waitFor({ state: 'visible' });
  await newChannel(page);
  await page.locator('.composer-role-trigger', { hasText: '自动派工' }).waitFor({ timeout: 12000 });
  const task = '把文档里的错字改好';
  await page.locator('#composer-input').fill(task);
  await page.locator('#composer-mount button', { hasText: '发送' }).click();
  await page
    .locator('#center-stream', { hasText: 'Hello from fake-pi' })
    .waitFor({ timeout: 20000 });
  await waitForGlobalIdle(page);
  const latest = (await d.api('GET', `/api/workspaces/${wsId}/channels`)).json.channels.at(-1);
  const history = (await d.api('GET', `/api/channels/${latest.id}/messages?limit=50`)).json
    .messages;
  assert.equal(history.filter((m) => m.senderType === 'user' && m.content === task).length, 1);
  assert.deepEqual(
    history.filter((m) => m.senderType === 'agent').map((m) => m.metadata.adapterId),
    ['pi'],
  );
  assert.equal(
    history.find((m) => m.senderType === 'agent').metadata.routingReceipt.selectedRoleId,
    worker.id,
  );
  const binding = await d.api('GET', '/api/channels/' + latest.id + '/tasks');
  assert.equal(binding.status, 200);
  assert.equal(binding.json.tasks.length, 1);
  const bound = binding.json.tasks[0];
  assert.equal(bound.taskId, history.find((m) => m.senderType === 'user').id);
  assert.equal(bound.groupName, '自动派工回归');
  const target = page.getByLabel('本次消息归属', { exact: true });
  await target.selectOption(String(bound.taskId));
  // Simulate only the missing pre-upgrade receipt. Real task, composer and HTTP client.
  const fixture = '**/api/channels/' + latest.id + '/tasks';
  let retarget;
  const pending = {
    queueItemId: 'legacy_queue',
    title: '升级前导出',
    version: 1,
    targetTaskId: null,
    groupName: null,
    legacyUnconfirmed: true,
  };
  await page.route(fixture, async (route) => {
    const request = route.request();
    if (request.method() === 'POST') retarget = request.postDataJSON();
    await route.fulfill({ json: { ...binding.json, queued: retarget ? [] : [pending] } });
  });
  await page.locator('#composer-input').fill('追问草稿');
  await page.keyboard.press('Control+3');
  await page.locator('#assets-view .scheme-rule').first().waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#composer-input').inputValue(), '追问草稿');
  assert.equal(await target.inputValue(), String(bound.taskId));
  const summary = page.locator('.task-picker summary', { hasText: '升级前的请求待核对' });
  await summary.click({ timeout: 5000 });
  await page
    .getByLabel('排队归属 · 升级前导出', { exact: true })
    .selectOption(String(bound.taskId));
  await page.getByRole('button', { name: '已核对未执行，继续排队' }).click();
  await summary.waitFor({ state: 'hidden', timeout: 5000 });
  assert.deepEqual(retarget, {
    action: 'retarget',
    queueItemId: 'legacy_queue',
    targetTaskId: bound.taskId,
    expectedVersion: 1,
    confirmReviewed: true,
  });
  assert.equal(await page.locator('#composer-input').inputValue(), '追问草稿');
  await page.unroute(fixture);
  report.checks.push(
    'legacy queue fixture confirms explicit review and target with expected version',
  );
  const receipt = page.locator('#center-stream .task-routing-receipt__bar').last();
  await receipt.click();
  await page
    .getByRole('button', { name: '本任务也切换', exact: true })
    .waitFor({ state: 'visible' });
  await page.getByLabel('纠正目标', { exact: true }).waitFor({ state: 'visible' });
  report.checks.push('automatic Pi execution retains task, scheme, draft and correction controls');

  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join(' | ')}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(' | ')}`);
  report.status = 'pass';
  await context.close();
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.status = 'fail';
  report.error = error instanceof Error ? error.stack : String(error);
  if (page) {
    report.bodyText = await page
      .locator('body')
      .innerText()
      .catch(() => '');
    await page
      .screenshot({ path: path.join(OUT_DIR, 'failure.png'), fullPage: true })
      .catch(() => {});
  }
  console.error(report.error);
  process.exitCode = 1;
} finally {
  releaseWorkspaces();
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
  if (browser) await browser.close();
  if (d) await d.dispose();
}
