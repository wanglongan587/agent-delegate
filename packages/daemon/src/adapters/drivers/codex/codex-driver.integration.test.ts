import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CreateDriverRunResponseSchema,
  DaemonListeningBannerSchema,
  type CanonicalAgentEvent,
} from '@agent-delegate/contracts';
import { isPosixPlatform, resolveSpawnTarget } from '../../../config/index.js';
import { readRawLogPointerUtf8 } from '../../supervisor/index.js';
import { cleanupDir, makeIsolatedEnv } from '@agent-delegate/test-kit';
import { InvalidSessionIdError, SteerFallbackError } from '../core/types.js';
import { describeCodexBinaryMissing } from './codex-config-injector.js';
import { CodexDriver } from './codex-driver.js';
import {
  buildIsolatedEnv,
  checkGitClean,
  collectEvents,
  FAKE_CODEX,
  initGitRepo,
  isPidAlive,
  createVerifyResultMounter,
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

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function types(events: CanonicalAgentEvent[]): string[] {
  return events.map((e) => e.type);
}

function firstOfType<T extends CanonicalAgentEvent['type']>(
  events: CanonicalAgentEvent[],
  type: T,
): Extract<CanonicalAgentEvent, { type: T }> | undefined {
  return events.find((e) => e.type === type) as
    Extract<CanonicalAgentEvent, { type: T }> | undefined;
}

const EXPECTED_SMART_SANDBOX_MODE =
  process.platform === 'win32' ? 'danger-full-access' : 'workspace-write';

function makeDriver(
  h: LiveHarness,
  opts?: Partial<ConstructorParameters<typeof CodexDriver>[0]>,
): CodexDriver {
  return new CodexDriver({
    supervisor: h.supervisor,
    mounter: h.mounter,
    broker: h.broker,
    env: h.env,
    ...opts,
  });
}

async function runTurn(
  driver: CodexDriver,
  h: LiveHarness,
  prompt: string,
  extra?: Partial<Parameters<CodexDriver['startTurn']>[0]>,
): Promise<{
  events: CanonicalAgentEvent[];
  result: Awaited<ReturnType<CodexDriver['startTurn']>['result']>;
}> {
  const handle = driver.startTurn({
    // Harness-unique runId: supervisor log dirs and — on the `auto`/systemd backend — transient
    // unit names derive from it, so it must never be a fixed literal shared across suites.
    runId: h.runId('run_c'),
    sessionId: 'sess_c1',
    prompt,
    cwd: h.repoDir,
    env: h.env,
    trustMode: 'sandbox_smart',
    ...extra,
  });
  const [events, result] = await Promise.all([collectEvents(handle.events), handle.result]);
  return { events, result };
}

describe('F17 CodexDriver — live fake-codex (app-server primary)', () => {
  it(
    'happy-chat: ordered deltas, usage 90/32/10/8, nativeSessionId codex_thr_*, completed exit 0, git clean',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-chat-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] hi there');
        assert.deepEqual(types(events), [
          'turn_started',
          'thinking_delta',
          'text_delta',
          'usage_updated',
          'turn_completed',
        ]);
        const started = firstOfType(events, 'turn_started')!;
        assert.match(started.nativeSessionId ?? '', /^codex_thr_/);
        const usage = firstOfType(events, 'usage_updated')!;
        assert.deepEqual(
          [usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.reasoningTokens],
          [90, 32, 10, 8],
        );
        const completed = firstOfType(events, 'turn_completed')!;
        assert.equal(completed.stopReason, 'completed');
        assert.ok(typeof completed.durationMs === 'number');
        assert.equal(result.status, 'completed');
        assert.equal(result.exitCode, 0);
        assert.equal(result.text, 'Hello from fake-codex! Echo: hi there');
        assert.equal(result.nativeSessionId, started.nativeSessionId);
        assert.equal(result.processRunId, `${result.runId}_appsrv`);
        assert.ok(
          result.logPath &&
            result.logPath.endsWith(path.join(`${result.runId}_appsrv`, 'agent.jsonl')),
        );
        assert.ok(result.stderrPath);
        assert.deepEqual(result.usage, {
          inputTokens: 90,
          outputTokens: 32,
          cachedInputTokens: 10,
          reasoningTokens: 8,
        });
        assert.equal(await checkGitClean(h.repoDir), true);
        // argv: exactly ['app-server'] on the primary path.
        assert.equal(h.spawns.length, 1);
        assert.deepEqual(h.spawns[0]!.spec.args, ['app-server']);
        assert.equal(h.spawns[0]!.spec.command, FAKE_CODEX);
        assert.equal(h.spawns[0]!.spec.cwd, h.repoDir);
        assert.equal(h.spawns[0]!.spec.env?.['CODEX_HOME'], h.codexHome);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'happy-tools: bash tool lifecycle with rawPointer round-trip into the run log',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-tools-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:happy-tools] list');
        assert.equal(result.status, 'completed');
        const started = firstOfType(events, 'tool_call_started')!;
        assert.equal(started.toolCallId, 'cmd_1');
        assert.equal(started.toolName, 'commandExecution');
        assert.equal(started.category, 'bash');
        assert.deepEqual(started.input, { command: 'ls -la' });
        const updated = firstOfType(events, 'tool_call_updated')!;
        assert.equal(updated.outputDelta, 'README.md\n');
        const finished = firstOfType(events, 'tool_call_finished')!;
        assert.equal(finished.isError, false);
        assert.deepEqual(finished.output, {
          exitCode: 0,
          status: 'completed',
          aggregatedOutput: 'README.md\n',
          command: 'ls -la',
        });
        // Every tool event's rawPointer reads back the exact stdout line it came from.
        // `tool_call_updated.rawPointer` is optional in the canonical schema; `started`/`finished` require it.
        const pointerOwners = events.filter(
          (
            e,
          ): e is
            | Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>
            | Extract<CanonicalAgentEvent, { type: 'tool_call_finished' }> =>
            e.type === 'tool_call_started' || e.type === 'tool_call_finished',
        );
        assert.equal(pointerOwners.length, 2);
        for (const ev of pointerOwners) {
          const raw = readRawLogPointerUtf8(ev.rawPointer);
          assert.ok(raw.length > 0);
          assert.equal(raw, raw.trimEnd());
          const parsed: unknown = JSON.parse(raw);
          assert.ok(typeof parsed === 'object' && parsed !== null);
          assert.ok(typeof (parsed as { method?: unknown }).method === 'string');
        }
        assert.ok(updated.rawPointer !== undefined);
        assert.equal(
          JSON.parse(readRawLogPointerUtf8(updated.rawPointer)).method,
          'item/commandExecution/outputDelta',
        );
        assert.equal(JSON.parse(readRawLogPointerUtf8(started.rawPointer)).method, 'item/started');
        assert.equal(
          JSON.parse(readRawLogPointerUtf8(finished.rawPointer)).method,
          'item/completed',
        );
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang allow_once: broker round-trip, accept, executed tool, Approved (accept) text',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-perm-');
      try {
        const driver = makeDriver(h);
        const permRunId = h.runId('run_c_perm1');
        const handle = driver.startTurn({
          runId: permRunId,
          sessionId: 'sess_cperm',
          prompt: '[scenario:permission-hang] push',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'strict',
        });
        const seen: CanonicalAgentEvent[] = [];
        let requestId: string | null = null;
        const consume = (async () => {
          for await (const ev of handle.events) {
            seen.push(ev);
            if (ev.type === 'permission_requested' && requestId === null) {
              requestId = ev.requestId;
              assert.equal(ev.toolName, 'commandExecution');
              assert.equal(ev.category, 'bash');
              assert.equal(ev.command, 'git push origin main');
              assert.equal(ev.runId, permRunId);
              await driver.resolvePermission(ev.requestId, 'allow_once', 'test approve');
            }
          }
        })();
        const result = await handle.result;
        await consume;
        assert.equal(result.status, 'completed');
        assert.ok(requestId);
        const t = types(seen);
        assert.ok(t.indexOf('tool_call_started') < t.indexOf('permission_requested'));
        assert.ok(t.indexOf('permission_requested') < t.indexOf('permission_resolved'));
        assert.ok(t.indexOf('permission_resolved') < t.indexOf('tool_call_updated'));
        assert.ok(t.indexOf('tool_call_finished') < t.indexOf('turn_completed'));
        assert.equal(firstOfType(seen, 'permission_resolved')!.decision, 'allow_once');
        assert.equal(firstOfType(seen, 'tool_call_finished')!.isError, false);
        assert.match(result.text, /Approved \(accept\) and executed: git push origin main/);
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang deny: declined tool isError:true, turn still completed',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-deny-');
      try {
        const driver = makeDriver(h);
        const handle = driver.startTurn({
          runId: h.runId('run_c_deny1'),
          sessionId: 'sess_cdeny',
          prompt: '[scenario:permission-hang] push',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'strict',
        });
        const seen: CanonicalAgentEvent[] = [];
        const consume = (async () => {
          for await (const ev of handle.events) {
            seen.push(ev);
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'deny', 'no');
            }
          }
        })();
        const result = await handle.result;
        await consume;
        const events = seen;
        assert.equal(result.status, 'completed');
        const finished = firstOfType(events, 'tool_call_finished')!;
        assert.equal(finished.isError, true);
        assert.deepEqual(finished.output, {
          exitCode: 1,
          status: 'declined',
          aggregatedOutput: 'Permission declined by user.',
          command: 'git push origin main',
        });
        assert.match(result.text, /Command declined \(decline\): git push origin main/);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'allow_session cache: second turn answers acceptForSession with no new permission_requested',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-sesscache-');
      try {
        const driver = makeDriver(h);
        const t1 = driver.startTurn({
          runId: h.runId('run_c_cache1'),
          sessionId: 'sess_ccache',
          prompt: '[scenario:permission-hang] push',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'strict',
        });
        const c1 = (async () => {
          for await (const ev of t1.events) {
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(
                ev.requestId,
                'allow_session',
                'always for this session',
              );
            }
          }
        })();
        const r1 = await t1.result;
        await c1;
        assert.equal(r1.status, 'completed');
        assert.match(r1.text, /Approved \(acceptForSession\)/);

        // Same sessionId -> broker session grant hit; the fake asks again but the driver answers immediately.
        const t2 = driver.startTurn({
          runId: h.runId('run_c_cache2'),
          sessionId: 'sess_ccache',
          prompt: '[scenario:permission-hang] push',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'strict',
        });
        const [events2, r2] = await Promise.all([collectEvents(t2.events), t2.result]);
        assert.equal(r2.status, 'completed');
        assert.match(r2.text, /Approved \(acceptForSession\) and executed/);
        assert.ok(
          !events2.some((e) => e.type === 'permission_requested'),
          'session cache must suppress new permission requests',
        );
        assert.ok(!events2.some((e) => e.type === 'permission_resolved'));
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'trust policy: full_trust auto-accepts, readOnly auto-declines (no broker rows)',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-policy-');
      try {
        const driver = makeDriver(h);
        const full = await runTurn(driver, h, '[scenario:permission-hang] push', {
          trustMode: 'full_trust',
          sessionId: 'sess_full',
        });
        assert.equal(full.result.status, 'completed');
        assert.match(full.result.text, /Approved \(accept\) and executed/);
        assert.ok(!full.events.some((e) => e.type === 'permission_requested'));

        const ro = await runTurn(driver, h, '[scenario:permission-hang] push', {
          readOnly: true,
          sessionId: 'sess_ro',
        });
        assert.equal(ro.result.status, 'completed');
        assert.match(ro.result.text, /Command declined \(decline\)/);
        assert.ok(!ro.events.some((e) => e.type === 'permission_requested'));
        assert.equal(h.broker.pendingCount(), 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'resume-memory: thread/resume across a NEW app-server process recalls CODEX-777',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-resume-');
      try {
        const driver = makeDriver(h);
        const t1 = await runTurn(
          driver,
          h,
          '[scenario:resume-memory] Remember token is CODEX-777',
          { sessionId: 'sess_mem' },
        );
        assert.equal(t1.result.status, 'completed');
        assert.match(t1.result.text, /Remembered for session codex_thr_/);
        const threadId = t1.result.nativeSessionId!;
        assert.ok(threadId.startsWith('codex_thr_'));

        const t2 = await runTurn(driver, h, '[scenario:resume-memory] recall token', {
          sessionId: 'sess_mem',
          resumeNativeSessionId: threadId,
        });
        assert.equal(t2.result.status, 'completed');
        assert.equal(t2.result.nativeSessionId, threadId);
        assert.match(
          t2.result.text,
          new RegExp(`Recalled from session ${threadId}: CODEX-777 \\| prior:`),
        );
        assert.equal(h.spawns.length, 2);
        assert.deepEqual(
          h.spawns.map((s) => s.spec.args),
          [['app-server'], ['app-server']],
        );
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'rate-limit: turn_failed rate_limited with exitCode 0 (app-server stays alive)',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-rl-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:rate-limit] hi');
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'rate_limited');
        assert.equal(result.exitCode, 0);
        assert.match(result.errorMessage ?? '', /429/);
        const failed = firstOfType(events, 'turn_failed')!;
        assert.equal(failed.reason, 'rate_limited');
        assert.equal(failed.exitCode, 0);
        assert.ok(!events.some((e) => e.type === 'turn_completed'));
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'exit0-error: turn/completed failed Other -> failed error with exitCode 0',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-e0-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:exit0-error] hi');
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 0);
        assert.equal(result.errorMessage, 'Simulated Codex exit-0 logical error');
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'error');
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'orphan-grandchild natural exit: subreaper reaps the detached grandchild (F6 contract); abort reaps via supervisor',
    { timeout: 60_000 },
    async () => {
      // Force the Tier-2 backend explicitly on Linux: the F6 natural-exit reap contract is
      // guaranteed by the subreaper wrapper regardless of host auto-detection
      // (systemd vs subreaper varies per WSL session).
      const h = createLiveHarness(
        'ad-m5-codex-orphan-',
        process.platform === 'linux' ? { backend: 'subreaper' } : {},
      );
      try {
        const driver = makeDriver(h);
        if (process.platform === 'linux') {
          // Natural completion: the F6 supervisor contract (SPEC §process-tree, M4
          // supervisor.test.ts "REAL Tier 2 subreaper reaps … natural main-child exit")
          // requires the detached setsid grandchild to be REAPED when the turn ends —
          // it must NOT survive the managed process tree. SIGKILL in cleanup stays as a safety net.
          const natural = await runTurn(driver, h, '[scenario:orphan-grandchild] spawn', {
            sessionId: 'sess_orph1',
          });
          assert.equal(natural.result.status, 'completed');
          const marker = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(natural.result.text);
          assert.ok(marker?.[1]);
          const orphanPid = Number(marker[1]);
          h.orphanPids.push(orphanPid);
          await waitForCondition(() => !isPidAlive(orphanPid), 8000);
          assert.equal(
            isPidAlive(orphanPid),
            false,
            'supervisor must reap the orphan grandchild after natural clean exit',
          );
        }

        // With delayMs the turn hangs after the tool; abort() -> turn/interrupt -> subreaper reaps the grandchild.
        const env = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'orphan-grandchild',
            delayMs: 15_000,
            orphanTtlMs: 30_000,
          }),
        };
        const handle = driver.startTurn({
          runId: h.runId('run_c_orph2'),
          sessionId: 'sess_orph2',
          prompt: 'spawn worker',
          cwd: h.repoDir,
          env,
        });
        let observed: number | null = null;
        const consume = (async () => {
          for await (const ev of handle.events) {
            if (ev.type === 'tool_call_updated' && ev.outputDelta) {
              const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(ev.outputDelta);
              if (m?.[1]) {
                observed = Number(m[1]);
              }
            }
          }
        })();
        await waitForCondition(() => observed !== null, 8000);
        const orphan2 = observed!;
        h.orphanPids.push(orphan2);
        assert.equal(isPidAlive(orphan2), true);
        await handle.abort();
        const result = await handle.result;
        await consume;
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
        await waitForCondition(() => !isPidAlive(orphan2), 8000);
        assert.equal(isPidAlive(orphan2), false, 'supervisor stop must reap the orphan grandchild');
        assert.equal(h.supervisor.activeCount, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'hang + abort: turn/interrupt -> aborted; timeoutMs -> timed_out',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-hang-');
      try {
        const driver = makeDriver(h);
        const handle = driver.startTurn({
          runId: h.runId('run_c_hang1'),
          sessionId: 'sess_hang',
          prompt: '[scenario:hang] wait',
          cwd: h.repoDir,
          env: h.env,
        });
        const seen: CanonicalAgentEvent[] = [];
        const consume = (async () => {
          for await (const ev of handle.events) {
            seen.push(ev);
          }
        })();
        await waitForCondition(() => seen.some((e) => e.type === 'text_delta'), 8000);
        await handle.abort();
        const result = await handle.result;
        await consume;
        const events = seen;
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'aborted');
        assert.equal(h.supervisor.activeCount, 0);

        const to = await runTurn(driver, h, '[scenario:hang] wait', {
          timeoutMs: 800,
          sessionId: 'sess_to',
        });
        assert.equal(to.result.status, 'timed_out');
        assert.equal(to.result.failureReason, 'error');
        assert.match(to.result.errorMessage ?? '', /timed out/);
        assert.equal(h.supervisor.activeCount, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'timeoutMs expiring during captureWorkspaceBaseline returns timed_out instead of aborted',
    { timeout: 30_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-baseline-timeout-');
      try {
        const delayedMounter = Object.create(h.mounter) as typeof h.mounter;
        delayedMounter.captureWorkspaceBaseline = async (cwd, options) => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return h.mounter.captureWorkspaceBaseline(cwd, options);
        };
        const driver = makeDriver(h, { mounter: delayedMounter });
        const { result } = await runTurn(driver, h, '[scenario:hang] wait', {
          timeoutMs: 40,
          sessionId: 'sess_to_base',
        });
        assert.equal(result.status, 'timed_out');
        assert.equal(result.failureReason, 'error');
        assert.equal(h.spawns.length, 0);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    "L6 regression: aborted app-server turn leaves no ref'd grace Timeout behind (abort-path race twin)",
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-abort-timer-');
      try {
        // Baseline BEFORE the turn: the harness may legitimately hold ref'd timers, so the
        // assertion is "no Timeout above baseline", not "zero Timeout".
        const baseline = refdTimeoutCount();
        const driver = makeDriver(h);
        // fake-codex answers turn/interrupt with turn/completed(interrupted), so waitTerminal()
        // WINS the abort-path race and the 2 s grace arm loses. Pre-fix that losing ref'd timer
        // outlives the turn; assert immediately after the turn's result resolves.
        const handle = driver.startTurn({
          runId: h.runId('run_c_abort_timer'),
          sessionId: 'sess_abort_timer',
          prompt: '[scenario:hang] wait',
          cwd: h.repoDir,
          env: h.env,
        });
        const seen: CanonicalAgentEvent[] = [];
        const consume = (async () => {
          for await (const ev of handle.events) {
            seen.push(ev);
          }
        })();
        await waitForCondition(() => seen.some((e) => e.type === 'text_delta'), 8000);
        await handle.abort();
        const result = await handle.result;
        await consume;
        // Short settle for the supervisor's final async teardown (its own race timers are cleared
        // in finally-blocks, so nothing of its survives); the pre-fix 2 s grace is still alive here.
        await new Promise((r) => setTimeout(r, 50));
        const after = refdTimeoutCount();
        assert.equal(result.status, 'aborted');
        assert.equal(h.supervisor.activeCount, 0);
        assert.ok(
          after <= baseline,
          `abort path leaked a ref'd Timeout: baseline=${baseline} after=${after}`,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'malformed-jsonl: stray/broken/empty lines ignored; 96 KiB delta intact; rawPointer reads the giant line',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-malformed-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:malformed-jsonl] giant');
        assert.equal(result.status, 'completed');
        const textEvs = events.filter((e) => e.type === 'text_delta');
        assert.equal(textEvs.length, 1);
        const delta = textEvs[0] as { type: 'text_delta'; delta: string };
        // buildGiantPayload targets 96 KiB in BYTES; the `中文🚀` prefix is multi-byte,
        // so the exact invariant is the UTF-8 byte length (string .length is 6 shorter).
        assert.equal(Buffer.byteLength(delta.delta, 'utf8'), 96 * 1024);
        assert.ok(delta.delta.startsWith('中文🚀_GIANT_PAYLOAD_START_'));
        assert.ok(delta.delta.endsWith('_GIANT_PAYLOAD_END'));
        assert.equal(result.text, delta.delta);
        // The giant line is in the run log; find it via the completed frame's pointer neighborhood:
        const completed = firstOfType(events, 'turn_completed')!;
        assert.ok(completed.nativeSessionId);
        const log = fs.readFileSync(result.logPath!, 'utf8');
        assert.ok(log.includes('not-valid-json stray diagnostic banner'));
        assert.ok(log.includes(delta.delta));
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'crash: exit 1 + stderr fatal -> failed error exitCode 1, errorMessage includes stderr tail',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-crash-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:crash] hi');
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 1);
        assert.match(result.errorMessage ?? '', /fatal/);
        assert.equal(firstOfType(events, 'turn_failed')!.exitCode, 1);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'binary-missing: probe installed:false; startTurn failed error "not found" exitCode null; exactly one spawn attempt',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-missing-');
      try {
        const missing = path.join(h.tmp, 'definitely-not-here', 'codex');
        const env = { ...h.env, AGENT_DELEGATE_CODEX_BIN: missing };
        const driver = makeDriver(h, { env });
        const probe = await driver.probe({ env });
        assert.equal(probe.installed, false);
        assert.equal(probe.version, null);
        assert.equal(probe.authStatus, 'unknown');
        const { events, result } = await runTurn(driver, h, 'hi', { env });
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, null);
        assert.ok(result.errorMessage?.includes('not found'));
        assert.ok(result.errorMessage?.includes(missing));
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'error');
        assert.equal(h.spawns.length, 1, 'no fallback retry loop on missing binary');
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    '-prefix thread_id rejected synchronously before spawn (InvalidSessionIdError); sessionId guard too',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-guard-');
      try {
        const driver = makeDriver(h);
        assert.throws(
          () =>
            driver.startTurn({
              runId: h.runId('run_c_guard1'),
              sessionId: 'sess_ok',
              prompt: 'x',
              cwd: h.repoDir,
              env: h.env,
              resumeNativeSessionId: '-x',
            }),
          (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'nativeSessionId',
        );
        assert.throws(
          () =>
            driver.startTurn({
              runId: h.runId('run_c_guard2'),
              sessionId: '-abc',
              prompt: 'x',
              cwd: h.repoDir,
              env: h.env,
            }),
          (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'sessionId',
        );
        assert.throws(
          () =>
            driver.startTurn({
              runId: h.runId('run_c_guard3'),
              sessionId: 'sess_ok',
              prompt: 'x',
              cwd: h.repoDir,
              env: h.env,
              resumeNativeSessionId: 'a/../b',
            }),
          (err: unknown) => err instanceof InvalidSessionIdError && err.field === 'nativeSessionId',
        );
        assert.equal(h.spawns.length, 0);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'signal abort: pre-aborted request.signal -> aborted without spawning a turn process',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-signal-');
      try {
        const driver = makeDriver(h);
        const ctl = new AbortController();
        ctl.abort(new Error('caller cancelled'));
        const handle = driver.startTurn({
          runId: h.runId('run_c_sig1'),
          sessionId: 'sess_sig',
          prompt: 'hi',
          cwd: h.repoDir,
          env: h.env,
          signal: ctl.signal,
        });
        const [events, result] = await Promise.all([collectEvents(handle.events), handle.result]);
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'aborted');
        assert.equal(h.spawns.length, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'out-of-scope edits: real mounter subclass with forced verification failure -> failed error + outOfScopePaths',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-oos-');
      try {
        const stubMounter = createVerifyResultMounter(h.mounter, {
          ok: false,
          mode: 'git',
          gitStatusClean: false,
          headChanged: false,
          changedPaths: ['evil.txt'],
          outOfScopePaths: ['evil.txt'],
          violations: [
            { path: 'evil.txt', reason: 'outside_allow_paths', message: 'outside allow paths' },
          ],
        });
        const driver = makeDriver(h, { mounter: stubMounter });
        const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] hi', {
          allowPaths: ['src'],
        });
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.deepEqual(result.outOfScopePaths, ['evil.txt']);
        assert.match(result.errorMessage ?? '', /Out-of-scope/);
        assert.ok(!events.some((e) => e.type === 'turn_completed'));
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'error');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'allow_paths post-turn: explicit allowPaths:[] happy turn has no outOfScopePaths; git stays clean',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-allowpaths-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] hi', {
          allowPaths: [],
        });
        assert.equal(result.status, 'completed');
        assert.equal(result.outOfScopePaths, undefined);
        assert.ok(!events.some((e) => e.type === 'turn_failed'));
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'probe happy: version 0.42.0, authStatus from isolated HOME; includeQuota primary 24; rate-limit env -> blocked',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-probe-');
      try {
        const driver = makeDriver(h);
        const envNoCodexHome = { ...h.env };
        delete envNoCodexHome['CODEX_HOME'];
        delete envNoCodexHome['OPENAI_API_KEY'];
        const unauth = await driver.probe({ env: envNoCodexHome, userHomeDir: h.home });
        assert.equal(unauth.installed, true);
        assert.equal(unauth.version, '0.42.0');
        assert.equal(unauth.authStatus, 'unauthenticated');
        assert.equal(unauth.credentialSource, '~/.codex/auth.json');
        assert.equal(unauth.executablePath, FAKE_CODEX);
        assert.deepEqual(unauth.availableModels, []);

        fs.mkdirSync(path.join(h.home, '.codex'), { recursive: true });
        fs.writeFileSync(path.join(h.home, '.codex', 'auth.json'), '{}', 'utf8');
        const auth = await driver.probe({ env: envNoCodexHome, userHomeDir: h.home });
        assert.equal(auth.authStatus, 'authenticated');
        assert.equal(auth.credentialSource, '~/.codex/auth.json');

        // AUD-P1-10: CODEX_HOME overrides ~/.codex/auth.json and OPENAI_API_KEY is detected
        const envCodexHomeMissing = { ...envNoCodexHome, CODEX_HOME: h.codexHome };
        const codexHomeUnauth = await driver.probe({
          env: envCodexHomeMissing,
          userHomeDir: h.home,
        });
        assert.equal(codexHomeUnauth.authStatus, 'unauthenticated');
        assert.equal(codexHomeUnauth.credentialSource, '$CODEX_HOME/auth.json');

        const apiKeyAuth = await driver.probe({
          env: { ...envCodexHomeMissing, OPENAI_API_KEY: 'sk-test-123' },
          userHomeDir: h.home,
        });
        assert.equal(apiKeyAuth.authStatus, 'authenticated');
        assert.equal(apiKeyAuth.credentialSource, 'OPENAI_API_KEY');

        fs.mkdirSync(h.codexHome, { recursive: true });
        fs.writeFileSync(path.join(h.codexHome, 'auth.json'), '{}', 'utf8');
        const codexHomeAuth = await driver.probe({ env: envCodexHomeMissing, userHomeDir: h.home });
        assert.equal(codexHomeAuth.authStatus, 'authenticated');
        assert.equal(codexHomeAuth.credentialSource, '$CODEX_HOME/auth.json');

        const quota = await driver.probe({ env: h.env, userHomeDir: h.home, includeQuota: true });
        assert.equal(quota.quota?.primary?.usedPercent, 24);
        assert.equal(quota.quota?.secondary?.usedPercent, 12);
        assert.equal(quota.quota?.primary?.windowDurationMins, 300);
        assert.ok(quota.quota?.primary?.resetsAt);
        assert.ok(!Number.isNaN(Date.parse(quota.quota!.primary!.resetsAt!)));

        const blockedEnv = { ...h.env, FAKE_CLI_SCENARIO: 'rate-limit' };
        const blocked = await driver.probe({
          env: blockedEnv,
          userHomeDir: h.home,
          includeQuota: true,
        });
        assert.equal(blocked.quota?.blocked, true);
        assert.equal(blocked.quota?.primary?.usedPercent, 100);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('F17 CodexDriver — exec fallback (forced and auto)', () => {
  it(
    'mode:"exec" forced: happy-chat argv exec --json -C cwd -, prompt via stdin, completed',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-exec-');
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] echo me');
        assert.equal(result.status, 'completed');
        assert.equal(result.exitCode, 0);
        assert.equal(result.text, 'Hello from fake-codex! Echo: echo me');
        assert.equal(firstOfType(events, 'turn_completed')!.stopReason, 'completed');
        assert.deepEqual(types(events).slice(0, 2), ['turn_started', 'thinking_delta']);
        assert.equal(h.spawns.length, 1);
        assert.deepEqual(h.spawns[0]!.spec.args, [
          'exec',
          '--sandbox',
          EXPECTED_SMART_SANDBOX_MODE,
          '-c',
          'approval_policy="never"',
          '--json',
          '-C',
          h.repoDir,
          '-',
        ]);
        assert.equal(h.spawns[0]!.spec.command, FAKE_CODEX);
        assert.equal(result.processRunId, result.runId);
        assert.ok(result.logPath?.endsWith(path.join(result.runId, 'agent.jsonl')));
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"exec" happy-tools: item.started/completed tool lifecycle with rawPointer round-trip',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-exec-tools-');
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        const { events, result } = await runTurn(driver, h, '[scenario:happy-tools] list');
        assert.equal(result.status, 'completed');
        const started = firstOfType(events, 'tool_call_started')!;
        assert.equal(started.toolCallId, 'item_2');
        assert.equal(started.toolName, 'commandExecution');
        assert.equal(started.category, 'bash');
        assert.deepEqual(started.input, { command: 'ls -la' });
        const finished = firstOfType(events, 'tool_call_finished')!;
        assert.equal(finished.isError, false);
        assert.deepEqual(finished.output, {
          exitCode: 0,
          status: 'completed',
          aggregatedOutput: 'README.md\n',
          command: 'ls -la',
        });
        assert.equal(JSON.parse(readRawLogPointerUtf8(started.rawPointer)).type, 'item.started');
        assert.equal(JSON.parse(readRawLogPointerUtf8(finished.rawPointer)).type, 'item.completed');
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"exec" resume: exec resume <id> --json recalls memory; argv asserted',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-exec-resume-');
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        const t1 = await runTurn(
          driver,
          h,
          '[scenario:resume-memory] Remember token is CODEX-777',
          { sessionId: 'sess_exmem' },
        );
        assert.equal(t1.result.status, 'completed');
        const id = t1.result.nativeSessionId!;
        const t2 = await runTurn(driver, h, '[scenario:resume-memory] recall', {
          sessionId: 'sess_exmem',
          resumeNativeSessionId: id,
        });
        assert.equal(t2.result.status, 'completed');
        assert.equal(t2.result.nativeSessionId, id);
        assert.match(t2.result.text, /Recalled from session .*CODEX-777/);
        assert.deepEqual(h.spawns[1]!.spec.args, [
          'exec',
          'resume',
          id,
          '-c',
          `sandbox_mode="${EXPECTED_SMART_SANDBOX_MODE}"`,
          '-c',
          'approval_policy="never"',
          '--json',
          '-',
        ]);
        assert.equal(await checkGitClean(h.repoDir), true);

        // AUD-P0-03: verify tightened fake-codex rejects `exec resume -C` with exit code 2
        const { spawnSync } = await import('node:child_process');
        const badResumeTarget = resolveSpawnTarget(
          FAKE_CODEX,
          ['exec', 'resume', id, '--json', '-C', h.repoDir, '-'],
          h.env,
        );
        const badResume = spawnSync(badResumeTarget.command, [...badResumeTarget.args], {
          input: 'hi',
          env: h.env,
          encoding: 'utf8',
        });
        assert.equal(badResume.status, 2);
        assert.match(badResume.stderr, /unexpected argument '-C'/);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"exec" rate-limit / exit0-error / hang+abort / malformed-jsonl',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-exec-scen-');
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        const rl = await runTurn(driver, h, '[scenario:rate-limit] hi');
        assert.equal(rl.result.status, 'failed');
        assert.equal(rl.result.failureReason, 'rate_limited');
        assert.equal(rl.result.exitCode, 1);

        const e0 = await runTurn(driver, h, '[scenario:exit0-error] hi');
        assert.equal(e0.result.status, 'failed');
        assert.equal(e0.result.failureReason, 'error');
        assert.equal(e0.result.exitCode, 0);
        assert.equal(e0.result.errorMessage, 'Simulated Codex exit-0 logical error');

        const hang = driver.startTurn({
          runId: h.runId('run_c_exhang'),
          sessionId: 'sess_exhang',
          prompt: '[scenario:hang] wait',
          cwd: h.repoDir,
          env: h.env,
        });
        const consume = (async () => {
          for await (const _ev of hang.events) {
            /* drain */
          }
        })();
        await waitForCondition(() => h.supervisor.activeCount > 0, 8000);
        await hang.abort();
        const hangResult = await hang.result;
        await consume;
        assert.equal(hangResult.status, 'aborted');

        const malformed = await runTurn(driver, h, '[scenario:malformed-jsonl] giant');
        assert.equal(malformed.result.status, 'completed');
        assert.equal(Buffer.byteLength(malformed.result.text, 'utf8'), 96 * 1024);
        assert.ok(malformed.result.text.startsWith('中文🚀_GIANT_PAYLOAD_START_'));
        assert.ok(malformed.result.text.endsWith('_GIANT_PAYLOAD_END'));
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"exec" crash: exit 1 + stderr fatal -> failed error exitCode 1, errorMessage includes stderr tail',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-exec-crash-');
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        const { events, result } = await runTurn(driver, h, '[scenario:crash] hi');
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 1);
        assert.match(result.errorMessage ?? '', /fatal/);
        assert.equal(firstOfType(events, 'turn_failed')!.exitCode, 1);
        assert.equal(h.spawns.length, 1);
        assert.deepEqual(h.spawns[0]!.spec.args, [
          'exec',
          '--sandbox',
          EXPECTED_SMART_SANDBOX_MODE,
          '-c',
          'approval_policy="never"',
          '--json',
          '-C',
          h.repoDir,
          '-',
        ]);
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"exec" orphan-grandchild: natural exit reaps the detached grandchild (F6 contract); abort reaps it too',
    { timeout: 60_000 },
    async () => {
      // Force Tier-2 subreaper explicitly on Linux: the F6 natural-exit reap contract is
      // guaranteed by the subreaper wrapper regardless of host auto-detection.
      const h = createLiveHarness(
        'ad-m5-codex-exec-orphan-',
        process.platform === 'linux' ? { backend: 'subreaper' } : {},
      );
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        if (process.platform === 'linux') {
          const natural = await runTurn(driver, h, '[scenario:orphan-grandchild] spawn', {
            sessionId: 'sess_exorph1',
          });
          assert.equal(natural.result.status, 'completed');
          // The exec fake emits the marker in the command_execution aggregated_output
          // AND in the final agent_message text.
          const marker = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(natural.result.text);
          assert.ok(marker?.[1]);
          const orphanPid = Number(marker[1]);
          h.orphanPids.push(orphanPid);
          const finished = firstOfType(natural.events, 'tool_call_finished')!;
          assert.equal(finished.isError, false);
          assert.ok(JSON.stringify(finished.output).includes(`ORPHAN_GRANDCHILD_PID=${orphanPid}`));
          await waitForCondition(() => !isPidAlive(orphanPid), 8000);
          assert.equal(
            isPidAlive(orphanPid),
            false,
            'supervisor must reap the orphan grandchild after natural clean exit',
          );
        }

        // With delayMs the exec turn hangs after the tool line; abort() -> SIGTERM -> subreaper reaps the grandchild.
        const env = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'orphan-grandchild',
            delayMs: 15_000,
            orphanTtlMs: 30_000,
          }),
        };
        const handle = driver.startTurn({
          runId: h.runId('run_c_exorph2'),
          sessionId: 'sess_exorph2',
          prompt: 'spawn worker',
          cwd: h.repoDir,
          env,
        });
        let observed: number | null = null;
        const consume = (async () => {
          for await (const ev of handle.events) {
            if (ev.type === 'tool_call_finished') {
              const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(JSON.stringify(ev.output ?? {}));
              if (m?.[1]) {
                observed = Number(m[1]);
              }
            }
          }
        })();
        await waitForCondition(() => observed !== null, 8000);
        const orphan2 = observed!;
        h.orphanPids.push(orphan2);
        assert.equal(isPidAlive(orphan2), true);
        await handle.abort();
        const result = await handle.result;
        await consume;
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
        await waitForCondition(() => !isPidAlive(orphan2), 8000);
        assert.equal(isPidAlive(orphan2), false, 'supervisor stop must reap the orphan grandchild');
        assert.equal(h.supervisor.activeCount, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'auto-fallback: wrapper bin answering initialize with -32601 -> exec --json completes',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-autofb-');
      try {
        // Wrapper rejects `app-server` with a JSON-RPC -32601 for `initialize`, passes `exec` through.
        const wrapper = writeFallbackWrapper(
          path.join(h.tmp, 'wrappers'),
          'fake-codex-no-appserver',
          (fake) => `
import readline from 'node:readline';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg && msg.method === 'initialize' && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: initialize' } }) + '\\n');
    }
  });
} else {
  const child = spawn(process.execPath, [${JSON.stringify(fake)}, ...args], { stdio: 'inherit' });
  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
}
`,
          FAKE_CODEX,
        );
        const env = { ...h.env, AGENT_DELEGATE_CODEX_BIN: wrapper };
        const driver = makeDriver(h, { env });
        const { events, result } = await runTurn(
          driver,
          h,
          '[scenario:happy-chat] fallback please',
          { env },
        );
        assert.equal(result.status, 'completed');
        assert.equal(result.text, 'Hello from fake-codex! Echo: fallback please');
        assert.equal(h.spawns.length, 2, 'one app-server attempt + one exec fallback');
        assert.deepEqual(h.spawns[0]!.spec.args, ['app-server']);
        assert.equal(h.spawns[0]!.spec.command, wrapper);
        assert.deepEqual(h.spawns[1]!.spec.args, [
          'exec',
          '--sandbox',
          EXPECTED_SMART_SANDBOX_MODE,
          '-c',
          'approval_policy="never"',
          '--json',
          '-C',
          h.repoDir,
          '-',
        ]);
        assert.equal(h.spawns[1]!.spec.command, wrapper);
        assert.equal(firstOfType(events, 'turn_completed')!.stopReason, 'completed');
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'auto-fallback: wrapper exiting 1 on app-server -> exec fallback; no retry after turn accepted',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-autofb-exit-');
      try {
        const wrapper = writeFallbackWrapper(
          path.join(h.tmp, 'wrappers'),
          'fake-codex-appserver-exit1',
          (fake) => `
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  process.stderr.write('app-server unavailable on this build\\n');
  process.exit(1);
}
const child = spawn(process.execPath, [${JSON.stringify(fake)}, ...args], { stdio: 'inherit' });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
`,
          FAKE_CODEX,
        );
        const env = { ...h.env, AGENT_DELEGATE_CODEX_BIN: wrapper };
        const driver = makeDriver(h, { env });
        const { result } = await runTurn(driver, h, '[scenario:happy-chat] fallback exit1', {
          env,
        });
        assert.equal(result.status, 'completed');
        assert.equal(h.spawns.length, 2);
        assert.equal(result.processRunId, result.runId);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'app-server-only mode: initialize -32601 -> failed error, no fallback spawn',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-only-');
      try {
        const wrapper = writeFallbackWrapper(
          path.join(h.tmp, 'wrappers'),
          'fake-codex-32601',
          () => `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg && msg.method === 'initialize' && msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: initialize' } }) + '\\n');
  }
});
`,
          FAKE_CODEX,
        );
        const env = { ...h.env, AGENT_DELEGATE_CODEX_BIN: wrapper };
        const driver = makeDriver(h, { env, mode: 'app-server' });
        const { result } = await runTurn(driver, h, 'hi', { env });
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.match(result.errorMessage ?? '', /Method not found/);
        assert.equal(h.spawns.length, 1);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('F17 CodexDriver — misc contracts', () => {
  it(
    'M6 onProcessSpawned: app-server reports <runId>_appsrv live; exec reports runId; auto-fallback last call is the durable exec process',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m6w1-codex-live-');
      try {
        // 1. Primary app-server path: identity reported BEFORE the turn ends, with real log paths.
        const liveRunId = h.runId('run_c_live_id');
        const seen: Array<{ processRunId: string; logPath: string; stderrPath: string }> = [];
        let resultDone = false;
        const driver = makeDriver(h, {
          onProcessSpawned: (info) => {
            assert.equal(
              resultDone,
              false,
              'onProcessSpawned must fire before the terminal result',
            );
            seen.push(info);
          },
        });
        const handle = driver.startTurn({
          runId: liveRunId,
          sessionId: 'sess_c_live',
          prompt: '[scenario:happy-chat] live id',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'sandbox_smart',
        });
        const result = await handle.result.finally(() => {
          resultDone = true;
        });
        assert.equal(result.status, 'completed');
        assert.equal(seen.length, 1, 'one app-server spawn on the primary path');
        assert.equal(seen[0]!.processRunId, `${liveRunId}_appsrv`);
        assert.ok(seen[0]!.logPath.endsWith(path.join(`${liveRunId}_appsrv`, 'agent.jsonl')));
        assert.ok(seen[0]!.stderrPath.endsWith(path.join(`${liveRunId}_appsrv`, 'stderr.log')));
        assert.equal(seen[0]!.logPath, result.logPath);
        assert.equal(seen[0]!.stderrPath, result.stderrPath);
        assert.ok(fs.existsSync(seen[0]!.logPath));

        // 2. Forced exec mode: identity is the bare runId.
        const execRunId = h.runId('run_c_exec_id');
        const execSeen: Array<{ processRunId: string; logPath: string; stderrPath: string }> = [];
        const execDriver = makeDriver(h, {
          mode: 'exec',
          onProcessSpawned: (info) => execSeen.push(info),
        });
        const execHandle = execDriver.startTurn({
          runId: execRunId,
          sessionId: 'sess_c_exec',
          prompt: '[scenario:happy-chat] exec id',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'sandbox_smart',
        });
        const execResult = await execHandle.result;
        assert.equal(execResult.status, 'completed');
        assert.equal(execSeen.length, 1);
        assert.equal(execSeen[0]!.processRunId, execRunId);
        assert.equal(execSeen[0]!.logPath, execResult.logPath);
        assert.equal(execSeen[0]!.stderrPath, execResult.stderrPath);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 onProcessSpawned: auto-fallback fires for BOTH spawns, last is durable exec; spawn failure never fires',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m6w1-codex-fb-');
      try {
        const wrapper = writeFallbackWrapper(
          path.join(h.tmp, 'wrappers'),
          'fake-codex-no-appserver-m6',
          (fake) => `
import readline from 'node:readline';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg && msg.method === 'initialize' && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: initialize' } }) + '\\n');
    }
  });
} else {
  const child = spawn(process.execPath, [${JSON.stringify(fake)}, ...args], { stdio: 'inherit' });
  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
}
`,
          FAKE_CODEX,
        );
        const env = { ...h.env, AGENT_DELEGATE_CODEX_BIN: wrapper };
        const fbRunId = h.runId('run_c_fb_id');
        const seen: string[] = [];
        const driver = makeDriver(h, {
          env,
          onProcessSpawned: (info) => seen.push(info.processRunId),
        });
        const { result } = await runTurn(driver, h, '[scenario:happy-chat] fallback id', {
          runId: fbRunId,
          env,
        });
        assert.equal(result.status, 'completed');
        assert.deepEqual(
          seen,
          [`${fbRunId}_appsrv`, fbRunId],
          'app-server attempt then durable exec fallback — last wins',
        );
        assert.equal(result.processRunId, fbRunId);

        // Spawn failure: a supervisor whose spawnManaged REJECTS (true spawn-failure contract;
        // the Linux subreaper wrapper spawns fine for a missing binary and exits 127 later,
        // which is a post-spawn failure, not a spawn rejection). Listener must NOT fire.
        const failSeen: string[] = [];
        const realSupervisor = h.supervisor;
        const rejectingSupervisor = new Proxy(realSupervisor, {
          get(target, prop, receiver): unknown {
            if (prop === 'spawnManaged') {
              return () => Promise.reject(new Error('spawn ENOENT (simulated)'));
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const failDriver = makeDriver(h, {
          supervisor: rejectingSupervisor,
          onProcessSpawned: (info) => failSeen.push(info.processRunId),
        });
        const fail = await runTurn(failDriver, h, 'hi');
        assert.equal(fail.result.status, 'failed');
        assert.deepEqual(failSeen, [], 'spawn failure must never report a live process');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m6w1-codex-probe-');
      try {
        const driver = makeDriver(h);
        const missing = path.join(h.tmp, 'no-such-codex-override');
        const bad = await driver.probe({ binaryPath: missing, env: h.env, userHomeDir: h.home });
        assert.equal(bad.installed, false);
        assert.equal(
          bad.executablePath,
          null,
          'a configured-but-nonexistent override must not be echoed as executablePath',
        );
        assert.equal(bad.version, null);
        assert.ok(typeof bad.error === 'string' && bad.error.length > 0, 'error must be set');
        assert.ok(bad.error.includes('--version failed'), 'existing error wording preserved');

        const found = await driver.probe({
          binaryPath: FAKE_CODEX,
          env: h.env,
          userHomeDir: h.home,
        });
        assert.equal(found.installed, true);
        assert.equal(found.executablePath, FAKE_CODEX, 'a found override reports the real path');
        assert.equal(found.version, '0.42.0');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'resolvePermission unknown id rejects; disposeSession clears grants and pending',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-codex-misc-');
      try {
        const driver = makeDriver(h);
        await assert.rejects(
          driver.resolvePermission('perm_missing', 'allow_once'),
          /Unknown permission request/,
        );
        const outcome = h.broker.requestApproval({
          runId: h.runId('run_c_misc'),
          sessionId: 'sess_misc',
          adapterId: 'codex',
          toolName: 'commandExecution',
          category: 'bash',
          description: 'x',
          command: 'ls',
        });
        assert.equal(h.broker.pendingCount(), 1);
        await driver.disposeSession('sess_misc');
        assert.equal(h.broker.pendingCount(), 0);
        const settled = await outcome;
        assert.equal(settled.decision, 'deny');
        assert.equal(settled.expired, true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('describeCodexBinaryMissing includes the binary and the env var hint', () => {
    assert.equal(
      describeCodexBinaryMissing('codex'),
      'Codex binary not found: "codex" (set AGENT_DELEGATE_CODEX_BIN)',
    );
    assert.ok(describeCodexBinaryMissing('/x/y').includes('/x/y'));
    assert.ok(
      buildIsolatedEnv({ tmp: '/t', home: '/h', codexHome: '/ch', opencodeConfigDir: '/oc' })[
        'FAKE_CLI_STATE_DIR'
      ],
    );
  });

  it(
    'AUD-P0-02: handles item/fileChange/requestApproval and item/permissions/requestApproval via TrustGuard and PermissionBroker',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-approvals-');
      try {
        const driver = makeDriver(h);
        // 1. fileChange in sandbox_smart inside allowPaths -> auto-approved without broker row
        const fcAllowEnv = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'permission-hang',
            permissionTool: { method: 'fileChange', input: { grantRoot: 'src/ok.ts' } },
          }),
        };
        const fcAllow = await runTurn(driver, h, 'edit file', {
          env: fcAllowEnv,
          trustMode: 'sandbox_smart',
          allowPaths: ['src/'],
        });
        assert.equal(fcAllow.result.status, 'completed');
        assert.match(fcAllow.result.text, /Approved \(accept\) fileChange: src\/ok\.ts/);
        assert.equal(
          fcAllow.events.some((e) => e.type === 'permission_requested'),
          false,
        );

        // 2. fileChange in readOnly -> auto-declined without broker row
        const fcRo = await runTurn(driver, h, 'edit file ro', {
          env: fcAllowEnv,
          readOnly: true,
          allowPaths: ['src/'],
        });
        assert.equal(fcRo.result.status, 'completed');
        assert.match(fcRo.result.text, /FileChange declined \(decline\)/);
        assert.equal(
          fcRo.events.some((e) => e.type === 'permission_requested'),
          false,
        );

        // 3. permissions request under strict -> broker asks, caller approves
        const permEnv = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'permission-hang',
            permissionTool: {
              method: 'permissions',
              input: {
                grantRoot: 'docs/notes.md',
                permissions: { fileSystem: { write: ['docs/notes.md'] } },
              },
            },
          }),
        };
        const handle = driver.startTurn({
          runId: h.runId('run_perm_ask'),
          sessionId: 'sess_perm_ask',
          prompt: 'need write',
          cwd: h.repoDir,
          env: permEnv,
          trustMode: 'strict',
          allowPaths: ['src/'],
        });
        const events: ReturnType<typeof Object.assign>[] = [];
        const drain = (async () => {
          for await (const ev of handle.events) {
            events.push(ev);
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'allow_once');
            }
          }
        })();
        const res = await handle.result;
        await drain;
        assert.equal(res.status, 'completed');
        assert.match(res.text, /Approved \(accept\) permissions/);
        assert.equal(
          events.some((e) => e.type === 'permission_requested' && e.toolName === 'permissions'),
          true,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-02 regression: combined network + fileSystem.write and untrimmed grantRoot + trimmed path are enforced by TrustGuard',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-approvals-r2-');
      try {
        const driver = makeDriver(h);

        // 1. Combined network + .git write under full_trust -> auto-declined without broker row
        const gitNetEnv = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'permission-hang',
            permissionTool: {
              method: 'permissions',
              input: {
                permissions: {
                  network: { enabled: true },
                  fileSystem: { write: ['.git/hooks/pre-commit'] },
                },
              },
            },
          }),
        };
        const gitNetRes = await runTurn(driver, h, 'write git hook with network', {
          env: gitNetEnv,
          trustMode: 'full_trust',
          allowPaths: ['src/'],
        });
        assert.equal(gitNetRes.result.status, 'completed');
        assert.match(gitNetRes.result.text, /Permissions declined \(decline\)/);
        assert.equal(
          gitNetRes.events.some((e) => e.type === 'permission_requested'),
          false,
        );

        // 2. Combined network + allowed src write under strict -> asks broker (not auto-allowed)
        const okNetEnv = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'permission-hang',
            permissionTool: {
              method: 'permissions',
              input: {
                permissions: {
                  network: { enabled: true },
                  fileSystem: { write: ['src/ok.ts'] },
                },
              },
            },
          }),
        };
        const askHandle = driver.startTurn({
          runId: h.runId('run_perm_net_ok'),
          sessionId: 'sess_perm_net_ok',
          prompt: 'need network + src write',
          cwd: h.repoDir,
          env: okNetEnv,
          trustMode: 'strict',
          allowPaths: ['src/'],
        });
        const askEvents: CanonicalAgentEvent[] = [];
        const drain = (async () => {
          for await (const ev of askHandle.events) {
            askEvents.push(ev);
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'allow_once');
            }
          }
        })();
        const askRes = await askHandle.result;
        await drain;
        assert.equal(askRes.status, 'completed');
        assert.match(askRes.text, /Approved \(accept\) permissions/);
        assert.equal(
          askEvents.some((e) => e.type === 'permission_requested' && e.toolName === 'permissions'),
          true,
        );

        // 3. item/fileChange/requestApproval with untrimmed grantRoot + trimmed path under full_trust -> Layer 0 decline
        const mockAppServer = writeFallbackWrapper(
          h.tmp,
          'codex-fc-mixed.mjs',
          () => `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqSeq = 0;
let pendingId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (msg.id === pendingId) {
      const decision = msg.result?.decision ?? 'decline';
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'Decision:' + decision } });
      send({ method: 'turn/completed', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1', status: 'completed' } } });
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock', version: '0.42.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', thread: { id: 'thr_1' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', turn: { id: 'turn_1' } } });
    send({ method: 'turn/started', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1' } } });
    reqSeq += 1;
    pendingId = 'srv_' + reqSeq;
    send({
      id: pendingId,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'fc_mix', grantRoot: 'src/a.ts ', path: 'src/a.ts', reason: 'Mixed paths' },
    });
  }
});
`,
          FAKE_CODEX,
        );
        const mixedFcRes = await runTurn(driver, h, 'mixed fileChange paths', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: mockAppServer },
          trustMode: 'full_trust',
          allowPaths: ['src/'],
        });
        assert.equal(mixedFcRes.result.status, 'completed');
        assert.equal(mixedFcRes.result.text, 'Decision:decline');
        assert.equal(
          mixedFcRes.events.some((e) => e.type === 'permission_requested'),
          false,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-02 BUG 3 regression: plain-object changes map in item/fileChange/requestApproval denies .git and trailing-space keys under full_trust',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-fc-obj-r3-');
      try {
        const driver = makeDriver(h);
        const makeChangesMock = (name: string, changesPayload: Record<string, unknown>) =>
          writeFallbackWrapper(
            h.tmp,
            name,
            () => `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (msg.id === pendingId) {
      const decision = msg.result?.decision ?? 'decline';
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'Decision:' + decision } });
      send({ method: 'turn/completed', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1', status: 'completed' } } });
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock', version: '0.42.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', thread: { id: 'thr_1' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', turn: { id: 'turn_1' } } });
    send({ method: 'turn/started', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1' } } });
    pendingId = 'srv_fc_obj';
    send({
      id: pendingId,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'fc_obj', changes: ${JSON.stringify(changesPayload)} },
    });
  }
});
`,
            FAKE_CODEX,
          );

        // 1. Plain-object changes targeting .git/config under full_trust -> decline, 0 broker requests
        const gitBin = makeChangesMock('codex-fc-obj-git.mjs', {
          '.git/config': { type: 'update' },
        });
        const gitRes = await runTurn(driver, h, 'fileChange object .git', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: gitBin },
          trustMode: 'full_trust',
          allowPaths: ['src/'],
        });
        assert.equal(gitRes.result.status, 'completed');
        assert.equal(gitRes.result.text, 'Decision:decline');
        assert.equal(
          gitRes.events.some((e) => e.type === 'permission_requested'),
          false,
        );

        // 2. Plain-object changes with trailing-space key under full_trust -> Layer 0 decline, 0 broker requests
        const spaceBin = makeChangesMock('codex-fc-obj-space.mjs', {
          'src/a.ts ': { type: 'update' },
        });
        const spaceRes = await runTurn(driver, h, 'fileChange object trailing space', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: spaceBin },
          trustMode: 'full_trust',
          allowPaths: ['src/'],
        });
        assert.equal(spaceRes.result.status, 'completed');
        assert.equal(spaceRes.result.text, 'Decision:decline');
        assert.equal(
          spaceRes.events.some((e) => e.type === 'permission_requested'),
          false,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-02 BUG 5 regression: live CodexDriver enforces nested kind.move_path / kind.movePath and inline entry.diff under full_trust',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-fc-bug5-');
      try {
        const driver = makeDriver(h);
        const makeChangesMock = (name: string, changesPayload: unknown) =>
          writeFallbackWrapper(
            h.tmp,
            name,
            () => `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (msg.id === pendingId) {
      const decision = msg.result?.decision ?? 'decline';
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'Decision:' + decision } });
      send({ method: 'turn/completed', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1', status: 'completed' } } });
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock', version: '0.42.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', thread: { id: 'thr_1' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', turn: { id: 'turn_1' } } });
    send({ method: 'turn/started', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1' } } });
    pendingId = 'srv_fc_bug5';
    send({
      id: pendingId,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'fc_bug5', changes: ${JSON.stringify(changesPayload)} },
    });
  }
});
`,
            FAKE_CODEX,
          );

        // 1. V1: array changes with kind.move_path -> .git/hooks/pre-commit -> decline, 0 broker requests
        const v1Bin = makeChangesMock('codex-fc-b5-v1.mjs', [
          {
            path: 'src/a.ts',
            kind: { type: 'update', move_path: '.git/hooks/pre-commit' },
            diff: '',
          },
        ]);
        const v1Res = await runTurn(driver, h, 'bug5 v1', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v1Bin },
          trustMode: 'full_trust',
        });
        assert.equal(v1Res.result.status, 'completed');
        assert.equal(v1Res.result.text, 'Decision:decline');
        assert.equal(v1Res.events.filter((e) => e.type === 'permission_requested').length, 0);

        // 2. V2: plain-object changes with kind.movePath -> ../outside.ts -> asks broker (1 permission_requested)
        const v2Bin = makeChangesMock('codex-fc-b5-v2.mjs', {
          'src/a.ts': { kind: { type: 'update', movePath: '../outside.ts' } },
        });
        const v2Handle = driver.startTurn({
          runId: h.runId('run_c_b5_v2'),
          sessionId: 'sess_b5_v2',
          prompt: 'bug5 v2',
          cwd: h.repoDir,
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v2Bin },
          trustMode: 'sandbox_smart',
        });
        const v2Events: CanonicalAgentEvent[] = [];
        const v2Drain = (async () => {
          for await (const ev of v2Handle.events) {
            v2Events.push(ev);
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'deny', 'outside workspace');
            }
          }
        })();
        const v2Result = await v2Handle.result;
        await v2Drain;
        assert.equal(v2Result.status, 'completed');
        assert.equal(v2Result.text, 'Decision:decline');
        assert.equal(v2Events.filter((e) => e.type === 'permission_requested').length, 1);

        // 3. V3: array changes with kind.movePath trailing space -> Layer 0 decline, 0 broker requests
        const v3Bin = makeChangesMock('codex-fc-b5-v3.mjs', [
          { path: 'src/a.ts', kind: { type: 'update', movePath: 'src/b.ts ' } },
        ]);
        const v3Res = await runTurn(driver, h, 'bug5 v3', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v3Bin },
          trustMode: 'full_trust',
        });
        assert.equal(v3Res.result.status, 'completed');
        assert.equal(v3Res.result.text, 'Decision:decline');
        assert.equal(v3Res.events.filter((e) => e.type === 'permission_requested').length, 0);

        // 4. V4: inline entry.diff with rename to .git/hooks/post-checkout -> decline, 0 broker requests
        const v4Bin = makeChangesMock('codex-fc-b5-v4.mjs', [
          {
            path: 'src/a.ts',
            diff: 'diff --git a/src/a.ts b/.git/hooks/post-checkout\nrename from src/a.ts\nrename to .git/hooks/post-checkout\n',
          },
        ]);
        const v4Res = await runTurn(driver, h, 'bug5 v4', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v4Bin },
          trustMode: 'full_trust',
        });
        assert.equal(v4Res.result.status, 'completed');
        assert.equal(v4Res.result.text, 'Decision:decline');
        assert.equal(v4Res.events.filter((e) => e.type === 'permission_requested').length, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-02 BUG 6 regression: live CodexDriver enforces standalone diff --git and C-quoted diff/rename headers under full_trust',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-fc-bug6-');
      try {
        const driver = makeDriver(h);
        const makeApprovalMock = (name: string, approvalParams: Record<string, unknown>) =>
          writeFallbackWrapper(
            h.tmp,
            name,
            () => `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    if (msg.id === pendingId) {
      const decision = msg.result?.decision ?? 'decline';
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'Decision:' + decision } });
      send({ method: 'turn/completed', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1', status: 'completed' } } });
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock', version: '0.42.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', thread: { id: 'thr_1' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { threadId: 'thr_1', turn: { id: 'turn_1' } } });
    send({ method: 'turn/started', params: { threadId: 'thr_1', turnId: 'turn_1', turn: { id: 'turn_1' } } });
    pendingId = 'srv_fc_bug6';
    send({
      id: pendingId,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'fc_bug6', ...${JSON.stringify(approvalParams)} },
    });
  }
});
`,
            FAKE_CODEX,
          );

        const runAskProbe = async (binPath: string, promptText: string, sessionId: string) => {
          const handle = driver.startTurn({
            runId: h.runId(`run_${sessionId}`),
            sessionId,
            prompt: promptText,
            cwd: h.repoDir,
            env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: binPath },
            trustMode: 'sandbox_smart',
          });
          const events: CanonicalAgentEvent[] = [];
          const drain = (async () => {
            for await (const ev of handle.events) {
              events.push(ev);
              if (ev.type === 'permission_requested') {
                await driver.resolvePermission(ev.requestId, 'deny', 'outside workspace');
              }
            }
          })();
          const result = await handle.result;
          await drain;
          return { events, result };
        };

        // 1a. Standalone diff --git in entry.diff targeting .git/config -> decline, 0 broker requests
        const v1EntryBin = makeApprovalMock('codex-fc-b6-v1a.mjs', {
          changes: [
            { path: 'src/a.ts', diff: 'diff --git a/src/a.ts b/.git/config\nnew mode 100755\n' },
          ],
        });
        const v1EntryRes = await runTurn(driver, h, 'bug6 v1a', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v1EntryBin },
          trustMode: 'full_trust',
        });
        assert.equal(v1EntryRes.result.status, 'completed');
        assert.equal(v1EntryRes.result.text, 'Decision:decline');
        assert.equal(v1EntryRes.events.filter((e) => e.type === 'permission_requested').length, 0);

        // 1b. Standalone diff --git in top-level params.diff targeting .git/config -> decline, 0 broker requests
        const v1TopBin = makeApprovalMock('codex-fc-b6-v1b.mjs', {
          diff: 'diff --git a/src/a.ts b/.git/config\nnew mode 100755\n',
        });
        const v1TopRes = await runTurn(driver, h, 'bug6 v1b', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v1TopBin },
          trustMode: 'full_trust',
        });
        assert.equal(v1TopRes.result.status, 'completed');
        assert.equal(v1TopRes.result.text, 'Decision:decline');
        assert.equal(v1TopRes.events.filter((e) => e.type === 'permission_requested').length, 0);

        // 2. Standalone diff --git targeting ../outside.ts -> 1 permission_requested (NOT Decision:accept)
        const v2Bin = makeApprovalMock('codex-fc-b6-v2.mjs', {
          changes: [
            { path: 'src/a.ts', diff: 'diff --git a/src/a.ts b/../outside.ts\nnew mode 100755\n' },
          ],
        });
        const v2Res = await runAskProbe(v2Bin, 'bug6 v2', 'sess_b6_v2');
        assert.equal(v2Res.result.status, 'completed');
        assert.notEqual(v2Res.result.text, 'Decision:accept');
        assert.equal(v2Res.result.text, 'Decision:decline');
        assert.equal(v2Res.events.filter((e) => e.type === 'permission_requested').length, 1);

        // 3. Quoted diff --git targeting .git/config -> decline, 0 broker requests
        const v3Bin = makeApprovalMock('codex-fc-b6-v3.mjs', {
          changes: [
            {
              path: 'src/a.ts',
              diff: 'diff --git "a/src/a.ts" "b/.git/config"\nGIT binary patch\n',
            },
          ],
        });
        const v3Res = await runTurn(driver, h, 'bug6 v3', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v3Bin },
          trustMode: 'full_trust',
        });
        assert.equal(v3Res.result.status, 'completed');
        assert.equal(v3Res.result.text, 'Decision:decline');
        assert.equal(v3Res.events.filter((e) => e.type === 'permission_requested').length, 0);

        // 4. Quoted unified header targeting .git -> decline, 0 broker requests
        const v4Bin = makeApprovalMock('codex-fc-b6-v4.mjs', {
          changes: [
            { path: 'src/a.ts', diff: '--- "a/src/a.ts"\n+++ "b/.git"\n@@ -1 +1 @@\n-a\n+b\n' },
          ],
        });
        const v4Res = await runTurn(driver, h, 'bug6 v4', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v4Bin },
          trustMode: 'full_trust',
        });
        assert.equal(v4Res.result.status, 'completed');
        assert.equal(v4Res.result.text, 'Decision:decline');
        assert.equal(v4Res.events.filter((e) => e.type === 'permission_requested').length, 0);

        // 5. Quoted rename to .git/hooks/post-checkout -> decline, 0 broker requests
        const v5Bin = makeApprovalMock('codex-fc-b6-v5.mjs', {
          changes: [
            {
              path: 'src/a.ts',
              diff: 'rename from "src/a.ts"\nrename to ".git/hooks/post-checkout"\n',
            },
          ],
        });
        const v5Res = await runTurn(driver, h, 'bug6 v5', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v5Bin },
          trustMode: 'full_trust',
        });
        assert.equal(v5Res.result.status, 'completed');
        assert.equal(v5Res.result.text, 'Decision:decline');
        assert.equal(v5Res.events.filter((e) => e.type === 'permission_requested').length, 0);

        // 6. Quoted rename outside workspace -> 1 permission_requested (NOT Decision:accept)
        const v6Bin = makeApprovalMock('codex-fc-b6-v6.mjs', {
          changes: [
            { path: 'src/a.ts', diff: 'rename from "src/a.ts"\nrename to "../outside.ts"\n' },
          ],
        });
        const v6Res = await runAskProbe(v6Bin, 'bug6 v6', 'sess_b6_v6');
        assert.equal(v6Res.result.status, 'completed');
        assert.notEqual(v6Res.result.text, 'Decision:accept');
        assert.equal(v6Res.result.text, 'Decision:decline');
        assert.equal(v6Res.events.filter((e) => e.type === 'permission_requested').length, 1);

        // 7. Quoted trailing-space unified header -> Layer 0 decline, 0 broker requests
        const v7Bin = makeApprovalMock('codex-fc-b6-v7.mjs', {
          changes: [
            {
              path: 'src/a.ts',
              diff: '--- "a/src/a.ts"\n+++ "b/src/b.ts "\n@@ -1 +1 @@\n-a\n+b\n',
            },
          ],
        });
        const v7Res = await runTurn(driver, h, 'bug6 v7', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: v7Bin },
          trustMode: 'full_trust',
        });
        assert.equal(v7Res.result.status, 'completed');
        assert.equal(v7Res.result.text, 'Decision:decline');
        assert.equal(v7Res.events.filter((e) => e.type === 'permission_requested').length, 0);
      } finally {
        await h.cleanup();
      }
    },
  );
});

