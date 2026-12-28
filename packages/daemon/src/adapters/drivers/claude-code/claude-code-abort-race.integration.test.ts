/**
 * M5 regression: `abort()` racing the pre-spawn / spawn window must ALWAYS terminate the turn.
 *
 * Defect (candidate 8df3e2f): `doAbort()` read `handleRef`, which is null until `spawnManaged`
 * resolves, returned immediately AND cached that resolved promise. The run path only re-checked
 * `abortRequested` BEFORE the spawn, so an abort landing inside the spawn window delivered the
 * prompt and then awaited `spawned.wait()` forever: `result` never settled, no terminal event was
 * emitted, every later `abort()` / `disposeSession()` was a no-op, and the fake CLI child stayed
 * alive until `shutdownAll()`.
 *
 * Every case below is bounded by `bounded()`: a regression FAILS LOUDLY (assert on the timeout)
 * instead of hanging the suite.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import type { CaptureBaselineOptions, WorkspaceBaseline } from '../../git-overlay/types.js';
import {
  buildSystemdUnitName,
  inspectSystemdUnit,
  type ManagedProcessHandle,
  type ManagedSpawnSpec,
} from '../../supervisor/index.js';
import type { DriverTurnRequest, DriverTurnResult } from '../core/index.js';
import {
  collect,
  isPidAlive,
  TEST_TIMEOUT_MS,
  types,
  waitForCondition,
  createDriverHarnessWith,
  type HarnessOptions,
} from '@agent-delegate/test-kit';
import { ClaudeCodeDriver, type DriverMounter, type DriverSupervisor } from './index.js';
import type { ClaudeCodeDriverOptions } from './claude-turn-runner.js';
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

const T = { timeout: TEST_TIMEOUT_MS };
/** Upper bound for abort settlement: the driver grace is 3 s, so 10 s is generous but bounded. */
const ABORT_BUDGET_MS = 10_000;
/** Artificial spawn delay (challenger E8): makes the pre-handle abort window deterministic. */
const SPAWN_DELAY_MS = 150;
/** Abort lands inside that window. */
const ABORT_AT_MS = 20;

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Terminal = Extract<CanonicalAgentEvent, { type: 'turn_completed' | 'turn_failed' }>;

/** Rejects with a loud message when `promise` does not settle inside `ms`. */
async function bounded<V>(promise: Promise<V>, ms: number, label: string): Promise<V> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`${label} did not settle within ${ms}ms (abort/spawn race regression)`),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Structural supervisor seam: delegates to the real recording supervisor but holds the spawn
 * promise open for `delayMs`, so an abort provably lands BEFORE the driver owns a handle.
 */
interface DelayedSupervisor extends DriverSupervisor {
  readonly specs: ManagedSpawnSpec[];
  readonly handles: ManagedProcessHandle[];
}

function delayedSupervisor(h: Harness, delayMs: number): DelayedSupervisor {
  const inner = h.supervisor;
  const specs: ManagedSpawnSpec[] = [];
  const handles: ManagedProcessHandle[] = [];
  return {
    specs,
    handles,
    async spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle> {
      specs.push(spec);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
      const handle = await inner.spawnManaged(spec);
      handles.push(handle);
      return handle;
    },
  };
}

/** Structural mounter seam whose baseline capture stays pending for `delayMs`. */
function slowBaselineMounter(
  real: DriverMounter,
  delayMs: number,
): DriverMounter & { captures: number } {
  const seam = {
    captures: 0,
    async captureWorkspaceBaseline(
      cwd: string,
      opts?: CaptureBaselineOptions,
    ): Promise<WorkspaceBaseline> {
      seam.captures += 1;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
      return real.captureWorkspaceBaseline(cwd, opts);
    },
    verifyAllowPaths: real.verifyAllowPaths.bind(real),
  };
  return seam;
}

function baseRequest(h: Harness, overrides: Partial<DriverTurnRequest> = {}): DriverTurnRequest {
  return {
    runId: h.runId('run_claude_abort_race'),
    sessionId: 'sess_claude_abort_race',
    prompt: '[scenario:hang] wait forever',
    cwd: h.repoDir,
    env: h.env,
    ...overrides,
  };
}

function makeDriver(h: Harness, extra: Partial<ClaudeCodeDriverOptions> = {}): ClaudeCodeDriver {
  // Production shape (m5-serve-config): the driver is ALWAYS constructed with the shared
  // SessionOverlay, whose `captureWorkspaceBaseline` is the real pre-spawn await that lets an
  // abort land before `spawnManaged`. The race regressions must model that shape; the explicit
  // no-mounter case below pins the honest contract for the optional-seam configuration.
  return new ClaudeCodeDriver({
    supervisor: h.supervisor,
    broker: h.broker,
    env: h.env,
    mounter: h.mounter,
    ...extra,
  });
}

