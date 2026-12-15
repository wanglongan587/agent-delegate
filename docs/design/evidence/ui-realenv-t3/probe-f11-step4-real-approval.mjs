// Track 3 (F11 Step 4) Real Strict-Mode Inline Permission Approval via Direct Execution Channel
// Uses direct execution channel (plannerAgentId: null, defaultRoleId: ag.id, trustMode: 'strict')
// so real claude-code and real codex have shell tool access and trigger genuine inline approval cards in Chromium UI.
// Usage: node docs/design/evidence/ui-realenv-t3/probe-f11-step4-real-approval.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/ui-realenv-t3');
fs.mkdirSync(out, { recursive: true });

const daemonMod = await import(pathToFileURL(path.join(root, 'packages/daemon/dist/index.js')));
const pwPath = path.join(
  process.env.LOCALAPPDATA,
  'npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs',
);
const playwright = (await import(pathToFileURL(pwPath))).default;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createTempRepo(parentDir, name) {
  const dir = path.join(parentDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return r.stdout;
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Track3 Demo']);
  git(['config', 'user.email', 'track3@agent-delegate.local']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# F11 Step 4 Real Approval Demo\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-t3-f11-perm-'));
const stateDir = path.join(tempRoot, 'state');
fs.mkdirSync(stateDir, { recursive: true });

const cleanEnv = { ...process.env };
for (const k of [
  'AGENT_DELEGATE_STATE_DIR',
  'AGENT_DELEGATE_DAEMON_TOKEN',
  'AGENT_DELEGATE_PORT',
  'AGENT_DELEGATE_HOST',
  'AGENT_DELEGATE_CLAUDE_BIN',
  'AGENT_DELEGATE_CODEX_BIN',
  'AGENT_DELEGATE_OPENCODE_BIN',
  'AGENT_DELEGATE_PI_BIN',
  'FAKE_CLI_SCENARIO',
  'FAKE_CLI_SCENARIO_FILE',
  'FAKE_CLI_STATE_DIR',
]) {
  delete cleanEnv[k];
}

const result = {
  meta: {
    timestamp: new Date().toISOString(),
    method: 'isolated-real-daemon + direct-execution-channel (strict) + real-claude-code & real-codex + real-chromium-ui',
  },
  engines: {},
  errors: [],
};

const fail = (msg) => {
  result.errors.push(msg);
  console.error('FAIL:', msg);
};

let handle = null;
let browser = null;

try {
  handle = await daemonMod.startDaemonRuntime({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    env: cleanEnv,
    webDistDir: path.join(root, 'packages/web/dist/client'),
    configureServer: daemonMod.m5ConfigureServer({
      env: cleanEnv,
      webDistDir: path.join(root, 'packages/web/dist/client'),
    }),
  });

  const baseUrl = handle.address.baseUrl;
  const token = handle.daemonToken;

  async function api(method, urlPath, body) {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, init);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, ok: res.ok, json };
  }

  await api('POST', '/api/doctor/scan', { includeQuota: false, timeoutMs: 25_000 });

  const demoRepoDir = createTempRepo(tempRoot, 'f11-perm-repo');
  const ws = (
    await api('POST', '/api/workspaces', {
      repoPath: demoRepoDir,
      name: 'F11 真实审批演示仓',
      defaultTrustMode: 'strict',
    })
  ).json.workspace;

  browser = await playwright.chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => fail(`pageerror: ${e.message}`));
  await page.addInitScript(() => {
    window.localStorage.setItem('color-scheme', 'dark');
    window.localStorage.removeItem('ad_workbench_explorer_open');
  });

  const resolveEvents = [];
  page.on('response', async (res) => {
    if (res.url().includes('/resolve')) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        // ignore
      }
      resolveEvents.push({ status: res.status(), path: new URL(res.url()).pathname, body });
    }
  });

  for (const adapterId of ['claude-code', 'codex']) {
    const beforeLen = resolveEvents.length;
    const ag = (
      await api('POST', '/api/roster-agents', {
        displayName: `严格执行-${adapterId}`,
        adapterId,
        model: null,
        defaultTrustMode: 'strict',
      })
    ).json.agent;

    // Direct execution channel (plannerAgentId: null, defaultRoleId: ag.id) has full tool access governed by strict approval!
    const ch = (
      await api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: `F11-审批-${adapterId}`,
        plannerAgentId: null,
        defaultRoleId: ag.id,
      })
    ).json.channel;

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });
    await page.locator('button.thread-item', { hasText: `F11-审批-${adapterId}` }).first().click();
    await page.waitForSelector('#composer-input', { timeout: 15000 });
    await sleep(400);

    await page.fill(
      '#composer-input',
      'Use your shell/bash command tool to run `node -e "console.log(987654)"` and reply with the exact printed number.',
    );
    await page.locator('#composer-input').press('Enter');

    let permCardAppeared = false;
    let permCardSnippet = '';
    const deadline = Date.now() + 70_000;
    while (Date.now() < deadline) {
      const card = page.locator('.perm-surface').first();
      if (await card.isVisible().catch(() => false)) {
        permCardAppeared = true;
        permCardSnippet = ((await card.textContent()) ?? '').trim().slice(0, 260);
        await sleep(300);
        await page.screenshot({ path: path.join(out, `f11-${adapterId}-03-real-permission-card.png`) });
        await card.locator('button', { hasText: '仅允许本次' }).first().click();
        await sleep(800);
        break;
      }
      await sleep(350);
    }

    // Approve any follow-up permission card and wait for completion
    const finishDeadline = Date.now() + 60_000;
    while (Date.now() < finishDeadline) {
      const card = page.locator('.perm-surface').first();
      if (await card.isVisible().catch(() => false)) {
        await card.locator('button', { hasText: '仅允许本次' }).first().click().catch(() => {});
        await sleep(600);
      }
      const msgs = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
      const agentMsgs = msgs.filter((m) => m.senderType === 'agent');
      const busy = await page.locator('.composer-stop-cta').isVisible().catch(() => false);
      if (agentMsgs.length >= 1 && !busy) {
        break;
      }
      await sleep(500);
    }

    const msgsFinal = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
    const lastAgent = [...msgsFinal].reverse().find((m) => m.senderType === 'agent');
    const resolved = resolveEvents.slice(beforeLen);

    result.engines[adapterId] = {
      permCardAppeared,
      permCardSnippet,
      resolveCount: resolved.length,
      resolveStatus: resolved[0]?.status ?? null,
      finalReplySnippet: (lastAgent?.content ?? '').slice(0, 160),
      containsExpectedOutput: (lastAgent?.content ?? '').includes('987654'),
    };
    console.log(`F11 Step 4 (${adapterId}):`, JSON.stringify(result.engines[adapterId]));
    if (!permCardAppeared || resolved.length === 0 || resolved[0]?.status !== 200) {
      fail(`F11 Step 4 (${adapterId}) failed: ${JSON.stringify(result.engines[adapterId])}`);
    }
  }
} catch (err) {
  fail(`Unhandled error: ${err?.stack || err}`);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (handle) {
    if (typeof handle.shutdown === 'function') await handle.shutdown().catch(() => {});
    else if (typeof handle.stop === 'function') await handle.stop().catch(() => {});
  }
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore
  }
  fs.writeFileSync(
    path.join(out, 'f11-step4-real-approval-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
}

if (result.errors.length > 0) {
  console.error(`F11 STEP 4 PROBE FINISHED WITH ${result.errors.length} FAILURE(S).`);
  process.exit(1);
} else {
  console.log('F11 STEP 4 REAL PERMISSION APPROVAL PROBE PASSED (0 errors).');
}
