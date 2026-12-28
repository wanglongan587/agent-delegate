/**
 * M5 regression: `abort()` racing the pre-spawn / spawn window must ALWAYS terminate the turn.
 *
 * Defect (candidate 8df3e2f, identical pattern in ClaudeCodeDriver): `doAbort()` read `handleRef`,
 * which is null until `spawnManaged` resolves, returned immediately AND cached that resolved
 * promise. The run path only re-checked `abortRequested` BEFORE the spawn, so an abort landing
 * inside the spawn window left the CLI running and awaited `spawned.wait()` forever: `result` never
 * settled, no terminal event was emitted, every later `abort()` / `disposeSession()` was a no-op,
 * and the fake CLI child stayed alive until `shutdownAll()`.
 *
 * Every case below is bounded by `bounded()`: a regression FAILS LOUDLY (rejection on the timeout)
 * instead of hanging the suite. Nothing is asserted through `shutdownAll()` — the leak checks run
 * BEFORE the harness cleanup.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
import {
  PI_AGENT_DIR_NAME,
  type DriverMounter,
  type DriverSupervisor,
} from './pi-config-injector.js';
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

const T = { timeout: TEST_TIMEOUT_MS };
/** Upper bound for abort settlement: the driver grace is 3 s, so 20 s gives Windows parallel test runs headroom while remaining strictly bounded. */
const ABORT_BUDGET_MS = 20_000;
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
    runId: h.runId('run_pi_abort_race'),
    sessionId: 'sess_pi_abort_race',
    prompt: '[scenario:hang] wait forever',
    cwd: h.repoDir,
    sandboxDir: h.sandboxDir,
    env: h.env,
    ...overrides,
  };
}

function makeDriver(h: Harness, extra: Partial<PiDriverOptions> = {}): PiDriver {
  // Production shape (m5-serve-config): the driver is ALWAYS constructed with the shared
  // SessionOverlay, whose `captureWorkspaceBaseline` is the real pre-spawn await that lets an
  // abort land before `spawnManaged`. The race regressions must model that shape; the explicit
  // no-mounter case below pins the honest contract for the optional-seam configuration.
  // Legacy JSON regression coverage: the certifier answers instantly (uncertified) so the spawn-window
  // timing these races model is not shifted by the (real) offline RPC self-test latency.
  const instantUncertified = async () => ({
    certified: false,
    mcpSupported: false,
    reasons: ['legacy json regression coverage'],
    key: null,
    flags: { noContextFiles: false, noApprove: false, builtinMcp: false },
    version: null,
    durationMs: 0,
  });
  return new PiDriver({
    supervisor: h.supervisor,
    broker: h.broker,
    env: h.env,
    mounter: h.mounter,
    rpcCertifier: instantUncertified,
    ...extra,
  });
}

/** The turn ended `aborted` with exactly one terminal event. */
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

