// O4 · deterministic red/green harness for Step 4 probe binding & correlation (v3).
// No real CLI, daemon, browser or network. Fake 200x clock accelerates long waits.
// The subject is the probe's own Step 4 source block; only input boundary (Enter)
// and simulated DOM/API/WS boundaries are replaced.
//
// Usage (repo root):
//   node docs/design/evidence/ui-obs-t6/o4-step4-wait.test.mjs r1/probe-f11-ui-real-engines.mjs   (old: red/exit1)
//   node docs/design/evidence/ui-obs-t6/o4-step4-wait.test.mjs probe-f11-ui-real-engines.mjs        (fixed: green/exit0)
//
// Fixed-probe contract (7 deterministic cases):
//   A  late permission card at 66s -> pass only via bound card/request/resolve/run reply
//   B  genuine tool-free completion, no permission -> honest fail, zero clicks/resolves/screenshots
//   C  two pending requests; unrelated request 200-approved, target request 500 -> MUST fail
//   D  stale unknown-run agent message containing 123456 arrives after user msg, before bound
//      run's final reply -> final reply MUST come from bound run, not stale message
//   E  target resolve returns HTTP 200 but body requestId mismatch -> MUST fail
//   F  pre-existing old-run pending permission before Step 4, then old-run WS/reply after ->
//      MUST fail baseline-idle / positive run attribution gate, zero clicks
//   G  same requestId already has an old 200-approved response before click, current click's
//      resolve returns 500 -> MUST fail via requestSeq>=beforeClick binding (old 200 must not mask)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const subjectRel = process.argv[2] ?? 'r1/probe-f11-ui-real-engines.mjs';
const subjectPath = path.resolve(here, subjectRel);
assert.ok(fs.existsSync(subjectPath), `Missing probe copy: ${subjectPath}`);
const original = fs.readFileSync(subjectPath, 'utf8');
const startMarker = '    const msgsBeforeS4 =';
const legacyStartMarker = '    // Step 4: Real Strict-Mode Inline Permission Card';
const endMarker = '\n  }\n} catch (err) {';
let start = original.indexOf(startMarker);
if (start < 0) start = original.indexOf(legacyStartMarker);
const end = original.indexOf(endMarker, start);
assert.ok(start >= 0 && end > start, 'Step 4 subject markers must exist in the probe');
let body = original.slice(start, end);
body = body.replace(
  /await page\.fill\(\s*'#composer-input',[\s\S]*?await page\.locator\('#composer-input'\)\.press\('Enter'\);/,
  'fixture.startStep4();',
);
assert.ok(body.includes('fixture.startStep4();'), 'Step 4 input boundary must be replaceable');

const SPEED = 200;
const epoch = Date.now();
const monotonicStart = performance.now();
const fakeNow = () => Math.round(epoch + (performance.now() - monotonicStart) * SPEED);
const fakeSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(1, ms / SPEED)));
function FakeDate(...args) {
  return args.length === 0 ? new Date(fakeNow()) : new Date(...args);
}
FakeDate.now = fakeNow;
FakeDate.parse = Date.parse;
FakeDate.UTC = Date.UTC;
FakeDate.prototype = Date.prototype;

const CHANNEL_ID = 'ch_o4_fixture';
const USER_PROMPT = 'Please run the shell command `node -e "console.log(123456)"` using your bash/command tool, then reply with its output.';

