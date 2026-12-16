// Track 3 (F11) Real External Engine + Real Chromium UI End-to-End Interactive Probe
// [O4 corrected copy] Copied from docs/design/evidence/ui-realenv-t3/probe-f11-ui-real-engines.mjs.
// Changes vs original: output dir -> ui-obs-t6; phantom selector `.inline-approval-card` -> `.perm-surface`;
// Step 4 records finalReplySnippet / containsExpectedOutput. Original evidence left untouched.
// Drives real local CLI engines (claude-code, codex; skips unauthenticated opencode honestly)
// through the real Web UI on an isolated daemon + disposable demo Git repo:
//   1. Send + real streaming completion
//   2. Mid-run queue + Stop (B-05 confirm modal showing queued clear) + cancel + real /abort
//   3. Mid-run Steer (Ctrl+Enter -> real POST /steer observing native or abort_resume)
//   4. Real strict-mode inline Permission Card + "仅允许本次" approval -> turn completion
// Usage: node docs/design/evidence/ui-realenv-t3/probe-f11-ui-real-engines.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const out = path.join(root, 'docs/design/evidence/ui-obs-t6');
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
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# F11 Real Engine Demo Repo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src/demo.ts'), 'export const answer = 42;\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init demo repo']);
  return dir;
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-t3-f11-ui-'));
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
    method: 'isolated-real-daemon + real-local-CLIs + disposable-demo-repo + real-chromium-ui (ZERO mocks)',
  },
  doctor: {},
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
  const innerConfigure = daemonMod.m5ConfigureServer({
    env: cleanEnv,
    webDistDir: path.join(root, 'packages/web/dist/client'),
  });

  handle = await daemonMod.startDaemonRuntime({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    env: cleanEnv,
    webDistDir: path.join(root, 'packages/web/dist/client'),
    configureServer: innerConfigure,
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

  const docRes = await api('POST', '/api/doctor/scan', { includeQuota: false, timeoutMs: 25_000 });
  const adapters = docRes.json?.adapters ?? [];
  for (const a of adapters) {
    result.doctor[a.adapterId] = {
      installed: a.installed,
      version: a.version,
      authStatus: a.authStatus,
      credentialSource: a.credentialSource ?? null,
    };
  }
  console.log('Doctor summary:', JSON.stringify(result.doctor));

  // Record opencode honestly if unauthenticated
  const oc = adapters.find((a) => a.adapterId === 'opencode');
  if (!oc || !oc.installed || oc.authStatus !== 'authenticated') {
    result.engines.opencode = {
      status: 'SKIP_NO_CREDENTIALS',
      version: oc?.version ?? null,
      authStatus: oc?.authStatus ?? 'unknown',
      detail: 'Installed locally without configured credentials (opencode auth list = 0 credentials).',
    };
  }

  const demoRepoDir = createTempRepo(tempRoot, 'f11-demo-repo');
  const ws = (
    await api('POST', '/api/workspaces', {
      repoPath: demoRepoDir,
      name: 'F11 真实引擎演示仓',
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

  // Track real /steer and /abort network responses
  const networkEvents = [];
  page.on('response', async (res) => {
    const url = res.url();
    if (url.includes('/steer') || url.includes('/abort') || url.includes('/resolve')) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        // ignore
      }
      networkEvents.push({
        t: Date.now(),
        method: res.request().method(),
        path: new URL(url).pathname,
        status: res.status(),
        body,
      });
    }
  });

  for (const adapterId of ['claude-code', 'codex']) {
    const info = adapters.find((a) => a.adapterId === adapterId);
    if (!info || !info.installed || info.authStatus !== 'authenticated') {
      result.engines[adapterId] = {
        status: 'SKIP',
        detail: `Not ready: installed=${info?.installed} authStatus=${info?.authStatus}`,
      };
      continue;
    }

    console.log(`\n=== F11 Real UI E2E for ${adapterId} ===`);
    const engReport = {
      adapterId,
      version: info.version,
      step1_sendAndStream: null,
      step2_queueAndStopConfirm: null,
      step3_steer: null,
      step4_strictPermissionApproval: null,
    };
    result.engines[adapterId] = engReport;

    // Create a strict-mode agent using adapter's native default model (model: null so custom relays/default models work cleanly)
    const ag = (
      await api('POST', '/api/roster-agents', {
        displayName: `真实${adapterId}`,
        adapterId,
        model: null,
        defaultTrustMode: 'strict',
      })
    ).json.agent;

    const ch = (
      await api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: `F11-${adapterId}-实测`,
        plannerAgentId: ag.id,
      })
    ).json.channel;

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });
    await page.locator('button.thread-item', { hasText: `F11-${adapterId}-实测` }).first().click();
    await page.waitForSelector('#composer-input', { timeout: 15000 });
    await sleep(400);

    // -----------------------------------------------------------------------
    // Step 1: Real Send + Streaming Reply Completion
    // -----------------------------------------------------------------------
    const t1Start = Date.now();
    await page.fill('#composer-input', 'Reply with exactly: F11_STEP1_OK (do not use any tools).');
    await page.locator('#composer-input').press('Enter');

    // Wait until an agent message arrives and composer returns to idle ("发送")
    let step1Text = '';
    const step1Deadline = Date.now() + 70_000;
    while (Date.now() < step1Deadline) {
      const msgs = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
      const agentMsgs = msgs.filter((m) => m.senderType === 'agent');
      const stopVisible = await page.locator('.composer-stop-cta').isVisible().catch(() => false);
      if (agentMsgs.length >= 1 && !stopVisible) {
        step1Text = agentMsgs[agentMsgs.length - 1].content ?? '';
        break;
      }
      await sleep(500);
    }
    engReport.step1_sendAndStream = {
      ok: step1Text.length > 0,
      durationMs: Date.now() - t1Start,
      replySnippet: step1Text.slice(0, 120),
    };
    console.log(`${adapterId} Step 1:`, JSON.stringify(engReport.step1_sendAndStream));
    if (!engReport.step1_sendAndStream.ok) {
      fail(`F11-${adapterId} Step 1: no completed agent reply within timeout`);
    }

    // -----------------------------------------------------------------------
    // Step 2: Mid-run Queue + Stop Confirmation (B-05) + Cancel + Real Abort
    // -----------------------------------------------------------------------
    const netBeforeS2 = networkEvents.length;
    await page.fill(
      '#composer-input',
      'Without using any tools, write a comprehensive 90-point numbered tutorial covering TypeScript type system, compiler internals, and runtime patterns, with two full sentences per numbered item.',
    );
    await page.locator('#composer-input').press('Enter');

    // Wait for running state (.composer-stop-cta visible)
    await page.waitForSelector('.composer-stop-cta', { timeout: 25_000 });
    await sleep(150);

    // Enqueue 1 follow-up message while running (Enter queues during active run)
    await page.fill('#composer-input', 'QUEUED_FOLLOWUP_SHOULD_BE_CLEARED_ON_STOP');
    await page.locator('#composer-input').press('Enter');
    await page.waitForSelector('.composer-queue-strip, :text("已排队指令")', { timeout: 10_000 }).catch(() => {});
    await sleep(200);

    // Click Stop button -> expect B-05 confirmation dialog mentioning queued messages
    const stopStillVisible = await page.locator('.composer-stop-cta').isVisible().catch(() => false);
    let stopModalVisible = false;
    let stopModalText = '';
    let cancelKeptRunning = false;
    let abortResp = null;

    if (stopStillVisible) {
      await page.locator('.composer-stop-cta').click();
      const modal = page.locator('[role="dialog"], .ui-modal-dialog').last();
      await modal.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      stopModalVisible = await modal.isVisible().catch(() => false);
      stopModalText = stopModalVisible ? ((await modal.textContent()) ?? '').trim() : '';

      if (stopModalVisible) {
        await page.screenshot({ path: path.join(out, `f11-${adapterId}-01-stop-queue-confirm.png`) });
        // Click Cancel first -> verify 0 abort requests
        const cancelBtn = modal.locator('button', { hasText: /取消/ }).first();
        await cancelBtn.click();
        await sleep(200);
        const abortsAfterCancel = networkEvents.slice(netBeforeS2).filter((e) => e.path.endsWith('/abort')).length;
        cancelKeptRunning = abortsAfterCancel === 0;

        // Immediately click Stop again and confirm abort
        if (await page.locator('.composer-stop-cta').isVisible().catch(() => false)) {
          await page.locator('.composer-stop-cta').click();
          const modal2 = page.locator('[role="dialog"], .ui-modal-dialog').last();
          await modal2.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
          const confirmBtn = modal2.locator('button', { hasText: /停止并清空|确认停止|停止运行/ }).first();
          await confirmBtn.click();
          // Wait up to 6s for /abort HTTP response
          const abortWaitUntil = Date.now() + 6000;
          while (Date.now() < abortWaitUntil) {
            abortResp = networkEvents.slice(netBeforeS2).find((e) => e.path.endsWith('/abort')) ?? null;
            if (abortResp) break;
            await sleep(200);
          }
        }
      }
    }

    // Wait for idle before Step 3
    const idleDeadline = Date.now() + 30_000;
    while (Date.now() < idleDeadline) {
      const busy = await page.locator('.composer-stop-cta').isVisible().catch(() => false);
      if (!busy) break;
      await sleep(300);
    }

    engReport.step2_queueAndStopConfirm = {
      stopStillVisibleWhenQueued: stopStillVisible,
      stopModalVisible,
      stopModalMentionsQueue: /排队|队列|清空|待发/.test(stopModalText),
      cancelKeptZeroAborts: cancelKeptRunning,
      abortStatus: abortResp?.status ?? null,
      abortBody: abortResp?.body ?? null,
    };
    console.log(`${adapterId} Step 2:`, JSON.stringify(engReport.step2_queueAndStopConfirm));
    if (!stopModalVisible || !abortResp || abortResp.status !== 200) {
      fail(`F11-${adapterId} Step 2: stop/queue/abort check incomplete (${JSON.stringify(engReport.step2_queueAndStopConfirm)})`);
    }

    // -----------------------------------------------------------------------
    // Step 3: Mid-run Real Steer (Ctrl+Enter -> real POST /steer)
    // -----------------------------------------------------------------------
    const netBeforeS3 = networkEvents.length;
    await page.fill(
      '#composer-input',
      'Without using any tools, write an 80-item numbered list of computer science algorithms with one detailed sentence per item.',
    );
    await page.locator('#composer-input').press('Enter');
    await page.waitForSelector('.composer-stop-cta', { timeout: 25_000 });
    await sleep(350);

    await page.fill('#composer-input', 'Change direction immediately: stop listing and just reply STEER_RECEIVED.');
    await page.locator('#composer-input').press('Control+Enter');
    const steerWaitUntil = Date.now() + 8000;
    let steerResp = null;
    while (Date.now() < steerWaitUntil) {
      steerResp = networkEvents.slice(netBeforeS3).find((e) => e.path.endsWith('/steer')) ?? null;
      if (steerResp) break;
      await sleep(200);
    }
    await sleep(500);
    await page.screenshot({ path: path.join(out, `f11-${adapterId}-02-after-steer.png`) });

    // Wait for turn to finish cleanly
    const steerDeadline = Date.now() + 60_000;
    while (Date.now() < steerDeadline) {
      const busy = await page.locator('.composer-stop-cta').isVisible().catch(() => false);
      if (!busy) break;
      await sleep(400);
    }

    engReport.step3_steer = {
      steerHttpStatus: steerResp?.status ?? null,
      steerMode: steerResp?.body?.mode ?? steerResp?.body?.steerMode ?? null,
      steerBody: steerResp?.body ?? null,
    };
    console.log(`${adapterId} Step 3:`, JSON.stringify(engReport.step3_steer));
    if (!steerResp || steerResp.status < 200 || steerResp.status >= 300) {
      fail(`F11-${adapterId} Step 3: real steer request failed (${JSON.stringify(engReport.step3_steer)})`);
    }

    // -----------------------------------------------------------------------
    // Step 4: Real Strict-Mode Inline Permission Card + Allow Once -> Complete
    // [O4] The old fixed 65s window + `.composer-stop-cta` early-break raced slow
    // turns and slow resolve responses. Now poll server pending permissions, capture
    // the real `.perm-surface` card once, approve via the primary UI button, wait for
    // the 200 resolve, and correlate completion with a NEW agent message (> baseline).
    // -----------------------------------------------------------------------
    const msgsBeforeS4 = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
    const knownRunIds = new Set();
    for (const m of msgsBeforeS4) {
      const rid = m?.metadata?.runId;
      if (typeof rid === 'string' && rid.length > 0) knownRunIds.add(rid);
    }
    for (const e of networkEvents) {
      if (typeof e?.body?.runId === 'string') knownRunIds.add(e.body.runId);
      if (typeof e?.body?.newRunId === 'string') knownRunIds.add(e.body.newRunId);
      if (Array.isArray(e?.body?.abortedRunIds)) {
        for (const id of e.body.abortedRunIds) if (typeof id === 'string') knownRunIds.add(id);
      }
    }
    const baselineMaxMsgId = msgsBeforeS4.reduce(
      (max, m) => (typeof m.id === 'number' && m.id > max ? m.id : max),
      0,
    );
    const netBeforeS4 = networkEvents.length;
    await page.fill(
      '#composer-input',
      'Please run the shell command `node -e "console.log(123456)"` using your bash/command tool, then reply with its output.',
    );
    await page.locator('#composer-input').press('Enter');

    let permCardAppeared = false;
    let permCardText = '';
    let resolveResp = null;
    let step4Completed = false;
    const handledRequestIds = new Set();
    const step4Deadline = Date.now() + 180_000;
    while (Date.now() < step4Deadline) {
      const permsRes = await api('GET', '/api/permissions?status=pending');
      const pendingForChannel = (permsRes.json?.requests ?? []).filter(
        (r) => r.channelId === ch.id && r.status === 'pending',
      );
      const nextRequest = pendingForChannel.find((r) => !handledRequestIds.has(r.requestId));
      if (nextRequest !== undefined) {
        const card = page.locator('.perm-surface').first();
        const cardDeadline = Date.now() + 10_000;
        let cardVisible = false;
        while (Date.now() < cardDeadline) {
          if (await card.isVisible().catch(() => false)) {
            cardVisible = true;
            break;
          }
          await sleep(100);
        }
        if (cardVisible) {
          if (!permCardAppeared) {
            permCardAppeared = true;
            permCardText = ((await card.textContent()) ?? '').trim().slice(0, 220);
            await sleep(300);
            await page.screenshot({ path: path.join(out, `f11-${adapterId}-03-real-permission-card.png`) });
          }
          // Mark handled BEFORE clicking so a still-pending API snapshot cannot double-approve.
          handledRequestIds.add(nextRequest.requestId);
          await card.locator('.ui-btn--primary', { hasText: '仅允许本次' }).first().click();
          const resolveDeadline = Date.now() + 10_000;
          while (Date.now() < resolveDeadline) {
            const seen = networkEvents
              .slice(netBeforeS4)
              .find((e) => e.path.includes(`/api/permissions/${nextRequest.requestId}/resolve`));
            if (seen !== undefined) break;
            await sleep(100);
          }
        }
        await sleep(200);
        continue;
      }

      const msgsNow = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
      const step4UserMsg = [...msgsNow]
        .reverse()
        .find(
          (m) =>
            m.senderType === 'user' &&
            typeof m.id === 'number' &&
            m.id > baselineMaxMsgId &&
            typeof m.content === 'string' &&
            m.content.includes('console.log(123456)'),
        );
      const step4UserMsgId = step4UserMsg?.id ?? null;
      const newAgentMsgs =
        step4UserMsgId === null
          ? []
          : msgsNow.filter(
              (m) =>
                m.senderType === 'agent' &&
                typeof m.id === 'number' &&
                m.id > step4UserMsgId &&
                // Only a message from a run NOT already known before Step 4 (excludes late prior-turn messages).
                typeof m.metadata?.runId === 'string' &&
                m.metadata.runId.length > 0 &&
                !knownRunIds.has(m.metadata.runId),
            );
      const busy = await page.locator('.composer-stop-cta').isVisible().catch(() => false);
      if (step4UserMsgId !== null && newAgentMsgs.length > 0 && !busy && pendingForChannel.length === 0) {
        step4Completed = true;
        break;
      }
      await sleep(350);
    }

    const resolveEvents = networkEvents.slice(netBeforeS4).filter((e) => e.path.includes('/resolve'));
    resolveResp = resolveEvents.find((e) => e.status === 200) ?? resolveEvents[0] ?? null;
    const msgsAfterS4 = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
    const step4UserMsgFinal = [...msgsAfterS4]
      .reverse()
      .find(
        (m) =>
          m.senderType === 'user' &&
          typeof m.id === 'number' &&
          m.id > baselineMaxMsgId &&
          typeof m.content === 'string' &&
          m.content.includes('console.log(123456)'),
      );
    const newAgentMsgsAfterS4 =
      step4UserMsgFinal === undefined
        ? []
        : msgsAfterS4.filter(
            (m) =>
              m.senderType === 'agent' &&
              typeof m.id === 'number' &&
              m.id > step4UserMsgFinal.id &&
              typeof m.metadata?.runId === 'string' &&
              m.metadata.runId.length > 0 &&
              !knownRunIds.has(m.metadata.runId),
          );
    const lastAgentAfterS4 = newAgentMsgsAfterS4[newAgentMsgsAfterS4.length - 1];
    const finalReplySnippet = (lastAgentAfterS4?.content ?? '').slice(0, 200);
    const containsExpectedOutput = (lastAgentAfterS4?.content ?? '').includes('123456');

    engReport.step4_strictPermissionApproval = {
      permCardAppeared,
      permCardSnippet: permCardText,
      resolveHttpStatus: resolveResp?.status ?? null,
      resolveBody: resolveResp?.body ?? null,
      completedWithinDeadline: step4Completed,
      finalReplySnippet,
      containsExpectedOutput,
    };
    console.log(`${adapterId} Step 4:`, JSON.stringify(engReport.step4_strictPermissionApproval));
    if (!step4Completed || !permCardAppeared || !resolveResp || resolveResp.status !== 200 || !containsExpectedOutput) {
      fail(`F11-${adapterId} Step 4: real permission card or resolve failed (${JSON.stringify(engReport.step4_strictPermissionApproval)})`);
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
    // best-effort cleanup
  }
  fs.writeFileSync(
    path.join(out, 'f11-ui-real-engines-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
}

if (result.errors.length > 0) {
  console.error(`F11 UI REAL-ENGINE PROBE FINISHED WITH ${result.errors.length} FAILURE(S).`);
  process.exit(1);
} else {
  console.log('F11 UI REAL-ENGINE PROBE PASSED (0 errors).');
}
