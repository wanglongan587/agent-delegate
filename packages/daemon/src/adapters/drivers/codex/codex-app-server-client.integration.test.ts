import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import {
  CODEX_APP_SERVER_APPROVAL_METHOD,
  CODEX_APP_SERVER_METHOD_INITIALIZE,
  CodexAppServerClient,
  normalizeRateLimitsWire,
  toQuotaSnapshot,
} from './codex-app-server-client.js';
import { CODEX_APP_SERVER_MCP_ELICITATION_METHOD } from './codex-approval-parser.js';
import { JsonRpcRequestError } from './jsonrpc-lines.js';
import {
  FAKE_CODEX,
  waitForCondition,
  writeFallbackWrapper,
  createLiveHarnessWith,
  type HarnessOptions as LiveHarnessOptions,
} from '@agent-delegate/test-kit';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { type SessionOverlayOptions } from '../../git-overlay/types.js';
import { ProcessSupervisor } from '../../supervisor/index.js';
import { PermissionBroker } from '../core/permission-broker.js';

function createLiveHarness(prefix: string, opts?: LiveHarnessOptions) {
  return createLiveHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createMounter: (args) => {
        const mounterOptions: SessionOverlayOptions = args;
        return { mounter: new SessionOverlay(mounterOptions), mounterOptions };
      },
      createBroker: (repository) => new PermissionBroker({ repository }),
    },
    prefix,
    opts,
  );
}
type LiveHarness = ReturnType<typeof createLiveHarness>;

function makeClient(
  h: LiveHarness,
  overrides?: {
    binary?: string;
    runId?: string;
    onNotification?: (
      n: { method: string; params: Record<string, unknown> },
      f: StdoutLineFrame,
    ) => void;
    onServerRequest?: (r: {
      id: string | number;
      method: string;
      params: Record<string, unknown>;
    }) => void;
    initializeTimeoutMs?: number;
  },
): CodexAppServerClient {
  return new CodexAppServerClient({
    supervisor: h.supervisor,
    // Harness-unique runId: supervisor log dirs and — on the `auto`/systemd backend — transient
    // unit names derive from it, so it must never be a fixed literal shared across suites.
    runId: overrides?.runId ?? h.runId('run_crpc_1'),
    binary: overrides?.binary ?? FAKE_CODEX,
    cwd: h.repoDir,
    env: h.env,
    initializeTimeoutMs: overrides?.initializeTimeoutMs ?? 10_000,
    requestTimeoutMs: 10_000,
    onNotification: overrides?.onNotification ?? (() => {}),
    onServerRequest: overrides?.onServerRequest ?? (() => {}),
  });
}

/** Counts ref'd `Timeout` handles in this event loop (L6 leak assertions). */
function refdTimeoutCount(): number {
  return process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
}

