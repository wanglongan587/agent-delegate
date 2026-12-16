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
  const resolveRequestLog = [];
  const apiCalls = [];
  const screenshots = [];
  const clicks = [];
  const timers = [];
  const requests = [];
  const cardsById = new Map();
  const messages = [
    { id: 1, senderType: 'agent', content: 'OLD_TUTORIAL_REPLY_WITHOUT_EXPECTED_TOKEN', metadata: { runId: 'run_old_step3' }, createdAt: new Date(epoch - 60_000).toISOString() },
  ];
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
    resolveRequestLog.push({ path: resolvePath, at: fakeNow() });
    clicks.push({ requestId: request.requestId, requestSeq: seq, t: fakeNow() });
    primary.disabled = true;
    const outcome = request._outcome ?? { mode: 'approve', delay: 300 };
    if (outcome.mode === 'approve') {
      at(outcome.delay ?? 300, () => {
        request.status = 'approved';
        request.decision = 'allow_once';
        request.resolvedAt = new Date(fakeNow()).toISOString();
        card.removed = true;
        events.push({ method: 'POST', path: resolvePath, status: 200, body: { requestId: request.requestId, decision: 'allow_once', status: 'approved' }, requestSeq: seq, t: fakeNow() });
      });
    } else if (outcome.mode === 'duplicate') {
 const seq2=resolveRequestLog.length; resolveRequestLog.push({path:resolvePath,at:fakeNow()});
 at(200,()=>{request.status='approved';card.removed=true;events.push({method:'POST',path:resolvePath,status:200,body:{requestId:request.requestId,decision:'allow_once',status:'approved'},requestSeq:seq});});
 at(2500,()=>events.push({method:'POST',path:resolvePath,status:500,body:{code:'INTERNAL'},requestSeq:seq2}));
 } else if (outcome.mode === 'http500') {
      at(outcome.delay ?? 300, () => {
        events.push({ method: 'POST', path: resolvePath, status: 500, body: { code: 'INTERNAL', message: 'resolve failed' }, requestSeq: seq, t: fakeNow() });
      });
    } else if (outcome.mode === 'wrongBody') {
      at(outcome.delay ?? 300, () => {
        events.push({ method: 'POST', path: resolvePath, status: 200, body: { requestId: 'perm_wrong_request', decision: 'allow_once', status: 'approved' }, requestSeq: seq, t: fakeNow() });
      });
    } else if (outcome.mode === 'noResponse') {
      // no response event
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
      resolveRequestLog.push({ path: resolvePath, at: fakeNow(), historical: true });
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

const X = await runCase('duplicate-delayed-500', f => {
 f.schedulePermission(1500,{requestId:'perm_dup',runId:'run_dup',outcome:{mode:'duplicate'}});
 f.scheduleStopRemoved(6000); f.scheduleAgentMessage(6500,{runId:'run_dup',content:'OUTPUT_123456'});
});
console.log(JSON.stringify({failed:X.failed,report:X.report,events:X.fixture.events,clicks:X.fixture.clicks})); X.fixture.cleanup();
assert.equal(X.failed,true,'delayed duplicate 500 must fail');