describe('M5 PiDriver abort/spawn race (abort must always terminate the turn)', () => {
  for (const schedule of [
    'same-tick',
    'microtask',
    'nextTick',
    'setTimeout0',
    'setImmediate',
  ] as const) {
    it(
      `abort scheduled ${schedule} after startTurn → aborted, one terminal, no spawn`,
      T,
      async () => {
        const h = await createHarness('ad-m5-pi-race-');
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
          await assertNothingLeaked(handle.runId, undefined);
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
        const h = await createHarness('ad-m5-pi-e8-');
        try {
          const sup = delayedSupervisor(h, SPAWN_DELAY_MS);
          // No mounter here ON PURPOSE: the delayed supervisor must be the ONLY pre-spawn await,
          // so an abort at 0-60ms provably lands inside the SPAWN window (with the real mounter the
          // baseline capture would swallow the abort first and no spawn would ever be issued).
          const driver = makeDriver(h, { supervisor: sup, mounter: undefined });
          const runId = h.runId('run_pi_e8');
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
          await assertNothingLeaked(runId, sup.handles[0]);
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
      const h = await createHarness('ad-m5-pi-dispose-');
      try {
        const sup = delayedSupervisor(h, SPAWN_DELAY_MS);
        // No mounter: the delayed supervisor is the only pre-spawn await (see E8 comment).
        const driver = makeDriver(h, { supervisor: sup, mounter: undefined });
        const runId = h.runId('run_pi_dispose');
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
        await assertNothingLeaked(runId, sup.handles[0]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'E8: external AbortSignal fired inside the delayed spawn window → aborted (same path as abort())',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-signal-');
      try {
        const sup = delayedSupervisor(h, SPAWN_DELAY_MS);
        const controller = new AbortController();
        const runId = h.runId('run_pi_signal');
        const handle = makeDriver(h, { supervisor: sup, mounter: undefined }).startTurn(
          baseRequest(h, { runId, signal: controller.signal }),
        );
        setTimeout(() => controller.abort(new Error('cancelled during spawn')), ABORT_AT_MS);
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'signal result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'signal events');
        assertAborted(result, events);
        await assertNothingLeaked(runId, sup.handles[0]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('same-tick external AbortSignal → aborted, no spawn, no unit', T, async () => {
    const h = await createHarness('ad-m5-pi-signal0-');
    try {
      const controller = new AbortController();
      const runId = h.runId('run_pi_signal0');
      const handle = makeDriver(h).startTurn(baseRequest(h, { runId, signal: controller.signal }));
      controller.abort(new Error('cancelled in the same tick'));
      const result = await bounded(handle.result, ABORT_BUDGET_MS, 'same-tick signal result');
      const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'same-tick signal events');
      assertAborted(result, events);
      assert.equal(h.supervisor.specs.length, 0, 'a same-tick signal abort must not spawn a CLI');
      await assertNothingLeaked(runId, undefined);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'already-aborted signal → ZERO spawns, ZERO session-dir setup even WITHOUT a mounter',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-preabort-nomount-');
      try {
        const controller = new AbortController();
        controller.abort(new Error('cancelled before startTurn'));
        const runId = h.runId('run_pi_preabort_nomount');
        const agentDir = path.join(h.sandboxDir, PI_AGENT_DIR_NAME);
        assert.equal(fs.existsSync(agentDir), false, 'precondition: no session dir exists yet');
        // No mounter: there is NO await before `spawnManaged`, so the only things that can keep
        // the CLI unspawned and the session dir uncreated are the driver's own strictly-knowable
        // pre-abort checks (synchronous setup skip + top-of-run `req.signal?.aborted`).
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
        assert.equal(
          fs.existsSync(agentDir),
          false,
          'a cancelled turn must not create the Pi session dir',
        );
        await assertNothingLeaked(runId, undefined);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'no mounter seam → abort before the spawn is honest spawn-then-stop (one child, stopped, reaped)',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-nomount-');
      try {
        const runId = h.runId('run_pi_nomount');
        // Without the optional `mounter` seam there is no await between `startTurn` and
        // `spawnManaged` once the certification cache is warm (populated by startup doctor probe),
        // so a same-tick `abort()` legitimately lands after the spawn was issued.
        // The contract for that configuration is: exactly one child, stopped through the grace path,
        // reaped, and exactly one terminal `aborted` — never a dangling turn.
        const driver = makeDriver(h, { mounter: undefined });
        await driver.probe({ env: h.env, userHomeDir: path.join(h.tmp, 'home'), cwd: h.tmp });
        const handle = driver.startTurn(baseRequest(h, { runId }));
        void handle.abort();
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'no-mounter result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'no-mounter events');
        assertAborted(result, events);
        assert.equal(
          h.supervisor.specs.length,
          1,
          'spawn-then-stop is the contract without a pre-spawn await',
        );
        await assertNothingLeaked(runId, h.supervisor.handles[0]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('abort while captureWorkspaceBaseline is slow → aborted WITHOUT spawning', T, async () => {
    const h = await createHarness('ad-m5-pi-baseline-');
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
      await assertNothingLeaked(handle.runId, undefined);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'pre-aborted signal → aborted without spawning; a later abort() is a settled no-op',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-preabort-');
      try {
        const controller = new AbortController();
        controller.abort(new Error('cancelled before start'));
        const handle = makeDriver(h).startTurn(baseRequest(h, { signal: controller.signal }));
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'pre-aborted result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'pre-aborted events');
        assertAborted(result, events);
        assert.equal(h.supervisor.specs.length, 0);
        await bounded(handle.abort(), ABORT_BUDGET_MS, 'abort after pre-aborted turn');
        await assertNothingLeaked(handle.runId, undefined);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'abort mid-turn with a pending broker request → aborted, request expired, child reaped',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-perm-');
      try {
        // Pi never suspends on permissions (interactiveApproval=false), so the pending request is
        // registered on the broker directly: abort must expire it and still terminate the turn.
        // No mounter: the spawn is issued synchronously, and we still WAIT for the managed process
        // to exist before inserting the permission row (`permission_requests.process_run_id` is a
        // FK into `process_runs`, which `spawnManaged` creates).
        const handle = makeDriver(h, { mounter: undefined }).startTurn(baseRequest(h));
        await waitForCondition(() => h.supervisor.handles.length === 1);
        const pending = h.broker.requestApproval({
          runId: handle.runId,
          sessionId: handle.sessionId,
          adapterId: 'pi',
          toolName: 'bash',
          category: 'bash',
          description: 'Execute bash: sleep 60',
          targetPaths: [],
          command: 'sleep 60',
          rawInput: { command: 'sleep 60' },
          processRunId: handle.runId,
          workspaceId: null,
          channelId: null,
          subtaskId: null,
          agentId: null,
          onEvent: () => {},
        });
        const expired = pending;
        await waitForCondition(() => h.broker.pendingCount() === 1);
        await bounded(handle.abort(), ABORT_BUDGET_MS, 'abort with pending broker request');
        const result = await bounded(handle.result, ABORT_BUDGET_MS, 'pending-request result');
        const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'pending-request events');
        assertAborted(result, events);
        assert.equal(
          h.broker.pendingCount(),
          0,
          'expirePendingForRun must settle the pending request',
        );
        const outcome = await bounded(expired, ABORT_BUDGET_MS, 'pending request settlement');
        assert.equal(outcome.expired, true);
        assert.equal(outcome.decision, 'deny');
        await assertNothingLeaked(handle.runId, h.supervisor.handles[0]);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'abort after completion is an idempotent no-op (one terminal, completed result kept)',
    T,
    async () => {
      const h = await createHarness('ad-m5-pi-after-');
      try {
        const handle = makeDriver(h).startTurn(
          baseRequest(h, { prompt: '[scenario:happy-chat] hello pi' }),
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
