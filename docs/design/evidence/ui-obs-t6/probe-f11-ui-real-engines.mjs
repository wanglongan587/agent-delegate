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
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'aborted', 'stopped', 'timed_out']);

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
  const resolveRequestLog = [];
  const resolveRequestSeqByRequest = new WeakMap();
  page.on('request', (req) => {
    try {
      const u = new URL(req.url());
      if (req.method() === 'POST' && /^\/api\/permissions\/[^/]+\/resolve$/.test(u.pathname)) {
        const seq = resolveRequestLog.length;
        resolveRequestLog.push({ seq, path: u.pathname, at: Date.now(), responded: false, failed: false });
        resolveRequestSeqByRequest.set(req, seq);
      }
    } catch {
      // ignore malformed request URLs
    }
  });
  page.on('requestfailed', (req) => {
    try {
      const seq = resolveRequestSeqByRequest.get(req);
      if (seq !== undefined && resolveRequestLog[seq] !== undefined) {
        resolveRequestLog[seq].failed = true;
        resolveRequestLog[seq].failureText = req.failure()?.errorText ?? 'requestfailed';
      }
    } catch {
      // ignore
    }
  });
  page.on('response', async (res) => {
    const url = res.url();
    if (url.includes('/steer') || url.includes('/abort') || url.includes('/resolve')) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        // ignore
      }
      const requestSeq = resolveRequestSeqByRequest.get(res.request()) ?? null;
      networkEvents.push({
        t: Date.now(),
        method: res.request().method(),
        path: new URL(url).pathname,
        status: res.status(),
        body,
        requestSeq,
      });
      if (requestSeq !== null && resolveRequestLog[requestSeq] !== undefined) {
        resolveRequestLog[requestSeq].responded = true;
      }
    }
  });

  // Capture real WebSocket event envelopes (run.*, message.created, permission events).
  // Used to positively attribute Step 4's permission run to this channel/time window.
  const wsEvents = [];
  page.on('websocket', (ws) => {
    ws.on('framereceived', (frame) => {
      try {
        const raw = typeof frame.payload === 'string' ? frame.payload : frame.payload?.toString?.('utf8');
        const parsed = JSON.parse(raw);
        if (parsed && parsed.type === 'event' && parsed.event) wsEvents.push(parsed.event);
      } catch {
        // ignore non-JSON / non-event frames
      }
    });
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

    let ch = (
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
    // [O4 hardening] Run Step 3 in a brand-new planner channel: zero prior
    // messages/runs/permissions, so no hidden old run can share its channel_id.
    // -----------------------------------------------------------------------
    const ch3Title = `F11-${adapterId}-插话`;
    ch = (
      await api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: ch3Title,
        plannerAgentId: ag.id,
      })
    ).json.channel;
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('button.thread-item', { hasText: ch3Title }).first().click();
    await page.waitForSelector('#composer-input', { timeout: 15000 });
    await sleep(400);
    const msgsBeforeS3 = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
    const baselineS3MaxMsgId = msgsBeforeS3.reduce(
      (max, m) => (typeof m.id === 'number' && m.id > max ? m.id : max),
      0,
    );
    const netBeforeS3 = networkEvents.length;
    const wsBeforeS3 = wsEvents.length;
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

    // Wait for turn to finish cleanly: bind completion positively to the run that
    // started after the Step 3 user message (first non-terminal WS run.* event after
    // that message.created event), requiring a NEW agent message from that same run.
    let step3Completed = false;
    let step3BoundRunId = null;
    let step3UserMsgId = null;
    const steerDeadline = Date.now() + 120_000;
    while (Date.now() < steerDeadline) {
      const busy = await page.locator('.composer-stop-cta').isVisible().catch(() => false);
      const msgsNowS3 = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
      const step3MsgEvtIdx = wsEvents.findIndex(
        (e, i) =>
          i >= wsBeforeS3 &&
          e.event_type === 'message.created' &&
          e.channel_id === ch.id &&
          e.payload?.message?.senderType === 'user' &&
          typeof e.payload?.message?.id === 'number' &&
          e.payload.message.id > baselineS3MaxMsgId &&
          typeof e.payload?.message?.content === 'string' &&
          e.payload.message.content.startsWith('Without using any tools, write an 80-item'),
      );
      if (step3MsgEvtIdx >= 0) {
        step3UserMsgId = wsEvents[step3MsgEvtIdx].payload.message.id;
        const step3RunEvt = wsEvents
          .slice(step3MsgEvtIdx + 1)
          .find(
            (e) =>
              e.channel_id === ch.id &&
              typeof e.event_type === 'string' &&
              e.event_type.startsWith('run.') &&
              !TERMINAL_RUN_STATUSES.has(e.payload?.status),
          );
        step3BoundRunId = step3RunEvt?.payload?.runId ?? step3RunEvt?.run_id ?? null;
      }
      const newAgentS3 =
        step3UserMsgId === null || step3BoundRunId === null
          ? []
          : msgsNowS3.filter(
              (m) =>
                m.senderType === 'agent' &&
                typeof m.id === 'number' &&
                m.id > step3UserMsgId &&
                m.metadata?.runId === step3BoundRunId,
            );
      if (step3UserMsgId !== null && step3BoundRunId !== null && newAgentS3.length > 0 && !busy) {
        step3Completed = true;
        break;
      }
      await sleep(400);
    }

    engReport.step3_steer = {
      steerHttpStatus: steerResp?.status ?? null,
      steerMode: steerResp?.body?.mode ?? steerResp?.body?.steerMode ?? null,
      steerBody: steerResp?.body ?? null,
      step3ChannelId: ch.id,
      step3FreshChannel: msgsBeforeS3.length === 0,
      steerResponseRunId: typeof steerResp?.body?.runId === 'string' ? steerResp.body.runId : null,
      step3UserMsgId,
      step3BoundRunId,
      completedWithinDeadline: step3Completed,
    };
    console.log(`${adapterId} Step 3:`, JSON.stringify(engReport.step3_steer));
    if (
      !steerResp ||
      steerResp.status < 200 ||
      steerResp.status >= 300 ||
      !step3Completed ||
      msgsBeforeS3.length !== 0 ||
      step3BoundRunId === null ||
      step3BoundRunId !== (typeof steerResp.body?.runId === 'string' ? steerResp.body.runId : null)
    ) {
      fail(`F11-${adapterId} Step 3: real steer request failed (${JSON.stringify(engReport.step3_steer)})`);
    }

    // -----------------------------------------------------------------------
    // Step 4: Real Strict-Mode Inline Permission Card + Allow Once -> Complete
    // [O4 hardening] Step 4 runs in another brand-new planner channel (fresh
    // isolation: zero prior messages/runs/permissions before the Step 4 message).
    // -----------------------------------------------------------------------
    const ch4Title = `F11-${adapterId}-审批`;
    ch = (
      await api('POST', `/api/workspaces/${ws.id}/channels`, {
        type: 'planner',
        title: ch4Title,
        plannerAgentId: ag.id,
      })
    ).json.channel;
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('button.thread-item', { hasText: ch4Title }).first().click();
    await page.waitForSelector('#composer-input', { timeout: 15000 });
    await sleep(400);

    // [O4] Positive binding chain:
    //   Step 4 WS message.created event -> first non-terminal WS run.* event after it
    //   = boundRunId; pending permission must be created at/after that user message and
    //   belong to boundRunId; exact `.perm-surface[data-request-id]` card; resolve
    //   response must come from a resolve HTTP request initiated AFTER this click
    //   (requestSeq >= resolveRequestLog.length captured before click), exact path,
    //   HTTP 200, body.requestId/decision=allow_once/status=approved; final agent
    //   message must have id > Step 4 user message id and metadata.runId === boundRunId.
    // -----------------------------------------------------------------------
    const msgsBeforeS4 = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
    const baselineMaxMsgId = msgsBeforeS4.reduce(
      (max, m) => (typeof m.id === 'number' && m.id > max ? m.id : max),
      0,
    );
    const netBeforeS4 = networkEvents.length;
    const wsBeforeS4 = wsEvents.length;
    const step4FreshChannel = msgsBeforeS4.length === 0;

    // Require a clean baseline before posting Step 4: composer idle, no pending
    // permission for this channel, and no non-terminal run in channel WS state.
    // This rejects pre-existing old-run permission requests/replies.
    let step4BaselineReady = false;
    let step4BaselineNote = 'baseline wait not completed';
    const baselineDeadline = Date.now() + 30_000;
    while (Date.now() < baselineDeadline) {
      const basePermsRes = await api('GET', '/api/permissions?status=pending');
      const basePending = (basePermsRes.json?.requests ?? []).filter(
        (r) => r.channelId === ch.id && r.status === 'pending',
      );
      const baseBusy = await page.locator('.composer-stop-cta').isVisible().catch(() => true);
      const latestByRun = new Map();
      for (const e of wsEvents) {
        if (e.channel_id !== ch.id) continue;
        if (typeof e.event_type !== 'string' || !e.event_type.startsWith('run.')) continue;
        const rid = e.payload?.runId ?? e.run_id;
        const st = e.payload?.status;
        if (typeof rid === 'string' && typeof st === 'string') latestByRun.set(rid, st);
      }
      const activeRuns = [...latestByRun.entries()].filter(
        ([, st]) => !TERMINAL_RUN_STATUSES.has(st),
      );
      if (step4FreshChannel && !baseBusy && basePending.length === 0 && activeRuns.length === 0) {
        step4BaselineReady = true;
        break;
      }
      step4BaselineNote = `freshChannel=${step4FreshChannel} priorMessages=${msgsBeforeS4.length} busy=${baseBusy} pending=${basePending.length} activeRuns=${activeRuns.length}`;
      await sleep(300);
    }

    let bindingFailure = step4BaselineReady ? null : `Step 4 baseline not idle: ${step4BaselineNote}`;
    if (step4BaselineReady) {
      await page.fill(
        '#composer-input',
        'Please run the shell command `node -e "console.log(123456)"` using your bash/command tool, then reply with its output.',
      );
      await page.locator('#composer-input').press('Enter');
    }

    let permCardAppeared = false;
    let permCardText = '';
    let boundPermissionId = null;
    let boundRunId = null;
    let boundCardRequestId = null;
    let boundPermissionCreatedAt = null;
    let boundStep4UserMsgId = null;
    let boundFirstRunAfterMsg = null;
    let boundStep4UserMsgCreatedAt = null;
    let step4Completed = false;
    const handledRequestIds = new Set();
    let idleSince = null;
    // requestId -> { threshold: resolve requestSeq captured before click, path }
    const approvals = new Map();
    const step4Deadline = Date.now() + 180_000;

    // Reconcile every resolve HTTP request registered at/after this click's threshold with
    // its response/failure. A request that never settles (even while a sibling 200 succeeded)
    // keeps the approval unsettled; any invalid/failed response fails immediately.
    const expectedResolveRequests = (rec) =>
      resolveRequestLog.filter((r) => r.seq >= rec.threshold && r.path === rec.path);
    const evaluateApproval = (requestId) => {
      const rec = approvals.get(requestId);
      if (rec === undefined) {
        return { responses: [], expected: [], invalidResponses: [], failedRequests: [], unsettled: [], allValid: false, last: null };
      }
      const expected = expectedResolveRequests(rec);
      const expectedSeqs = new Set(expected.map((r) => r.seq));
      const responses = networkEvents
        .slice(netBeforeS4)
        .filter(
          (e) =>
            e.method === 'POST' &&
            e.path === rec.path &&
            typeof e.requestSeq === 'number' &&
            expectedSeqs.has(e.requestSeq),
        );
      const isValid = (e) =>
        e.status === 200 &&
        e.body?.requestId === requestId &&
        e.body?.decision === 'allow_once' &&
        e.body?.status === 'approved';
      const invalidResponses = responses.filter((e) => !isValid(e));
      const failedRequests = expected.filter((r) => r.failed);
      const unsettled = expected.filter((r) => !r.responded && !r.failed);
      const respondedSeqs = new Set(responses.map((e) => e.requestSeq));
      const missingResponseForResponded = expected.filter((r) => r.responded && !respondedSeqs.has(r.seq));
      const allValid =
        expected.length > 0 &&
        failedRequests.length === 0 &&
        unsettled.length === 0 &&
        missingResponseForResponded.length === 0 &&
        responses.length >= expected.length &&
        invalidResponses.length === 0;
      return {
        responses,
        expected,
        invalidResponses,
        failedRequests,
        unsettled,
        missingResponseForResponded,
        allValid,
        last: responses[responses.length - 1] ?? null,
      };
    };
    const evaluateAllApprovals = () => {
      let responseCount = 0;
      let expectedRequestCount = 0;
      let unsettledCount = 0;
      let invalidCount = 0;
      let ok = handledRequestIds.size > 0;
      for (const rid of handledRequestIds) {
        const ev = evaluateApproval(rid);
        responseCount += ev.responses.length;
        expectedRequestCount += ev.expected.length;
        unsettledCount += ev.unsettled.length + ev.missingResponseForResponded.length;
        invalidCount += ev.invalidResponses.length + ev.failedRequests.length;
        if (!ev.allValid) ok = false;
      }
      return { ok, responseCount, expectedRequestCount, unsettledCount, invalidCount };
    };

    if (step4BaselineReady) {
      while (Date.now() < step4Deadline && bindingFailure === null) {
        if (handledRequestIds.size > 0) {
          let invalid = null;
          for (const rid of handledRequestIds) {
            const ev = evaluateApproval(rid);
            if (ev.invalidResponses.length > 0 || ev.failedRequests.length > 0) {
              invalid = {
                rid,
                invalidResponses: ev.invalidResponses,
                failedRequests: ev.failedRequests,
              };
              break;
            }
          }
          if (invalid !== null) {
            bindingFailure = `resolve response invalid/not bound for request ${invalid.rid}: ${JSON.stringify(invalid)}`;
            break;
          }
        }
        const msgsNow = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
        const step4MsgEvtIdx = wsEvents.findIndex(
          (e, i) =>
            i >= wsBeforeS4 &&
            e.event_type === 'message.created' &&
            e.channel_id === ch.id &&
            e.payload?.message?.senderType === 'user' &&
            typeof e.payload?.message?.id === 'number' &&
            e.payload.message.id > baselineMaxMsgId &&
            typeof e.payload?.message?.content === 'string' &&
            e.payload.message.content.includes('console.log(123456)'),
        );
        const step4MsgEvt = step4MsgEvtIdx >= 0 ? wsEvents[step4MsgEvtIdx] : null;
        const step4UserMsgId = step4MsgEvt?.payload?.message?.id ?? null;
        const step4UserMsgCreatedAt = step4MsgEvt?.payload?.message?.createdAt ?? null;
        const firstRunAfterMsgEvt =
          step4MsgEvtIdx >= 0
            ? wsEvents
                .slice(step4MsgEvtIdx + 1)
                .find(
                  (e) =>
                    e.channel_id === ch.id &&
                    typeof e.event_type === 'string' &&
                    e.event_type.startsWith('run.') &&
                    !TERMINAL_RUN_STATUSES.has(e.payload?.status),
                )
            : undefined;
        const firstRunAfterMsg =
          firstRunAfterMsgEvt?.payload?.runId ?? firstRunAfterMsgEvt?.run_id ?? null;

        const permsRes = await api('GET', '/api/permissions?status=pending');
        const pendingForChannel = (permsRes.json?.requests ?? []).filter(
          (r) => r.channelId === ch.id && r.status === 'pending',
        );
        const nextRequest = pendingForChannel.find((r) => !handledRequestIds.has(r.requestId));
        if (nextRequest !== undefined) {
          // Permission must be created at/after this Step 4 user message.
          if (step4UserMsgId === null || typeof step4UserMsgCreatedAt !== 'string') {
            await sleep(350);
            continue;
          }
          const permissionCreatedMs = typeof nextRequest.createdAt === 'string' ? Date.parse(nextRequest.createdAt) : NaN;
          const userMessageCreatedMs = Date.parse(step4UserMsgCreatedAt);
          if (!Number.isFinite(permissionCreatedMs) || !Number.isFinite(userMessageCreatedMs)) {
            bindingFailure = `invalid permission/message createdAt: permission=${nextRequest.createdAt} message=${step4UserMsgCreatedAt}`;
            break;
          }
          if (permissionCreatedMs < userMessageCreatedMs) {
            bindingFailure = `permission ${nextRequest.requestId} predates Step 4 user message (${nextRequest.createdAt} < ${step4UserMsgCreatedAt})`;
            break;
          }
          const card = page.locator(`.perm-surface[data-request-id="${nextRequest.requestId}"]`).first();
          const cardDeadline = Date.now() + 10_000;
          let cardVisible = false;
          while (Date.now() < cardDeadline) {
            if (await card.isVisible().catch(() => false)) {
              cardVisible = true;
              break;
            }
            await sleep(100);
          }
          if (!cardVisible) {
            bindingFailure = `permission card not rendered for request ${nextRequest.requestId}`;
            break;
          }
          const cardRequestId = await card.getAttribute('data-request-id');
          if (cardRequestId !== nextRequest.requestId) {
            bindingFailure = `card requestId mismatch: expected ${nextRequest.requestId}, got ${cardRequestId}`;
            break;
          }
          if (!permCardAppeared) {
            permCardAppeared = true;
            boundPermissionId = nextRequest.requestId;
            boundRunId = typeof nextRequest.runId === 'string' ? nextRequest.runId : null;
            boundCardRequestId = cardRequestId;
            boundPermissionCreatedAt = nextRequest.createdAt;
            boundStep4UserMsgId = step4UserMsgId;
            boundStep4UserMsgCreatedAt = step4UserMsgCreatedAt;
            boundFirstRunAfterMsg = firstRunAfterMsg;
            permCardText = ((await card.textContent()) ?? '').trim().slice(0, 220);
            await sleep(300);
            await page.screenshot({ path: path.join(out, `f11-${adapterId}-03-real-permission-card.png`) });
          }
          // Mark handled BEFORE clicking so a still-pending API snapshot cannot double-approve.
          handledRequestIds.add(nextRequest.requestId);
          const resolveRequestsBeforeClick = resolveRequestLog.length;
          const resolvePath = `/api/permissions/${nextRequest.requestId}/resolve`;
          approvals.set(nextRequest.requestId, { threshold: resolveRequestsBeforeClick, path: resolvePath });
          await card.locator('.ui-btn--primary', { hasText: '仅允许本次' }).first().click();
          const resolveDeadline = Date.now() + 10_000;
          let firstEvaluation = evaluateApproval(nextRequest.requestId);
          while (
            Date.now() < resolveDeadline &&
            firstEvaluation.expected.length === 0
          ) {
            await sleep(100);
            firstEvaluation = evaluateApproval(nextRequest.requestId);
          }
          if (firstEvaluation.expected.length === 0) {
            bindingFailure = `no resolve HTTP request for request ${nextRequest.requestId} after click`;
            break;
          }
          if (firstEvaluation.invalidResponses.length > 0 || firstEvaluation.failedRequests.length > 0) {
            bindingFailure = `resolve response invalid/not bound for request ${nextRequest.requestId}: ${JSON.stringify({ invalidResponses: firstEvaluation.invalidResponses, failedRequests: firstEvaluation.failedRequests })}`;
            break;
          }
          await sleep(200);
          continue;
        }

        const runEventsForBound =
          boundRunId === null
            ? []
            : wsEvents
                .slice(wsBeforeS4)
                .filter(
                  (e) =>
                    e.channel_id === ch.id &&
                    typeof e.event_type === 'string' &&
                    e.event_type.startsWith('run.') &&
                    (e.payload?.runId ?? e.run_id) === boundRunId,
                );
        const runAttributionLinkOk =
          step4UserMsgId !== null &&
          boundRunId !== null &&
          firstRunAfterMsg !== null &&
          firstRunAfterMsg === boundRunId &&
          runEventsForBound.some((e) => wsEvents.indexOf(e) > step4MsgEvtIdx);
        const newAgentMsgs =
          step4UserMsgId === null || boundRunId === null
            ? []
            : msgsNow.filter(
                (m) =>
                  m.senderType === 'agent' &&
                  typeof m.id === 'number' &&
                  m.id > step4UserMsgId &&
                  m.metadata?.runId === boundRunId,
              );
        const busy = await page.locator('.composer-stop-cta').isVisible().catch(() => true);
        const approvalAggregate = evaluateAllApprovals();
        const allApproved = approvalAggregate.ok;
        const idleReady =
          step4UserMsgId !== null &&
          boundRunId !== null &&
          runAttributionLinkOk &&
          newAgentMsgs.length > 0 &&
          !busy &&
          pendingForChannel.length === 0;
        if (idleReady && allApproved) {
          step4Completed = true;
          break;
        }
        if (idleReady && !allApproved) {
          if (idleSince === null) idleSince = Date.now();
          else if (Date.now() - idleSince > 5_000) {
            bindingFailure = `resolve requests unsettled after turn idle: expected=${approvalAggregate.expectedRequestCount} responses=${approvalAggregate.responseCount} unsettled=${approvalAggregate.unsettledCount} invalid=${approvalAggregate.invalidCount}`;
            break;
          }
        } else {
          idleSince = null;
        }
        await sleep(350);
      }
    }

    // Let any late duplicate resolve responses settle before final evaluation.
    await sleep(600);
    if (bindingFailure === null && handledRequestIds.size > 0) {
      const finalCheck = evaluateAllApprovals();
      if (!finalCheck.ok) {
        let detail = null;
        for (const rid of handledRequestIds) {
          const ev = evaluateApproval(rid);
          if (!ev.allValid) {
            detail = {
              requestId: rid,
              expectedSeqs: ev.expected.map((r) => r.seq),
              respondedSeqs: ev.responses.map((r) => r.requestSeq),
              unsettled: ev.unsettled.map((r) => r.seq),
              invalid: ev.invalidResponses,
              failed: ev.failedRequests,
            };
            break;
          }
        }
        bindingFailure = `final resolve verification failed: ${JSON.stringify(detail)}`;
      }
    }
    const step4MsgEvtIdxFinal = wsEvents.findIndex(
      (e, i) =>
        i >= wsBeforeS4 &&
        e.event_type === 'message.created' &&
        e.channel_id === ch.id &&
        e.payload?.message?.senderType === 'user' &&
        typeof e.payload?.message?.id === 'number' &&
        e.payload.message.id > baselineMaxMsgId &&
        typeof e.payload?.message?.content === 'string' &&
        e.payload.message.content.includes('console.log(123456)'),
    );
    const step4UserMsgIdFinal =
      step4MsgEvtIdxFinal >= 0 ? wsEvents[step4MsgEvtIdxFinal].payload.message.id : null;
    const firstRunAfterMsgEvtFinal =
      step4MsgEvtIdxFinal >= 0
        ? wsEvents
            .slice(step4MsgEvtIdxFinal + 1)
            .find(
              (e) =>
                e.channel_id === ch.id &&
                typeof e.event_type === 'string' &&
                e.event_type.startsWith('run.') &&
                !TERMINAL_RUN_STATUSES.has(e.payload?.status),
            )
        : undefined;
    const firstRunAfterMsgFinal =
      firstRunAfterMsgEvtFinal?.payload?.runId ?? firstRunAfterMsgEvtFinal?.run_id ?? null;
    const msgsAfterS4 = (await api('GET', `/api/channels/${ch.id}/messages`)).json.messages ?? [];
    const finalAgentMsgs =
      step4UserMsgIdFinal === null || boundRunId === null
        ? []
        : msgsAfterS4.filter(
            (m) =>
              m.senderType === 'agent' &&
              typeof m.id === 'number' &&
              m.id > step4UserMsgIdFinal &&
              m.metadata?.runId === boundRunId,
          );
    const lastAgentAfterS4 = finalAgentMsgs[finalAgentMsgs.length - 1];
    const finalReplySnippet = (lastAgentAfterS4?.content ?? '').slice(0, 200);
    const containsExpectedOutput = (lastAgentAfterS4?.content ?? '').includes('123456');
    const resolveResp = boundPermissionId === null ? null : evaluateApproval(boundPermissionId).last;
    const approvalAggregate = evaluateAllApprovals();
    const approvalsOk = approvalAggregate.ok;
    const resolveResponseCount = approvalAggregate.responseCount;
    const boundRunEventsFinal =
      boundRunId === null
        ? []
        : wsEvents
            .slice(wsBeforeS4)
            .filter(
              (e) =>
                e.channel_id === ch.id &&
                typeof e.event_type === 'string' &&
                e.event_type.startsWith('run.') &&
                (e.payload?.runId ?? e.run_id) === boundRunId,
            );
    const runAttributionOk =
      boundRunId !== null &&
      step4UserMsgIdFinal !== null &&
      firstRunAfterMsgFinal !== null &&
      firstRunAfterMsgFinal === boundRunId &&
      step4MsgEvtIdxFinal >= 0 &&
      boundRunEventsFinal.some((e) => wsEvents.indexOf(e) > step4MsgEvtIdxFinal);

    engReport.step4_strictPermissionApproval = {
      permCardAppeared,
      permCardSnippet: permCardText,
      step4FreshChannel,
      step4BaselineReady,
      boundPermissionId,
      step4ChannelId: ch.id,
      boundPermissionCreatedAt,
      boundStep4UserMsgId,
      boundStep4UserMsgCreatedAt,
      boundFirstRunAfterMsg,
      boundRunId,
      boundCardRequestId,
      cardRequestMatch: boundPermissionId !== null && boundCardRequestId === boundPermissionId,
      approvalCount: approvals.size,
      resolveRequestCount: approvalAggregate.expectedRequestCount,
      resolveResponseCount,
      resolveUnsettledCount: approvalAggregate.unsettledCount,
      resolveInvalidCount: approvalAggregate.invalidCount,
      resolveHttpStatus: resolveResp?.status ?? null,
      resolveBody: resolveResp?.body ?? null,
      resolveBoundOk: approvalsOk,
      runAttributionOk,
      completedWithinDeadline: step4Completed,
      finalReplySnippet,
      containsExpectedOutput,
      bindingFailure,
    };
    console.log(`${adapterId} Step 4:`, JSON.stringify(engReport.step4_strictPermissionApproval));
    if (
      bindingFailure !== null ||
      !step4Completed ||
      !permCardAppeared ||
      !approvalsOk ||
      !runAttributionOk ||
      !containsExpectedOutput ||
      resolveResp?.status !== 200
    ) {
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
