import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchChromium } from '../harness/browser.mjs';
import { startWave2Daemon } from '../harness/journey-client.mjs';

const OUT_DIR = path.join(os.tmpdir(), 'ad-executor-recovery-e2e');
fs.mkdirSync(OUT_DIR, { recursive: true });

function blockedScenario() {
  return {
    codex: {
      scenario: 'rate-limit',
      quota: {
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: '2030-01-01T00:00:00.000Z' },
        secondary: null,
        ordinaryUsageAllowed: false,
        rateLimitReachedType: 'usage_limit',
      },
    },
  };
}

async function waitForTurnIdle(page) {
  await page.waitForFunction(() => {
    const composer = document.querySelector('#composer-mount')?.textContent ?? '';
    const stream = document.querySelector('#center-stream')?.textContent ?? '';
    return !composer.includes('停止') && !stream.includes('生成中') && !stream.includes('正在保存');
  }, null, { timeout: 30000 });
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
  const loadedChannelIds = new Set();
  const loadedMessageChannelIds = new Set();
  const onResponse = (res) => {
    if (res.request().method() !== 'GET' || res.status() !== 200) return;
    try {
      const pathname = new URL(res.url()).pathname;
      const detailMatch = /^\/api\/channels\/([^/]+)$/.exec(pathname);
      if (detailMatch) loadedChannelIds.add(decodeURIComponent(detailMatch[1]));
      const msgMatch = /^\/api\/channels\/([^/]+)\/messages$/.exec(pathname);
      if (msgMatch) loadedMessageChannelIds.add(decodeURIComponent(msgMatch[1]));
    } catch {
      // Ignore non-URL responses.
    }
  };
  page.on('response', onResponse);
  let createdId = '';
  try {
    const [createRes] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          /\/api\/workspaces\/[^/]+\/channels$/.test(new URL(res.url()).pathname),
        { timeout: 15_000 },
      ),
      page.keyboard.press('Control+n'),
    ]);
    assert.equal(createRes.status(), 201, `Expected 201 creating channel, got ${createRes.status()}`);
    const created = await createRes.json();
    createdId = created?.channel?.id ?? '';
    assert.ok(typeof createdId === 'string' && createdId.length > 0, 'Expected created channel id');
    const encodedId = encodeURIComponent(createdId);
    const pendingWaits = [];
    if (!loadedChannelIds.has(createdId)) {
      pendingWaits.push(
        page.waitForResponse(
          (res) =>
            res.request().method() === 'GET' &&
            res.status() === 200 &&
            new URL(res.url()).pathname === `/api/channels/${encodedId}`,
          { timeout: 15_000 },
        ),
      );
    }
    if (!loadedMessageChannelIds.has(createdId)) {
      pendingWaits.push(
        page.waitForResponse(
          (res) =>
            res.request().method() === 'GET' &&
            res.status() === 200 &&
            new URL(res.url()).pathname === `/api/channels/${encodedId}/messages`,
          { timeout: 15_000 },
        ),
      );
    }
    if (pendingWaits.length > 0) {
      await Promise.all(pendingWaits);
    }
  } finally {
    page.off('response', onResponse);
  }
  await page.waitForFunction(
    (targetChannelId) => {
      const activeMoreBtn = document.querySelector(
        `#left-sidebar .thread-row.is-active [data-row-more-for="${targetChannelId}"]`,
      );
      return activeMoreBtn !== null && document.querySelectorAll('#center-stream .turn-entry').length === 0;
    },
    createdId,
    { timeout: 15_000 },
  );
  await page.locator('#composer-input').waitFor({ state: 'visible' });
  await page.locator('#composer-mount button.capsule-btn').first().waitFor({ state: 'visible' });
}

async function sendHello(page) {
  await page.locator('#composer-input').fill('你好');
  await page.locator('#composer-mount button', { hasText: '发送' }).click();
  await page.waitForFunction(() => (document.querySelector('#center-stream')?.textContent ?? '').includes('你好'), null, { timeout: 10000 });
  await waitForTurnIdle(page);
}

async function openEngineMenu(page) {
  await page.locator('#composer-mount button.capsule-btn').first().click();
  const menu = page.locator('[role="menu"][aria-label="选择智能体与本会话模型"]');
  await menu.waitFor({ state: 'visible' });
  return menu;
}

