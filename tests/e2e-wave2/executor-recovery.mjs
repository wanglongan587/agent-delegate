import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWave2Daemon } from './harness/wave2-client.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const OUT_DIR = path.join(ROOT, 'dist', 'qa', 'executor-recovery-e2e');
fs.mkdirSync(OUT_DIR, { recursive: true });

function findPlaywright() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const cache = path.join(localAppData, 'npm-cache', '_npx');
    if (fs.existsSync(cache)) {
      for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidates.push(path.join(cache, entry.name, 'node_modules', 'playwright', 'index.mjs'));
          candidates.push(path.join(cache, entry.name, 'node_modules', 'playwright-core', 'index.mjs'));
        }
      }
    }
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'playwright', 'index.mjs'));
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'playwright-core', 'index.mjs'));
  }
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('Playwright not found; set PLAYWRIGHT_MODULE_PATH.');
  return process.env.PLAYWRIGHT_MODULE_PATH || found;
}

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
  await page.waitForFunction(() => {
    const status = document.querySelector('.sidebar-health-trigger')?.textContent ?? '';
    return !status.includes('运行中');
  }, null, { timeout: 15000 });
}

async function newChannel(page) {
  // 07 §8.2 #19：侧栏常驻「新建对话」已移除；新建对话改走 ⌘N（与命令面板/收件箱同源）。
  await page.waitForFunction(() => {
    const status = document.querySelector('.sidebar-health-trigger')?.textContent ?? '';
    return !status.includes('加载');
  });
  await page.keyboard.press('Control+n');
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
  });
  const repo = d.createGitRepo({ label: 'executor-recovery' });
  const roster = await d.api('GET', '/api/roster-agents');
  assert.equal(roster.status, 200);
  for (const agent of roster.json.agents) {
    const updated = await d.api('PATCH', `/api/roster-agents/${agent.id}`, {
      adapterId: 'codex',
      model: null,
    });
    assert.equal(updated.status, 200, `Failed to bind ${agent.id} to Codex: ${updated.text}`);
  }
  fs.rmSync(path.join(d.fakeHome, '.claude', '.credentials.json'), { force: true });
  fs.rmSync(path.join(d.fakeHome, '.local', 'share', 'opencode', 'auth.json'), { force: true });
  const scan = await d.api('POST', '/api/doctor/scan', { includeQuota: true });
  assert.equal(scan.status, 200);
  const modelRefresh = await d.api('GET', '/api/drivers/models?refresh=1');
  assert.equal(modelRefresh.status, 200);
  report.fixtureEngines = modelRefresh.json.engines.map((engine) => ({
    adapterId: engine.adapterId,
    authStatus: engine.authStatus,
    quotaBlocked: engine.quota?.blocked === true,
  }));

  const { chromium } = await import(pathToFileURL(findPlaywright()).href);
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  });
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
  assert.equal(await piChoice.getAttribute('aria-pressed'), 'true');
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
  report.uiHealthDuringFailure = await page.locator('.sidebar-health-trigger').innerText();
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
  await page.locator('#center-stream .turn-entry:not(.turn-entry--user):not(.turn-entry--system) .turn-body').last().waitFor({ state: 'visible', timeout: 30000 });
  await waitForTurnIdle(page);
  await page.waitForFunction(() => {
    const text = document.querySelector('#center-stream')?.textContent ?? '';
    return (text.match(/你好/g) ?? []).length >= 2 && !text.includes('生成中');
  });
  const workspaces = await d.api('GET', '/api/workspaces');
  const wsId = workspaces.json.workspaces.find((w) => w.repoPath === repo.repoDir)?.id;
  const channelList = await d.api('GET', `/api/workspaces/${wsId}/channels`);
  const current = channelList.json.channels.at(-1);
  assert.equal(current.sessionAdapterOverride, expectedAdapter);
  assert.ok(current.sessionModelOverride, 'Engine retry must pin a model for the selected engine');
  const messages = await d.api('GET', `/api/channels/${current.id}/messages?limit=50`);
  const agentMessages = messages.json.messages.filter((m) => m.senderType === 'agent');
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