function makeFixture() {
  const events = [];
  const wsEvents = [];
  const resolveRequestLog = [];
  const apiCalls = [];
  const screenshots = [];
  const clicks = [];
  const timers = [];
  const requests = [];
  const cardsById = new Map();
  const messages = [];
  const stop = { visible: false, removed: false };
  let permissionSeq = 0;

  const at = (fakeMs, fn) => { timers.push(setTimeout(fn, fakeMs / SPEED)); return fakeMs; };
  const pushWsRun = (runId, status, atFakeMs = null) => {
    const emit = () => wsEvents.push({
      event_type: `run.${status}`,
      channel_id: CHANNEL_ID,
      run_id: runId,
      payload: { runId, sessionId: 'ses_o4_fixture', adapterId: 'claude-code', status },
    });
    if (atFakeMs === null) emit(); else at(atFakeMs, emit);
  };

  function createRequest(spec) {
    const request = {
      requestId: spec.requestId ?? `perm_o4_fixture_${++permissionSeq}`,
      runId: spec.runId ?? 'run_o4_step4',
      sessionId: 'ses_o4_fixture',
      adapterId: 'claude-code',
      workspaceId: 'ws_o4_fixture',
      channelId: CHANNEL_ID,
      subtaskId: null,
      agentId: 'agent_o4_fixture',
      toolName: 'Bash',
      category: 'command',
      description: 'Execute Bash: node -e "console.log(123456)"',
      targetPaths: [],
      command: 'node -e "console.log(123456)"',
      status: 'pending',
      decision: null,
      reason: null,
      createdAt: spec.createdAt ?? new Date(fakeNow()).toISOString(),
      resolvedAt: null,
    };
    requests.push(request);
    const card = {
      requestId: request.requestId,
      text: '需要权限审批：Bash\n实际请求 Execute Bash: node -e "console.log(123456)"\n请求方 严格模式\n授权后果：「仅允许本次」只批准当前这一项请求。',
      removed: false,
      primary: { text: '仅允许本次', disabled: false },
    };
    cardsById.set(request.requestId, card);
    if (spec.emitRunEvent !== false) pushWsRun(request.runId, 'running');
    request._outcome = spec.outcome ?? { mode: 'approve', delay: 300 };
    return { request, card };
  }

  function onPrimaryClick(request, card) {
    const primary = card.primary;
    if (primary.disabled || card.removed) throw new Error('button disabled');
    const resolvePath = `/api/permissions/${request.requestId}/resolve`;
    const seq = resolveRequestLog.length;
    resolveRequestLog.push({ seq, path: resolvePath, at: fakeNow(), responded: false, failed: false });
    clicks.push({ requestId: request.requestId, requestSeq: seq, t: fakeNow() });
    primary.disabled = true;
    const outcome = request._outcome ?? { mode: 'approve', delay: 300 };
    const markResponded = (s) => { if (resolveRequestLog[s] !== undefined) resolveRequestLog[s].responded = true; };
    if (outcome.mode === 'approve' || outcome.mode === 'duplicate' || outcome.mode === 'duplicateInflight') {
      at(outcome.delay ?? 300, () => {
        request.status = 'approved';
        request.decision = 'allow_once';
        request.resolvedAt = new Date(fakeNow()).toISOString();
        card.removed = true;
        markResponded(seq);
        events.push({ method: 'POST', path: resolvePath, status: 200, body: { requestId: request.requestId, decision: 'allow_once', status: 'approved' }, requestSeq: seq, t: fakeNow() });
      });
    }
    if (outcome.mode === 'duplicate' || outcome.mode === 'duplicateInflight') {
      // A second same-path resolve HTTP request is also initiated by this click (registered immediately).
      const seq2 = resolveRequestLog.length;
      resolveRequestLog.push({ seq: seq2, path: resolvePath, at: fakeNow(), responded: false, failed: false });
      if (outcome.mode === 'duplicate') {
        at(outcome.delay2 ?? 1_200, () => {
          markResponded(seq2);
          events.push({ method: 'POST', path: resolvePath, status: 500, body: { code: 'INTERNAL', message: 'duplicate resolve failed' }, requestSeq: seq2, t: fakeNow() });
        });
      } else {
        // duplicateInflight: second response arrives very late (after turn idle/completion grace)
        at(outcome.delay2 ?? 20_000, () => {
          markResponded(seq2);
          events.push({ method: 'POST', path: resolvePath, status: 500, body: { code: 'INTERNAL', message: 'late duplicate resolve failed' }, requestSeq: seq2, t: fakeNow() });
        });
      }
    } else if (outcome.mode === 'http500') {
      at(outcome.delay ?? 300, () => {
        markResponded(seq);
        events.push({ method: 'POST', path: resolvePath, status: 500, body: { code: 'INTERNAL', message: 'resolve failed' }, requestSeq: seq, t: fakeNow() });
      });
    } else if (outcome.mode === 'wrongBody') {
      at(outcome.delay ?? 300, () => {
        markResponded(seq);
        events.push({ method: 'POST', path: resolvePath, status: 200, body: { requestId: 'perm_wrong_request', decision: 'allow_once', status: 'approved' }, requestSeq: seq, t: fakeNow() });
      });
    } else if (outcome.mode === 'noResponse') {
      // no request entry? It is registered above but never responds.
    }
  }

  function cardLocator(cardRef) {
    return {
      first() { return cardLocator(cardRef); },
      async isVisible() { return !!cardRef && !cardRef.removed; },
      async textContent() { return cardRef && !cardRef.removed ? cardRef.text : null; },
      async getAttribute(name) { return name === 'data-request-id' && !cardRef.removed ? cardRef.requestId : null; },
      locator(childSelector, childOpts) {
        const allowed = childSelector === '.ui-btn--primary' || childSelector === 'button';
        const textOk = !childOpts?.hasText || (cardRef?.primary.text.includes(childOpts.hasText) ?? false);
        return {
          first() {
            return {
              async click() {
                if (!cardRef || cardRef.removed || !allowed || !textOk) throw new Error('no matching primary button');
                const request = requests.find((r) => r.requestId === cardRef.requestId);
                onPrimaryClick(request, cardRef);
              },
            };
          },
        };
      },
    };
  }

  const page = {
    async fill() {},
    async screenshot({ path: file }) {
      screenshots.push({ path: file, at: fakeNow(), cardVisible: [...cardsById.values()].some((c) => !c.removed) });
    },
    locator(selector, opts) {
      if (selector === '.composer-stop-cta') {
        return { async isVisible() { return stop.visible && !stop.removed; }, async press() {} };
      }
      if (selector === '.perm-surface' || selector === '.inline-approval-card') {
        const firstCard = [...cardsById.values()].find((c) => !c.removed) ?? [...cardsById.values()][0] ?? null;
        return cardLocator(firstCard);
      }
      const m = /^\.perm-surface\[data-request-id="([^"]+)"\]$/.exec(selector);
      if (m) return cardLocator(cardsById.get(m[1]) ?? null);
      return { async isVisible() { return false; }, async press() {} };
    },
  };

  const fixture = {
    page,
    api: async (method, urlPath, reqBody) => {
      apiCalls.push({ method, urlPath, body: reqBody, t: fakeNow() });
      if (method === 'GET' && (urlPath === '/api/permissions?status=pending' || urlPath === '/api/permissions')) {
        return { status: 200, json: { requests: requests.filter((r) => r.status === 'pending').map((r) => ({ ...r })) } };
      }
      if (method === 'GET' && urlPath === `/api/channels/${CHANNEL_ID}/messages`) {
        return { status: 200, json: { messages: messages.map((m) => ({ ...m })) } };
      }
      throw new Error(`Unexpected API call in fixture: ${method} ${urlPath}`);
    },
    wsEvents,
    events,
    resolveRequestLog,
    startStep4() {
      const msg = { id: messages.length + 1, senderType: 'user', content: USER_PROMPT, metadata: {}, createdAt: new Date(fakeNow()).toISOString() };
      messages.push(msg);
      wsEvents.push({ event_type: 'message.created', channel_id: CHANNEL_ID, payload: { message: msg } });
      at(100, () => { stop.visible = true; });
    },
    preloadMessageBeforeStep4(content) {
      messages.push({ id: messages.length + 1, senderType: 'user', content, metadata: {}, createdAt: new Date(epoch - 10_000).toISOString() });
    },
    preloadPendingPermission(spec) {
      // Pending permission exists BEFORE Step 4 starts (old run).
      return createRequest({ ...spec, createdAt: spec.createdAt ?? new Date(epoch - 30_000).toISOString(), emitRunEvent: false });
    },
    schedulePermission(fakeMs, spec) {
      at(fakeMs, () => createRequest(spec));
    },
    scheduleWsRun(fakeMs, runId, status) { pushWsRun(runId, status, fakeMs); },
    scheduleAgentMessage(fakeMs, { content, runId, senderType = 'agent' }) {
      at(fakeMs, () => {
        messages.push({ id: messages.length + 1, senderType, content, metadata: runId ? { runId } : {}, createdAt: new Date(fakeNow()).toISOString() });
      });
    },
    scheduleStopRemoved(fakeMs) { at(fakeMs, () => { stop.removed = true; }); },
    // Old same-requestId 200 response BEFORE the click (seq=0 pre-registered).
    addHistoricalResolveEvent(fakeMs, { requestId, status = 200 }) {
      const resolvePath = `/api/permissions/${requestId}/resolve`;
      const seq = resolveRequestLog.length;
      resolveRequestLog.push({ seq, path: resolvePath, at: fakeNow(), historical: true, responded: true, failed: false });
      at(fakeMs, () => {
        events.push({ method: 'POST', path: resolvePath, status, body: { requestId, decision: 'allow_once', status: 'approved' }, requestSeq: seq, t: fakeNow() });
      });
    },
    requests,
    clicks,
    screenshots,
    messages,
    cleanup() { for (const t of timers) clearTimeout(t); },
  };
  return fixture;
}