/** Counts ref'd `Timeout` handles in this event loop (L6 leak assertions). */
function refdTimeoutCount(): number {
  return process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
}

interface DaemonBanner {
  readonly host: string;
  readonly port: number;
}

async function daemonRequest(
  banner: DaemonBanner,
  token: string,
  method: 'GET' | 'POST',
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const res = await fetch(`http://${banner.host}:${banner.port}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload,
  });
  const text = await res.text();
  return { status: res.status, body: text.trim().length > 0 ? JSON.parse(text) : null };
}

async function waitForDaemonRunTerminal(
  banner: DaemonBanner,
  token: string,
  runId: string,
): Promise<string> {
  const deadline = Date.now() + 30_000;
  let last = '';
  while (Date.now() < deadline) {
    const res = await daemonRequest(
      banner,
      token,
      'GET',
      `/api/driver-runs/${encodeURIComponent(runId)}`,
    );
    last = String((res.body as { status?: string } | null)?.status ?? '');
    if (
      last === 'completed' ||
      last === 'failed' ||
      last === 'aborted' ||
      last === 'timed_out' ||
      last === 'stopped'
    ) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`run ${runId} never reached a terminal status within 30000ms (last=${last})`);
}

describe(
  'L6 regression: codex grace timers must not pin the daemon event loop',
  { timeout: 60_000 },
  () => {
    it('daemon serve exits within 600 ms of SIGTERM after one completed codex turn', async () => {
      // Real `daemon serve` child (same process shape as the E2E fixture): run ONE codex turn
      // through the HTTP API, then SIGTERM and time the exit. Pre-fix, close(2000) left a ref'd
      // 2 s grace timer behind on every completed turn, so the loop stayed alive ~1.6 s.
      const iso = makeIsolatedEnv('ad-w2-l6-sigterm-');
      const stateDir = path.join(iso.tmp, 'state');
      const repoDir = path.join(iso.tmp, 'repo');
      initGitRepo(repoDir);
      const binPath = path.resolve(THIS_DIR, '../../../../bin/agent-delegate.js');
      const child = spawn(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          binPath,
          'daemon',
          'serve',
          '--state-dir',
          stateDir,
          '--port',
          '0',
        ],
        {
          cwd: repoDir,
          env: iso.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stderrOut = '';
      child.stderr?.on('data', (c: Buffer) => {
        stderrOut += c.toString('utf8');
      });
      try {
        const bannerLine = await new Promise<string>((resolve, reject) => {
          let buf = '';
          const timer = setTimeout(
            () => reject(new Error(`Timed out waiting for banner. stderr=${stderrOut}`)),
            15_000,
          );
          child.stdout?.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              clearTimeout(timer);
              resolve(buf.slice(0, nl));
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`daemon serve exited early (${code}): ${stderrOut}`));
          });
        });
        const banner = DaemonListeningBannerSchema.parse(JSON.parse(bannerLine));
        const token = fs.readFileSync(path.join(stateDir, 'daemon_token'), 'utf8').trim();
        const created = await daemonRequest(banner, token, 'POST', '/api/driver-runs', {
          adapterId: 'codex',
          sessionId: 'sess_l6_sigterm',
          prompt: '[scenario:happy-chat] hi',
        });
        assert.equal(created.status, 202, JSON.stringify(created.body));
        const runId = CreateDriverRunResponseSchema.parse(created.body).runId;
        const finalStatus = await waitForDaemonRunTerminal(banner, token, runId);
        assert.equal(finalStatus, 'completed');
        // Let the daemon's own post-turn bookkeeping settle, then time SIGTERM -> exit.
        await new Promise((r) => setTimeout(r, 50));
        const t0 = process.hrtime.bigint();
        const exitResult = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve) => {
          child.once('exit', (code, signal) => resolve({ code, signal }));
          child.kill('SIGTERM');
        });
        const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
        if (isPosixPlatform()) {
          assert.equal(exitResult.code, 0, `daemon exited ${exitResult.code}; stderr=${stderrOut}`);
        } else {
          assert.ok(
            exitResult.code === 0 || exitResult.signal === 'SIGTERM',
            `daemon exited code=${exitResult.code} signal=${exitResult.signal}; stderr=${stderrOut}`,
          );
        }
        assert.ok(
          elapsedMs < 600,
          `SIGTERM->exit took ${elapsedMs.toFixed(0)} ms (bound 600 ms; pre-fix ~1650 ms)`,
        );
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        await cleanupDir(iso.tmp);
      }
    });
  },
);

describe('M2 CodexDriver — reasoningEffort, warm effort reuse, turn/steer & SteerFallbackError', () => {
  it('buildExecArgs emits -c model_reasoning_effort=<val> before --json only when reasoningEffort is set', () => {
    const h = createLiveHarness('ad-m2-codex-execargs-');
    try {
      const driver = makeDriver(h);
      assert.deepEqual(driver.buildExecArgs(undefined, 'gpt-5-codex', h.repoDir), [
        'exec',
        '--json',
        '-m',
        'gpt-5-codex',
        '-C',
        h.repoDir,
        '-',
      ]);
      assert.deepEqual(driver.buildExecArgs(undefined, 'gpt-5-codex', h.repoDir, 'xhigh'), [
        'exec',
        '-c',
        'model_reasoning_effort=xhigh',
        '--json',
        '-m',
        'gpt-5-codex',
        '-C',
        h.repoDir,
        '-',
      ]);
    } finally {
      void h.cleanup();
    }
  });

  it(
    'app-server reuses warm pooled process across reasoningEffort changes, steers mid-flight via turn/steer, and throws SteerFallbackError on -32601 / exec fallback',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m2-codex-steer-');
      const pooledDriver = new CodexDriver({
        supervisor: h.supervisor,
        mounter: h.mounter,
        broker: h.broker,
        env: h.env,
        persistentSessionPool: true,
        persistentIdleTtlMs: 60_000,
      });
      try {
        // 1. Two turns with different reasoningEffort reuse the SAME app-server process
        const t1 = await runTurn(pooledDriver, h, '[scenario:happy-chat] first', {
          sessionId: 'sess_codex_effort_pool',
          reasoningEffort: 'low',
        });
        assert.equal(t1.result.status, 'completed');
        const t2 = await runTurn(pooledDriver, h, '[scenario:happy-chat] second', {
          sessionId: 'sess_codex_effort_pool',
          reasoningEffort: 'xhigh',
        });
        assert.equal(t2.result.status, 'completed');
        assert.equal(
          h.spawns.length,
          1,
          'changing reasoningEffort must reuse warm app-server process',
        );
        assert.equal(t1.result.processRunId, t2.result.processRunId);

        // 2. Live midflight-steer via turn/steer
        const steerDriver = makeDriver(h);
        const steerHandle = steerDriver.startTurn({
          runId: h.runId('run_c_steer'),
          sessionId: 'sess_c_steer',
          prompt: '[scenario:midflight-steer] initial task',
          cwd: h.repoDir,
          env: h.env,
          reasoningEffort: 'high',
        });
        let steered = false;
        const drainSteer = (async () => {
          for await (const ev of steerHandle.events) {
            if (ev.type === 'text_delta' && !steered) {
              steered = true;
              await steerHandle.steer!('Prioritize unit tests');
            }
          }
        })();
        const steerResult = await steerHandle.result;
        await drainSteer;
        assert.equal(steered, true);
        assert.equal(steerResult.status, 'completed');
        assert.ok(steerResult.text.includes('Initial codex progress before steer.'));
        assert.ok(steerResult.text.includes('Prioritize unit tests'));

        // 3. -32601 Method not found from app-server throws SteerFallbackError
        const unsupportedHandle = steerDriver.startTurn({
          runId: h.runId('run_c_steer_32601'),
          sessionId: 'sess_c_steer_32601',
          prompt: '[scenario:hang] wait',
          cwd: h.repoDir,
          env: { ...h.env, FAKE_CODEX_STEER_UNSUPPORTED: '1' },
        });
        let testedUnsupported = false;
        const drainUnsupported = (async () => {
          for await (const ev of unsupportedHandle.events) {
            if (ev.type === 'text_delta' && !testedUnsupported) {
              testedUnsupported = true;
              await assert.rejects(
                () => unsupportedHandle.steer!('fallback me'),
                (err: unknown) =>
                  err instanceof SteerFallbackError && err.code === 'STEER_UNSUPPORTED_FALLBACK',
              );
              await unsupportedHandle.abort();
            }
          }
        })();
        const unsupportedRes = await unsupportedHandle.result;
        await drainUnsupported;
        assert.equal(testedUnsupported, true);
        assert.equal(unsupportedRes.status, 'aborted');

        // 4. exec fallback mode throws SteerFallbackError
        const execDriver = makeDriver(h, { mode: 'exec' });
        const execHandle = execDriver.startTurn({
          runId: h.runId('run_c_exec_steer'),
          sessionId: 'sess_c_exec_steer',
          prompt: '[scenario:hang] wait',
          cwd: h.repoDir,
          env: h.env,
          reasoningEffort: 'medium',
        });
        let testedExec = false;
        const drainExec = (async () => {
          for await (const ev of execHandle.events) {
            if (ev.type === 'turn_started' && !testedExec) {
              testedExec = true;
              await assert.rejects(
                () => execHandle.steer!('fallback exec'),
                (err: unknown) =>
                  err instanceof SteerFallbackError && err.code === 'STEER_UNSUPPORTED_FALLBACK',
              );
              await execHandle.abort();
            }
          }
        })();
        await execHandle.result;
        await drainExec;
        assert.equal(testedExec, true);
        assert.ok(h.spawns.at(-1)!.spec.args?.includes('model_reasoning_effort=medium'));
      } finally {
        await pooledDriver.disposeAll();
        await h.cleanup();
      }
    },
  );
});

describe('AD-08 & AD-17 CodexDriver regressions', () => {
  it(
    'AD-08: mcpServer/elicitation/request auto-accepts agent-delegate when permitted, declines when disallowed, and brokers external MCP servers',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-ad08-');
      try {
        const driver = makeDriver(h);
        const makeElicitationMock = (
          name: string,
          serverName: string,
          toolName: string,
          toolParams: Record<string, unknown> = {},
          repeatCount = 1,
        ) =>
          writeFallbackWrapper(
            h.tmp,
            name,
            () => `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seq = 0;
const responses = [];
const total = ${repeatCount};
function sendNext() {
  seq += 1;
  send({
    id: 'elicit_' + seq,
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thr_ad08',
      turnId: 'turn_ad08',
      serverName: ${JSON.stringify(serverName)},
      environmentId: null,
      mode: 'form',
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session', 'always'],
        tool_name: ${JSON.stringify(toolName)},
        tool_params: ${JSON.stringify(toolParams)},
      },
      message: 'Allow MCP tool?',
      requestedSchema: { type: 'object', properties: {} },
    },
  });
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    responses.push(msg.result);
    if (responses.length < total) {
      sendNext();
    } else {
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_ad08', turnId: 'turn_ad08', itemId: 'm1', delta: JSON.stringify(responses) } });
      send({ method: 'turn/completed', params: { threadId: 'thr_ad08', turnId: 'turn_ad08', turn: { id: 'turn_ad08', status: 'completed' } } });
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock', version: '0.174.0' } } });
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { threadId: 'thr_ad08', thread: { id: 'thr_ad08' } } });
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { threadId: 'thr_ad08', turn: { id: 'turn_ad08' } } });
    send({ method: 'turn/started', params: { threadId: 'thr_ad08', turnId: 'turn_ad08', turn: { id: 'turn_ad08' } } });
    sendNext();
  }
});
`,
            FAKE_CODEX,
          );

        const builtinBin = makeElicitationMock(
          'codex-elicit-builtin.mjs',
          'agent-delegate',
          'delegate_subtask',
          {
            title: 'T1',
            prompt: 'write worker.txt',
            assigneeRosterId: 'agent_1',
            allowPaths: ['worker.txt'],
          },
        );

        // 1. Built-in agent-delegate under sandbox_smart, full_trust, and strict (with allowedMcpTools) -> 0 interactive prompts, persist:session
        for (const opts of [
          { trustMode: 'sandbox_smart' as const },
          { trustMode: 'full_trust' as const },
          {
            trustMode: 'strict' as const,
            allowedMcpTools: ['delegate_subtask', 'mcp__agent-delegate__delegate_subtask'],
          },
        ]) {
          const res = await runTurn(driver, h, 'delegate', {
            env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: builtinBin },
            ...opts,
          });
          assert.equal(res.result.status, 'completed');
          assert.equal(
            res.events.some((e) => e.type === 'permission_requested'),
            false,
          );
          assert.deepEqual(JSON.parse(res.result.text), [
            { action: 'accept', content: {}, _meta: { persist: 'session' } },
          ]);
        }

        // 2. Built-in agent-delegate under strict WITHOUT allowedMcpTools or readOnly/disableAllTools -> decline, 0 broker prompts
        for (const denyOpts of [
          { trustMode: 'strict' as const },
          { readOnly: true },
          { disableAllTools: true, allowedMcpTools: ['delegate_subtask'] },
        ]) {
          const denyRes = await runTurn(driver, h, 'delegate denied', {
            env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: builtinBin },
            ...denyOpts,
          });
          assert.equal(denyRes.result.status, 'completed');
          assert.equal(
            denyRes.events.some((e) => e.type === 'permission_requested'),
            false,
          );
          assert.deepEqual(JSON.parse(denyRes.result.text), [
            { action: 'decline', content: null, _meta: null },
          ]);
        }

        // 3. External MCP under strict -> broker.requestApproval for allow_once (_meta: null), allow_session (_meta: { persist: 'session' } + cached), and deny
        const extBin = makeElicitationMock(
          'codex-elicit-ext.mjs',
          'github-mcp',
          'create_issue',
          { repo: 'a/b' },
          2,
        );
        const runExt = async (
          decision: 'allow_once' | 'allow_session' | 'deny',
          sessionId: string,
        ) => {
          const handle = driver.startTurn({
            runId: h.runId(`run_ext_${decision}`),
            sessionId,
            prompt: 'call external mcp',
            cwd: h.repoDir,
            env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: extBin },
            trustMode: 'strict',
          });
          const evs: CanonicalAgentEvent[] = [];
          const drain = (async () => {
            for await (const ev of handle.events) {
              evs.push(ev);
              if (ev.type === 'permission_requested') {
                assert.equal(ev.toolName, 'mcp__github-mcp__create_issue');
                assert.equal(ev.category, 'mcp');
                await driver.resolvePermission(ev.requestId, decision);
              }
            }
          })();
          const result = await handle.result;
          await drain;
          return { events: evs, result };
        };

        const onceRes = await runExt('allow_once', 'sess_ext_once');
        assert.equal(onceRes.events.filter((e) => e.type === 'permission_requested').length, 2);
        assert.deepEqual(JSON.parse(onceRes.result.text), [
          { action: 'accept', content: {}, _meta: null },
          { action: 'accept', content: {}, _meta: null },
        ]);

        const sessRes = await runExt('allow_session', 'sess_ext_sess');
        assert.equal(
          sessRes.events.filter((e) => e.type === 'permission_requested').length,
          1,
          'second identical call uses session cache',
        );
        assert.deepEqual(JSON.parse(sessRes.result.text), [
          { action: 'accept', content: {}, _meta: { persist: 'session' } },
          { action: 'accept', content: {}, _meta: { persist: 'session' } },
        ]);

        const denyRes = await runExt('deny', 'sess_ext_deny');
        assert.equal(denyRes.events.filter((e) => e.type === 'permission_requested').length, 2);
        assert.deepEqual(JSON.parse(denyRes.result.text), [
          { action: 'decline', content: null, _meta: null },
          { action: 'decline', content: null, _meta: null },
        ]);

        // 4. External MCP under readOnly -> policy denial without broker prompt
        const roExtRes = await runTurn(driver, h, 'ext ro', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: extBin },
          readOnly: true,
          sessionId: 'sess_ext_ro',
        });
        assert.equal(
          roExtRes.events.some((e) => e.type === 'permission_requested'),
          false,
        );
        assert.deepEqual(JSON.parse(roExtRes.result.text), [
          { action: 'decline', content: null, _meta: null },
          { action: 'decline', content: null, _meta: null },
        ]);
        assert.equal(h.broker.pendingCount(), 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('AD-17: buildExecArgs maps trustMode/readOnly/disableAllTools/workspaceBound to Codex exec & resume flags', () => {
    const h = createLiveHarness('ad-m1-codex-ad17-args-');
    try {
      const driver = makeDriver(h);
      assert.deepEqual(
        driver.buildExecArgs(undefined, undefined, h.repoDir, undefined, { readOnly: true }),
        ['exec', '-s', 'read-only', '--json', '-C', h.repoDir, '-'],
      );
      assert.deepEqual(
        driver.buildExecArgs(undefined, undefined, h.repoDir, undefined, { disableAllTools: true }),
        ['exec', '-s', 'read-only', '--json', '-C', h.repoDir, '-'],
      );
      assert.deepEqual(
        driver.buildExecArgs(undefined, undefined, h.repoDir, undefined, { workspaceBound: false }),
        ['exec', '-s', 'read-only', '--json', '-C', h.repoDir, '-'],
      );
      assert.deepEqual(
        driver.buildExecArgs(undefined, undefined, h.repoDir, undefined, { trustMode: 'strict' }),
        ['exec', '-s', 'read-only', '--json', '-C', h.repoDir, '-'],
      );
      assert.deepEqual(
        driver.buildExecArgs(undefined, undefined, h.repoDir, undefined, {
          trustMode: 'sandbox_smart',
          platform: 'linux',
        }),
        [
          'exec',
          '--sandbox',
          'workspace-write',
          '-c',
          'approval_policy="never"',
          '--json',
          '-C',
          h.repoDir,
          '-',
        ],
      );
      assert.deepEqual(
        driver.buildExecArgs(undefined, undefined, h.repoDir, undefined, {
          trustMode: 'sandbox_smart',
          platform: 'win32',
        }),
        [
          'exec',
          '--sandbox',
          'danger-full-access',
          '-c',
          'approval_policy="never"',
          '--json',
          '-C',
          h.repoDir,
          '-',
        ],
      );
      assert.deepEqual(
        driver.buildExecArgs(undefined, undefined, h.repoDir, undefined, {
          trustMode: 'full_trust',
        }),
        ['exec', '--dangerously-bypass-approvals-and-sandbox', '--json', '-C', h.repoDir, '-'],
      );
      // Resume subcommand cannot use `-s` on Codex 0.174.0; uses `-c sandbox_mode=...`
      assert.deepEqual(
        driver.buildExecArgs('thr_1', undefined, h.repoDir, undefined, { trustMode: 'strict' }),
        ['exec', 'resume', 'thr_1', '-c', 'sandbox_mode="read-only"', '--json', '-'],
      );
      assert.deepEqual(
        driver.buildExecArgs('thr_1', undefined, h.repoDir, undefined, {
          trustMode: 'sandbox_smart',
          platform: 'win32',
        }),
        [
          'exec',
          'resume',
          'thr_1',
          '-c',
          'sandbox_mode="danger-full-access"',
          '-c',
          'approval_policy="never"',
          '--json',
          '-',
        ],
      );
      assert.deepEqual(
        driver.buildExecArgs('thr_1', undefined, h.repoDir, undefined, { trustMode: 'full_trust' }),
        ['exec', 'resume', 'thr_1', '--dangerously-bypass-approvals-and-sandbox', '--json', '-'],
      );
    } finally {
      void h.cleanup();
    }
  });

  it(
    'AD-17.2: codex exec fallback fails when stderr reports policy rejection even with turn.completed and zero tool items, while ignoring startup WARNING',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-ad17-stderr-');
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        const makeStderrMock = (name: string, stderrText: string) =>
          writeFallbackWrapper(
            h.tmp,
            name,
            () => `process.stderr.write(${JSON.stringify(stderrText)});