describe('CodexAppServerClient (live fake-codex)', () => {
  it(
    'initialize -> thread/start -> turn/start -> notifications -> rateLimits -> resume -> close (exit 0)',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-client-');
      try {
        const methods: string[] = [];
        const client = makeClient(h, { onNotification: (n) => methods.push(n.method) });
        const init = await client.start();
        assert.equal(init.serverName, 'fake-codex-app-server');
        assert.equal(init.serverVersion, '0.42.0');
        assert.equal(init.supportsApprovals, true);
        assert.equal(init.supportsRateLimits, true);

        const thread = await client.startThread({ cwd: h.repoDir, model: 'gpt-5-codex' });
        assert.match(thread.threadId, /^codex_thr_/);
        assert.equal(thread.resumed, false);

        const turn = await client.startTurn({
          threadId: thread.threadId,
          prompt: '[scenario:happy-chat] hello',
        });
        assert.equal(turn.threadId, thread.threadId);
        assert.match(turn.turnId, /^turn_/);
        await waitForCondition(() => methods.includes('turn/completed'), 8000);

        const quota = await client.readRateLimits();
        assert.equal(quota.ordinaryUsageAllowed, true);
        assert.equal(quota.primary?.usedPercent, 24);
        assert.equal(quota.secondary?.usedPercent, 12);
        assert.equal(quota.rateLimitReachedType, null);

        const resumed = await client.resumeThread({ threadId: thread.threadId, cwd: h.repoDir });
        assert.equal(resumed.threadId, thread.threadId);
        assert.equal(resumed.resumed, true);

        await client.idle();
        await client.close(2000);
        assert.equal(client.isDisposed, true);
        assert.equal(client.exit?.exitCode, 0);
        await client.close(2000);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'surfaces server approval requests, answers accept, and interrupts a hanging turn',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-client-perm-');
      try {
        let approvalId: string | number | null = null;
        let command = '';
        const terminals: string[] = [];
        const client = makeClient(h, {
          onNotification: (n) => {
            if (n.method === 'turn/completed') {
              const turn = n.params['turn'] as Record<string, unknown> | undefined;
              terminals.push(String(turn?.['status']));
            }
          },
          onServerRequest: (r) => {
            if (r.method === CODEX_APP_SERVER_APPROVAL_METHOD) {
              approvalId = r.id;
              command = String(r.params['command'] ?? '');
              void client.respondApproval(r.id, 'accept');
            }
          },
        });
        await client.start();
        const thread = await client.startThread({ cwd: h.repoDir });
        await client.startTurn({
          threadId: thread.threadId,
          prompt: '[scenario:permission-hang] push',
        });
        await waitForCondition(() => terminals.includes('completed'), 8000);
        assert.equal(approvalId, 'req_approval_1');
        assert.equal(command, 'git push origin main');

        const hangTurn = await client.startTurn({
          threadId: thread.threadId,
          prompt: '[scenario:hang] wait',
        });
        const interrupted = await client.interrupt({
          threadId: thread.threadId,
          turnId: hangTurn.turnId,
        });
        assert.equal(interrupted, true);
        await waitForCondition(() => terminals.includes('interrupted'), 8000);
        await client.close(2000);
        assert.equal(client.exit?.exitCode, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    "L6 regression: close() on an already-exited process leaves no ref'd grace Timeout behind",
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-client-timer-');
      try {
        // Baseline BEFORE the client exists: the harness/supervisor may legitimately hold
        // ref'd timers, so the assertion is "no Timeout above baseline", not "zero Timeout".
        const baseline = refdTimeoutCount();
        const terminals: string[] = [];
        const client = makeClient(h, {
          onNotification: (n) => {
            if (n.method === 'turn/completed') {
              const turn = n.params['turn'] as Record<string, unknown> | undefined;
              terminals.push(String(turn?.['status']));
            }
          },
        });
        await client.start();
        const thread = await client.startThread({ cwd: h.repoDir });
        await client.startTurn({
          threadId: thread.threadId,
          prompt: '[scenario:happy-chat] hello',
        });
        await waitForCondition(() => terminals.includes('completed'), 8000);
        // Long grace so the leak is unambiguous: pre-fix, the grace timer that LOST the race
        // (the real exit won) is still ref'd after close() returns and holds the loop for the
        // full graceMs. A short settle lets the supervisor's own bounded timers drain first.
        await client.close(10_000);
        assert.equal(client.exit?.exitCode, 0);
        // Short settle for the supervisor's final async teardown (its own race timers are cleared
        // in finally-blocks, so nothing of its survives); the pre-fix grace is still alive here.
        await new Promise((r) => setTimeout(r, 50));
        const after = refdTimeoutCount();
        assert.ok(
          after <= baseline,
          `close() leaked a ref'd Timeout: baseline=${baseline} after=${after}`,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'initialize -32601 -> METHOD_NOT_FOUND; missing binary -> ENOENT surfaced and process reaped',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-client-err-');
      try {
        const wrapper = writeFallbackWrapper(
          `${h.tmp}/wrappers`,
          'fake-codex-32601-only',
          () => `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: initialize' } }) + '\\n');
  }
});
`,
          FAKE_CODEX,
        );
        const client = makeClient(h, { binary: wrapper, runId: h.runId('run_crpc_32601') });
        await assert.rejects(
          client.start(),
          (err: unknown) => err instanceof JsonRpcRequestError && err.code === 'METHOD_NOT_FOUND',
        );
        await client.kill();
        assert.equal(h.supervisor.activeCount, 0);

        // Missing binary: on `process_group` this is spawn ENOENT; on the Linux
        // `subreaper` backend the wrapper exits 127 and initialize fails with
        // TRANSPORT_CLOSED/TIMEOUT. Either way start() must reject and kill() must reap.
        const missing = makeClient(h, {
          binary: `${h.tmp}/nope/codex`,
          runId: h.runId('run_crpc_missing'),
        });
        await assert.rejects(missing.start(), (err: unknown) => err instanceof Error);
        await missing.kill();
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'initialize TIMEOUT is reported as JsonRpcRequestError TIMEOUT (never hangs)',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-client-timeout-');
      try {
        const wrapper = writeFallbackWrapper(
          `${h.tmp}/wrappers`,
          'fake-codex-silent',
          () => `
setInterval(() => {}, 1000);
`,
          FAKE_CODEX,
        );
        const client = makeClient(h, {
          binary: wrapper,
          runId: h.runId('run_crpc_timeout'),
          initializeTimeoutMs: 300,
        });
        await assert.rejects(
          client.start(),
          (err: unknown) => err instanceof JsonRpcRequestError && err.code === 'TIMEOUT',
        );
        await client.kill();
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('codex rate-limit wire helpers (pure)', () => {
  it('normalizes both wire layouts and converts epoch-second resetsAt to ISO', () => {
    const byLimit = normalizeRateLimitsWire({
      ordinaryUsageAllowed: false,
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: 1_764_300_000 },
          secondary: null,
          rateLimitReachedType: 'primary',
        },
      },
    });
    assert.deepEqual(byLimit, {
      ordinaryUsageAllowed: false,
      primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: 1_764_300_000 },
      secondary: null,
      rateLimitReachedType: 'primary',
    });
    const legacy = normalizeRateLimitsWire({
      ordinaryUsageAllowed: true,
      rateLimits: {
        primary: { usedPercent: 24, windowDurationMins: 300, resetsAt: 1_764_300_000 },
        secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1_764_645_600 },
      },
    });
    assert.equal(legacy.primary?.usedPercent, 24);
    assert.equal(legacy.secondary?.usedPercent, 12);

    const snap = toQuotaSnapshot('codex', legacy, '2026-01-01T00:00:00.000Z');
    assert.equal(snap.adapterId, 'codex');
    assert.equal(snap.primary?.resetsAt, new Date(1_764_300_000 * 1000).toISOString());
    assert.equal(snap.blocked, undefined);
    const blockedSnap = toQuotaSnapshot('codex', byLimit, '2026-01-01T00:00:00.000Z');
    assert.equal(blockedSnap.blocked, true);
    assert.match(blockedSnap.blockedReason ?? '', /primary/);
  });

  it('tolerates missing/odd wire shapes and preserves ordinaryUsageAllowed: null parity (AUD-P1-12)', () => {
    assert.deepEqual(normalizeRateLimitsWire(null), {
      ordinaryUsageAllowed: null,
      primary: null,
      secondary: null,
      rateLimitReachedType: null,
    });
    assert.deepEqual(normalizeRateLimitsWire({ primary: 'x' }), {
      ordinaryUsageAllowed: null,
      primary: null,
      secondary: null,
      rateLimitReachedType: null,
    });
    assert.equal(CODEX_APP_SERVER_METHOD_INITIALIZE, 'initialize');

    const nullAllowed = normalizeRateLimitsWire({
      rateLimitsByLimitId: {
        codex: {
          ordinaryUsageAllowed: null,
          primary: { used_percent: 24, window_duration_mins: 300, resets_at: 1_764_300_000 },
          secondary: null,
          rateLimitReachedType: null,
        },
      },
    });
    assert.equal(nullAllowed.ordinaryUsageAllowed, null);
    const okSnap = toQuotaSnapshot('codex', nullAllowed, '2026-01-01T00:00:00.000Z');
    assert.equal(okSnap.blocked, undefined);
    assert.equal(okSnap.recommendedMaxParallel, 4);

    const highUsage = normalizeRateLimitsWire({
      rateLimitsByLimitId: {
        codex: {
          primary: { usedPercent: 98, windowDurationMins: 300, resetsAt: 1_764_300_000 },
        },
      },
    });
    const highSnap = toQuotaSnapshot('codex', highUsage, '2026-01-01T00:00:00.000Z');
    assert.equal(highSnap.blocked, true);

    const explicitFalse = normalizeRateLimitsWire({
      rateLimitsByLimitId: {
        codex: {
          ordinary_usage_allowed: false,
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_764_300_000 },
        },
      },
    });
    assert.equal(explicitFalse.ordinaryUsageAllowed, false);
    assert.equal(toQuotaSnapshot('codex', explicitFalse, '2026-01-01T00:00:00.000Z').blocked, true);
  });

  it(
    'AUD-P0-01 & AUD-P0-03: startTurn reads turn.id without top-level turnId and thread/* accepts approvalPolicy/sandbox',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-turn-id-');
      try {
        const wrapper = writeFallbackWrapper(
          `${h.tmp}/wrappers`,
          'fake-codex-turn-id',
          () => `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (!msg || msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'w', version: '1' }, capabilities: {} } }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_only', approvalPolicy: msg.params.approvalPolicy, sandbox: msg.params.sandbox } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    if (msg.params.threadId === 'thr_empty_turn') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: {} } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_nested_1', status: 'inProgress' } } }) + '\\n');
    }
  }
});
`,
          FAKE_CODEX,
        );
        const client = makeClient(h, { binary: wrapper, runId: h.runId('run_turn_nested') });
        await client.start();
        const thr = await client.startThread({
          cwd: h.repoDir,
          approvalPolicy: 'on-request',
          sandbox: 'read-only',
        });
        assert.equal(thr.threadId, 'thr_only');
        const turn = await client.startTurn({ threadId: thr.threadId, prompt: 'hi' });
        assert.equal(turn.turnId, 'turn_nested_1');
        assert.equal(turn.threadId, 'thr_only');
        await assert.rejects(
          () => client.startTurn({ threadId: 'thr_empty_turn', prompt: 'hi' }),
          (err: unknown) => err instanceof JsonRpcRequestError && err.code === 'INVALID_RESPONSE',
        );
        await client.kill();
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AD-08: respondMcpElicitation sends { action, content, _meta } for mcpServer/elicitation/request',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-elicit-client-');
      try {
        const wrapper = writeFallbackWrapper(
          `${h.tmp}/wrappers`,
          'fake-codex-elicit-client',
          () => `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (!msg) return;
  if (msg.id !== undefined && !msg.method) {
    if (msg.id === 42) {
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_e', turnId: 'turn_e', itemId: 'm1', delta: JSON.stringify(msg.result) } });
      send({ method: 'turn/completed', params: { threadId: 'thr_e', turnId: 'turn_e', turn: { id: 'turn_e', status: 'completed' } } });
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'w', version: '0.174.0' }, capabilities: {} } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thr_e' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn_e', status: 'inProgress' } } });
    send({
      id: 42,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thr_e',
        turnId: 'turn_e',
        serverName: 'agent-delegate',
        environmentId: null,
        mode: 'form',
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'propose_plan' },
        message: 'Allow?',
        requestedSchema: { type: 'object', properties: {} },
      },
    });
  }
});
`,
          FAKE_CODEX,
        );
        const deltas: string[] = [];
        const terminals: string[] = [];
        const client = makeClient(h, {
          binary: wrapper,
          runId: h.runId('run_elicit_client'),
          onNotification: (n) => {
            if (n.method === 'item/agentMessage/delta') {
              deltas.push(String(n.params['delta'] ?? ''));
            } else if (n.method === 'turn/completed') {
              const turn = n.params['turn'] as Record<string, unknown> | undefined;
              terminals.push(String(turn?.['status']));
            }
          },
          onServerRequest: (r) => {
            if (r.method === CODEX_APP_SERVER_MCP_ELICITATION_METHOD) {
              void client.respondMcpElicitation(r.id, {
                action: 'accept',
                content: {},
                _meta: { persist: 'session' },
              });
            }
          },
        });
        await client.start();
        const thr = await client.startThread({ cwd: h.repoDir });
        await client.startTurn({ threadId: thr.threadId, prompt: 'plan' });
        await waitForCondition(() => terminals.includes('completed'), 8000);
        assert.deepEqual(JSON.parse(deltas[0]!), {
          action: 'accept',
          content: {},
          _meta: { persist: 'session' },
        });
        await client.kill();
      } finally {
        await h.cleanup();
      }
    },
  );
});