async function runCase(name, setup) {
  const fixture = makeFixture();
  setup(fixture);
  const context = {
    fixture,
    page: fixture.page,
    api: fixture.api,
    sleep: fakeSleep,
    Date: FakeDate,
    TERMINAL_RUN_STATUSES: new Set(['completed', 'failed', 'aborted', 'stopped', 'timed_out']),
    networkEvents: fixture.events,
    wsEvents: fixture.wsEvents,
    resolveRequestLog: fixture.resolveRequestLog,
    ch: { id: CHANNEL_ID },
    adapterId: 'claude-code',
    out: here,
    path,
    console: { log() {}, error() {} },
    fail(msg) { throw new Error(`PROBE_FAIL: ${msg}`); },
    engReport: { step4_strictPermissionApproval: null },
  };
  const source = `(async () => {\n${body}\nreturn engReport.step4_strictPermissionApproval;\n})()`;
  let failed = false;
  let error = null;
  let report = null;
  try {
    report = await vm.runInNewContext(source, context, { timeout: 15_000, filename: subjectPath });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    failed = message.startsWith('PROBE_FAIL:');
    if (!failed) throw err;
    error = message;
    report = context.engReport.step4_strictPermissionApproval;
  }
  return { name, report, failed, error, fixture };
}

// A: late card 66s; positive chain passes
const A = await runCase('A-late-card', (f) => {
  f.schedulePermission(66_000, { requestId: 'perm_A', runId: 'run_A', outcome: { mode: 'approve', delay: 300 } });
  f.scheduleStopRemoved(67_000);
  f.scheduleAgentMessage(67_500, { runId: 'run_A', content: 'The command printed exactly: 123456' });
});
console.log('A late card:', JSON.stringify({ failed: A.failed, report: A.report, clicks: A.fixture.clicks }));
assert.equal(A.failed, false, `A must pass; got ${A.error}`);
assert.equal(A.report.step4FreshChannel, true);
assert.equal(A.report.step4BaselineReady, true);
assert.equal(A.report.permCardAppeared, true);
assert.equal(A.report.boundPermissionId, 'perm_A');
assert.equal(A.report.boundCardRequestId, 'perm_A');
assert.equal(A.report.cardRequestMatch, true);
assert.equal(A.report.boundRunId, 'run_A');
assert.equal(A.report.boundFirstRunAfterMsg, 'run_A');
assert.equal(A.report.resolveHttpStatus, 200);
assert.equal(A.report.resolveBody.requestId, 'perm_A');
assert.equal(A.report.resolveBoundOk, true);
assert.equal(A.report.resolveRequestCount, 1);
assert.equal(A.report.resolveResponseCount, 1);
assert.equal(A.report.resolveUnsettledCount, 0);
assert.equal(A.report.resolveInvalidCount, 0);
assert.equal(typeof A.report.boundStep4UserMsgCreatedAt, 'string');
assert.equal(A.report.runAttributionOk, true);
assert.equal(A.report.completedWithinDeadline, true);
assert.equal(A.report.containsExpectedOutput, true);
assert.equal(A.report.bindingFailure, null);
assert.equal(A.fixture.clicks.length, 1);
assert.equal(A.fixture.screenshots.length >= 1, true);
assert.ok(A.fixture.screenshots.every((s) => s.cardVisible));
assert.equal(A.report.finalReplySnippet, 'The command printed exactly: 123456');
A.fixture.cleanup();