const lines = [
  JSON.stringify({ type: 'thread.started', thread_id: 'thr_exec_stderr' }),
  JSON.stringify({ type: 'turn.started' }),
  JSON.stringify({ type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text: 'DONE' } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
];
process.stdout.write(lines.join('\\n') + '\\n');
`,
            FAKE_CODEX,
          );

        // 1. Real Codex 0.174.0 Windows stderr policy rejection with zero command_execution items -> status: 'failed'
        const blockedBin = makeStderrMock(
          'codex-exec-stderr-blocked.mjs',
          '2026-12-06T18:45:18.825062Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\\"`\\\\\\"C:\\\\\\\\Windows\\\\\\\\powershell.exe\\\\\\" -Command Set-Content` rejected: blocked by policy\\")" }\n',
        );
        const blockedRes = await runTurn(driver, h, 'write file', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: blockedBin },
        });
        assert.equal(blockedRes.result.status, 'failed');
        assert.equal(blockedRes.result.failureReason, 'error');
        assert.match(blockedRes.result.errorMessage ?? '', /blocked by policy/i);
        assert.equal(
          blockedRes.events.some((e) => e.type === 'turn_failed'),
          true,
        );
        assert.equal(
          blockedRes.events.some((e) => e.type === 'turn_completed'),
          false,
        );

        // 2. Startup WARNING alone on read-only query (no rejection) -> completes normally
        const warnOnlyBin = makeStderrMock(
          'codex-exec-stderr-warn-only.mjs',
          'WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.\n',
        );
        const warnRes = await runTurn(driver, h, 'read only query', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: warnOnlyBin },
          readOnly: true,
        });
        assert.equal(warnRes.result.status, 'completed');
        assert.equal(
          warnRes.events.some((e) => e.type === 'turn_completed'),
          true,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AD-17: codex exec fallback fails run when mutating tool fails from permission/sandbox denial, but completes on benign ENOENT',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-codex-ad17-truthful-');
      try {
        const driver = makeDriver(h, { mode: 'exec' });
        const makeExecMock = (name: string, items: readonly Record<string, unknown>[]) =>
          writeFallbackWrapper(
            h.tmp,
            name,
            () => `const lines = [
  JSON.stringify({ type: 'thread.started', thread_id: 'thr_exec_ad17' }),
  JSON.stringify({ type: 'turn.started' }),
  ...${JSON.stringify(items)}.map((item) => JSON.stringify({ type: 'item.completed', item })),
  JSON.stringify({ type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text: 'Done' } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
];
process.stdout.write(lines.join('\\n') + '\\n');
`,
            FAKE_CODEX,
          );

        // 1. Sandbox/approval rejection (status=failed, exit_code=null, empty output) -> status: 'failed'
        const nullExitBin = makeExecMock('codex-exec-null-exit.mjs', [
          {
            id: 'cmd_1',
            type: 'command_execution',
            command: 'echo hi > file.txt',
            aggregated_output: '',
            exit_code: null,
            status: 'failed',
          },
        ]);
        const nullExitRes = await runTurn(driver, h, 'write file', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: nullExitBin },
        });
        assert.equal(nullExitRes.result.status, 'failed');
        assert.equal(nullExitRes.result.failureReason, 'error');
        assert.match(nullExitRes.result.errorMessage ?? '', /permission\/sandbox denial/i);
        assert.equal(
          nullExitRes.events.some((e) => e.type === 'turn_failed'),
          true,
        );
        assert.equal(
          nullExitRes.events.some((e) => e.type === 'turn_completed'),
          false,
        );

        // 2. Explicit Permission denied / Read-only file system -> status: 'failed'
        const permDeniedBin = makeExecMock('codex-exec-perm-denied.mjs', [
          {
            id: 'cmd_2',
            type: 'command_execution',
            command: 'touch out.txt',
            aggregated_output: 'touch: cannot touch out.txt: Permission denied',
            exit_code: 1,
            status: 'failed',
          },
        ]);
        const permDeniedRes = await runTurn(driver, h, 'touch out', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: permDeniedBin },
        });
        assert.equal(permDeniedRes.result.status, 'failed');
        assert.equal(permDeniedRes.result.failureReason, 'error');

        // 3. file_change status=declined -> status: 'failed'
        const fcDeclinedBin = makeExecMock('codex-exec-fc-declined.mjs', [
          {
            id: 'fc_1',
            type: 'file_change',
            changes: [{ path: 'a.txt', kind: 'add' }],
            status: 'declined',
          },
        ]);
        const fcDeclinedRes = await runTurn(driver, h, 'patch file', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: fcDeclinedBin },
        });
        assert.equal(fcDeclinedRes.result.status, 'failed');
        assert.equal(fcDeclinedRes.result.failureReason, 'error');

        // 4. Benign read ENOENT -> run still completes normally
        const benignBin = makeExecMock('codex-exec-benign-enoent.mjs', [
          {
            id: 'cmd_read',
            type: 'command_execution',
            command: 'cat missing.txt',
            aggregated_output: 'cat: missing.txt: No such file or directory',
            exit_code: 1,
            status: 'failed',
          },
        ]);
        const benignRes = await runTurn(driver, h, 'read missing', {
          env: { ...h.env, AGENT_DELEGATE_CODEX_BIN: benignBin },
        });
        assert.equal(benignRes.result.status, 'completed');
        assert.equal(
          benignRes.events.some((e) => e.type === 'turn_completed'),
          true,
        );
      } finally {
        await h.cleanup();
      }
    },
  );
});
