import assert from 'node:assert/strict';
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

async function runBrowserSmoke() {
  const { chromium } = await loadPlaywright();
  const d = await startWave2Daemon({ label: 'browser-smoke', seedAuth: true });
  let browser = null;

  try {
    const pageErrors = [];
    const consoleErrors = [];
    const failedRequests = [];
    const badResponses = [];

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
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

    // Wait for TokenGate bypass -> main workbench & workspace selector rendered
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

    // Confirm <=1080px right workbench toggle opens and closes cleanly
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
    process.stdout.write('[browser-smoke] PASS: SPA auth, workspace selector, WS LIVE, and <=1080px workbench toggle verified.\n');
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