// B: tool-free no permission -> honest fail
const B = await runCase('B-tool-free', (f) => {
  f.scheduleStopRemoved(2_800);
  f.scheduleAgentMessage(3_000, { runId: 'run_toolfree', content: 'The command printed exactly: 123456' });
});
console.log('B tool-free:', JSON.stringify({ failed: B.failed, report: B.report, clicks: B.fixture.clicks }));
assert.equal(B.failed, true, 'B must fail honestly without permission');
assert.equal(B.report.permCardAppeared, false);
assert.equal(B.report.resolveHttpStatus, null);
assert.equal(B.report.resolveBoundOk, false);
assert.equal(B.report.completedWithinDeadline, false);
assert.equal(B.fixture.clicks.length, 0);
assert.equal(B.fixture.screenshots.length, 0);
assert.equal(B.fixture.requests.length, 0);
B.fixture.cleanup();

// C: unrelated 200 must not mask target 500
const C = await runCase('C-two-requests-target-500', (f) => {
  f.schedulePermission(1_000, { requestId: 'perm_other', runId: 'run_other', outcome: { mode: 'approve', delay: 200 } });
  f.schedulePermission(1_500, { requestId: 'perm_target', runId: 'run_A', outcome: { mode: 'http500', delay: 200 } });
  f.scheduleStopRemoved(6_000);
  f.scheduleAgentMessage(6_500, { runId: 'run_A', content: 'The command printed 123456' });
});
console.log('C two requests target 500:', JSON.stringify({ failed: C.failed, report: C.report, clicks: C.fixture.clicks }));
assert.equal(C.failed, true);
assert.equal(C.report.permCardAppeared, true);
assert.equal(C.report.completedWithinDeadline, false);
assert.equal(C.report.resolveBoundOk, false);
assert.ok(typeof C.report.bindingFailure === 'string' && C.report.bindingFailure.includes('resolve response invalid/not bound'));
assert.equal(C.fixture.clicks.length, 2);
assert.ok(C.fixture.events.some((e) => e.status === 200 && e.body?.requestId === 'perm_other'));
assert.ok(C.fixture.events.some((e) => e.status === 500 && e.path.endsWith('/perm_target/resolve')));
C.fixture.cleanup();

