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
import type { CanonicalAgentEvent } from '@agent-delegate/shared';
import type { WorkspaceBaseline } from '../../sandbox/index.js';
import type { ManagedProcessHandle, ManagedSpawnSpec } from '../../supervisor/index.js';
import type { DriverTurnRequest, DriverTurnResult } from '../core/index.js';
import {
  collect,
  createHarness,
  isPidAlive,
  TEST_TIMEOUT_MS,
  types,
  waitForCondition,
} from '../_shared/driver-test-harness.js';
import { ClaudeCodeDriver, type ClaudeCodeDriverOptions, type DriverMounter, type DriverSupervisor } from './claude-code-driver.js';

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
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms (abort/spawn race regression)`)), ms);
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
function delayedSupervisor(inner: DriverSupervisor, delayMs: number): DriverSupervisor & { readonly specs: ManagedSpawnSpec[]; readonly handles: ManagedProcessHandle[] } {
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
function slowBaselineMounter(real: DriverMounter, delayMs: number): DriverMounter & { captures: number } {
  const seam = {
    captures: 0,
    async captureWorkspaceBaseline(cwd: string, opts?: Parameters<DriverMounter['captureWorkspaceBaseline']>[1]): Promise<WorkspaceBaseline> {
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
  return new ClaudeCodeDriver({ supervisor: h.supervisor, broker: h.broker, env: h.env, ...extra });
}

/** The turn ended `aborted` with exactly one terminal event, and no process is left behind. */
function assertAborted(result: DriverTurnResult, events: readonly CanonicalAgentEvent[]): void {
  assert.equal(result.status, 'aborted');
  assert.equal(result.failureReason, 'aborted');
  const terminals = events.filter((e): e is Terminal => e.type === 'turn_completed' || e.type === 'turn_failed');
  assert.equal(terminals.length, 1, 'exactly ONE terminal event');
  const terminal = terminals[0]!;
  assert.equal(terminal.type, 'turn_failed');
  assert.equal(terminal.type === 'turn_failed' && terminal.reason, 'aborted');
  assert.equal(events.at(-1)?.type, 'turn_failed', 'terminal event is last');
}

describe('M5 ClaudeCodeDriver abort/spawn race (abort must always terminate the turn)', () => {
  for (const schedule of ['same-tick', 'microtask', 'nextTick', 'setTimeout0', 'setImmediate'] as const) {
    it(`abort scheduled ${schedule} after startTurn → aborted, one terminal, no active process`, T, async () => {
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
        assert.equal(h.supervisor.specs.length, 0, 'an abort before the spawn must not spawn a CLI');
        await bounded(handle.abort(), ABORT_BUDGET_MS, 'second abort');
        assert.equal((await bounded(handle.result, ABORT_BUDGET_MS, 'result after second abort')).status, 'aborted');
      } finally {
        await h.cleanup();
      }
    });
  }

  it('E8: abort inside a 150ms-delayed spawn window → aborted, child reaped, second abort + disposeSession settle', T, async () => {
    const h = await createHarness('ad-m5-claude-e8-');
    try {
      const sup = delayedSupervisor(h.supervisor, SPAWN_DELAY_MS);
      const driver = makeDriver(h, { supervisor: sup });
      const runId = h.runId('run_claude_e8');
      const handle = driver.startTurn(baseRequest(h, { runId }));
      const abortAt = new Promise<void>((resolve) => {
        setTimeout(() => {
          void handle.abort();
          resolve();
        }, ABORT_AT_MS);
      });
      const result = await bounded(handle.result, ABORT_BUDGET_MS, 'E8 result');
      await abortAt;
      const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'E8 events');
      assertAborted(result, events);
      assert.equal(sup.specs.length, 1, 'the spawn was in flight when the abort landed');
      assert.equal(sup.specs[0]!.runId, runId);
      const spawned = sup.handles[0]!;
      const exit = await bounded(spawned.wait(), ABORT_BUDGET_MS, 'E8 child exit');
      assert.equal(exit.stopRequested, true, 'the spawned CLI was stopped through the grace path');
      assert.equal(h.supervisor.specs.length, 1);
      // No leaked process: the supervisor released the handle and the child is gone.
      await waitForCondition(() => spawned.pid === null || !isPidAlive(spawned.pid));
      // The cached-no-op trap is gone: a SECOND abort and disposeSession both settle.
      await bounded(handle.abort(), ABORT_BUDGET_MS, 'E8 second abort');
      await bounded(driver.disposeSession(handle.sessionId), ABORT_BUDGET_MS, 'E8 disposeSession');
      assert.equal((await bounded(handle.result, ABORT_BUDGET_MS, 'E8 result again')).status, 'aborted');
    } finally {
      await h.cleanup();
    }
  });

  it('E8: disposeSession during the delayed spawn window terminates the turn (not a no-op)', T, async () => {
    const h = await createHarness('ad-m5-claude-dispose-');
    try {
      const sup = delayedSupervisor(h.supervisor, SPAWN_DELAY_MS);
      const driver = makeDriver(h, { supervisor: sup });
      const handle = driver.startTurn(baseRequest(h));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ABORT_AT_MS);
      });
      await bounded(driver.disposeSession(handle.sessionId), ABORT_BUDGET_MS, 'disposeSession in spawn window');
      const result = await bounded(handle.result, ABORT_BUDGET_MS, 'result after disposeSession');
      const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'events after disposeSession');
      assertAborted(result, events);
      const spawned = sup.handles[0]!;
      assert.equal((await bounded(spawned.wait(), ABORT_BUDGET_MS, 'child exit')).stopRequested, true);
      await waitForCondition(() => spawned.pid === null || !isPidAlive(spawned.pid));
    } finally {
      await h.cleanup();
    }
  });

  it('E8: external AbortSignal fired inside the delayed spawn window → aborted (same path as abort())', T, async () => {
    const h = await createHarness('ad-m5-claude-signal-');
    try {
      const sup = delayedSupervisor(h.supervisor, SPAWN_DELAY_MS);
      const controller = new AbortController();
      const handle = makeDriver(h, { supervisor: sup }).startTurn(baseRequest(h, { signal: controller.signal }));
      setTimeout(() => controller.abort(new Error('cancelled during spawn')), ABORT_AT_MS);
      const result = await bounded(handle.result, ABORT_BUDGET_MS, 'signal result');
      const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'signal events');
      assertAborted(result, events);
      const spawned = sup.handles[0]!;
      assert.equal((await bounded(spawned.wait(), ABORT_BUDGET_MS, 'signal child exit')).stopRequested, true);
      await waitForCondition(() => spawned.pid === null || !isPidAlive(spawned.pid));
    } finally {
      await h.cleanup();
    }
  });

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
      assert.equal(h.supervisor.specs.length, 0, 'no CLI may be spawned for an already-aborted turn');
    } finally {
      await h.cleanup();
    }
  });

  it('pre-aborted signal → aborted without spawning; a later abort() is a settled no-op', T, async () => {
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
  });

  it('abort while a permission is pending → aborted, pending expired, MCP session revoked', T, async () => {
    const h = await createHarness('ad-m5-claude-perm-');
    const mcp = await h.startMcpServer();
    try {
      const sessionId = 'sess_claude_race_perm';
      const mounted = await h.mounter.mountSession({ sessionId, adapterId: 'claude-code', cwd: h.repoDir, mcpUrl: mcp.url });
      const driver = makeDriver(h, { mcpServer: mcp.server });
      const before = h.pendingIds.length;
      const handle = driver.startTurn(
        baseRequest(h, {
          sessionId,
          prompt: '[scenario:permission-hang] push branch',
          mcpConfigPath: mounted.mcpConfigPath,
          sessionMcpToken: mounted.sessionMcpToken,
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
  });

  it('abort after completion is an idempotent no-op (one terminal, completed result kept)', T, async () => {
    const h = await createHarness('ad-m5-claude-after-');
    try {
      const handle = makeDriver(h).startTurn(baseRequest(h, { prompt: '[scenario:happy-chat] hello' }));
      const completed = await bounded(handle.result, ABORT_BUDGET_MS, 'completed result');
      assert.equal(completed.status, 'completed');
      const events = await bounded(collect(handle), ABORT_BUDGET_MS, 'completed events');
      await bounded(handle.abort(), ABORT_BUDGET_MS, 'abort after completion');
      const again = await bounded(handle.result, ABORT_BUDGET_MS, 'result after late abort');
      assert.equal(again.status, 'completed');
      assert.equal(again, completed);
      assert.equal(events.filter((e) => e.type === 'turn_completed' || e.type === 'turn_failed').length, 1);
      assert.equal(types(events).at(-1), 'turn_completed');
    } finally {
      await h.cleanup();
    }
  });
});