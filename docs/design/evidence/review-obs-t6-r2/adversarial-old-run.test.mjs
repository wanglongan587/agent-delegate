// O4 · deterministic red/green harness for Step 4 probe binding & correlation.
// No real CLI, daemon, browser or network. Fake 200x clock accelerates long waits.
// The subject is the probe's own Step 4 source block; only input boundary (Enter)
// and simulated DOM/API/WS boundaries are replaced.
//
// Usage (repo root):
//   node docs/design/evidence/ui-obs-t6/o4-step4-wait.test.mjs r1/probe-f11-ui-real-engines.mjs   (old: expect red/exit1)
//   node docs/design/evidence/ui-obs-t6/o4-step4-wait.test.mjs probe-f11-ui-real-engines.mjs        (fixed: exit0)
//
// Fixed-probe contract:
//   A  late permission card at 66s -> pass only via bound card/request/resolve/run reply
//   B  genuine tool-free completion, no permission -> honest fail, zero clicks/resolves/screenshots
//   C  two pending requests; unrelated request 200-approved, target request 500 -> MUST fail
//   D  stale unknown-run agent message containing 123456 arrives after user msg, before bound
//      run's final reply -> final reply MUST come from bound run, not stale message
//   E  target resolve returns HTTP 200 but body requestId mismatch -> MUST fail
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.resolve('docs/design/evidence/ui-obs-t6');
const subjectRel = process.argv[2] ?? 'r1/probe-f11-ui-real-engines.mjs';
const subjectPath = path.resolve(here, subjectRel);
assert.ok(fs.existsSync(subjectPath), `Missing probe copy: ${subjectPath}`);
const original = fs.readFileSync(subjectPath, 'utf8');
const startMarker = '    // -----------------------------------------------------------------------\n    // Step 4:';
const endMarker = '\n  }\n} catch (err) {';
const start = original.indexOf(startMarker);
const end = original.indexOf(endMarker, start);
assert.ok(start > 0 && end > start, 'Step 4 source markers must exist in the probe');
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
  const apiCalls = [];
  const screenshots = [];
  const clicks = [];
  const timers = [];
  const requests = [];
  const cardsById = new Map();
  const messages = [
    { id: 1, senderType: 'agent', content: 'OLD_TUTORIAL_REPLY_WITHOUT_EXPECTED_TOKEN', metadata: { runId: 'run_old_step3' }, createdAt: new Date(epoch).toISOString() },
  ];
  const stop = { visible: false, removed: false };
  let step4StartedAt = null;
  let permissionSeq = 0;

  const at = (fakeMs, fn) => { timers.push(setTimeout(fn, fakeMs / SPEED)); return fakeMs; };
  const pushWsRun = (runId, status) => {
    wsEvents.push({
      event_type: `run.${status}`,
      channel_id: CHANNEL_ID,
      run_id: runId,
      payload: { runId, sessionId: 'ses_o4_fixture', adapterId: 'claude-code', status },
    });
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
      createdAt: new Date(fakeNow()).toISOString(),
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
    pushWsRun(request.runId, 'running');
    return { request, card };
  }

  function onPrimaryClick(request, card) {
    const primary = card.primary;
    if (primary.disabled || card.removed) throw new Error('button disabled');
    clicks.push({ requestId: request.requestId, t: fakeNow() });
    primary.disabled = true;
    const outcome = request._outcome ?? { mode: 'approve', delay: 300 };
    const resolvePath = `/api/permissions/${request.requestId}/resolve`;
    if (outcome.mode === 'approve') {
      at(outcome.delay ?? 300, () => {
        request.status = 'approved';
        request.decision = 'allow_once';
        request.resolvedAt = new Date(fakeNow()).toISOString();
        card.removed = true;
        events.push({ method: 'POST', path: resolvePath, status: 200, body: { requestId: request.requestId, decision: 'allow_once', status: 'approved' }, t: fakeNow() });
      });
    } else if (outcome.mode === 'http500') {
      at(outcome.delay ?? 300, () => {
        events.push({ method: 'POST', path: resolvePath, status: 500, body: { code: 'INTERNAL', message: 'resolve failed' }, t: fakeNow() });
      });
    } else if (outcome.mode === 'wrongBody') {
      at(outcome.delay ?? 300, () => {
        events.push({ method: 'POST', path: resolvePath, status: 200, body: { requestId: 'perm_wrong_request', decision: 'allow_once', status: 'approved' }, t: fakeNow() });
      });
    } else if (outcome.mode === 'noResponse') {
      // Simulate missing /resolve response: no event, card stays.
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
        return {
          async isVisible() { return stop.visible && !stop.removed; },
          async press() {},
        };
      }
      if (selector === '.perm-surface' || selector === '.inline-approval-card') {
        const firstCard = [...cardsById.values()].find((c) => !c.removed) ?? [...cardsById.values()][0] ?? null;
        return cardLocator(firstCard);
      }
      const m = /^\.perm-surface\[data-request-id="([^"]+)"\]$/.exec(selector);
      if (m) return cardLocator(cardsById.get(m[1]) ?? null);
      return {
        async isVisible() { return false; },
        async press() {},
      };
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
    startStep4() {
      step4StartedAt = fakeNow();
      messages.push({ id: messages.length + 1, senderType: 'user', content: USER_PROMPT, metadata: {}, createdAt: new Date(fakeNow()).toISOString() });
      at(100, () => { stop.visible = true; });
    },
    prepareOldPending() {
      const old = createRequest({requestId: 'perm_old', runId: 'run_old'});
      old.request._outcome = {mode: 'approve', delay: 200};
      at(1000, () => pushWsRun('run_old', 'running'));
    },
    schedulePermission(fakeMs, spec) {
      let created = null;
      at(fakeMs, () => { created = createRequest(spec); created.request._outcome = spec.outcome ?? { mode: 'approve', delay: 300 }; });
      return () => created;
    },
    scheduleAgentMessage(fakeMs, { content, runId, senderType = 'agent' }) {
      at(fakeMs, () => {
        messages.push({ id: messages.length + 1, senderType, content, metadata: runId ? { runId } : {}, createdAt: new Date(fakeNow()).toISOString() });
      });
    },
    scheduleStopRemoved(fakeMs) { at(fakeMs, () => { stop.removed = true; }); },
    requests,
    clicks,
    screenshots,
    messages,
    get timing() { return { step4StartedAt, requests: apiCalls.length }; },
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
    networkEvents: fixture.events,
    wsEvents: fixture.wsEvents,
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