// D: stale unknown-run decoy message must not be taken as bound reply
const D = await runCase('D-stale-unknown-run-message', (f) => {
  f.schedulePermission(2_000, { requestId: 'perm_D', runId: 'run_D', outcome: { mode: 'approve', delay: 200 } });
  f.scheduleStopRemoved(2_500);
  f.scheduleAgentMessage(2_600, { runId: 'run_late_old_unknown', content: 'STALE_OLD_RUN_WITH_123456' });
  f.scheduleAgentMessage(4_500, { runId: 'run_D', content: 'BOUND_RUN_OUTPUT_123456' });
});
console.log('D stale old-run msg:', JSON.stringify({ failed: D.failed, report: D.report, clicks: D.fixture.clicks }));
assert.equal(D.failed, false, `D must pass only after bound run reply; got ${D.error}`);
assert.equal(D.report.boundRunId, 'run_D');
assert.equal(D.report.completedWithinDeadline, true);
assert.ok(D.report.finalReplySnippet.includes('BOUND_RUN_OUTPUT_123456'), `got ${D.report.finalReplySnippet}`);
assert.equal(D.report.finalReplySnippet.includes('STALE_OLD_RUN'), false);
D.fixture.cleanup();

// E: HTTP 200 wrong body requestId must fail
const E = await runCase('E-resolve-200-wrong-body', (f) => {
  f.schedulePermission(1_500, { requestId: 'perm_E', runId: 'run_E', outcome: { mode: 'wrongBody', delay: 200 } });
  f.scheduleStopRemoved(4_000);
  f.scheduleAgentMessage(4_500, { runId: 'run_E', content: 'The command printed 123456' });
});
console.log('E wrong-body resolve:', JSON.stringify({ failed: E.failed, report: E.report, clicks: E.fixture.clicks }));
assert.equal(E.failed, true);
assert.equal(E.report.resolveBoundOk, false);
assert.equal(E.report.completedWithinDeadline, false);
assert.ok(typeof E.report.bindingFailure === 'string' && E.report.bindingFailure.includes('resolve response invalid/not bound'));
assert.equal(E.fixture.clicks.length, 1);
E.fixture.cleanup();