/** The turn ended `aborted` with exactly one terminal event, and no process is left behind. */
function assertAborted(result: DriverTurnResult, events: readonly CanonicalAgentEvent[]): void {
  assert.equal(result.status, 'aborted');
  assert.equal(result.failureReason, 'aborted');
  const terminals = events.filter(
    (e): e is Terminal => e.type === 'turn_completed' || e.type === 'turn_failed',
  );
  assert.equal(terminals.length, 1, 'exactly ONE terminal event');
  const terminal = terminals[0]!;
  assert.equal(terminal.type, 'turn_failed');
  assert.equal(terminal.type === 'turn_failed' && terminal.reason, 'aborted');
  assert.equal(events.at(-1)?.type, 'turn_failed', 'terminal event is last');
}

/**
 * No leaked supervision state, checked BEFORE any `shutdownAll()`: the managed child is dead and
 * the supervisor's own transient unit (the name Tier-1 systemd derives from the runId) is not
 * active. On backends without systemd units the unit name simply never exists, so the same
 * assertion holds everywhere.
 */
async function assertNothingLeaked(
  _h: Harness,
  runId: string,
  handle: ManagedProcessHandle | undefined,
): Promise<void> {
  if (handle !== undefined) {
    const exit = await bounded(handle.wait(), ABORT_BUDGET_MS, 'managed child exit');
    assert.equal(
      exit.stopRequested,
      true,
      'the spawned CLI must be stopped through the grace path',
    );
    await waitForCondition(() => handle.pid === null || !isPidAlive(handle.pid));
  }
  const unit = await bounded(
    inspectSystemdUnit(buildSystemdUnitName(runId)),
    ABORT_BUDGET_MS,
    'systemd unit inspection',
  );
  assert.ok(unit === null || !unit.isActive, `transient unit for ${runId} must not stay active`);
}