// ---------------- A: late permission card (66s) + bound resolve + bound run reply ----------------
const A = await runCase('late-permission-card', (f) => {
  f.schedulePermission(66_000, { requestId: 'perm_A', runId: 'run_A', outcome: { mode: 'approve', delay: 300 } });
  f.scheduleStopRemoved(67_000);
  f.scheduleAgentMessage(67_500, { runId: 'run_A', content: 'The command printed exactly: 123456' });
});
console.log('A late card:', JSON.stringify({ failed: A.failed, report: A.report, clicks: A.fixture.clicks }));
assert.equal(A.failed, false, `A must pass; got ${A.error}`);
assert.equal(A.report.permCardAppeared, true);
assert.equal(A.report.boundPermissionId, 'perm_A');
assert.equal(A.report.boundCardRequestId, 'perm_A');
assert.equal(A.report.cardRequestMatch, true);
assert.equal(A.report.boundRunId, 'run_A');
assert.equal(A.report.resolveHttpStatus, 200);
assert.equal(A.report.resolveBody.requestId, 'perm_A');
assert.equal(A.report.resolveBoundOk, true);
assert.equal(A.report.runAttributionOk, true);
assert.equal(A.report.completedWithinDeadline, true);
assert.equal(A.report.containsExpectedOutput, true);
assert.equal(A.fixture.clicks.length, 1);
assert.equal(A.fixture.screenshots.length >= 1, true);
assert.ok(A.fixture.screenshots.every((s) => s.cardVisible));
assert.equal(A.report.finalReplySnippet, 'The command printed exactly: 123456');
A.fixture.cleanup();