// F: pre-existing old-run pending permission BEFORE Step 4 + old-run event/reply AFTER -> must fail
const F = await runCase('F-preexisting-old-pending-run', (f) => {
  f.preloadPendingPermission({ requestId: 'perm_F_old', runId: 'run_old_F' });
  f.scheduleWsRun(400, 'run_old_F', 'running');
  f.scheduleStopRemoved(1_000);
  f.scheduleAgentMessage(1_200, { runId: 'run_old_F', content: 'OLD_RUN_OUTPUT_123456' });
});
console.log('F preexisting old pending:', JSON.stringify({ failed: F.failed, report: F.report, clicks: F.fixture.clicks }));
assert.equal(F.failed, true, 'F must fail: old pending permission predates Step 4');
assert.equal(F.report.step4BaselineReady, false);
assert.equal(F.report.completedWithinDeadline, false);
assert.equal(F.report.permCardAppeared, false);
assert.ok(typeof F.report.bindingFailure === 'string' && F.report.bindingFailure.includes('baseline not idle'));
assert.equal(F.fixture.clicks.length, 0, 'F must never click an old-run card');
F.fixture.cleanup();

// G: same requestId old 200 BEFORE click + current click 500 -> must fail via requestSeq binding
const G = await runCase('G-old-same-id-200-masks-new-500', (f) => {
  f.addHistoricalResolveEvent(1_600, { requestId: 'perm_G', status: 200 });
  f.schedulePermission(1_500, { requestId: 'perm_G', runId: 'run_G', outcome: { mode: 'http500', delay: 200 } });
  f.scheduleStopRemoved(4_500);
  f.scheduleAgentMessage(5_000, { runId: 'run_G', content: 'The command printed 123456' });
});
console.log('G old same-id 200 + new 500:', JSON.stringify({ failed: G.failed, report: G.report, clicks: G.fixture.clicks }));
assert.equal(G.failed, true, 'G must fail: old pre-click 200 must not mask current 500');
assert.equal(G.report.resolveBoundOk, false);
assert.equal(G.report.completedWithinDeadline, false);
assert.ok(typeof G.report.bindingFailure === 'string' && G.report.bindingFailure.includes('resolve response invalid/not bound'));
assert.equal(G.fixture.clicks.length, 1);
assert.ok(G.fixture.events.some((e) => e.status === 200 && e.body?.requestId === 'perm_G'));
assert.ok(G.fixture.events.some((e) => e.status === 500 && e.path.endsWith('/perm_G/resolve') && e.requestSeq === G.fixture.clicks[0].requestSeq));
G.fixture.cleanup();