let d;
let browser;
let page;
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

  // Cold-start gate: an existing workspace must not turn into an import dialog just because
  // its initial request is still in flight.
  await page.route('**/api/workspaces', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 350));
    await route.continue();
  });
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

  // Reload with an existing workspace and the same delayed request to reproduce the original
  // cold-start race at the moment the sidebar first appears.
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
  await page.locator('#left-sidebar .ws-header').first().waitFor({ state: 'visible' });
  assert.equal(await paletteNewThreadDisabled(), 'false');
  assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0);
  report.checks.push('cold-start new-chat race blocked');

  await newChannel(page);
  const firstCapsule = (await page.locator('#composer-mount button.capsule-btn').first().innerText()).trim();
  const debugRoster = await d.api('GET', '/api/roster-agents');
  report.rosterAtFirstChannel = debugRoster.json.agents.map((a) => ({ id: a.id, adapterId: a.adapterId }));
  const debugWorkspaces = await d.api('GET', '/api/workspaces');
  const debugWsId = debugWorkspaces.json.workspaces[0]?.id;
  const debugChannels = await d.api('GET', `/api/workspaces/${debugWsId}/channels`);
  report.channelsAtFirstChannel = debugChannels.json.channels;
  assert.match(firstCapsule, /Pi/i, `Blocked Codex must not be the new-chat default: ${firstCapsule}`);
  assert.ok(
    typeof report.channelsAtFirstChannel[0]?.sessionModelOverride === 'string' &&
      report.channelsAtFirstChannel[0].sessionModelOverride.length > 0,
    'New-chat engine fallback must pin an explicit model',
  );
  let menu = await openEngineMenu(page);
  const codexChoice = menu.locator('button.engine-choice[data-adapter-id="codex"]');
  const piChoice = menu.locator('button.engine-choice[data-adapter-id="pi"]');
  assert.equal(await codexChoice.isDisabled(), true);
  assert.match(await codexChoice.innerText(), /额度耗尽/);
  assert.equal(await piChoice.isEnabled(), true);
  assert.equal(await piChoice.getAttribute('aria-checked'), 'true');
  await page.screenshot({ path: path.join(OUT_DIR, '01-new-chat-pi.png'), fullPage: true });
  await page.keyboard.press('Escape');
  await sendHello(page);
  await waitForGlobalIdle(page);
  assert.equal(await page.locator('#center-stream .turn-entry--system').count(), 0);
  assert.match(await page.locator('#center-stream').innerText(), /你好/);
  const selectedChannel = await page.evaluate(() => document.querySelector('#center-header h1')?.textContent);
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
  assert.doesNotMatch((await page.locator('#composer-mount button.capsule-btn').first().innerText()), /Pi/i);

  // The provider discovers the hard block only during the real turn. The rate_limited event
  // must refresh the cached probe and expose a working Pi recovery action.
  d.setScenario(blockedScenario());
  await sendHello(page);
  const failure = page.locator('.execution-failure-card');
  await failure.getByText('Codex 额度已用完或触发限流', { exact: true }).waitFor({ state: 'visible', timeout: 30000 });
  const runtimeDuringFailure = await d.api('GET', '/api/runtime/status');
  report.runtimeDuringFailure = runtimeDuringFailure.json;
  report.uiHealthDuringFailure = await page.locator('button.v6-engine-pill').innerText();
  const eventsDuringFailure = await d.api('GET', '/api/events?after_seq=0&limit=500');
  report.runEventsDuringFailure = eventsDuringFailure.json.events
    .filter((event) => event.event_type.startsWith('run.'))
    .map((event) => ({ seq: event.seq_id, type: event.event_type, runId: event.run_id, status: event.payload?.status }));
  const alternativeRetry = page.getByRole('button', { name: /使用 (Pi|OpenCode) 重试/ });
  await alternativeRetry.waitFor({ state: 'visible', timeout: 20000 });
  await waitForGlobalIdle(page);
  const alternativeLabel = await alternativeRetry.innerText();
  const expectedAdapter = alternativeLabel.includes('OpenCode') ? 'opencode' : 'pi';
  assert.equal(await page.getByRole('button', { name: '重试', exact: true }).count() > 0, true);
  await page.screenshot({ path: path.join(OUT_DIR, '02-codex-failure-recovery.png'), fullPage: true });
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

  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join(' | ')}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(' | ')}`);
  report.status = 'pass';
  await context.close();
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.status = 'fail';
  report.error = error instanceof Error ? error.stack : String(error);
  if (page) {
    report.bodyText = await page.locator('body').innerText().catch(() => '');
    await page.screenshot({ path: path.join(OUT_DIR, 'failure.png'), fullPage: true }).catch(() => {});
  }
  console.error(report.error);
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2));
  if (browser) await browser.close();
  if (d) await d.dispose();
}