describe('M5 ClaudeCodeDriver abort/spawn race (abort must always terminate the turn)', () => {
  for (const schedule of [
    'same-tick',
    'microtask',
    'nextTick',
    'setTimeout0',
    'setImmediate',
  ] as const) {
    it(
      `abort scheduled ${schedule} after startTurn → aborted, one terminal, no active process`,
      T,
      async () => {
        const h = await createHarness('ad-m5-claude-race-');
        try {
          const handle = makeDriver(h).startTurn(baseRequest(h));
          const fire = (): void => {
            void handle.abort();
          };
          if (schedule === 'same-tick') {
            fire();
          } else if (schedule === 'microtask') {
            void Promise.resolve().then(fire);
          } else if (schedule === 'nextTick') {
            process.nextTick(fire);
          } else if (schedule === 'setTimeout0') {
            setTimeout(fire, 0);
          } else {
            setImmediate(fire);
          }
          const result = await bounded(handle.result, ABORT_BUDGET_MS, `result (${schedule})`);
          const events = await bounded(collect(handle), ABORT_BUDGET_MS, `events (${schedule})`);
          assertAborted(result, events);
          assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
          assert.equal(
            h.supervisor.specs.length,
            0,
            'an abort before the spawn must not spawn a CLI',
          );
          await assertNothingLeaked(h, handle.runId, undefined);
          await bounded(handle.abort(), ABORT_BUDGET_MS, 'second abort');
          assert.equal(
            (await bounded(handle.result, ABORT_BUDGET_MS, 'result after second abort')).status,
            'aborted',
          );
        } finally {
          await h.cleanup();
        }
      },
    );
  }

  for (const abortDelayMs of [0, 5, 15, 30, 60]) {
    it(
      `E8: abort ${abortDelayMs}ms into a 150ms spawn window → aborted, child reaped, no unit, second abort + disposeSession settle`,
      T,
      async () => {
        const h = await createHarness('ad-m5-claude-e8-');
        try {
          const sup = delayedSupervisor(h, SPAWN_DELAY_MS);
          // No mounter here ON PURPOSE: the delayed supervisor must be the ONLY pre-spawn await,
          // so an abort at 0-60ms provably lands inside the SPAWN window (with the real mounter the
          // baseline capture would swallow the abort first and no spawn would ever be issued).
          const driver = makeDriver(h, { supervisor: sup, mounter: undefined });
          const runId = h.runId('run_claude_e8');
          const handle = driver.startTurn(baseRequest(h, { runId }));
          const aborted = new Promise<void>((resolve) => {
            setTimeout(() => {
              resolve(handle.abort());
            }, abortDelayMs);
          });
          const result = await bounded(
            handle.result,
            ABORT_BUDGET_MS,
            `E8 result @${abortDelayMs}ms`,
          );
          await bounded(aborted, ABORT_BUDGET_MS, `E8 abort @${abortDelayMs}ms`);
          const events = await bounded(
            collect(handle),
            ABORT_BUDGET_MS,
            `E8 events @${abortDelayMs}ms`,
          );
          assertAborted(result, events);
          assert.equal(sup.specs.length, 1, 'the spawn was in flight when the abort landed');
          assert.equal(sup.specs[0]!.runId, runId);
          assert.equal(h.supervisor.specs.length, 1, 'exactly one managed process was created');
          await assertNothingLeaked(h, runId, sup.handles[0]);
          // The cached-no-op trap is gone: a SECOND abort and disposeSession both settle.
          await bounded(handle.abort(), ABORT_BUDGET_MS, `E8 second abort @${abortDelayMs}ms`);
          await bounded(
            driver.disposeSession(handle.sessionId),
            ABORT_BUDGET_MS,
            `E8 disposeSession @${abortDelayMs}ms`,
          );
          assert.equal(
            (await bounded(handle.result, ABORT_BUDGET_MS, 'E8 result again')).status,
            'aborted',
          );
          assert.equal(h.broker.pendingCount(), 0);
        } finally {
          await h.cleanup();
        }
      },
    );
  }

  it(
    'E8: disposeSession during the delayed spawn window terminates the turn (not a no-op)',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-dispose-');
      try {
        const sup = delayedSupervisor(h, SPAWN_DELAY_MS);
        // No mounter: the delayed supervisor is the only pre-spawn await (see E8 comment).
        const driver = makeDriver(h, { supervisor: sup, mounter: undefined });
        const runId = h.runId('run_claude_dispose');
        const handle = driver.startTurn(baseRequest(h, { runId }));
        await new Promise<void>((resolve) => {
          setTimeout(resolve, ABORT_AT_MS);
        });
        await bounded(
          driver.disposeSession(handle.sessionId),
          ABORT_BUDGET_MS,
          'disposeSession in spawn window',
        );
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'result after disposeSession');
        const events = await bounded(
          collect(handle),
          ABORT_BUDGET_MS,
          'events after disposeSession',
        );
        assertAborted(result, events);
        await assertNothingLeaked(h, runId, sup.handles[0]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'E8: external AbortSignal fired inside the delayed spawn window → aborted (same path as abort())',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-signal-');
      try {
        const sup = delayedSupervisor(h, SPAWN_DELAY_MS);
        const controller = new AbortController();
        const runId = h.runId('run_claude_signal');
        const handle = makeDriver(h, { supervisor: sup, mounter: undefined }).startTurn(
          baseRequest(h, { runId, signal: controller.signal }),
        );
        setTimeout(() => controller.abort(new Error('cancelled during spawn')), ABORT_AT_MS);
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'signal result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'signal events');
        assertAborted(result, events);
        await assertNothingLeaked(h, runId, sup.handles[0]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('same-tick external AbortSignal → aborted, no spawn, no unit', T, async () => {
    const h = await createHarness('ad-m5-claude-signal0-');
    try {
      const controller = new AbortController();
      const runId = h.runId('run_claude_signal0');
      const handle = makeDriver(h).startTurn(baseRequest(h, { runId, signal: controller.signal }));
      controller.abort(new Error('cancelled in the same tick'));
      const result = await bounded(handle.result, ABORT_BUDGET_MS, 'same-tick signal result');
      const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'same-tick signal events');
      assertAborted(result, events);
      assert.equal(h.supervisor.specs.length, 0, 'a same-tick signal abort must not spawn a CLI');
      await assertNothingLeaked(h, runId, undefined);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'already-aborted signal → ZERO spawns even WITHOUT a mounter (strictly-knowable top-of-run check)',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-preabort-nomount-');
      try {
        const controller = new AbortController();
        controller.abort(new Error('cancelled before startTurn'));
        const runId = h.runId('run_claude_preabort_nomount');
        // No mounter: there is NO await before `spawnManaged`, so the only thing that can keep the
        // CLI unspawned here is the driver's own top-of-run `req.signal?.aborted` check.
        const handle = makeDriver(h, { mounter: undefined }).startTurn(
          baseRequest(h, { runId, signal: controller.signal }),
        );
        const result = await bounded(
          handle.result,
          ABORT_BUDGET_MS,
          'pre-aborted (no mounter) result',
        );
        const events = await bounded(
          collect(handle),
          ABORT_BUDGET_MS,
          'pre-aborted (no mounter) events',
        );
        assertAborted(result, events);
        assert.deepEqual(types(events), ['turn_started', 'turn_failed']);
        assert.equal(
          h.supervisor.specs.length,
          0,
          'an already-aborted signal must never spawn a CLI',
        );
        await assertNothingLeaked(h, runId, undefined);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'no mounter seam → abort before the spawn is honest spawn-then-stop (one child, stopped, reaped)',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-nomount-');
      try {
        const runId = h.runId('run_claude_nomount');
        // Without the optional `mounter` seam there is no await between `startTurn` and
        // `spawnManaged`, so a same-tick `abort()` legitimately lands after the spawn was issued.
        // The contract for that configuration is: exactly one child, stopped through the grace path,
        // reaped, and exactly one terminal `aborted` — never a dangling turn.
        const handle = makeDriver(h, { mounter: undefined }).startTurn(baseRequest(h, { runId }));
        void handle.abort();
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'no-mounter result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'no-mounter events');
        assertAborted(result, events);
        assert.equal(
          h.supervisor.specs.length,
          1,
          'spawn-then-stop is the contract without a pre-spawn await',
        );
        await assertNothingLeaked(h, runId, h.supervisor.handles[0]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('abort while captureWorkspaceBaseline is slow → aborted WITHOUT spawning', T, async () => {
    const h = await createHarness('ad-m5-claude-baseline-');
    try {
      const mounter = slowBaselineMounter(h.mounter, SPAWN_DELAY_MS);
      const handle = makeDriver(h, { mounter }).startTurn(baseRequest(h));
      setTimeout(() => {
        void handle.abort();
      }, ABORT_AT_MS);
      const result = await bounded(handle.result, ABORT_BUDGET_MS, 'slow-baseline result');
      const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'slow-baseline events');
      assertAborted(result, events);
      assert.equal(mounter.captures, 1);
      assert.equal(
        h.supervisor.specs.length,
        0,
        'no CLI may be spawned for an already-aborted turn',
      );
    } finally {
      await h.cleanup();
    }
  });

  it(
    'pre-aborted signal → aborted without spawning; a later abort() is a settled no-op',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-preabort-');
      try {
        const controller = new AbortController();
        controller.abort(new Error('cancelled before start'));
        const handle = makeDriver(h).startTurn(baseRequest(h, { signal: controller.signal }));
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'pre-aborted result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'pre-aborted events');
        assertAborted(result, events);
        assert.equal(h.supervisor.specs.length, 0);
        await bounded(handle.abort(), ABORT_BUDGET_MS, 'abort after pre-aborted turn');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'abort while a permission is pending → aborted, pending expired, MCP session revoked',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-perm-');
      const mcp = await h.startMcpServer();
      try {
        const sessionId = 'sess_claude_race_perm';
        const mounted = await h.mounter.mountOverlay({
          sessionId,
          adapterId: 'claude-code',
          cwd: h.repoDir,
          mcpUrl: mcp.url,
        });
        const driver = makeDriver(h, { mcpServer: mcp.server });
        const before = h.pendingIds.length;
        const handle = driver.startTurn(
          baseRequest(h, {
            sessionId,
            prompt: '[scenario:permission-hang] push branch',
            mcpConfigPath: mounted.mcpConfigPath,
            sessionMcpToken: mounted.sessionMcpToken,
            trustMode: 'strict',
          }),
        );
        await waitForCondition(() => h.pendingIds.length > before);
        assert.equal(h.broker.pendingCount(), 1);
        await bounded(handle.abort(), ABORT_BUDGET_MS, 'abort with pending permission');
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'pending-permission result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'pending-permission events');
        assertAborted(result, events);
        assert.equal(h.broker.pendingCount(), 0);
        assert.equal(mcp.server.hasSession(sessionId), false);
      } finally {
        await mcp.close();
        await h.cleanup();
      }
    },
  );

  it(
    'abort after completion is an idempotent no-op (one terminal, completed result kept)',
    T,
    async () => {
      const h = await createHarness('ad-m5-claude-after-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, { prompt: '[scenario:happy-chat] hello' }),
        );
        const completed = await bounded(handle.result, ABORT_BUDGET_MS, 'completed result');
        assert.equal(completed.status, 'completed');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'completed events');
        await bounded(handle.abort(), ABORT_BUDGET_MS, 'abort after completion');
        const again = await bounded(handle.result, ABORT_BUDGET_MS, 'result after late abort');
        assert.equal(again.status, 'completed');
        assert.equal(again, completed);
        assert.equal(
          events.filter((e) => e.type === 'turn_completed' || e.type === 'turn_failed').length,
          1,
        );
        assert.equal(types(events).at(-1), 'turn_completed');
      } finally {
        await h.cleanup();
      }
    },
  );
});