// ---------------- B: genuine tool-free completion (no permission ever) ----------------
const B = await runCase('tool-free-no-permission', (f) => {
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

// ---------------- C: unrelated 200 approval must NOT mask target request 500 ----------------
const C = await runCase('two-requests-target-500', (f) => {
  f.schedulePermission(1_000, { requestId: 'perm_other', runId: 'run_other', outcome: { mode: 'approve', delay: 200 } });
  f.schedulePermission(1_500, { requestId: 'perm_target', runId: 'run_A', outcome: { mode: 'http500', delay: 200 } });
  f.scheduleStopRemoved(6_000);
  f.scheduleAgentMessage(6_500, { runId: 'run_A', content: 'The command printed 123456' });
});
console.log('C two requests target 500:', JSON.stringify({ failed: C.failed, report: C.report, clicks: C.fixture.clicks }));
assert.equal(C.failed, true, 'C must fail when target request resolve is 500 even if another request got 200');
assert.equal(C.report.permCardAppeared, true);
assert.equal(C.report.completedWithinDeadline, false);
assert.equal(C.report.resolveBoundOk, false);
assert.ok(typeof C.report.bindingFailure === 'string' && C.report.bindingFailure.includes('resolve not bound/approved'));
assert.equal(C.fixture.clicks.length, 2);
assert.ok(C.fixture.events.some((e) => e.status === 200 && e.body?.requestId === 'perm_other'));
assert.ok(C.fixture.events.some((e) => e.status === 500 && e.path.endsWith('/perm_target/resolve')));
C.fixture.cleanup();

// ---------------- D: stale unknown-run reply must NOT be taken as bound run's final reply ----------------
const D = await runCase('stale-unknown-run-message', (f) => {
  f.schedulePermission(2_000, { requestId: 'perm_D', runId: 'run_D', outcome: { mode: 'approve', delay: 200 } });
  f.scheduleStopRemoved(2_500);
  // stale message from a prior run whose id was never in any baseline; contains 123456 decoy
  f.scheduleAgentMessage(2_600, { runId: 'run_late_old_unknown', content: 'STALE_OLD_RUN_WITH_123456' });
  // bound run's true final reply arrives later
  f.scheduleAgentMessage(4_500, { runId: 'run_D', content: 'BOUND_RUN_OUTPUT_123456' });
});
console.log('D stale old-run msg:', JSON.stringify({ failed: D.failed, report: D.report, clicks: D.fixture.clicks }));
assert.equal(D.failed, false, `D must pass only after bound run reply; got ${D.error}`);
assert.equal(D.report.boundRunId, 'run_D');
assert.equal(D.report.completedWithinDeadline, true);
assert.ok(D.report.finalReplySnippet.includes('BOUND_RUN_OUTPUT_123456'), `D final reply must be bound run's, got ${D.report.finalReplySnippet}`);
assert.equal(D.report.finalReplySnippet.includes('STALE_OLD_RUN'), false);
D.fixture.cleanup();

// ---------------- E: HTTP 200 with wrong body requestId must NOT pass ----------------
const E = await runCase('resolve-200-wrong-body', (f) => {
  f.schedulePermission(1_500, { requestId: 'perm_E', runId: 'run_E', outcome: { mode: 'wrongBody', delay: 200 } });
  f.scheduleStopRemoved(4_000);
  f.scheduleAgentMessage(4_500, { runId: 'run_E', content: 'The command printed 123456' });
});
console.log('E wrong-body resolve:', JSON.stringify({ failed: E.failed, report: E.report, clicks: E.fixture.clicks }));
assert.equal(E.failed, true, 'E must fail when 200 body requestId differs from clicked request');
assert.equal(E.report.resolveBoundOk, false);
assert.equal(E.report.completedWithinDeadline, false);
assert.ok(typeof E.report.bindingFailure === 'string' && E.report.bindingFailure.includes('resolve not bound/approved'));
assert.equal(E.fixture.clicks.length, 1);
E.fixture.cleanup();

console.log('O4 STEP4 WAIT HARNESS PASSED (5 deterministic cases: A/B/C/D/E)');
console.log(JSON.stringify({ subject: subjectRel }, null, 2));

// F: permission belongs to a run already pending before Step 4 input.
const F = await runCase('old-pending-prior-run', (f) => {
  f.prepareOldPending();
  f.scheduleStopRemoved(2500);
  f.scheduleAgentMessage(3000, {runId: 'run_old', content: 'OLD_RUN_OUTPUT_123456'});
});
console.log('F preexisting old run:', JSON.stringify({failed:F.failed, report:F.report, clicks:F.fixture.clicks}));
F.fixture.cleanup();
assert.equal(F.failed, true, 'F must fail: an old run event after the input does not prove ownership');