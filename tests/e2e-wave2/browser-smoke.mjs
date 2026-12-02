import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startWave2Daemon } from './harness/wave2-client.mjs';

async function loadPlaywright() {
  const explicitPath = process.env.PLAYWRIGHT_MODULE_PATH;
  if (explicitPath && explicitPath.trim().length > 0) {
    const resolved = path.resolve(explicitPath);
    const mod = await import(pathToFileURL(resolved).href);
    return mod.default ?? mod;
  }
  const mod = await import('playwright');
  return mod.default ?? mod;
}

function resolveChromiumLaunchOptions() {
  const opts = { headless: true };
  const explicitExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicitExec && explicitExec.trim().length > 0 && fs.existsSync(explicitExec)) {
    return { ...opts, executablePath: explicitExec.trim() };
  }
  return opts;
}

async function runBrowserSmoke() {
  const { chromium } = await loadPlaywright();
  const d = await startWave2Daemon({ label: 'browser-smoke', seedAuth: true });
  let browser = null;

  try {
    const pageErrors = [];
    const consoleErrors = [];
    const failedRequests = [];
    const badResponses = [];

    const launchOpts = resolveChromiumLaunchOptions();
    try {
      browser = await chromium.launch(launchOpts);
    } catch (firstErr) {
      if (!launchOpts.executablePath && fs.existsSync('/usr/bin/google-chrome')) {
        browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/google-chrome' });
      } else {
        throw firstErr;
      }
    }

    const context = await browser.newContext({
      viewport: { width: 1366, height: 860 },
    });
    const page = await context.newPage();

    page.on('pageerror', (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('requestfailed', (req) => {
      failedRequests.push(`${req.method()} ${req.url()} (${req.failure()?.errorText ?? 'failed'})`);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        badResponses.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    await page.goto(`http://127.0.0.1:${d.port}/#token=${d.token}`, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    });

    // 1. TokenGate bypass -> main workbench & workspace selector rendered
    const workspaceSelect = page.locator('select[aria-label="Workspace selector"]');
    await workspaceSelect.waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('aside.left-sidebar').waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('main.center-stream').waitFor({ state: 'visible', timeout: 10_000 });

    // Confirm #token= fragment was scrubbed from the URL bar
    const locationCheck = await page.evaluate(() => ({
      hash: window.location.hash,
      search: window.location.search,
      storedToken: window.sessionStorage.getItem('agent_delegate_daemon_token'),
    }));
    assert.equal(locationCheck.hash, '', `Expected #token= scrubbed from URL hash, got ${locationCheck.hash}`);
    assert.equal(locationCheck.search, '', `Expected empty URL query, got ${locationCheck.search}`);
    assert.equal(locationCheck.storedToken, d.token);

    // Wait for WS connection to reach LIVE inside the runtime status bar
    await page.waitForFunction(
      () => {
        const footer = document.querySelector('footer[aria-label="Runtime status bar"]');
        return Boolean(footer && footer.textContent && footer.textContent.includes('LIVE'));
      },
      null,
      { timeout: 15_000 },
    );

    // 2. First-run Onboarding Guide visible when no workspaces exist -> Doctor scan + create free workspace
    const onboarding = page.locator('section[aria-label="首次开箱引导"]');
    await onboarding.waitFor({ state: 'visible', timeout: 10_000 });

    await onboarding.getByRole('button', { name: '一键环境体检' }).click();
    await page.waitForTimeout(300);

    await onboarding.getByRole('button', { name: '创建工作空间' }).click();
    const wsDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await wsDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await wsDialog.locator('#ws-name-input').fill('Browser Smoke Space');
    await wsDialog.getByRole('button', { name: '无仓库自由空间' }).click();
    await wsDialog.getByRole('button', { name: '创建工作空间' }).click();
    await wsDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // 3. Create a Group Room via sidebar -> auto-collapses RightWorkbench on pure group room
    await page.locator('button[aria-label="新建群聊房间"]').click();
    const chDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await chDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await chDialog.locator('#ch-title-input').fill('架构讨论群');
    await chDialog.getByRole('button', { name: '创建群聊房间' }).click();
    await chDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    await page.locator('header.stream-header').getByText('# 架构讨论群').waitFor({ state: 'visible', timeout: 10_000 });
    await page.locator('section[aria-label="Right Workbench"]').waitFor({ state: 'hidden', timeout: 10_000 });

    // 4. Manage Group Room members in real time via clickable "N 位成员" button
    const membersBtn = page.locator('button[aria-label="管理房间成员"]');
    await membersBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await membersBtn.click();
    const membersDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await membersDialog.waitFor({ state: 'visible', timeout: 10_000 });
    const firstAddBtn = membersDialog.locator('button[aria-label^="添加成员 "]').first();
    await firstAddBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await firstAddBtn.click();
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('button[aria-label="管理房间成员"]');
        return Boolean(btn && btn.textContent && btn.textContent.includes('1 位成员'));
      },
      null,
      { timeout: 10_000 },
    );
    await page.keyboard.press('Escape');
    await membersDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // 5. Edit channel title from LeftSidebar & verify live update
    await page.locator('button[aria-label="编辑频道 架构讨论群"]').click();
    const editDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await editDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await editDialog.locator('#ch-title-input').fill('架构红蓝群');
    await editDialog.getByRole('button', { name: '保存修改' }).click();
    await editDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await page.locator('header.stream-header').getByText('# 架构红蓝群').waitFor({ state: 'visible', timeout: 10_000 });

    // 6. Create & delete a planner channel with two-step confirmation
    await page.locator('button[aria-label="新建规划频道"]').click();
    const planChDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await planChDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await planChDialog.locator('#ch-title-input').fill('临时规划室');
    await planChDialog.getByRole('button', { name: '创建规划频道' }).click();
    await planChDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    await page.locator('button[aria-label="删除频道 临时规划室"]').click();
    await page.locator('button[aria-label="确认删除频道 临时规划室"]').click();
    await page.locator('button[aria-label="删除频道 临时规划室"]').waitFor({ state: 'hidden', timeout: 10_000 });

    // 7. Open RosterModal -> verify stdio/streamable_http MCP selector & Escape close
    await page.locator('aside.left-sidebar').getByRole('button', { name: /角色花名册/ }).click();
    const rosterDialog = page.locator('[role="dialog"][aria-modal="true"]');
    await rosterDialog.waitFor({ state: 'visible', timeout: 10_000 });
    const mcpTransport = rosterDialog.locator('select[aria-label="MCP 传输协议"]');
    await mcpTransport.selectOption('stdio');
    await rosterDialog.locator('input[aria-label="MCP Stdio 命令"]').waitFor({ state: 'visible', timeout: 5_000 });
    await page.keyboard.press('Escape');
    await rosterDialog.waitFor({ state: 'hidden', timeout: 10_000 });

    // 8. Confirm <=1080px right workbench toggle opens and closes cleanly
    await page.setViewportSize({ width: 1080, height: 800 });
    const showBtn = page.locator('button[aria-label="Show right workbench"]');
    await showBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await showBtn.click();

    const rightWorkbench = page.locator('section[aria-label="Right Workbench"]');
    await rightWorkbench.waitFor({ state: 'visible', timeout: 10_000 });
    const box = await rightWorkbench.boundingBox();
    assert.ok(box && box.width > 100 && box.height > 100, `Unexpected Right Workbench box: ${JSON.stringify(box)}`);

    const collapseBtn = page.locator('button[aria-label="Collapse right workbench"]');
    await collapseBtn.click();
    await rightWorkbench.waitFor({ state: 'hidden', timeout: 10_000 });

    assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console error(s): ${consoleErrors.join(' | ')}`);
    assert.deepEqual(failedRequests, [], `Unexpected failed request(s): ${failedRequests.join(' | ')}`);
    assert.deepEqual(badResponses, [], `Unexpected >=400 HTTP response(s): ${badResponses.join(' | ')}`);

    await context.close();
    process.stdout.write(
      '[browser-smoke] PASS: SPA auth, onboarding, workspace/channel CRUD, real-time room members, auto-collapse, Roster stdio MCP, Escape a11y, and <=1080px workbench toggle verified.\n',
    );
  } finally {
    if (browser !== null) {
      await browser.close();
    }
    await d.dispose();
  }
}

runBrowserSmoke().catch((err) => {
  process.stderr.write(`[browser-smoke] FAIL: ${err?.stack || err}\n`);
  process.exit(1);
});
