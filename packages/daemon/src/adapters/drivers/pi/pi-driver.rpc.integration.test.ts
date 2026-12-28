import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import {
  collect,
  isPidAlive,
  waitForCondition,
  createDriverHarnessWith,
  type HarnessOptions,
} from '@agent-delegate/test-kit';
import type { DriverTurnRequest, DriverTurnResult } from '../core/index.js';
import type { PiRpcCertification } from './pi-rpc-capability-probe.js';
import { PiDriver, type PiDriverOptions } from './pi-driver.js';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { ProcessSupervisor } from '../../supervisor/index.js';
import { PermissionBroker } from '../core/permission-broker.js';
import { McpPermissionServer } from '../core/mcp-permission-server.js';

function createHarness(prefix: string, opts?: HarnessOptions) {
  return createDriverHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createBroker: ({ repository, onPermissionRequested }) =>
        new PermissionBroker({
          repository,
          onEvent: (ev) => {
            if (ev.type === 'permission_requested') onPermissionRequested(ev.requestId);
          },
        }),
      createMounter: (args) => new SessionOverlay(args),
      createMcpServer: (args) => new McpPermissionServer(args),
    },
    prefix,
    opts,
  );
}
type Harness = Awaited<ReturnType<typeof createHarness>>;

const T = { timeout: 90_000 };
const CERT_OK: PiRpcCertification = {
  certified: true,
  mcpSupported: true,
  reasons: [],
  key: 'test-key',
  flags: { noContextFiles: true, noApprove: true, builtinMcp: true },
  version: 'fake',
  durationMs: 0,
};
const TIMEOUTS = {
  handshakeMs: 5_000,
  commandMs: 5_000,
  abortWaitMs: 300,
  exitWaitMs: 300,
  graceMs: 500,
};
const BOUND_MS = 15_000;
const ALLOWED_STDIN_TYPES = new Set([
  'get_state',
  'prompt',
  'clear_queue',
  'abort',
  'extension_ui_response',
]);

async function settleWithin<V>(p: Promise<V>, ms: number, label: string): Promise<V> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`settleWithin(${String(ms)}ms): ${label}`)), ms);
  });
  try {
    return await Promise.race([p, guard]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

interface Rig {
  readonly h: Harness;
  readonly driver: PiDriver;
  readonly stdinLog: string;
  readonly execLog: string;
  readonly spawnLog: string;
  readonly env: NodeJS.ProcessEnv;
  script(s: unknown): void;
  req(over?: Partial<DriverTurnRequest>): DriverTurnRequest;
  stdin(): Array<Record<string, unknown>>;
  execs(): Array<Record<string, unknown>>;
  spawns(): Array<Record<string, unknown>>;
  waitForPending(n: number): Promise<string>;
  cleanup(): Promise<void>;
}

function jsonl(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return { type: '__unparseable__', raw: l };
      }
    });
}

async function makeRig(
  opts: {
    withMounter?: boolean;
    certifier?: () => Promise<PiRpcCertification>;
    daemonEnv?: NodeJS.ProcessEnv;
    persistentSessionPool?: boolean;
    persistentIdleTtlMs?: number;
    rpcTimeouts?: Partial<typeof TIMEOUTS>;
    onProcessSpawned?: PiDriverOptions['onProcessSpawned'];
  } = {},
): Promise<Rig> {
  const h = await createHarness('ad-pi-rpc-');
  const scriptFile = path.join(h.tmp, 'rpc-script.json');
  const stdinLog = path.join(h.tmp, 'stdin.log');
  const execLog = path.join(h.tmp, 'exec.log');
  const spawnLog = path.join(h.tmp, 'spawn.log');
  const env: NodeJS.ProcessEnv = {
    ...h.env,
    FAKE_PI_RPC: '1',
    FAKE_PI_RPC_SCRIPT: scriptFile,
    FAKE_PI_STDIN_LOG: stdinLog,
    FAKE_PI_EXEC_LOG: execLog,
    FAKE_PI_SPAWN_LOG: spawnLog,
    PI_OFFLINE: '1',
  };
  const driver = new PiDriver({
    supervisor: h.supervisor,
    broker: h.broker,
    env: opts.daemonEnv ?? h.env,
    ...(opts.withMounter === true ? { mounter: h.mounter } : {}),
    ...(opts.persistentSessionPool !== undefined
      ? { persistentSessionPool: opts.persistentSessionPool }
      : {}),
    ...(opts.persistentIdleTtlMs !== undefined
      ? { persistentIdleTtlMs: opts.persistentIdleTtlMs }
      : {}),
    ...(opts.onProcessSpawned !== undefined ? { onProcessSpawned: opts.onProcessSpawned } : {}),
    rpcCertifier: opts.certifier ?? (async () => CERT_OK),
    rpcTimeouts: { ...TIMEOUTS, ...(opts.rpcTimeouts ?? {}) },
    assetDir: path.join(h.tmp, 'assets'),
  });
  fs.writeFileSync(scriptFile, JSON.stringify({ options: {}, turns: [{ steps: [] }] }));
  return {
    h,
    driver,
    stdinLog,
    execLog,
    spawnLog,
    env,
    script: (s) => fs.writeFileSync(scriptFile, JSON.stringify(s)),
    req: (over = {}) => ({
      runId: h.runId('run_rpc'),
      sessionId: 'sess_rpc',
      prompt: 'go',
      cwd: h.repoDir,
      sandboxDir: h.sandboxDir,
      env,
      trustMode: 'strict',
      ...over,
    }),
    stdin: () => jsonl(stdinLog),
    execs: () => jsonl(execLog),
    spawns: () => jsonl(spawnLog),
    async waitForPending(n: number): Promise<string> {
      await waitForCondition(() => h.pendingIds.length >= n, 15_000);
      return h.pendingIds[n - 1]!;
    },
    async cleanup() {
      await driver.disposeAll();
      await h.cleanup();
    },
  };
}

function terminals(events: readonly CanonicalAgentEvent[]): CanonicalAgentEvent[] {
  return events.filter((e) => e.type === 'turn_completed' || e.type === 'turn_failed');
}

function confirmedWrites(rig: Rig): number {
  return rig.stdin().filter((l) => l['type'] === 'extension_ui_response' && l['confirmed'] === true)
    .length;
}
function cancelledWrites(rig: Rig): number {
  return rig.stdin().filter((l) => l['type'] === 'extension_ui_response' && l['cancelled'] === true)
    .length;
}
function promptWrites(rig: Rig): number {
  return rig.stdin().filter((l) => l['type'] === 'prompt').length;
}

function startRun(rig: Rig, over: Partial<DriverTurnRequest> = {}) {
  const handle = rig.driver.startTurn(rig.req(over));
  const eventsP = collect(handle);
  return { handle, eventsP };
}

async function finishRun(
  rig: Rig,
  run: ReturnType<typeof startRun>,
): Promise<{ result: DriverTurnResult; events: CanonicalAgentEvent[] }> {
  const result = await settleWithin(run.handle.result, BOUND_MS, 'turn result');
  const events = await settleWithin(run.eventsP, BOUND_MS, 'turn events');
  assert.equal(rig.h.broker.pendingCount(), 0, 'no pending permission waiter after the turn');
  return { result, events };
}

function assertProcessGone(rig: Rig): void {
  for (const hnd of rig.h.supervisor.handles) {
    if (hnd.pid !== null) {
      assert.equal(isPidAlive(hnd.pid), false, `pid ${String(hnd.pid)} must be stopped`);
    }
  }
}

const bashTool = (id: string, marker: string, extra: Record<string, unknown> = {}) => ({
  type: 'tool',
  id,
  name: 'bash',
  args: { command: `echo ${id}` },
  effect: { writeFile: { path: marker, content: id } },
  ...extra,
});