// H: duplicate resolve — first 200 approved, second delayed 500 before completion -> must fail
const H = await runCase('H-duplicate-resolve-delayed-500', (f) => {
  f.schedulePermission(1_500, { requestId: 'perm_H', runId: 'run_H', outcome: { mode: 'duplicate', delay: 300, delay2: 1_200 } });
  f.scheduleStopRemoved(6_000);
  f.scheduleAgentMessage(6_500, { runId: 'run_H', content: 'OUTPUT_123456' });
});
console.log('H duplicate resolve:', JSON.stringify({ failed: H.failed, report: H.report, clicks: H.fixture.clicks }));
assert.equal(H.failed, true, 'H must fail on delayed duplicate 500');
assert.equal(H.report.resolveBoundOk, false);
assert.equal(H.report.completedWithinDeadline, false);
assert.ok(typeof H.report.bindingFailure === 'string' && H.report.bindingFailure.includes('resolve response invalid/not bound'));
assert.equal(H.fixture.clicks.length, 1);
assert.ok(H.fixture.events.some((e) => e.status === 200 && e.body?.requestId === 'perm_H'));
assert.ok(H.fixture.events.some((e) => e.status === 500 && e.requestSeq === H.fixture.clicks[0].requestSeq + 1));
H.fixture.cleanup();

// I: non-fresh channel (prior message history before Step 4) -> baseline isolation gate must fail, zero clicks
const I = await runCase('I-non-fresh-channel-history', (f) => {
  f.preloadMessageBeforeStep4('OLD_HISTORY_MESSAGE_BEFORE_STEP4');
  f.schedulePermission(2_000, { requestId: 'perm_I', runId: 'run_I', outcome: { mode: 'approve', delay: 200 } });
  f.scheduleStopRemoved(4_000);
  f.scheduleAgentMessage(4_500, { runId: 'run_I', content: 'OUTPUT_123456' });
});
console.log('I non-fresh channel:', JSON.stringify({ failed: I.failed, report: I.report, clicks: I.fixture.clicks }));
assert.equal(I.failed, true, 'I must fail fresh-channel isolation gate');
assert.equal(I.report.step4FreshChannel, false);
assert.equal(I.report.step4BaselineReady, false);
assert.equal(I.report.completedWithinDeadline, false);
assert.ok(typeof I.report.bindingFailure === 'string' && I.report.bindingFailure.includes('baseline not idle'));
assert.equal(I.fixture.clicks.length, 0);
I.fixture.cleanup();

// J: duplicate resolve request registered at click, first 200, second response never arrives before turn idle/grace -> MUST fail closed
const J = await runCase('J-duplicate-inflight-unanswered', (f) => {
  f.schedulePermission(1_500, { requestId: 'perm_J', runId: 'run_J', outcome: { mode: 'duplicateInflight', delay: 300, delay2: 1_000_000_000 } });
  f.scheduleStopRemoved(6_000);
  f.scheduleAgentMessage(6_500, { runId: 'run_J', content: 'OUTPUT_123456' });
});
console.log('J duplicate inflight:', JSON.stringify({ failed: J.failed, report: J.report, clicks: J.fixture.clicks }));
assert.equal(J.failed, true, 'J must fail closed on unanswered duplicate resolve request');
assert.equal(J.report.resolveBoundOk, false);
assert.equal(J.report.completedWithinDeadline, false);
assert.equal(J.report.resolveRequestCount, 2);
assert.equal(J.report.resolveResponseCount, 1);
assert.equal(J.report.resolveUnsettledCount, 1);
assert.ok(typeof J.report.bindingFailure === 'string' && (J.report.bindingFailure.includes('unsettled') || J.report.bindingFailure.includes('final resolve verification failed')));
assert.equal(J.fixture.clicks.length, 1);
J.fixture.cleanup();

console.log('O4 STEP4 WAIT HARNESS PASSED (10 deterministic cases: A/B/C/D/E/F/G/H/I/J)');
console.log(JSON.stringify({ subject: subjectRel }, null, 2));