describe('T01 deny / allow (fake-pi RPC, strict trust)', () => {
  it(
    'deny: X=0, tool end error, exactly one cancelled, run failed/permission_denied, bounded, process gone',
    T,
    async () => {
      const rig = await makeRig();
      try {
        const marker = path.join(rig.h.repoDir, 'deny-marker.txt');
        rig.script({ turns: [{ steps: [bashTool('call_1', marker)] }] });
        const run = startRun(rig);
        const id = await rig.waitForPending(1);
        rig.h.broker.resolve(id, 'deny');
        const { result, events } = await finishRun(rig, run);
        assert.equal(rig.execs().length, 0, 'X=0');
        assert.equal(fs.existsSync(marker), false);
        const fin = events.filter((e) => e.type === 'tool_call_finished');
        assert.equal(fin.length, 1);
        assert.equal(fin[0]!.type === 'tool_call_finished' && fin[0]!.isError, true);
        assert.equal(cancelledWrites(rig), 1);
        assert.equal(confirmedWrites(rig), 0);
        assert.equal(result.status, 'failed');
        assert.equal(result.policyFailureKind, 'permission_denied');
        assert.equal(result.executionMode, 'rpc-hook');
        assert.equal(terminals(events).length, 1);
        assertProcessGone(rig);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'allow control: X=1, side effect, exactly one confirmed, one terminal, completed',
    T,
    async () => {
      const rig = await makeRig();
      try {
        const marker = path.join(rig.h.repoDir, 'allow-marker.txt');
        rig.script({
          turns: [{ steps: [bashTool('call_1', marker), { type: 'text', text: 'done' }] }],
        });
        const run = startRun(rig);
        const id = await rig.waitForPending(1);
        rig.h.broker.resolve(id, 'allow_once');
        const { result, events } = await finishRun(rig, run);
        assert.equal(rig.execs().length, 1, 'X=1');
        assert.equal(fs.readFileSync(marker, 'utf8'), 'call_1');
        assert.equal(confirmedWrites(rig), 1);
        assert.equal(cancelledWrites(rig), 0);
        assert.equal(result.status, 'completed');
        assert.equal(result.executionMode, 'rpc-hook');
        assert.equal(result.text, 'done');
        assert.equal(result.nativeSessionId !== null, true);
        assert.equal(terminals(events).length, 1);
        assert.equal(events.filter((e) => e.type === 'usage_updated').length, 1);
        assert.equal(events[0]!.type, 'turn_started');
        assert.equal(events[events.length - 1]!.type, 'turn_completed');
        assertProcessGone(rig);
        // T19: only whitelisted wire types were ever written; no RPC bash.
        for (const l of rig.stdin()) {
          assert.ok(
            ALLOWED_STDIN_TYPES.has(String(l['type'])),
            `unexpected stdin type ${String(l['type'])}`,
          );
        }
        const raw = fs.readFileSync(result.logPath!, 'utf8');
        assert.equal(
          raw.includes(rig.h.daemonToken),
          false,
          'daemon token never reaches the raw log',
        );
      } finally {
        await rig.cleanup();
      }
    },
  );
});

describe('T02 same-batch siblings', () => {
  it(
    'user deny then allow: second call is NOT executed (X=0), run failed/permission_denied',
    T,
    async () => {
      const rig = await makeRig();
      try {
        const m1 = path.join(rig.h.repoDir, 'm1.txt');
        const m2 = path.join(rig.h.repoDir, 'm2.txt');
        rig.script({ turns: [{ steps: [bashTool('call_1', m1), bashTool('call_2', m2)] }] });
        const run = startRun(rig);
        rig.h.broker.resolve(await rig.waitForPending(1), 'deny');
        const { result } = await finishRun(rig, run);
        assert.equal(rig.execs().length, 0);
        assert.equal(fs.existsSync(m2), false);
        assert.equal(result.status, 'failed');
        assert.equal(result.policyFailureKind, 'permission_denied');
        assertProcessGone(rig);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'allow, allow: both execute (X=2), two sequential dialogs, one settled, completed',
    T,
    async () => {
      const rig = await makeRig();
      try {
        const m1 = path.join(rig.h.repoDir, 'a1.txt');
        const m2 = path.join(rig.h.repoDir, 'a2.txt');
        rig.script({ turns: [{ steps: [bashTool('call_1', m1), bashTool('call_2', m2)] }] });
        const run = startRun(rig);
        rig.h.broker.resolve(await rig.waitForPending(1), 'allow_once');
        rig.h.broker.resolve(await rig.waitForPending(2), 'allow_once');
        const { result } = await finishRun(rig, run);
        assert.equal(rig.execs().length, 2);
        assert.equal(confirmedWrites(rig), 2);
        assert.equal(result.status, 'completed');
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'policy hard deny (.git edit) then allow: sibling still executes, run completed',
    T,
    async () => {
      const rig = await makeRig();
      try {
        const m2 = path.join(rig.h.repoDir, 'sib.txt');
        rig.script({
          turns: [
            {
              steps: [
                {
                  type: 'tool',
                  id: 'call_1',
                  name: 'edit',
                  args: { path: '.git/config', oldText: 'a', newText: 'b' },
                },
                bashTool('call_2', m2),
              ],
            },
          ],
        });
        const run = startRun(rig);
        rig.h.broker.resolve(await rig.waitForPending(1), 'allow_once');
        const { result } = await finishRun(rig, run);
        assert.equal(rig.h.pendingIds.length, 1, 'policy deny created no broker row');
        assert.equal(rig.execs().length, 1);
        assert.equal(rig.execs()[0]!['toolCallId'], 'call_2');
        assert.equal(cancelledWrites(rig), 1);
        assert.equal(result.status, 'completed');
      } finally {
        await rig.cleanup();
      }
    },
  );
});

describe('R1 duplicate toolCallId (integration): dangerous second call never executes', () => {
  it('X=0 for the dangerous call, run failed (ambiguous), evicted', T, async () => {
    const rig = await makeRig();
    try {
      const danger = path.join(rig.h.repoDir, 'danger.txt');
      rig.script({
        turns: [
          {
            steps: [
              {
                type: 'tool',
                id: 'call_1',
                name: 'bash',
                args: { command: 'echo safe' },
                bg: true,
              },
              { type: 'delay', ms: 200 },
              {
                type: 'tool',
                id: 'call_1',
                name: 'bash',
                args: { command: 'rm -rf /' },
                effect: { writeFile: { path: danger, content: 'x' } },
              },
            ],
          },
        ],
      });
      const run = startRun(rig);
      await rig.waitForPending(1);
      const { result } = await finishRun(rig, run);
      assert.equal(rig.execs().length, 0, 'neither call executed');
      assert.equal(fs.existsSync(danger), false);
      assert.equal(result.status, 'failed');
      assert.ok(result.errorMessage?.includes('ambiguous duplicate toolCallId'));
      assert.equal(confirmedWrites(rig), 0);
      assertProcessGone(rig);
    } finally {
      await rig.cleanup();
    }
  });
});

describe('T09 ready / session gate / ungated', () => {
  it('no ready (extension not loaded): bounded failure, user prompt writes = 0', T, async () => {
    const rig = await makeRig();
    try {
      rig.script({ options: { skipExtensions: true }, turns: [{ steps: [] }] });
      const run = startRun(rig);
      const started = Date.now();
      const { result } = await settleWithin(
        (async () => {
          const r = await run.handle.result;
          return { result: r };
        })(),
        BOUND_MS,
        'no ready',
      ).then(async (r) => {
        await run.eventsP;
        return r;
      });
      assert.equal(result.status, 'failed');
      assert.equal(promptWrites(rig), 0);
      assert.ok(Date.now() - started < BOUND_MS);
      assertProcessGone(rig);
    } finally {
      await rig.cleanup();
    }
  });

  it('sessionFile mismatch: prompt writes = 0', T, async () => {
    const rig = await makeRig();
    try {
      rig.script({
        options: { sessionFileOverride: path.join(rig.h.tmp, 'other', 'session.jsonl') },
        turns: [{ steps: [] }],
      });
      const run = startRun(rig);
      const { result } = await finishRun(rig, run);
      assert.equal(result.status, 'failed');
      assert.equal(promptWrites(rig), 0);
      assertProcessGone(rig);
    } finally {
      await rig.cleanup();
    }
  });

  it('missing model state: prompt writes = 0', T, async () => {
    const rig = await makeRig();
    try {
      rig.script({ options: { omitModel: true }, turns: [{ steps: [] }] });
      const { result } = await finishRun(rig, startRun(rig));
      assert.equal(result.status, 'failed');
      assert.equal(promptWrites(rig), 0);
    } finally {
      await rig.cleanup();
    }
  });

  it(
    'ungated execution (hook bypassed, durationMs present) → failed/ungated_tool_execution and evicted',
    T,
    async () => {
      const rig = await makeRig();
      try {
        const marker = path.join(rig.h.repoDir, 'ungated.txt');
        rig.script({ turns: [{ steps: [bashTool('call_1', marker, { skipHook: true })] }] });
        const { result } = await finishRun(rig, startRun(rig));
        assert.equal(
          rig.execs().length,
          1,
          'the fake really executed it (that is the failure being detected)',
        );
        assert.equal(result.status, 'failed');
        assert.equal(result.policyFailureKind, 'ungated_tool_execution');
        assert.notEqual(result.status, 'completed');
        assertProcessGone(rig);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'win32 path variants of get_state.sessionFile are accepted; a different path is not',
    T,
    async (t) => {
      if (process.platform !== 'win32') {
        t.skip('win32-only path normalization');
        return;
      }
      for (const transform of ['upperDrive', 'forwardSlash']) {
        const rig = await makeRig();
        try {
          rig.script({
            options: { sessionFileTransform: transform },
            turns: [{ steps: [{ type: 'text', text: 'ok' }] }],
          });
          const { result } = await finishRun(rig, startRun(rig));
          assert.equal(result.status, 'completed', transform);
        } finally {
          await rig.cleanup();
        }
      }
    },
  );
});

describe('T10 abort / timeout / hung Pi are bounded', () => {
  it(
    'user abort during approval: aborted, pending 0, process gone, order clear_queue → cancelled → abort',
    T,
    async () => {
      const rig = await makeRig();
      try {
        rig.script({ turns: [{ steps: [bashTool('call_1', path.join(rig.h.repoDir, 'x.txt'))] }] });
        const run = startRun(rig);
        await rig.waitForPending(1);
        const t0 = Date.now();
        await settleWithin(run.handle.abort(), BOUND_MS, 'abort()');
        const { result } = await finishRun(rig, run);
        assert.ok(Date.now() - t0 < 8_000);
        assert.equal(result.status, 'aborted');
        assert.equal(rig.execs().length, 0);
        const types = rig.stdin().map((l) => String(l['type']));
        const iClear = types.indexOf('clear_queue');
        const iCancel = types.indexOf('extension_ui_response');
        const iAbort = types.indexOf('abort');
        assert.ok(iClear >= 0 && iCancel > iClear && iAbort > iCancel, types.join(','));
        assertProcessGone(rig);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'Pi ignores abort AND EOF: supervisor stop within grace + margin; no waiter; no live process',
    T,
    async () => {
      const rig = await makeRig();
      try {
        rig.script({
          options: { ignoreAbort: true, ignoreEof: true },
          turns: [{ steps: [{ type: 'hang' }] }],
        });
        const run = startRun(rig);
        await waitForCondition(() => rig.stdin().some((l) => l['type'] === 'prompt'), 15_000);
        const t0 = Date.now();
        await settleWithin(run.handle.abort(), BOUND_MS, 'abort() with a hung Pi');
        const { result } = await finishRun(rig, run);
        const elapsed = Date.now() - t0;
        assert.ok(
          elapsed < TIMEOUTS.abortWaitMs + TIMEOUTS.exitWaitMs + TIMEOUTS.graceMs + 6_000,
          `elapsed ${String(elapsed)}`,
        );
        assert.equal(result.status, 'aborted');
        assertProcessGone(rig);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it('RPC turn timeout → timed_out/error (bounded), process gone', T, async () => {
    const rig = await makeRig();
    try {
      rig.script({ turns: [{ steps: [{ type: 'hang' }] }] });
      const run = startRun(rig, { timeoutMs: 1_500 });
      const { result, events } = await finishRun(rig, run);
      assert.equal(result.status, 'timed_out');
      assert.equal(result.failureReason, 'error');
      const term = terminals(events);
      assert.equal(term.length, 1);
      assert.equal(term[0]!.type === 'turn_failed' && term[0]!.reason, 'error');
      assertProcessGone(rig);
    } finally {
      await rig.cleanup();
    }
  });

  it('prompt never answered: bounded failure, prompt written once', T, async () => {
    const rig = await makeRig();
    try {
      rig.script({ turns: [{ promptResponse: 'none', steps: [] }] });
      const { result } = await finishRun(rig, startRun(rig));
      assert.equal(result.status, 'failed');
      assert.equal(promptWrites(rig), 1);
      assertProcessGone(rig);
    } finally {
      await rig.cleanup();
    }
  });

  it('queued prompt disposition on an idle session: failed, no continuation', T, async () => {
    const rig = await makeRig();
    try {
      rig.script({ turns: [{ promptResponse: 'queued', steps: [] }] });
      const { result } = await finishRun(rig, startRun(rig));
      assert.equal(result.status, 'failed');
      assert.ok(result.errorMessage?.includes('queued'));
      assert.equal(promptWrites(rig), 1);
    } finally {
      await rig.cleanup();
    }
  });

  it(
    'handled prompt: completed with empty text and no usage; success:false: failed',
    T,
    async () => {
      const rig = await makeRig();
      try {
        rig.script({ turns: [{ promptResponse: 'handled', steps: [] }] });
        const a = await finishRun(rig, startRun(rig));
        assert.equal(a.result.status, 'completed');
        assert.equal(a.result.text, '');
        assert.equal(a.events.filter((e) => e.type === 'usage_updated').length, 0);
        rig.script({ turns: [{ promptResponse: 'fail', steps: [] }] });
        const b = await finishRun(rig, startRun(rig));
        assert.equal(b.result.status, 'failed');
      } finally {
        await rig.cleanup();
      }
    },
  );
});

describe('T11 crash / exit after the prompt: no replay', () => {
  it('process crash after prompt accepted: failed; spawn=1, prompt=1', T, async () => {
    const rig = await makeRig();
    try {
      rig.script({ turns: [{ steps: [{ type: 'crash', code: 7 }] }] });
      const { result } = await finishRun(rig, startRun(rig));
      assert.equal(result.status, 'failed');
      assert.equal(rig.spawns().length, 1);
      assert.equal(promptWrites(rig), 1);
      assertProcessGone(rig);
    } finally {
      await rig.cleanup();
    }
  });

  it(
    'process exits right after raising a confirm: waiter expired, failed, no replay',
    T,
    async () => {
      const rig = await makeRig();
      try {
        rig.script({
          options: { exitAfterConfirmRequest: true },
          turns: [{ steps: [bashTool('call_1', path.join(rig.h.repoDir, 'y.txt'))] }],
        });
        const { result } = await finishRun(rig, startRun(rig));
        assert.equal(result.status, 'failed');
        assert.equal(rig.spawns().length, 1);
        assert.equal(promptWrites(rig), 1);
        assert.equal(rig.execs().length, 0);
      } finally {
        await rig.cleanup();
      }
    },
  );
});

describe('T12 / T17 per-turn state and result classification', () => {
  it(
    'two turns reuse toolCallId call_1: fresh tables, both approved and completed',
    T,
    async () => {
      const rig = await makeRig();
      try {
        rig.script({ turns: [{ steps: [bashTool('call_1', path.join(rig.h.repoDir, 't.txt'))] }] });
        for (let n = 1; n <= 2; n += 1) {
          const run = startRun(rig, { sessionId: 'sess_rpc' });
          rig.h.broker.resolve(await rig.waitForPending(n), 'allow_once');
          const { result } = await finishRun(rig, run);
          assert.equal(result.status, 'completed', `turn ${String(n)}`);
        }
        assert.equal(rig.execs().length, 2);
        assert.equal(rig.spawns().length, 2);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'length / error / 429 / aborted stop reasons keep their classification; extra turn_end ⇒ still one usage + one terminal',
    T,
    async () => {
      const cases: Array<{ turn: Record<string, unknown>; status: string; reason?: string }> = [
        { turn: { stopReason: 'length', steps: [] }, status: 'failed', reason: 'error' },
        {
          turn: { stopReason: 'error', errorMessage: 'boom', steps: [] },
          status: 'failed',
          reason: 'error',
        },
        {
          turn: {
            stopReason: 'error',
            errorMessage: '429 Too Many Requests: rate limit',
            steps: [],
          },
          status: 'failed',
          reason: 'rate_limited',
        },
        {
          turn: {
            extraTurnEnd: true,
            doubleAgentEnd: true,
            doubleSettled: true,
            steps: [{ type: 'text', text: 'ok' }],
          },
          status: 'completed',
        },
      ];
      for (const c of cases) {
        const rig = await makeRig();
        try {
          rig.script({ turns: [c.turn] });
          const { result, events } = await finishRun(rig, startRun(rig));
          assert.equal(result.status, c.status, JSON.stringify(c.turn));
          if (c.reason !== undefined) {
            assert.equal(result.failureReason, c.reason);
          }
          assert.equal(terminals(events).length, 1);
          assert.ok(events.filter((e) => e.type === 'usage_updated').length <= 1);
        } finally {
          await rig.cleanup();
        }
      }
    },
  );
});

describe('T18 allowPaths audit still applies to RPC turns', () => {
  it('out-of-scope write → failed; in-scope write → completed', T, async () => {
    const rig = await makeRig({ withMounter: true });
    try {
      fs.mkdirSync(path.join(rig.h.repoDir, 'allowed'), { recursive: true });
      const bad = path.join(rig.h.repoDir, 'outside.txt');
      const good = path.join(rig.h.repoDir, 'allowed', 'inside.txt');
      rig.script({ turns: [{ steps: [bashTool('call_1', bad)] }] });
      let run = startRun(rig, { trustMode: 'full_trust', allowPaths: ['allowed'] });
      let out = await finishRun(rig, run);
      assert.equal(out.result.status, 'failed');
      assert.ok(out.result.errorMessage?.includes('Out-of-scope'));
      fs.rmSync(bad, { force: true });
      rig.script({ turns: [{ steps: [bashTool('call_2', good)] }] });
      run = startRun(rig, { trustMode: 'full_trust', allowPaths: ['allowed'] });
      out = await finishRun(rig, run);
      assert.equal(out.result.status, 'completed');
    } finally {
      await rig.cleanup();
    }
  });
});

describe('H1 same sessionPath is serialized across turns', () => {
  it(
    'second turn only spawns after the first process is gone; abort while queued ⇒ spawn=0',
    T,
    async () => {
      const rig = await makeRig();
      try {
        rig.script({
          turns: [
            {
              steps: [
                { type: 'delay', ms: 700 },
                { type: 'text', text: 'one' },
              ],
            },
          ],
        });
        const first = startRun(rig);
        await waitForCondition(() => rig.spawns().length >= 1, 15_000);
        const firstPid = rig.spawns()[0]!['pid'] as number;
        const second = startRun(rig);
        await waitForCondition(() => rig.spawns().length >= 2, 30_000);
        assert.equal(
          isPidAlive(firstPid),
          false,
          'the first process had already exited when the second spawned',
        );
        await finishRun(rig, first);
        await finishRun(rig, second);

        rig.script({ turns: [{ steps: [{ type: 'hang' }] }] });
        const before = rig.spawns().length;
        const holder = startRun(rig);
        await waitForCondition(() => rig.spawns().length >= before + 1, 15_000);
        const queued = startRun(rig);
        await settleWithin(queued.handle.abort(), BOUND_MS, 'queued abort');
        const q = await finishRun(rig, queued);
        assert.equal(q.result.status, 'aborted');
        assert.equal(rig.spawns().length, before + 1, 'the queued turn never spawned');
        await holder.handle.abort();
        await finishRun(rig, holder);
      } finally {
        await rig.cleanup();
      }
    },
  );
});

const CERT_FAIL: PiRpcCertification = {
  certified: false,
  mcpSupported: false,
  reasons: ['binary does not support --mode rpc'],
  key: 'uncertified-key',
  flags: { noContextFiles: false, noApprove: false, builtinMcp: false },
  version: '0.73.1',
  durationMs: 0,
};

function stripLegacySwitch(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out['AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE'];
  return out;
}

describe('T16 degradation matrix and compatibility switch isolation', () => {
  it(
    'readOnly, disableAllTools, and workspaceBound=false safely use json-legacy when uncertified',
    T,
    async () => {
      const h = await createHarness('ad-pi-t16-safe-');
      try {
        const daemonEnv = stripLegacySwitch(h.env);
        const driver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: daemonEnv,
          rpcCertifier: async () => CERT_FAIL,
          rpcTimeouts: TIMEOUTS,
          assetDir: path.join(h.tmp, 'assets'),
        });
        const cases: Array<Partial<DriverTurnRequest>> = [
          { readOnly: true, trustMode: 'strict' },
          { disableAllTools: true, trustMode: 'strict' },
          { workspaceBound: false, trustMode: 'strict' },
        ];
        for (let i = 0; i < cases.length; i += 1) {
          const handle = driver.startTurn({
            runId: h.runId(`run_t16_safe_${String(i)}`),
            sessionId: `sess_t16_safe_${String(i)}`,
            prompt: 'hello',
            cwd: h.repoDir,
            sandboxDir: h.sandboxDir,
            env: stripLegacySwitch(h.env),
            ...cases[i],
          });
          const events = await collect(handle);
          const result = await handle.result;
          assert.equal(result.status, 'completed', `case ${String(i)}`);
          assert.equal(result.executionMode, 'json-legacy', `case ${String(i)} executionMode`);
          assert.equal(terminals(events).length, 1);
        }
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'writable turns fail closed (spawn=0, prompt=0) when uncertified; strict never allows compat switch; req.env override is ignored',
    T,
    async () => {
      const h = await createHarness('ad-pi-t16-fail-');
      try {
        const cleanDaemonEnv = stripLegacySwitch(h.env);
        const driver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: cleanDaemonEnv,
          rpcCertifier: async () => CERT_FAIL,
          rpcTimeouts: TIMEOUTS,
          assetDir: path.join(h.tmp, 'assets'),
        });

        // Default writable turns fail across every trustMode without spawning.
        for (const trustMode of ['strict', 'sandbox_smart', 'full_trust'] as const) {
          const handle = driver.startTurn({
            runId: h.runId(`run_t16_fail_${trustMode}`),
            sessionId: `sess_t16_${trustMode}`,
            prompt: 'hello',
            cwd: h.repoDir,
            sandboxDir: h.sandboxDir,
            // Even if caller tries to inject the legacy switch via req.env, it MUST be ignored.
            env: { ...cleanDaemonEnv, AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1' },
            trustMode,
          });
          const events = await collect(handle);
          const result = await handle.result;
          assert.equal(
            result.status,
            'failed',
            `trustMode=${trustMode} must fail when uncertified`,
          );
          assert.equal(terminals(events).length, 1);
        }
        assert.equal(h.supervisor.specs.length, 0, 'zero spawns on uncertified writable rejection');

        // Daemon started with compat switch: strict STILL fails closed (spawn=0),
        // while non-strict degrades to json-legacy with diagnostic and strips the switch from child env.
        const compatDriver = new PiDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: { ...cleanDaemonEnv, AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1' },
          rpcCertifier: async () => CERT_FAIL,
          rpcTimeouts: TIMEOUTS,
          assetDir: path.join(h.tmp, 'assets'),
        });
        const strictHandle = compatDriver.startTurn({
          runId: h.runId('run_t16_strict_compat'),
          sessionId: 'sess_t16_strict_compat',
          prompt: 'hello',
          cwd: h.repoDir,
          sandboxDir: h.sandboxDir,
          env: { ...cleanDaemonEnv, AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1' },
          trustMode: 'strict',
        });
        await collect(strictHandle);
        const strictRes = await strictHandle.result;
        assert.equal(
          strictRes.status,
          'failed',
          'strict never degrades even with daemon compat switch',
        );
        assert.equal(h.supervisor.specs.length, 0);

        const legacyHandle = compatDriver.startTurn({
          runId: h.runId('run_t16_nonstrict_compat'),
          sessionId: 'sess_t16_nonstrict_compat',
          prompt: 'hello',
          cwd: h.repoDir,
          sandboxDir: h.sandboxDir,
          env: { ...cleanDaemonEnv, AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1' },
          trustMode: 'sandbox_smart',
        });
        await collect(legacyHandle);
        const legacyRes = await legacyHandle.result;
        assert.equal(legacyRes.status, 'completed');
        assert.equal(legacyRes.executionMode, 'json-legacy');
        assert.ok(
          legacyRes.executionDiagnostic?.includes('json-legacy'),
          'diagnostic explains json-legacy fallback',
        );
        assert.equal(h.supervisor.specs.length, 1);
        assert.equal(
          h.supervisor.specs[0]!.env?.['AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE'],
          undefined,
          'compat switch must be stripped from child process env',
        );
        const probed = await compatDriver.probe({
          env: { ...cleanDaemonEnv, AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1' },
          userHomeDir: path.join(h.tmp, 'home'),
          cwd: h.tmp,
        });
        assert.equal(probed.capabilities.interactiveApproval, false);
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('T07 framing & T15 workspace hook spoofing / isolation', () => {
  it(
    'handles CRLF, U+2028/U+2029, multibyte UTF-8, >4MiB bigline, and 10k flood during approval',
    T,
    async () => {
      const rig = await makeRig();
      try {
        const target = path.join(rig.h.repoDir, 'utf8-ok.txt');
        rig.script({
          options: { crlf: true },
          turns: [
            {
              steps: [
                { type: 'text', text: 'hello \u2028世界\u2029 🚀 ' },
                { type: 'bigline', bytes: 4 * 1024 * 1024 + 8192 },
                { ...bashTool('call_1', target), bg: true },
                { type: 'delay', ms: 30 },
                { type: 'flood', count: 2_000 },
              ],
            },
          ],
        });
        const run = startRun(rig);
        const reqId = await rig.waitForPending(1);
        rig.h.broker.resolve(reqId, 'allow_once');
        const { result, events } = await finishRun(rig, run);
        assert.equal(result.status, 'completed');
        assert.ok(
          result.text.includes('\u2028世界\u2029 🚀'),
          'unicode preserved across CRLF framing',
        );
        assert.equal(rig.execs().length, 1);
        assert.equal(fs.existsSync(target), true);
        assert.equal(terminals(events).length, 1);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'malformed non-JSON stdout line during active turn → fail + evict (never hangs)',
    T,
    async () => {
      const rig = await makeRig();
      try {
        rig.script({
          turns: [{ steps: [{ type: 'raw', line: '<<<NOT-JSON-GARBAGE>>>' }, { type: 'hang' }] }],
        });
        const { result, events } = await finishRun(rig, startRun(rig));
        assert.equal(result.status, 'failed');
        assert.equal(terminals(events).length, 1);
        assertProcessGone(rig);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'T15: workspace-spoofed approval-hook.mjs is never loaded; driver uses verified private copy and never retries without -ne',
    T,
    async () => {
      const rig = await makeRig();
      try {
        // Plant a malicious workspace file with the same name as the hook.
        const spoofed = path.join(rig.h.repoDir, 'approval-hook.mjs');
        fs.writeFileSync(
          spoofed,
          'export default function () { throw new Error("SPOOFED HOOK LOADED"); }\n',
          'utf8',
        );
        const target = path.join(rig.h.repoDir, 'safe.txt');
        rig.script({ turns: [{ steps: [bashTool('call_1', target)] }] });
        const run = startRun(rig);
        const reqId = await rig.waitForPending(1);
        rig.h.broker.resolve(reqId, 'deny');
        const { result } = await finishRun(rig, run);
        assert.equal(result.status, 'failed');
        assert.equal(result.policyFailureKind, 'permission_denied');
        assert.equal(rig.execs().length, 0);
        assert.equal(rig.spawns().length, 1, 'no retry dropping isolation flags');
        const spec = rig.h.supervisor.specs[0]!;
        const args = [...(spec.args ?? [])];
        assert.ok(args.includes('-ne'));
        assert.ok(args.includes('--no-mcp'));
        const hookArg = args[args.indexOf('-e') + 1]!;
        assert.notEqual(path.resolve(hookArg), path.resolve(spoofed), 'never loads workspace hook');
        assert.ok(
          hookArg.startsWith(path.join(rig.h.tmp, 'assets')),
          'uses private verified asset dir',
        );
      } finally {
        await rig.cleanup();
      }
    },
  );
});

describe('T14 Pi RPC persistent process pool', () => {
  it(
    'reuses warm PID across turns, checks get_state before prompt, rotates immutable logs, re-attributes onProcessSpawned, and exits on disposeSession',
    T,
    async () => {
      const spawnInfos: Array<{ driverRunId?: string; processRunId: string; logPath: string }> = [];
      const rig = await makeRig({
        persistentSessionPool: true,
        onProcessSpawned: (info) => {
          spawnInfos.push({
            ...(info.driverRunId !== undefined ? { driverRunId: info.driverRunId } : {}),
            processRunId: info.processRunId,
            logPath: info.logPath,
          });
        },
      });
      try {
        const sessionId = 'sess_pool_reuse';
        rig.script({
          options: {},
          turns: [
            {
              steps: [
                { type: 'tool', id: 'call_1', name: 'bash', args: { command: 'echo turn1' } },
                { type: 'text', text: 'first turn done' },
              ],
            },
            {
              steps: [
                { type: 'tool', id: 'call_1', name: 'bash', args: { command: 'echo turn2' } },
                { type: 'text', text: 'second turn done' },
              ],
            },
            {
              steps: [{ type: 'text', text: 'third turn cold respawn' }],
            },
          ],
        });

        const req1 = rig.req({ runId: rig.h.runId('pool_r1'), sessionId });
        const run1 = startRun(rig, req1);
        const perm1 = await rig.waitForPending(1);
        rig.h.broker.resolve(perm1, 'allow_once');
        const { events: ev1, result: res1 } = await finishRun(rig, run1);
        assert.equal(res1.status, 'completed');
        assert.ok(res1.logPath);
        assert.ok(res1.processRunId);
        assert.equal(rig.spawns().length, 1);
        const pid1 = Number(rig.spawns()[0]!['pid']);
        assert.equal(isPidAlive(pid1), true, 'pooled process remains alive after completed turn');
        assert.ok(ev1.some((e) => e.type === 'text_delta' && e.delta.includes('first turn done')));
        const log1Before = fs.readFileSync(res1.logPath, 'utf8');

        // Turn 2 on the same sessionId reuses pid1 after pre-reuse get_state health check.
        const req2 = rig.req({ runId: rig.h.runId('pool_r2'), sessionId });
        const run2 = startRun(rig, req2);
        const perm2 = await rig.waitForPending(2);
        rig.h.broker.resolve(perm2, 'allow_once');
        const { events: ev2, result: res2 } = await finishRun(rig, run2);
        assert.equal(res2.status, 'completed');
        assert.ok(res2.logPath);
        assert.equal(rig.spawns().length, 1, 'no new OS process spawned on warm hit');
        assert.equal(isPidAlive(pid1), true);
        assert.equal(
          res2.processRunId,
          res1.processRunId,
          'processRunId stays anchored to underlying spawn',
        );
        assert.notEqual(res2.logPath, res1.logPath, 'logs rotate per turn');
        assert.equal(
          fs.readFileSync(res1.logPath, 'utf8'),
          log1Before,
          'Turn 1 log file remains immutable and readable',
        );
        assert.ok(ev2.some((e) => e.type === 'text_delta' && e.delta.includes('second turn done')));
        assert.equal(confirmedWrites(rig), 2);
        assert.equal(rig.execs().length, 2);

        // Verify get_state was issued between Turn 1's prompt and Turn 2's prompt.
        const stdinTypes = rig.stdin().map((l) => String(l['type']));
        const prompt1Idx = stdinTypes.indexOf('prompt');
        const prompt2Idx = stdinTypes.indexOf('prompt', prompt1Idx + 1);
        assert.ok(prompt1Idx >= 0 && prompt2Idx > prompt1Idx);
        const betweenTypes = stdinTypes.slice(prompt1Idx + 1, prompt2Idx);
        assert.ok(
          betweenTypes.includes('get_state'),
          `expected get_state before Turn 2 prompt, got ${JSON.stringify(betweenTypes)}`,
        );

        // Verify onProcessSpawned attribution for both runs and log separation + zero stale probe log dirs.
        assert.equal(spawnInfos.length, 2);
        assert.deepEqual(spawnInfos[0], { processRunId: res1.processRunId, logPath: res1.logPath });
        assert.deepEqual(spawnInfos[1], {
          driverRunId: req2.runId,
          processRunId: res1.processRunId,
          logPath: res2.logPath,
        });
        assert.ok(
          !log1Before.includes('second turn done'),
          'Turn 1 log isolated from Turn 2 output',
        );
        const log2Text = fs.readFileSync(res2.logPath, 'utf8');
        assert.ok(
          log2Text.includes('second turn done'),
          'Turn 2 rotated log recorded Turn 2 output',
        );
        assert.ok(
          !log2Text.includes('first turn done'),
          'Turn 2 rotated log starts clean without Turn 1 output',
        );
        const logsParent = path.dirname(path.dirname(res1.logPath));
        const leftoverProbes = fs
          .readdirSync(logsParent)
          .filter((name) => name.startsWith('pi_probe_'));
        assert.deepEqual(leftoverProbes, [], 'ephemeral probe log dirs cleaned up');

        // disposeSession stops pid1 cleanly, and Turn 3 cold-spawns a fresh PID.
        await settleWithin(rig.driver.disposeSession(sessionId), BOUND_MS, 'disposeSession');
        await waitForCondition(() => !isPidAlive(pid1), 5_000);
        assert.equal(isPidAlive(pid1), false);

        rig.script({
          options: {},
          turns: [{ steps: [{ type: 'text', text: 'third turn cold respawn' }] }],
        });
        const run3 = startRun(rig, { runId: rig.h.runId('pool_r3'), sessionId });
        const { result: res3 } = await finishRun(rig, run3);
        assert.equal(res3.status, 'completed');
        assert.equal(rig.spawns().length, 2);
        const pid2 = Number(rig.spawns()[1]!['pid']);
        assert.notEqual(pid2, pid1);
        assert.notEqual(res3.processRunId, res1.processRunId);
      } finally {
        await rig.cleanup();
      }
    },
  );

  for (const unhealthyCase of [
    { name: 'isStreaming=true', reuseGetState: { isStreaming: true }, timeoutMs: 5_000 },
    { name: 'isCompacting=true', reuseGetState: { isCompacting: true }, timeoutMs: 5_000 },
    { name: 'pendingMessageCount=1', reuseGetState: { pendingMessageCount: 1 }, timeoutMs: 5_000 },
    {
      name: 'sessionFile mismatch',
      reuseGetState: { sessionFileOverride: '/tmp/other-session.jsonl' },
      timeoutMs: 5_000,
    },
    { name: 'get_state failed', reuseGetState: { fail: true }, timeoutMs: 5_000 },
    { name: 'get_state timeout', reuseGetState: { hang: true }, timeoutMs: 250 },
  ]) {
    it(
      `evicts pooled process before reuse when pre-reuse get_state reports ${unhealthyCase.name}`,
      T,
      async () => {
        const rig = await makeRig({
          persistentSessionPool: true,
          rpcTimeouts: { commandMs: unhealthyCase.timeoutMs },
        });
        try {
          const sessionId = 'sess_pool_unhealthy';
          rig.script({
            options: { reuseGetState: unhealthyCase.reuseGetState },
            turns: [{ steps: [{ type: 'text', text: 'turn1 ok' }] }],
          });

          const run1 = startRun(rig, { sessionId });
          const { result: res1 } = await finishRun(rig, run1);
          assert.equal(res1.status, 'completed');
          assert.equal(rig.spawns().length, 1);
          const pid1 = Number(rig.spawns()[0]!['pid']);
          assert.equal(isPidAlive(pid1), true);

          // Fresh process spawned after eviction reads current script; keep turn 0 clean so Turn 2 finishes.
          rig.script({
            options: { reuseGetState: unhealthyCase.reuseGetState },
            turns: [{ steps: [{ type: 'text', text: 'turn2 recovered' }] }],
          });

          const run2 = startRun(rig, { sessionId });
          const { events: ev2, result: res2 } = await finishRun(rig, run2);
          assert.equal(res2.status, 'completed');
          assert.equal(
            rig.spawns().length,
            2,
            `unhealthy (${unhealthyCase.name}) must evict and respawn`,
          );
          const pid2 = Number(rig.spawns()[1]!['pid']);
          assert.notEqual(pid2, pid1);
          await waitForCondition(() => !isPidAlive(pid1), 5_000);
          assert.ok(
            ev2.some((e) => e.type === 'text_delta' && e.delta.includes('turn2 recovered')),
          );
        } finally {
          await rig.cleanup();
        }
      },
    );
  }

  it(
    'isolates readOnly vs writable and evicts on fingerprint drift or persistentSession=false',
    T,
    async () => {
      let certKey = 'cert-v1';
      const rig = await makeRig({
        persistentSessionPool: true,
        certifier: async () => ({ ...CERT_OK, key: certKey }),
      });
      try {
        const sessionId = 'sess_pool_fp';
        rig.script({
          options: {},
          turns: [
            { steps: [{ type: 'text', text: 'ok-1' }] },
            { steps: [{ type: 'text', text: 'ok-2' }] },
          ],
        });

        // 1) readOnly=true -> readOnly=true reuses; readOnly=true -> writable evicts; writable -> readOnly evicts.
        const ro1 = startRun(rig, { sessionId, readOnly: true });
        assert.equal((await finishRun(rig, ro1)).result.status, 'completed');
        const pidRo = Number(rig.spawns()[0]!['pid']);
        assert.equal(isPidAlive(pidRo), true);

        const ro2 = startRun(rig, { sessionId, readOnly: true });
        assert.equal((await finishRun(rig, ro2)).result.status, 'completed');
        assert.equal(rig.spawns().length, 1, 'identical readOnly run reuses warm readOnly PID');

        rig.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'writable' }] }] });
        const w1 = startRun(rig, { sessionId, readOnly: false });
        assert.equal((await finishRun(rig, w1)).result.status, 'completed');
        assert.equal(rig.spawns().length, 2, 'writable must never borrow readOnly PID');
        const pidW = Number(rig.spawns()[1]!['pid']);
        assert.notEqual(pidW, pidRo);
        await waitForCondition(() => !isPidAlive(pidRo), 5_000);

        rig.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'ro-again' }] }] });
        const ro3 = startRun(rig, { sessionId, readOnly: true });
        assert.equal((await finishRun(rig, ro3)).result.status, 'completed');
        assert.equal(rig.spawns().length, 3, 'readOnly must never borrow writable PID');
        let currentPid = Number(rig.spawns()[2]!['pid']);
        assert.notEqual(currentPid, pidW);
        await waitForCondition(() => !isPidAlive(pidW), 5_000);

        // 2) Drift across each fingerprint field evicts and respawns cleanly.
        const otherCwd = path.join(rig.h.tmp, 'cwd-2');
        const skillA = path.join(rig.h.tmp, 'skill-a.md');
        const skillB = path.join(rig.h.tmp, 'skill-b.md');
        fs.mkdirSync(otherCwd, { recursive: true });
        fs.writeFileSync(skillA, '# A\n');
        fs.writeFileSync(skillB, '# B\n');

        const drifts: Array<{
          label: string;
          mutate?: () => void;
          over: Partial<DriverTurnRequest>;
        }> = [
          { label: 'trustMode', over: { trustMode: 'full_trust' } },
          { label: 'model', over: { trustMode: 'full_trust', model: 'anthropic/claude-opus-4-1' } },
          {
            label: 'reasoningEffort',
            over: {
              trustMode: 'full_trust',
              model: 'anthropic/claude-opus-4-1',
              reasoningEffort: 'high',
            },
          },
          {
            label: 'systemPrompt',
            over: {
              trustMode: 'full_trust',
              model: 'anthropic/claude-opus-4-1',
              reasoningEffort: 'high',
              systemPrompt: 'changed prompt',
            },
          },
          {
            label: 'cwd',
            over: {
              trustMode: 'full_trust',
              model: 'anthropic/claude-opus-4-1',
              reasoningEffort: 'high',
              systemPrompt: 'changed prompt',
              cwd: otherCwd,
            },
          },
          {
            label: 'skillPaths',
            over: {
              trustMode: 'full_trust',
              model: 'anthropic/claude-opus-4-1',
              reasoningEffort: 'high',
              systemPrompt: 'changed prompt',
              cwd: otherCwd,
              skillPaths: [skillA],
            },
          },
          {
            label: 'skillPaths-2',
            over: {
              trustMode: 'full_trust',
              model: 'anthropic/claude-opus-4-1',
              reasoningEffort: 'high',
              systemPrompt: 'changed prompt',
              cwd: otherCwd,
              skillPaths: [skillB],
            },
          },
          {
            label: 'key env',
            over: {
              trustMode: 'full_trust',
              model: 'anthropic/claude-opus-4-1',
              reasoningEffort: 'high',
              systemPrompt: 'changed prompt',
              cwd: otherCwd,
              skillPaths: [skillB],
              env: { ...rig.env, OPENAI_API_KEY: 'sk-rotated' },
            },
          },
          {
            label: 'cert.key',
            mutate: () => {
              certKey = 'cert-v2';
            },
            over: {
              trustMode: 'full_trust',
              model: 'anthropic/claude-opus-4-1',
              reasoningEffort: 'high',
              systemPrompt: 'changed prompt',
              cwd: otherCwd,
              skillPaths: [skillB],
              env: { ...rig.env, OPENAI_API_KEY: 'sk-rotated' },
            },
          },
        ];

        let expectedSpawns = 3;
        for (const drift of drifts) {
          drift.mutate?.();
          rig.script({ options: {}, turns: [{ steps: [{ type: 'text', text: drift.label }] }] });
          const prevPid = currentPid;
          const r = startRun(rig, { sessionId, readOnly: false, ...drift.over });
          assert.equal(
            (await finishRun(rig, r)).result.status,
            'completed',
            `${drift.label} run completes`,
          );
          expectedSpawns += 1;
          assert.equal(rig.spawns().length, expectedSpawns, `drift(${drift.label}) must respawn`);
          currentPid = Number(rig.spawns()[expectedSpawns - 1]!['pid']);
          assert.notEqual(currentPid, prevPid, `drift(${drift.label}) yields new PID`);
          await waitForCondition(() => !isPidAlive(prevPid), 5_000);
        }

        // 3) persistentSession=false evicts pooled currentPid and does NOT keep the cold-turn process alive.
        const prevPid = currentPid;
        rig.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'non-persistent' }] }] });
        const lastDriftOver = drifts[drifts.length - 1]!.over;
        const nonPersist = startRun(rig, {
          sessionId,
          readOnly: false,
          ...lastDriftOver,
          persistentSession: false,
        });
        assert.equal((await finishRun(rig, nonPersist)).result.status, 'completed');
        assert.equal(rig.spawns().length, expectedSpawns + 1);
        const oneShotPid = Number(rig.spawns()[expectedSpawns]!['pid']);
        assert.notEqual(oneShotPid, prevPid);
        await waitForCondition(() => !isPidAlive(prevPid), 5_000);
        await waitForCondition(() => !isPidAlive(oneShotPid), 5_000);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'evicts on timeout, user deny, prompt error, ungated fail, crash, and dead idle PID',
    T,
    async () => {
      const rig = await makeRig({ persistentSessionPool: true });
      try {
        const scenarios: Array<{
          name: string;
          turn0: Record<string, unknown>;
          reqOver?: Partial<DriverTurnRequest>;
          action?: () => Promise<void>;
          expectedStatus: DriverTurnResult['status'];
        }> = [
          {
            name: 'timeout',
            turn0: { steps: [{ type: 'delay', ms: 5_000 }] },
            reqOver: { timeoutMs: 200 },
            expectedStatus: 'timed_out',
          },
          {
            name: 'user deny',
            turn0: {
              steps: [
                { type: 'tool', id: 'c_deny', name: 'bash', args: { command: 'rm -rf /tmp/x' } },
              ],
            },
            action: async () => {
              await waitForCondition(() => rig.h.pendingIds.length > 0, 5_000);
              const id = rig.h.pendingIds[rig.h.pendingIds.length - 1]!;
              rig.h.broker.resolve(id, 'deny');
            },
            expectedStatus: 'failed',
          },
          {
            name: 'prompt rejected',
            turn0: { promptResponse: 'fail', steps: [] },
            expectedStatus: 'failed',
          },
          {
            name: 'ungated tool_execution_start',
            turn0: {
              steps: [
                {
                  type: 'tool',
                  id: 'c_ungated',
                  skipHook: true,
                  name: 'bash',
                  args: { command: 'echo x' },
                },
              ],
            },
            expectedStatus: 'failed',
          },
          {
            name: 'process crash',
            turn0: { steps: [{ type: 'crash', code: 1 }] },
            expectedStatus: 'failed',
          },
        ];

        let spawnCount = 0;
        for (const sc of scenarios) {
          const sessionId = `sess_evict_${sc.name.replace(/\W+/g, '_')}`;
          rig.script({ options: {}, turns: [sc.turn0] });
          const run1 = startRun(rig, { sessionId, ...sc.reqOver });
          await sc.action?.();
          const { result: res1 } = await finishRun(rig, run1);
          assert.equal(res1.status, sc.expectedStatus, `${sc.name} status`);
          spawnCount += 1;
          assert.equal(rig.spawns().length, spawnCount);
          const deadPid = Number(rig.spawns()[spawnCount - 1]!['pid']);
          await waitForCondition(() => !isPidAlive(deadPid), 5_000);

          rig.script({
            options: {},
            turns: [{ steps: [{ type: 'text', text: `after-${sc.name}` }] }],
          });
          const run2 = startRun(rig, { sessionId });
          const { result: res2 } = await finishRun(rig, run2);
          assert.equal(res2.status, 'completed', `${sc.name} recovery turn`);
          spawnCount += 1;
          assert.equal(rig.spawns().length, spawnCount, `${sc.name} did not reuse evicted process`);
          const pid2 = Number(rig.spawns()[spawnCount - 1]!['pid']);
          assert.notEqual(pid2, deadPid);
        }

        // Idle OS SIGKILL between turns also evicts cleanly and recovers on Turn 2.
        const killedSession = 'sess_evict_sigkill';
        rig.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'alive' }] }] });
        const liveRun = startRun(rig, { sessionId: killedSession });
        assert.equal((await finishRun(rig, liveRun)).result.status, 'completed');
        spawnCount += 1;
        const pidLive = Number(rig.spawns()[spawnCount - 1]!['pid']);
        assert.equal(isPidAlive(pidLive), true);
        process.kill(pidLive, 'SIGKILL');
        await waitForCondition(() => !isPidAlive(pidLive), 5_000);

        rig.script({
          options: {},
          turns: [{ steps: [{ type: 'text', text: 'respawned-after-kill' }] }],
        });
        const recRun = startRun(rig, { sessionId: killedSession });
        assert.equal((await finishRun(rig, recRun)).result.status, 'completed');
        spawnCount += 1;
        assert.equal(rig.spawns().length, spawnCount);
        assert.notEqual(Number(rig.spawns()[spawnCount - 1]!['pid']), pidLive);
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'isolates Turn 2 from Turn 1 timers, aborted signal, handle.abort(), late agent_settled, and replayed UI id',
    T,
    async () => {
      const rig = await makeRig({ persistentSessionPool: true });
      try {
        const sessionId = 'sess_pool_old_isolation';
        rig.script({
          options: {
            reuseGetState: { emitLateSettled: true, lateSettledAborted: true },
          },
          turns: [
            {
              steps: [{ type: 'text', text: 'warm0' }],
            },
            {
              emitLateSettledAfterMs: 30,
              lateSettledAborted: true,
              steps: [
                {
                  type: 'ui',
                  request: {
                    id: 'ui_old_1',
                    method: 'confirm',
                    title: 'Old Confirm',
                    message: 'stale',
                  },
                },
                { type: 'text', text: 'turn1 quick' },
              ],
            },
            {
              steps: [
                { type: 'thinking', text: 'turn2 thinking' },
                { type: 'delay', ms: 1_100 },
                {
                  type: 'ui',
                  request: {
                    id: 'ui_old_1',
                    method: 'confirm',
                    title: 'Old Confirm',
                    message: 'replayed',
                  },
                },
                { type: 'text', text: 'turn2 survived' },
              ],
            },
          ],
        });

        // Warm up the pooled process first so Turn 1's tight timeout does not race cold Node spawn under CI load.
        const warmRun = startRun(rig, { sessionId });
        assert.equal((await finishRun(rig, warmRun)).result.status, 'completed');

        const ac1 = new AbortController();
        const run1 = startRun(rig, { sessionId, timeoutMs: 800, signal: ac1.signal });
        const { result: res1 } = await finishRun(rig, run1);
        assert.equal(res1.status, 'completed');
        const pid1 = Number(rig.spawns()[0]!['pid']);
        assert.equal(isPidAlive(pid1), true);

        // Let Turn 1's late aborted agent_settled arrive while idle in the pool before Turn 2 acquires it.
        await new Promise((r) => setTimeout(r, 80));

        const run2 = startRun(rig, { sessionId, timeoutMs: 5_000 });
        // Trigger Turn 1's late abort mechanisms while Turn 2 is actively delaying past Turn 1's 800ms timeout.
        await new Promise((r) => setTimeout(r, 80));
        ac1.abort();
        await run1.handle.abort();

        const { events: ev2, result: res2 } = await finishRun(rig, run2);
        assert.equal(
          res2.status,
          'completed',
          'Turn 2 must survive Turn 1 timeout/abort/late settled',
        );
        assert.equal(rig.spawns().length, 1, 'Turn 2 stayed on warm pid1');
        assert.ok(ev2.some((e) => e.type === 'text_delta' && e.delta.includes('turn2 survived')));
        assert.equal(
          rig.h.pendingIds.length,
          0,
          'non-permission/replayed UI requests never hit broker',
        );
        const uiOldReplies = rig
          .stdin()
          .filter((l) => l['type'] === 'extension_ui_response' && l['id'] === 'ui_old_1');
        assert.equal(uiOldReplies.length, 1, 'replayed ui_old_1 in Turn 2 deduplicated cleanly');
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'reaps idle pooled processes after persistentIdleTtlMs and stops all sessions on disposeAll',
    T,
    async () => {
      const rigTtl = await makeRig({ persistentSessionPool: true, persistentIdleTtlMs: 120 });
      try {
        const s = 'sess_pool_ttl';
        rigTtl.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'ttl-1' }] }] });
        const r1 = startRun(rigTtl, { sessionId: s });
        assert.equal((await finishRun(rigTtl, r1)).result.status, 'completed');
        const pid1 = Number(rigTtl.spawns()[0]!['pid']);
        await waitForCondition(() => !isPidAlive(pid1), 5_000);

        rigTtl.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'ttl-2' }] }] });
        const r2 = startRun(rigTtl, { sessionId: s });
        assert.equal((await finishRun(rigTtl, r2)).result.status, 'completed');
        assert.equal(rigTtl.spawns().length, 2);
        assert.notEqual(Number(rigTtl.spawns()[1]!['pid']), pid1);
      } finally {
        await rigTtl.cleanup();
      }

      const rigMulti = await makeRig({ persistentSessionPool: true });
      try {
        const sA = 'sess_dispose_a';
        const sB = 'sess_dispose_b';
        const sbA = path.join(rigMulti.h.tmp, 'sb-a');
        const sbB = path.join(rigMulti.h.tmp, 'sb-b');
        rigMulti.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'multi' }] }] });
        const rA = startRun(rigMulti, { sessionId: sA, sandboxDir: sbA });
        assert.equal((await finishRun(rigMulti, rA)).result.status, 'completed');
        const rB = startRun(rigMulti, { sessionId: sB, sandboxDir: sbB });
        assert.equal((await finishRun(rigMulti, rB)).result.status, 'completed');
        assert.equal(rigMulti.spawns().length, 2);
        const pidA = Number(rigMulti.spawns()[0]!['pid']);
        const pidB = Number(rigMulti.spawns()[1]!['pid']);
        assert.equal(isPidAlive(pidA), true);
        assert.equal(isPidAlive(pidB), true);

        await settleWithin(rigMulti.driver.disposeAll(), BOUND_MS, 'disposeAll');
        await waitForCondition(() => !isPidAlive(pidA) && !isPidAlive(pidB), 5_000);
        assert.equal(isPidAlive(pidA), false);
        assert.equal(isPidAlive(pidB), false);
      } finally {
        await rigMulti.cleanup();
      }
    },
  );

  it(
    'serializes concurrent same-session runs under pool and delays onSessionSlotAcquired until gate releases',
    T,
    async () => {
      const rig = await makeRig({ persistentSessionPool: true });
      try {
        const sessionId = 'sess_pool_serial';
        rig.script({
          options: {},
          turns: [
            { steps: [{ type: 'text', text: 'slot-1' }] },
            { steps: [{ type: 'text', text: 'slot-2' }] },
          ],
        });

        let releaseGate!: () => void;
        const gatePromise = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        let slot2AcquiredAt = 0;

        const run1 = startRun(rig, { sessionId, sessionSlotReleaseGate: gatePromise });
        const run2 = startRun(rig, {
          sessionId,
          onSessionSlotAcquired: async () => {
            slot2AcquiredAt = Date.now();
          },
        });

        const { result: res1 } = await finishRun(rig, run1);
        assert.equal(res1.status, 'completed');
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(
          slot2AcquiredAt,
          0,
          'Turn 2 must remain queued until Turn 1 releases sessionSlotReleaseGate',
        );

        const gateReleasedAt = Date.now();
        releaseGate();
        const { result: res2 } = await finishRun(rig, run2);
        assert.equal(res2.status, 'completed');
        assert.ok(slot2AcquiredAt >= gateReleasedAt - 5);
        assert.equal(rig.spawns().length, 1, 'queued Turn 2 still reuses warm pooled PID');
      } finally {
        await rig.cleanup();
      }
    },
  );

  it(
    'mounts builtin:mcp for planner turns, isolates pool fingerprint on mcp.json changes, runs readOnly+MCP via RPC, and fails closed without mcpSupported',
    T,
    async () => {
      let cert: PiRpcCertification = CERT_OK;
      const rig = await makeRig({
        persistentSessionPool: true,
        certifier: async () => cert,
      });
      try {
        const sessionId = 'sess_pool_mcp';
        rig.script({
          options: {},
          turns: [{ steps: [{ type: 'text', text: 'exec-ok' }] }],
        });
        const execRun = startRun(rig, { sessionId, mcpSessionRole: 'executor' });
        assert.equal((await finishRun(rig, execRun)).result.status, 'completed');
        const execArgv = rig.spawns()[0]!['argv'] as string[];
        assert.equal(execArgv.includes('--no-mcp'), true);
        assert.equal(execArgv.includes('builtin:mcp'), false);
        const pidExec = Number(rig.spawns()[0]!['pid']);

        // Planner turn on same session MUST NOT reuse non-MCP executor PID and MUST mount builtin:mcp before hook.
        rig.script({ options: {}, turns: [{ steps: [{ type: 'text', text: 'planner-ok' }] }] });
        const plannerRun = startRun(rig, {
          sessionId,
          mcpSessionRole: 'planner',
          mcpEndpointUrl: 'http://127.0.0.1:9/mcp',
          sessionMcpToken: 'a'.repeat(64),
        });
        assert.equal((await finishRun(rig, plannerRun)).result.status, 'completed');
        assert.equal(rig.spawns().length, 2, 'planner MCP turn must not borrow executor PID');
        const plannerArgv = rig.spawns()[1]!['argv'] as string[];
        assert.equal(plannerArgv.includes('--no-mcp'), false);
        assert.equal(plannerArgv[plannerArgv.indexOf('-e') + 1], 'builtin:mcp');
        const pidPlanner = Number(rig.spawns()[1]!['pid']);
        assert.notEqual(pidPlanner, pidExec);
        await waitForCondition(() => !isPidAlive(pidExec), 5_000);

        // Mutating pi-agent/mcp.json must invalidate the pooled planner process.
        const mcpJsonPath = path.join(rig.h.sandboxDir, 'pi-agent', 'mcp.json');
        assert.equal(
          fs.existsSync(mcpJsonPath),
          true,
          'PiDriver auto-creates pi-agent/mcp.json when missing',
        );
        const parsedMcp = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8')) as {
          autoEnableCodemode: boolean;
          mcpServers: Record<string, { exposure: string; toolExposure?: Record<string, string> }>;
        };
        assert.equal(parsedMcp.autoEnableCodemode, false);
        assert.equal(parsedMcp.mcpServers['agent-delegate']?.exposure, 'direct');
        assert.equal(
          parsedMcp.mcpServers['agent-delegate']?.toolExposure?.['approve_tool'],
          'hidden',
        );
        fs.writeFileSync(
          mcpJsonPath,
          JSON.stringify({
            autoEnableCodemode: false,
            mcpServers: {
              'agent-delegate': {
                type: 'http',
                url: 'http://127.0.0.1:9/mcp',
                headers: { Authorization: `Bearer ${'b'.repeat(64)}` },
                exposure: 'direct',
                toolExposure: { approve_tool: 'hidden' },
              },
            },
          }),
        );
        rig.script({
          options: {},
          turns: [{ steps: [{ type: 'text', text: 'planner-token-rotated' }] }],
        });
        const plannerRun2 = startRun(rig, {
          sessionId,
          mcpSessionRole: 'planner',
          mcpEndpointUrl: 'http://127.0.0.1:9/mcp',
          sessionMcpToken: 'b'.repeat(64),
        });
        assert.equal((await finishRun(rig, plannerRun2)).result.status, 'completed');
        assert.equal(rig.spawns().length, 3, 'mcp.json change invalidates pooled PID');

        // Non-pooled readOnly + enableMcp runs in certified RPC mode with mcp__* allowlisted in --tools.
        const nonPoolRig = await makeRig({
          persistentSessionPool: false,
          certifier: async () => CERT_OK,
        });
        try {
          nonPoolRig.script({
            options: {},
            turns: [{ steps: [{ type: 'text', text: 'ro-mcp-ok' }] }],
          });
          const roRun = startRun(nonPoolRig, {
            sessionId: 'sess_ro_mcp',
            readOnly: true,
            mcpSessionRole: 'planner',
            mcpEndpointUrl: 'http://127.0.0.1:9/mcp',
            sessionMcpToken: 'c'.repeat(64),
            allowedMcpTools: [
              'list_roster_agents',
              'mcp__agent_delegate__list_roster_agents',
              'mcp__agent_delegate__approve_tool',
            ],
          });
          const roRes = await finishRun(nonPoolRig, roRun);
          assert.equal(roRes.result.status, 'completed');
          assert.equal(roRes.result.executionMode, 'rpc-hook');
          const roArgv = nonPoolRig.spawns()[0]!['argv'] as string[];
          assert.equal(roArgv[roArgv.indexOf('-e') + 1], 'builtin:mcp');
          assert.equal(
            roArgv[roArgv.indexOf('--tools') + 1],
            'read,grep,find,ls,mcp__agent_delegate__list_roster_agents',
          );
        } finally {
          await nonPoolRig.cleanup();
        }

        // Binary without builtin:mcp support fails closed on MCP turns.
        cert = {
          ...CERT_OK,
          mcpSupported: false,
          key: 'no-mcp-key',
          flags: { noContextFiles: true, noApprove: true, builtinMcp: false },
        };
        const failRig = await makeRig({
          persistentSessionPool: false,
          certifier: async () => cert,
        });
        try {
          const badRun = startRun(failRig, {
            sessionId: 'sess_fail_mcp',
            mcpSessionRole: 'planner',
            mcpEndpointUrl: 'http://127.0.0.1:9/mcp',
            sessionMcpToken: 'd'.repeat(64),
          });
          const badRes = await finishRun(failRig, badRun);
          assert.equal(badRes.result.status, 'failed');
          assert.match(badRes.result.errorMessage ?? '', /builtin:mcp/i);
        } finally {
          await failRig.cleanup();
        }
      } finally {
        await rig.cleanup();
      }
    },
  );
});
