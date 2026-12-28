import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent, PermissionDecision } from '@agent-delegate/contracts';
import { getEngineAvailability } from '@agent-delegate/contracts';
import { InvalidSessionIdError, SteerFallbackError } from '../core/types.js';
import { evaluatePermissionPolicy } from '../core/permission-policy.js';
import { LiveSecretRegistry } from '../../../ports/live-secret-registry.js';
import { OpenCodeDriver } from './opencode-driver.js';
import {
  buildOpenCodePermissionTrustInput,
  buildOpenCodeRunEnv,
  buildOpenCodeRunPermissionConfig,
  describeOpenCodeBinaryMissing,
  detectOpenCodeRunInvalidMutatingToolStart,
  detectOpenCodeRunMutatingPermissionRejection,
} from './opencode-config-injector.js';
import { parseOpenCodeModelRef, splitOpenCodeModelVariant } from './opencode-serve-client.js';
import { parsePermissionRecord } from './opencode-sse-mapper.js';
import { readDriverFrame, DriverFrameLog } from './driver-frame-log.js';
import {
  checkGitClean,
  collectEvents,
  FAKE_OPENCODE,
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

function makeDriver(
  h: LiveHarness,
  opts?: Partial<ConstructorParameters<typeof OpenCodeDriver>[0]>,
): OpenCodeDriver {
  return new OpenCodeDriver({
    supervisor: h.supervisor,
    mounter: h.mounter,
    broker: h.broker,
    env: h.env,
    ...opts,
  });
}

function runTurn(
  driver: OpenCodeDriver,
  h: LiveHarness,
  prompt: string,
  extra?: Partial<Parameters<OpenCodeDriver['startTurn']>[0]>,
): Promise<{
  events: CanonicalAgentEvent[];
  result: Awaited<ReturnType<OpenCodeDriver['startTurn']>['result']>;
}> {
  const handle = driver.startTurn({
    // Harness-unique runId: supervisor log dirs and — on the `auto`/systemd backend — transient
    // unit names derive from it, so it must never be a fixed literal shared across suites.
    runId: h.runId('run_o'),
    sessionId: 'sess_o1',
    prompt,
    cwd: h.repoDir,
    env: h.env,
    trustMode: 'sandbox_smart',
    ...extra,
  });
  return Promise.all([collectEvents(handle.events), handle.result]).then(([events, result]) => ({
    events,
    result,
  }));
}

describe('F18 OpenCodeDriver — live fake-opencode (serve + SSE primary)', () => {
  it(
    'happy-chat: turn_started, thinking, text, usage 105/38/12/10 cost 0.0018, turn_completed stop stop; git clean; serve reaped',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-chat-');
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
        assert.match(started.nativeSessionId ?? '', /^ses_/);
        const usage = firstOfType(events, 'usage_updated')!;
        assert.deepEqual(
          [
            usage.inputTokens,
            usage.outputTokens,
            usage.cachedInputTokens,
            usage.reasoningTokens,
            usage.costUsd,
          ],
          [105, 38, 12, 10, 0.0018],
        );
        assert.equal(firstOfType(events, 'turn_completed')!.stopReason, 'stop');
        assert.equal(result.status, 'completed');
        assert.equal(result.stopReason, 'stop');
        assert.equal(result.text, 'Hello from fake-opencode! Echo: hi there');
        assert.equal(result.nativeSessionId, started.nativeSessionId);
        assert.equal(result.processRunId, `${result.runId}_serve`);
        assert.ok(result.logPath?.endsWith(path.join(`${result.runId}_serve`, 'agent.jsonl')));
        assert.equal(await checkGitClean(h.repoDir), true);
        // argv: serve --hostname 127.0.0.1 --port 0
        assert.deepEqual(h.spawns[0]!.spec.args, [
          'serve',
          '--hostname',
          '127.0.0.1',
          '--port',
          '0',
        ]);
        assert.equal(h.spawns[0]!.spec.command, FAKE_OPENCODE);
        // A fresh random OPENCODE_SERVER_PASSWORD is set per serve process and is never in the recorded spec as a static value.
        const pw = h.spawns[0]!.spec.env?.['OPENCODE_SERVER_PASSWORD'];
        assert.ok(typeof pw === 'string' && pw.length >= 20);
        assert.ok(!pw.includes('undefined'));
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'W2 B1 live-secret lifecycle: the serve password is registered while the serve client lives and unregistered after the turn (size back to 0)',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-secret-');
      const liveSecrets = new LiveSecretRegistry();
      try {
        assert.equal(liveSecrets.size, 0);
        const driver = makeDriver(h, { liveSecrets });

        // (1) Natural completion path: the turn finishes and the client is disposed.
        const { result } = await runTurn(driver, h, '[scenario:happy-chat] hi there', {
          sessionId: 'sess_osec1',
        });
        assert.equal(result.status, 'completed');
        assert.equal(liveSecrets.size, 0, 'password unregistered after a completed turn');
        assert.deepEqual(liveSecrets.list(), []);
        // The password the (now disposed) serve process was spawned with is no longer registered,
        // and it had exactly the generator shape (24-char base64url).
        const pw = h.spawns[0]!.spec.env?.['OPENCODE_SERVER_PASSWORD'];
        assert.equal(typeof pw === 'string' && pw.length === 24, true, 'generator shape');
        assert.equal(liveSecrets.list().includes(pw ?? ''), false);

        // (2) Mid-turn observation: a hanging turn keeps the serve client alive, so the registry
        //     must list exactly ONE live password — the one the serve process was spawned with.
        const handle = driver.startTurn({
          runId: h.runId('run_o_secret2'),
          sessionId: 'sess_osec2',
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
        assert.equal(liveSecrets.size, 1, 'exactly one live password while the serve client is up');
        const hangSpawn = h.spawns[h.spawns.length - 1]!;
        assert.deepEqual(liveSecrets.list(), [hangSpawn.spec.env?.['OPENCODE_SERVER_PASSWORD']]);
        assert.equal(h.supervisor.activeCount, 1);

        // (3) Abort path: dispose() retires the registration as well.
        await handle.abort();
        const aborted = await handle.result;
        await consume;
        assert.equal(aborted.status, 'aborted');
        assert.equal(liveSecrets.size, 0, 'password unregistered after abort');
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'happy-tools: read tool lifecycle; rawPointer resolves to a real normalized driver frame in driver-events.jsonl',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-tools-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:happy-tools] read it');
        assert.equal(result.status, 'completed');
        const started = firstOfType(events, 'tool_call_started')!;
        assert.equal(started.toolName, 'read');
        assert.equal(started.category, 'read');
        assert.equal(started.toolCallId, 'call_read_1');
        assert.deepEqual(started.input, { filePath: 'README.md' });
        const finished = firstOfType(events, 'tool_call_finished')!;
        assert.equal(finished.isError, false);
        assert.equal(finished.output, '# README\nSimulated read output.');
        // rawPointer round-trip: the exact normalized frame that produced the event.
        assert.equal(
          started.rawPointer.filePath,
          path.join(h.paths.logsDir, result.runId!, 'driver-events.jsonl'),
        );
        const raw = readDriverFrame(started.rawPointer);
        const frame = JSON.parse(raw) as {
          seq: number;
          source: string;
          observedAt: string;
          event: { type: string; properties: Record<string, unknown> };
        };
        assert.equal(frame.source, 'sse');
        assert.equal(frame.event.type, 'message.part.updated');
        const part = frame.event.properties['part'] as Record<string, unknown>;
        assert.equal(part['callID'], 'call_read_1');
        assert.equal(part['tool'], 'read');
        assert.equal((part['state'] as Record<string, unknown>)['status'], 'running');
        // File mode is 0600 and under the run-log tree.
        const st = fs.statSync(started.rawPointer.filePath);
        if (process.platform !== 'win32') {
          assert.equal(st.mode & 0o777, 0o600);
        }
        // The finished frame is a different, later offset in the same file.
        const rawFinished = readDriverFrame(finished.rawPointer);
        assert.ok(finished.rawPointer.byteOffset > started.rawPointer.byteOffset);
        assert.equal(
          (
            JSON.parse(rawFinished) as {
              event: { properties: { part: { state: { status: string } } } };
            }
          ).event.properties.part.state.status,
          'completed',
        );
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang allow_once: permission_requested/resolved, reply once, executed tool, Approved (once) text',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-perm-');
      try {
        const driver = makeDriver(h);
        const handle = driver.startTurn({
          runId: h.runId('run_o_perm1'),
          sessionId: 'sess_operm',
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
              assert.equal(ev.toolName, 'bash');
              assert.equal(ev.category, 'bash');
              assert.equal(ev.command, 'git push origin main');
              await driver.resolvePermission(ev.requestId, 'allow_once', 'ok');
            }
          }
        })();
        const result = await handle.result;
        await consume;
        assert.equal(result.status, 'completed');
        assert.match(result.text, /Approved \(once\) and executed: git push origin main/);
        const finished = firstOfType(seen, 'tool_call_finished')!;
        assert.equal(finished.isError, false);
        assert.equal(finished.output, 'Executed: git push origin main');
        assert.equal(firstOfType(seen, 'permission_resolved')!.decision, 'allow_once');
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'permission-hang deny: tool error + Permission rejected text; turn still completed',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-deny-');
      try {
        const driver = makeDriver(h);
        const handle = driver.startTurn({
          runId: h.runId('run_o_deny1'),
          sessionId: 'sess_odeny',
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
        assert.equal(result.status, 'completed');
        const finished = firstOfType(seen, 'tool_call_finished')!;
        assert.equal(finished.isError, true);
        assert.equal(finished.output, 'Permission rejected');
        assert.match(result.text, /Permission rejected for: git push origin main/);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'allow_session cache: second turn replies always with no new permission_requested (200 from /permission reply)',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-cache-');
      try {
        const driver = makeDriver(h);
        const t1 = driver.startTurn({
          runId: h.runId('run_o_cache1'),
          sessionId: 'sess_ocache',
          prompt: '[scenario:permission-hang] push',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'strict',
        });
        const c1 = (async () => {
          for await (const ev of t1.events) {
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'allow_session', 'always');
            }
          }
        })();
        const r1 = await t1.result;
        await c1;
        assert.equal(r1.status, 'completed');
        assert.match(r1.text, /Approved \(always\)/);

        const t2 = driver.startTurn({
          runId: h.runId('run_o_cache2'),
          sessionId: 'sess_ocache',
          prompt: '[scenario:permission-hang] push',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'strict',
        });
        const [events2, r2] = await Promise.all([collectEvents(t2.events), t2.result]);
        assert.equal(r2.status, 'completed');
        assert.match(r2.text, /Approved \(always\) and executed/);
        assert.ok(!events2.some((e) => e.type === 'permission_requested'));
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'trust policy: full_trust auto-allows (reply once), readOnly auto-denies (reply reject) — no broker rows',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-policy-');
      try {
        const driver = makeDriver(h);
        const full = await runTurn(driver, h, '[scenario:permission-hang] push', {
          trustMode: 'full_trust',
          sessionId: 'sess_ofull',
        });
        assert.equal(full.result.status, 'completed');
        assert.match(full.result.text, /Approved \(once\) and executed: git push origin main/);
        assert.ok(!full.events.some((e) => e.type === 'permission_requested'));
        assert.ok(!full.events.some((e) => e.type === 'permission_resolved'));

        const ro = await runTurn(driver, h, '[scenario:permission-hang] push', {
          readOnly: true,
          sessionId: 'sess_oro',
        });
        assert.equal(ro.result.status, 'completed');
        assert.match(ro.result.text, /Permission rejected for: git push origin main/);
        assert.ok(!ro.events.some((e) => e.type === 'permission_requested'));
        const finished = firstOfType(ro.events, 'tool_call_finished')!;
        assert.equal(finished.isError, true);
        assert.equal(finished.output, 'Permission rejected');
        assert.equal(h.broker.pendingCount(), 0);
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'resume-memory across a NEW serve process: GET /session/:id recalls OPEN-42',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-resume-');
      try {
        const driver = makeDriver(h);
        const t1 = await runTurn(driver, h, '[scenario:resume-memory] Remember token is OPEN-42', {
          sessionId: 'sess_omem',
        });
        assert.equal(t1.result.status, 'completed');
        const nativeId = t1.result.nativeSessionId!;
        assert.match(nativeId, /^ses_/);
        assert.match(t1.result.text, /Remembered for session ses_/);
        const t2 = await runTurn(driver, h, '[scenario:resume-memory] recall it', {
          sessionId: 'sess_omem',
          resumeNativeSessionId: nativeId,
        });
        assert.equal(t2.result.status, 'completed');
        assert.equal(t2.result.nativeSessionId, nativeId);
        assert.match(t2.result.text, new RegExp(`Recalled from session ${nativeId}: OPEN-42`));
        // Two separate serve processes.
        assert.equal(h.spawns.length, 2);
        assert.deepEqual(
          h.spawns.map((s) => s.spec.args),
          [
            ['serve', '--hostname', '127.0.0.1', '--port', '0'],
            ['serve', '--hostname', '127.0.0.1', '--port', '0'],
          ],
        );
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'rate-limit: session.error RateLimitError 429 -> failed rate_limited',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-rl-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:rate-limit] hi');
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'rate_limited');
        assert.match(result.errorMessage ?? '', /429/);
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'rate_limited');
        assert.ok(!events.some((e) => e.type === 'turn_completed'));
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'exit0-error (serve): session.error UnknownError -> failed error',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-e0-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:exit0-error] hi');
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.errorMessage, 'Simulated OpenCode exit-0 logical error');
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'error');
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'no step-finish: turn_completed with stopReason undefined and no usage',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-nostep-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(
          driver,
          h,
          '[scenario:opencode-no-step-finish] hi',
        );
        assert.equal(result.status, 'completed');
        assert.equal(result.stopReason, undefined);
        assert.equal(result.usage, undefined);
        assert.ok(!events.some((e) => e.type === 'usage_updated'));
        const completed = firstOfType(events, 'turn_completed')!;
        assert.equal(completed.stopReason, undefined);
        assert.equal(result.text, 'Partial response without step-finish.');
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'malformed-jsonl SSE: giant frame split across TCP chunks parsed intact into one text_delta',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-malformed-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:malformed-jsonl] giant');
        assert.equal(result.status, 'completed');
        const deltas = events.filter((e) => e.type === 'text_delta') as Array<{ delta: string }>;
        assert.equal(deltas.length, 1);
        // buildGiantPayload targets 96 KiB in BYTES (multi-byte `中文🚀` prefix).
        assert.equal(Buffer.byteLength(deltas[0]!.delta, 'utf8'), 96 * 1024);
        assert.ok(deltas[0]!.delta.startsWith('中文🚀_GIANT_PAYLOAD_START_'));
        assert.ok(deltas[0]!.delta.endsWith('_GIANT_PAYLOAD_END'));
        assert.equal(result.text, deltas[0]!.delta);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'crash: serve dies mid-turn -> failed error with exitCode 1 and stderr in message',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-crash-');
      try {
        const driver = makeDriver(h);
        const { events, result } = await runTurn(driver, h, '[scenario:crash] hi');
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, 1);
        assert.match(result.errorMessage ?? '', /fatal/);
        assert.equal(firstOfType(events, 'turn_failed')!.exitCode, 1);
        assert.equal(h.supervisor.activeCount, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'hang + abort: POST /abort -> MessageAbortedError -> aborted; serve stopped',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-hang-');
      try {
        const driver = makeDriver(h);
        const handle = driver.startTurn({
          runId: h.runId('run_o_hang1'),
          sessionId: 'sess_ohang',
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
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
        assert.equal(firstOfType(seen, 'turn_failed')!.reason, 'aborted');
        assert.equal(h.supervisor.activeCount, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('timeoutMs: timed_out and serve reaped', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-timeout-');
    try {
      const driver = makeDriver(h);
      const { result } = await runTurn(driver, h, '[scenario:hang] wait', {
        timeoutMs: 900,
        sessionId: 'sess_oto',
      });
      assert.equal(result.status, 'timed_out');
      assert.equal(result.failureReason, 'error');
      assert.match(result.errorMessage ?? '', /timed out/);
      assert.equal(h.supervisor.activeCount, 0);
      assert.equal(await checkGitClean(h.repoDir), true);
    } finally {
      await h.cleanup();
    }
  });

  it(
    'timeoutMs expiring during captureWorkspaceBaseline returns timed_out instead of aborted',
    { timeout: 30_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-baseline-timeout-');
      try {
        const delayedMounter = Object.create(h.mounter) as typeof h.mounter;
        delayedMounter.captureWorkspaceBaseline = async (cwd, options) => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return h.mounter.captureWorkspaceBaseline(cwd, options);
        };
        const driver = makeDriver(h, { mounter: delayedMounter });
        const { result } = await runTurn(driver, h, '[scenario:hang] wait', {
          timeoutMs: 40,
          sessionId: 'sess_oto_base',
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
    'orphan-grandchild: natural completion reaps the detached grandchild (F6 contract); abort reaps it too',
    { timeout: 60_000 },
    async () => {
      // Force Tier-2 subreaper explicitly on Linux so the F6 natural-exit reap contract is
      // asserted against the backend that guarantees it (host auto-detection varies).
      const h = createLiveHarness(
        'ad-m5-oc-orphan-',
        process.platform === 'linux' ? { backend: 'subreaper' } : {},
      );
      try {
        const driver = makeDriver(h);
        if (process.platform === 'linux') {
          // F6 supervisor contract: the subreaper owns setsid grandchildren and MUST
          // reap them when the managed serve tree exits (SPEC §process-tree; M4
          // supervisor.test.ts natural-exit scenario). SIGKILL in cleanup is a safety net.
          const natural = await runTurn(driver, h, '[scenario:orphan-grandchild] spawn', {
            sessionId: 'sess_oorph1',
          });
          assert.equal(natural.result.status, 'completed');
          const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(natural.result.text);
          assert.ok(m?.[1]);
          const pid = Number(m[1]);
          h.orphanPids.push(pid);
          await waitForCondition(() => !isPidAlive(pid), 8000);
          assert.equal(
            isPidAlive(pid),
            false,
            'supervisor must reap the orphan grandchild after natural clean exit',
          );
        }

        const env = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'orphan-grandchild',
            delayMs: 15_000,
            orphanTtlMs: 30_000,
          }),
        };
        const handle = driver.startTurn({
          runId: h.runId('run_o_orph2'),
          sessionId: 'sess_oorph2',
          prompt: 'spawn worker',
          cwd: h.repoDir,
          env,
        });
        let observed: number | null = null;
        const consume = (async () => {
          for await (const ev of handle.events) {
            if (ev.type === 'tool_call_finished') {
              const out = typeof ev.output === 'string' ? ev.output : '';
              const mm = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(out);
              if (mm?.[1]) {
                observed = Number(mm[1]);
              }
            }
          }
        })();
        await waitForCondition(() => observed !== null, 8000);
        const pid2 = observed!;
        h.orphanPids.push(pid2);
        assert.equal(isPidAlive(pid2), true);
        // Serve-side abort does not own the grandchild (it is a child of the serve process tree);
        // handle.stop() on the serve tree must reap it via the subreaper.
        await handle.abort();
        const result = await handle.result;
        await consume;
        assert.equal(result.status, 'aborted');
        await waitForCondition(() => !isPidAlive(pid2), 8000);
        assert.equal(isPidAlive(pid2), false);
        assert.equal(h.supervisor.activeCount, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'binary-missing: probe installed:false; startTurn failed "not found" exitCode null; exactly one spawn',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-missing-');
      try {
        const missing = path.join(h.tmp, 'nope', 'opencode');
        const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: missing };
        const driver = makeDriver(h, { env });
        const probe = await driver.probe({ env });
        assert.equal(probe.installed, false);
        assert.equal(probe.version, null);
        const { events, result } = await runTurn(driver, h, 'hi', { env });
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(result.exitCode, null);
        assert.ok(result.errorMessage?.includes('not found'));
        assert.equal(firstOfType(events, 'turn_failed')!.reason, 'error');
        assert.equal(h.spawns.length, 1, 'no fallback retry loop on missing binary');
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    '-prefix native session id and bad sessionId rejected synchronously before spawn',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-guard-');
      try {
        const driver = makeDriver(h);
        // Ids are harness-generated even though the throws happen before any spawn (h.spawns === 0).
        assert.throws(
          () =>
            driver.startTurn({
              runId: h.runId('run_o_g1'),
              sessionId: 'sess_ok',
              prompt: 'x',
              cwd: h.repoDir,
              env: h.env,
              resumeNativeSessionId: '-x',
            }),
          (e: unknown) => e instanceof InvalidSessionIdError && e.field === 'nativeSessionId',
        );
        assert.throws(
          () =>
            driver.startTurn({
              runId: h.runId('run_o_g2'),
              sessionId: '-abc',
              prompt: 'x',
              cwd: h.repoDir,
              env: h.env,
            }),
          (e: unknown) => e instanceof InvalidSessionIdError && e.field === 'sessionId',
        );
        assert.equal(h.spawns.length, 0);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('signal abort before spawn -> aborted with no process', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-signal-');
    try {
      const driver = makeDriver(h);
      const ctl = new AbortController();
      ctl.abort(new Error('cancelled'));
      const handle = driver.startTurn({
        runId: h.runId('run_o_sig'),
        sessionId: 'sess_osig',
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
  });

  it(
    'out-of-scope edits: real mounter subclass with forced verification failure -> failed error + outOfScopePaths',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-oos-');
      try {
        const stubMounter = createVerifyResultMounter(h.mounter, {
          ok: false,
          mode: 'git',
          gitStatusClean: false,
          headChanged: false,
          changedPaths: ['evil.txt'],
          outOfScopePaths: ['evil.txt'],
          violations: [{ path: 'evil.txt', reason: 'outside_allow_paths', message: 'outside' }],
        });
        const driver = makeDriver(h, { mounter: stubMounter });
        const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] hi', {
          allowPaths: ['src'],
        });
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.deepEqual(result.outOfScopePaths, ['evil.txt']);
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
      const h = createLiveHarness('ad-m5-oc-allowpaths-');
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
    'probe: version 1.2.0; authStatus authenticated when isolated HOME auth.json exists',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-probe-');
      try {
        const driver = makeDriver(h);
        const base = await driver.probe({ env: h.env, userHomeDir: h.home });
        assert.equal(base.installed, true);
        assert.equal(base.version, '1.2.0');
        assert.equal(base.executablePath, FAKE_OPENCODE);
        assert.equal(base.authStatus, 'unknown');
        const authDir = path.join(h.home, '.local', 'share', 'opencode');
        fs.mkdirSync(authDir, { recursive: true });
        fs.writeFileSync(path.join(authDir, 'auth.json'), '{}', 'utf8');
        const authed = await driver.probe({ env: h.env, userHomeDir: h.home });
        assert.equal(authed.authStatus, 'authenticated');
        assert.equal(authed.credentialSource, '~/.local/share/opencode/auth.json');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'probe: inline provider apiKey in opencode.jsonc counts as authentication (no auth.json, no env key)',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-probe-inline-key-');
      try {
        const driver = makeDriver(h);
        const cfgPath = path.join(h.opencodeConfigDir, 'opencode.jsonc');
        fs.writeFileSync(
          cfgPath,
          `{
  // local gateway provider: static key, no \`opencode auth login\` needed
  "model": "magpie/auto/deepseek-v4.1-flash-1017",
  "provider": {
    "magpie": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "apiKey": "magpie", "baseURL": "http://127.0.0.1:3425/v1", },
    },
  },
}`,
          'utf8',
        );

        const probe = await driver.probe({ env: h.env, userHomeDir: h.home });
        assert.equal(probe.authStatus, 'authenticated');
        assert.equal(
          probe.credentialSource,
          `${path.resolve(cfgPath)}#provider:magpie.options.apiKey`,
        );
        // JSONC config is now readable, so the configured default model is reported truthfully.
        assert.deepEqual(probe.availableModels, ['magpie/auto/deepseek-v4.1-flash-1017']);
        assert.equal(getEngineAvailability(probe).reason, 'ready');
        assert.equal(getEngineAvailability(probe).usable, true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'probe: only a resolvable provider options.apiKey counts as credential evidence',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-probe-no-key-');
      try {
        const driver = makeDriver(h);
        const cfgPath = path.join(h.opencodeConfigDir, 'opencode.json');
        const envWithout: NodeJS.ProcessEnv = { ...h.env };
        delete envWithout['OC_PROBE_TEST_KEY'];
        const writeCfg = (value: unknown) =>
          fs.writeFileSync(cfgPath, JSON.stringify(value), 'utf8');
        const authOf = async (env: NodeJS.ProcessEnv = envWithout) =>
          (await driver.probe({ env, userHomeDir: h.home })).authStatus;

        // Local endpoint, no credentials at all: must NOT be reported as authenticated.
        writeCfg({ provider: { local: { options: { baseURL: 'http://127.0.0.1:1234/v1' } } } });
        assert.equal(await authOf(), 'unknown');

        // Blank key is not a credential either.
        writeCfg({ provider: { local: { options: { apiKey: '   ' } } } });
        assert.equal(await authOf(), 'unknown');

        // `{env:VAR}` only counts once the referenced variable resolves to non-empty content.
        writeCfg({ provider: { local: { options: { apiKey: '{env:OC_PROBE_TEST_KEY}' } } } });
        assert.equal(await authOf(), 'unknown');
        assert.equal(await authOf({ ...envWithout, OC_PROBE_TEST_KEY: '' }), 'unknown');
        assert.equal(await authOf({ ...envWithout, OC_PROBE_TEST_KEY: '   ' }), 'unknown');
        const resolved = await driver.probe({
          env: { ...envWithout, OC_PROBE_TEST_KEY: 'sk-test' },
          userHomeDir: h.home,
        });
        assert.equal(resolved.authStatus, 'authenticated');
        assert.equal(
          resolved.credentialSource,
          `${path.resolve(cfgPath)}#provider:local.options.apiKey`,
        );

        // Placeholder names match OpenCode exactly: `{env: OC_PROBE_TEST_KEY}` names a variable that
        // starts with a space, so setting OC_PROBE_TEST_KEY does not resolve it.
        writeCfg({ provider: { local: { options: { apiKey: '{env: OC_PROBE_TEST_KEY}' } } } });
        assert.equal(await authOf({ ...envWithout, OC_PROBE_TEST_KEY: 'sk-test' }), 'unknown');

        // `{file:path}` counts only when the referenced file exists with non-blank content; a relative
        // path resolves against the config file's own directory (OpenCode's substitution base).
        const missingKeyFile = path.join(h.tmp, 'missing-key.txt');
        writeCfg({ provider: { local: { options: { apiKey: `{file:${missingKeyFile}}` } } } });
        assert.equal(await authOf(), 'unknown');
        const emptyKeyFile = path.join(h.tmp, 'empty-key.txt');
        fs.writeFileSync(emptyKeyFile, '  \n', 'utf8');
        writeCfg({ provider: { local: { options: { apiKey: `{file:${emptyKeyFile}}` } } } });
        assert.equal(await authOf(), 'unknown');
        fs.writeFileSync(
          path.join(h.opencodeConfigDir, 'key.txt'),
          'sk-from-relative-file\n',
          'utf8',
        );
        writeCfg({ provider: { local: { options: { apiKey: '{file:key.txt}' } } } });
        const relativeFile = await driver.probe({ env: envWithout, userHomeDir: h.home });
        assert.equal(relativeFile.authStatus, 'authenticated');
        assert.equal(
          relativeFile.credentialSource,
          `${path.resolve(cfgPath)}#provider:local.options.apiKey`,
        );

        // A directory, an oversized file and a `~/` path that does not exist are not readable keys.
        const oversizedKeyFile = path.join(h.tmp, 'huge-key.txt');
        fs.writeFileSync(oversizedKeyFile, 'k'.repeat(64 * 1024 + 1), 'utf8');
        for (const badTarget of [h.tmp, oversizedKeyFile, '~/definitely-absent-opencode-key.txt']) {
          writeCfg({ provider: { local: { options: { apiKey: `{file:${badTarget}}` } } } });
          assert.equal(await authOf(), 'unknown');
        }

        // Provider iteration: a credential-free provider first must not hide a later keyed provider.
        writeCfg({
          provider: {
            first: { options: { baseURL: 'http://127.0.0.1:1234/v1' } },
            second: { options: { apiKey: 'sk-second' } },
          },
        });
        const multi = await driver.probe({ env: envWithout, userHomeDir: h.home });
        assert.equal(multi.authStatus, 'authenticated');
        assert.equal(
          multi.credentialSource,
          `${path.resolve(cfgPath)}#provider:second.options.apiKey`,
        );

        // Unknown placeholder kinds never count as a literal secret.
        writeCfg({ provider: { local: { options: { apiKey: '{vault:secret/key}' } } } });
        assert.equal(await authOf(), 'unknown');

        // A placeholder embedded in a longer key is still a placeholder: it resolves only when the
        // referenced variable does, and an unbalanced brace is never accepted as a literal secret.
        writeCfg({
          provider: { local: { options: { apiKey: 'sk-live-{env:OC_PROBE_TEST_KEY}' } } },
        });
        assert.equal(await authOf(), 'unknown');
        const composed = await driver.probe({
          env: { ...envWithout, OC_PROBE_TEST_KEY: 'sk-test' },
          userHomeDir: h.home,
        });
        assert.equal(composed.authStatus, 'authenticated');
        assert.equal(
          composed.credentialSource,
          `${path.resolve(cfgPath)}#provider:local.options.apiKey`,
        );
        writeCfg({
          provider: { local: { options: { apiKey: 'sk-live-{env:OC_PROBE_TEST_KEY' } } },
        });
        assert.equal(await authOf({ ...envWithout, OC_PROBE_TEST_KEY: 'sk-test' }), 'unknown');

        // Only the documented `provider.<id>.options.apiKey` shape is evidence: a `providers` root
        // alias or a provider-level apiKey is ignored by OpenCode, so it must not authenticate.
        writeCfg({ providers: { local: { options: { apiKey: 'k' } } } });
        assert.equal(await authOf(), 'unknown');
        writeCfg({ provider: { local: { apiKey: 'k' } } });
        assert.equal(await authOf(), 'unknown');

        // A malformed config file is non-fatal: it contributes nothing and the probe still answers.
        fs.writeFileSync(cfgPath, '{ "provider": { "local": ', 'utf8');
        const malformed = await driver.probe({ env: envWithout, userHomeDir: h.home });
        assert.equal(malformed.installed, true);
        assert.equal(malformed.authStatus, 'unknown');
        assert.deepEqual(malformed.availableModels, []);

        // Non-object roots, provider entries, options and apiKey values are ignored, never coerced.
        writeCfg([{ provider: { local: { options: { apiKey: 'k' } } } }]);
        assert.equal(await authOf(), 'unknown');
        writeCfg({
          provider: {
            scalar: 'not-an-object',
            nullish: null,
            badOptions: { options: 'nope' },
            badKey: { options: { apiKey: 123 } },
            arrayKey: { options: { apiKey: ['k'] } },
          },
        });
        assert.equal(await authOf(), 'unknown');
        fs.writeFileSync(cfgPath, '"just-a-string"', 'utf8');
        assert.equal(await authOf(), 'unknown');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'probe: the config sources OpenCode merges (OPENCODE_CONFIG file, OPENCODE_CONFIG_DIR, XDG global) are all consulted and existing credentials keep precedence',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-probe-merge-');
      try {
        const driver = makeDriver(h);
        const baseEnv: NodeJS.ProcessEnv = { ...h.env };
        delete baseEnv['OPENCODE_CONFIG'];
        const globalDir = h.opencodeConfigDir;
        const globalCfg = path.join(globalDir, 'opencode.jsonc');

        // 1. XDG_CONFIG_HOME moves the global config directory; ~/.config/opencode is then not read.
        const xdgHome = path.join(h.tmp, 'xdg-config-home');
        fs.mkdirSync(path.join(xdgHome, 'opencode'), { recursive: true });
        fs.writeFileSync(
          path.join(xdgHome, 'opencode', 'opencode.jsonc'),
          JSON.stringify({ model: 'xdg/model' }),
          'utf8',
        );
        const staleHomeDir = path.join(h.home, '.config', 'opencode');
        fs.mkdirSync(staleHomeDir, { recursive: true });
        fs.writeFileSync(
          path.join(staleHomeDir, 'opencode.jsonc'),
          JSON.stringify({
            model: 'home/stale',
            provider: { homeStale: { options: { apiKey: 'k' } } },
          }),
          'utf8',
        );
        const envXdg: NodeJS.ProcessEnv = { ...baseEnv, XDG_CONFIG_HOME: xdgHome };
        delete envXdg['OPENCODE_CONFIG_DIR'];
        const viaXdg = await driver.probe({ env: envXdg, userHomeDir: h.home });
        assert.equal(viaXdg.authStatus, 'unknown');
        assert.deepEqual(viaXdg.availableModels, ['xdg/model']);
        fs.rmSync(path.join(h.home, '.config'), { recursive: true, force: true });

        // 2. XDG_CONFIG_HOME starts at the global directory: jsonc and json in the same directory are
        // both read, the first declared model wins and a key from the sibling .json still counts.
        fs.writeFileSync(
          path.join(globalDir, 'opencode.jsonc'),
          JSON.stringify({ model: 'global/model' }),
          'utf8',
        );
        fs.writeFileSync(
          path.join(globalDir, 'opencode.json'),
          JSON.stringify({
            model: 'global/other',
            provider: { globalKey: { options: { apiKey: 'k' } } },
          }),
          'utf8',
        );
        const siblingFiles = await driver.probe({ env: baseEnv, userHomeDir: h.home });
        assert.equal(siblingFiles.authStatus, 'authenticated');
        assert.equal(
          siblingFiles.credentialSource,
          `${path.resolve(path.join(globalDir, 'opencode.json'))}#provider:globalKey.options.apiKey`,
        );
        assert.deepEqual(siblingFiles.availableModels, ['global/model']);
        fs.rmSync(path.join(globalDir, 'opencode.json'), { force: true });
        fs.writeFileSync(globalCfg, JSON.stringify({ model: 'global/model' }), 'utf8');

        // 3. OPENCODE_CONFIG is merged with the global directory: a keyless custom file does not
        // disable the global credential, and a custom file that declares one wins as the source.
        const customDir = path.join(h.tmp, 'custom');
        fs.mkdirSync(customDir, { recursive: true });
        const customCfg = path.join(customDir, 'custom.jsonc');
        fs.writeFileSync(customCfg, JSON.stringify({ model: 'custom/model' }), 'utf8');
        const envCustom: NodeJS.ProcessEnv = { ...baseEnv, OPENCODE_CONFIG: customCfg };
        fs.writeFileSync(
          globalCfg,
          JSON.stringify({
            model: 'global/model',
            provider: { globalKey: { options: { apiKey: 'k' } } },
          }),
          'utf8',
        );
        const mergedFromGlobal = await driver.probe({ env: envCustom, userHomeDir: h.home });
        assert.equal(mergedFromGlobal.authStatus, 'authenticated');
        assert.equal(
          mergedFromGlobal.credentialSource,
          `${path.resolve(globalCfg)}#provider:globalKey.options.apiKey`,
        );
        assert.deepEqual(mergedFromGlobal.availableModels, ['custom/model']);
        fs.writeFileSync(
          customCfg,
          JSON.stringify({
            model: 'custom/model',
            provider: { customKey: { options: { apiKey: 'k' } } },
          }),
          'utf8',
        );
        const mergedFromCustom = await driver.probe({ env: envCustom, userHomeDir: h.home });
        assert.equal(mergedFromCustom.authStatus, 'authenticated');
        assert.equal(
          mergedFromCustom.credentialSource,
          `${path.resolve(customCfg)}#provider:customKey.options.apiKey`,
        );

        // 4. OPENCODE_CONFIG must be a file: pointing it at a directory contributes nothing.
        fs.rmSync(customCfg, { force: true });
        const envDirValue: NodeJS.ProcessEnv = { ...baseEnv, OPENCODE_CONFIG: customDir };
        const dirValue = await driver.probe({ env: envDirValue, userHomeDir: h.home });
        assert.equal(dirValue.authStatus, 'authenticated');
        assert.equal(
          dirValue.credentialSource,
          `${path.resolve(globalCfg)}#provider:globalKey.options.apiKey`,
        );
        assert.deepEqual(dirValue.availableModels, ['global/model']);

        // 5. OPENCODE_CONFIG_DIR is merged with the XDG global directory as well.
        const extraDir = path.join(h.tmp, 'extra-config-dir');
        fs.mkdirSync(extraDir, { recursive: true });
        const extraCfg = path.join(extraDir, 'opencode.json');
        fs.writeFileSync(extraCfg, JSON.stringify({ model: 'extra/model' }), 'utf8');
        const envExtra: NodeJS.ProcessEnv = {
          ...baseEnv,
          OPENCODE_CONFIG_DIR: extraDir,
          XDG_CONFIG_HOME: xdgHome,
        };
        delete envExtra['OPENCODE_CONFIG'];
        const extraNoKey = await driver.probe({ env: envExtra, userHomeDir: h.home });
        assert.equal(extraNoKey.authStatus, 'unknown');
        assert.deepEqual(extraNoKey.availableModels, ['extra/model']);
        fs.writeFileSync(
          path.join(xdgHome, 'opencode', 'opencode.jsonc'),
          JSON.stringify({
            model: 'xdg/model',
            provider: { xdgKey: { options: { apiKey: 'k' } } },
          }),
          'utf8',
        );
        const keyFromGlobal = await driver.probe({ env: envExtra, userHomeDir: h.home });
        assert.equal(keyFromGlobal.authStatus, 'authenticated');
        assert.equal(
          keyFromGlobal.credentialSource,
          `${path.resolve(path.join(xdgHome, 'opencode', 'opencode.jsonc'))}#provider:xdgKey.options.apiKey`,
        );
        fs.writeFileSync(
          extraCfg,
          JSON.stringify({ provider: { extraKey: { options: { apiKey: 'k' } } } }),
          'utf8',
        );
        const keyFromExtra = await driver.probe({ env: envExtra, userHomeDir: h.home });
        assert.equal(keyFromExtra.authStatus, 'authenticated');
        assert.equal(
          keyFromExtra.credentialSource,
          `${path.resolve(extraCfg)}#provider:extraKey.options.apiKey`,
        );

        // 6. Existing credential evidence keeps precedence over an inline config key.
        const xdgDataHome = path.join(h.tmp, 'xdg-data-home');
        fs.mkdirSync(path.join(xdgDataHome, 'opencode'), { recursive: true });
        fs.writeFileSync(path.join(xdgDataHome, 'opencode', 'auth.json'), '{}', 'utf8');
        const withXdgAuthJson = await driver.probe({
          env: { ...baseEnv, XDG_DATA_HOME: xdgDataHome },
          userHomeDir: h.home,
        });
        assert.equal(withXdgAuthJson.authStatus, 'authenticated');
        assert.equal(withXdgAuthJson.credentialSource, '$XDG_DATA_HOME/opencode/auth.json');
        const authDir = path.join(h.home, '.local', 'share', 'opencode');
        fs.mkdirSync(authDir, { recursive: true });
        fs.writeFileSync(path.join(authDir, 'auth.json'), '{}', 'utf8');
        const withAuthJson = await driver.probe({ env: baseEnv, userHomeDir: h.home });
        assert.equal(withAuthJson.authStatus, 'authenticated');
        assert.equal(withAuthJson.credentialSource, '~/.local/share/opencode/auth.json');
        fs.rmSync(authDir, { recursive: true, force: true });
        const withEnvKey = await driver.probe({
          env: { ...baseEnv, ANTHROPIC_API_KEY: 'sk-env' },
          userHomeDir: h.home,
        });
        assert.equal(withEnvKey.authStatus, 'authenticated');
        assert.equal(withEnvKey.credentialSource, 'env:ANTHROPIC_API_KEY');
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('F18 OpenCodeDriver — run fallback (forced and auto)', () => {
  it(
    'mode:"run" forced: argv run --format json - , prompt via stdin; completed with usage',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-run-');
      try {
        const driver = makeDriver(h, { mode: 'run' });
        const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] echo me');
        assert.equal(result.status, 'completed');
        assert.equal(result.exitCode, 0);
        assert.equal(result.text, 'Hello from fake-opencode! Echo: echo me');
        assert.equal(result.stopReason, 'stop');
        assert.deepEqual(types(events), [
          'turn_started',
          'text_delta',
          'usage_updated',
          'turn_completed',
        ]);
        assert.deepEqual(h.spawns[0]!.spec.args, ['run', '--format', 'json']);
        assert.equal(h.spawns[0]!.spec.command, FAKE_OPENCODE);
        assert.equal(result.processRunId, result.runId);
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"run" resume: --session <id> recalls memory; argv asserted',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-run-resume-');
      try {
        const driver = makeDriver(h, { mode: 'run' });
        const t1 = await runTurn(driver, h, '[scenario:resume-memory] Remember token is OPEN-42', {
          sessionId: 'sess_ormem',
        });
        assert.equal(t1.result.status, 'completed');
        const id = t1.result.nativeSessionId!;
        const t2 = await runTurn(driver, h, '[scenario:resume-memory] recall', {
          sessionId: 'sess_ormem',
          resumeNativeSessionId: id,
        });
        assert.equal(t2.result.status, 'completed');
        assert.equal(t2.result.nativeSessionId, id);
        assert.match(t2.result.text, /Recalled from session .*OPEN-42/);
        assert.deepEqual(h.spawns[1]!.spec.args, ['run', '--format', 'json', '--session', id]);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"run" opencode-no-step-finish -> completed with stopReason undefined; exit0-error -> failed exitCode 0; rate-limit -> rate_limited',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-run-scen-');
      try {
        const driver = makeDriver(h, { mode: 'run' });
        const nostep = await runTurn(driver, h, '[scenario:opencode-no-step-finish] hi');
        assert.equal(nostep.result.status, 'completed');
        assert.equal(nostep.result.stopReason, undefined);
        assert.equal(nostep.result.exitCode, 0);

        const e0 = await runTurn(driver, h, '[scenario:exit0-error] hi');
        assert.equal(e0.result.status, 'failed');
        assert.equal(e0.result.failureReason, 'error');
        assert.equal(e0.result.exitCode, 0);

        const rl = await runTurn(driver, h, '[scenario:rate-limit] hi');
        assert.equal(rl.result.status, 'failed');
        assert.equal(rl.result.failureReason, 'rate_limited');
        assert.equal(rl.result.exitCode, 1);

        const crash = await runTurn(driver, h, '[scenario:crash] hi');
        assert.equal(crash.result.status, 'failed');
        assert.equal(crash.result.exitCode, 1);
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'mode:"run" hang + abort -> aborted; malformed-jsonl giant text intact',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-run-hang-');
      try {
        const driver = makeDriver(h, { mode: 'run' });
        const handle = driver.startTurn({
          runId: h.runId('run_o_runhang'),
          sessionId: 'sess_runhang',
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
        assert.equal(result.status, 'aborted');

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
    'mode:"run" orphan-grandchild: natural exit reaps the detached grandchild (F6 contract); abort reaps it too',
    { timeout: 60_000 },
    async () => {
      // Force Tier-2 subreaper explicitly on Linux: the F6 natural-exit reap contract is
      // guaranteed by the subreaper wrapper regardless of host auto-detection.
      const h = createLiveHarness(
        'ad-m5-oc-run-orphan-',
        process.platform === 'linux' ? { backend: 'subreaper' } : {},
      );
      try {
        const driver = makeDriver(h, { mode: 'run' });
        if (process.platform === 'linux') {
          const natural = await runTurn(driver, h, '[scenario:orphan-grandchild] spawn', {
            sessionId: 'sess_runorph1',
          });
          assert.equal(natural.result.status, 'completed');
          // The run fake emits the marker in the tool_use output AND in the final text part.
          const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(natural.result.text);
          assert.ok(m?.[1]);
          const pid = Number(m[1]);
          h.orphanPids.push(pid);
          const finished = firstOfType(natural.events, 'tool_call_finished')!;
          assert.equal(finished.isError, false);
          assert.ok(JSON.stringify(finished.output).includes(`ORPHAN_GRANDCHILD_PID=${pid}`));
          await waitForCondition(() => !isPidAlive(pid), 8000);
          assert.equal(
            isPidAlive(pid),
            false,
            'supervisor must reap the orphan grandchild after natural clean exit',
          );
        }

        // With delayMs the run turn hangs after the tool_use line; abort() -> SIGTERM -> subreaper reaps the grandchild.
        const env = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'orphan-grandchild',
            delayMs: 15_000,
            orphanTtlMs: 30_000,
          }),
        };
        const handle = driver.startTurn({
          runId: h.runId('run_o_runorph2'),
          sessionId: 'sess_runorph2',
          prompt: 'spawn worker',
          cwd: h.repoDir,
          env,
        });
        let observed: number | null = null;
        const consume = (async () => {
          for await (const ev of handle.events) {
            if (ev.type === 'tool_call_finished') {
              const mm = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(JSON.stringify(ev.output ?? {}));
              if (mm?.[1]) {
                observed = Number(mm[1]);
              }
            }
          }
        })();
        await waitForCondition(() => observed !== null, 8000);
        const pid2 = observed!;
        h.orphanPids.push(pid2);
        assert.equal(isPidAlive(pid2), true);
        await handle.abort();
        const result = await handle.result;
        await consume;
        assert.equal(result.status, 'aborted');
        assert.equal(result.failureReason, 'aborted');
        await waitForCondition(() => !isPidAlive(pid2), 8000);
        assert.equal(isPidAlive(pid2), false, 'supervisor stop must reap the orphan grandchild');
        assert.equal(h.supervisor.activeCount, 0);
        assert.equal(await checkGitClean(h.repoDir), true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'auto-fallback: wrapper exiting 1 on serve -> run fallback completes',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-autofb-');
      try {
        const wrapper = writeFallbackWrapper(
          path.join(h.tmp, 'wrappers'),
          'fake-opencode-no-serve',
          (fake) => `
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'serve') {
  process.stderr.write('serve is unavailable in this build\\n');
  process.exit(1);
}
const child = spawn(process.execPath, [${JSON.stringify(fake)}, ...args], { stdio: 'inherit' });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
`,
          FAKE_OPENCODE,
        );
        const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: wrapper };
        const driver = makeDriver(h, { env });
        const { result } = await runTurn(driver, h, '[scenario:happy-chat] fallback please', {
          env,
        });
        assert.equal(result.status, 'completed');
        assert.equal(result.text, 'Hello from fake-opencode! Echo: fallback please');
        assert.equal(h.spawns.length, 2);
        assert.deepEqual(h.spawns[0]!.spec.args, [
          'serve',
          '--hostname',
          '127.0.0.1',
          '--port',
          '0',
        ]);
        assert.deepEqual(h.spawns[1]!.spec.args, ['run', '--format', 'json']);
        assert.equal(await checkGitClean(h.repoDir), true);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'serve-only mode: serve exit 1 -> failed error, no fallback spawn',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-only-');
      try {
        const wrapper = writeFallbackWrapper(
          path.join(h.tmp, 'wrappers'),
          'fake-opencode-serve-fail',
          () => `
process.stderr.write('serve refused\\n');
process.exit(1);
`,
          FAKE_OPENCODE,
        );
        const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: wrapper };
        const driver = makeDriver(h, { env, mode: 'serve' });
        const { result } = await runTurn(driver, h, 'hi', { env });
        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.equal(h.spawns.length, 1);
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('F18 OpenCodeDriver — misc contracts', () => {
  it(
    'M6 onProcessSpawned: serve reports <runId>_serve live; run mode reports runId; auto-fallback last call is durable; spawn failure never fires',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m6w1-oc-live-');
      try {
        // 1. Primary serve path: identity reported BEFORE the turn ends, with real log paths.
        const liveRunId = h.runId('run_o_live_id');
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
          sessionId: 'sess_o_live',
          prompt: '[scenario:happy-chat] live id',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'sandbox_smart',
        });
        const result = await handle.result.finally(() => {
          resultDone = true;
        });
        assert.equal(result.status, 'completed');
        assert.equal(seen.length, 1, 'one serve spawn on the primary path');
        assert.equal(seen[0]!.processRunId, `${liveRunId}_serve`);
        assert.ok(seen[0]!.logPath.endsWith(path.join(`${liveRunId}_serve`, 'agent.jsonl')));
        assert.equal(seen[0]!.logPath, result.logPath);
        assert.equal(seen[0]!.stderrPath, result.stderrPath);
        assert.ok(fs.existsSync(seen[0]!.logPath));

        // 2. Forced run mode: identity is the bare runId.
        const runRunId = h.runId('run_o_run_id');
        const runSeen: Array<{ processRunId: string; logPath: string; stderrPath: string }> = [];
        const runDriver = makeDriver(h, {
          mode: 'run',
          onProcessSpawned: (info) => runSeen.push(info),
        });
        const runHandle = runDriver.startTurn({
          runId: runRunId,
          sessionId: 'sess_o_run',
          prompt: '[scenario:happy-chat] run id',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'sandbox_smart',
        });
        const runResult = await runHandle.result;
        assert.equal(runResult.status, 'completed');
        assert.equal(runSeen.length, 1);
        assert.equal(runSeen[0]!.processRunId, runRunId);
        assert.equal(runSeen[0]!.logPath, runResult.logPath);
        assert.equal(runSeen[0]!.stderrPath, runResult.stderrPath);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'M6 onProcessSpawned: auto-fallback fires for BOTH spawns (serve then durable run); missing binary never fires',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m6w1-oc-fb-');
      try {
        const wrapper = writeFallbackWrapper(
          path.join(h.tmp, 'wrappers'),
          'fake-opencode-no-serve-m6',
          (fake) => `
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'serve') {
  process.stderr.write('serve is unavailable in this build\\n');
  process.exit(1);
}
const child = spawn(process.execPath, [${JSON.stringify(fake)}, ...args], { stdio: 'inherit' });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
`,
          FAKE_OPENCODE,
        );
        const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: wrapper };
        const fbRunId = h.runId('run_o_fb_id');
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
          [`${fbRunId}_serve`, fbRunId],
          'serve attempt then durable run fallback — last wins',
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
      const h = createLiveHarness('ad-m6w1-oc-probe-');
      try {
        const driver = makeDriver(h);
        const missing = path.join(h.tmp, 'no-such-opencode-override');
        const bad = await driver.probe({ binaryPath: missing, env: h.env, userHomeDir: h.home });
        assert.equal(bad.installed, false);
        assert.equal(
          bad.authStatus,
          'unknown',
          'a missing binary reports unverifiable auth, not an authentication verdict',
        );
        assert.deepEqual(bad.availableModels, []);
        assert.equal(
          bad.executablePath,
          null,
          'a configured-but-nonexistent override must not be echoed as executablePath',
        );
        assert.equal(bad.version, null);
        assert.ok(typeof bad.error === 'string' && bad.error.length > 0, 'error must be set');
        assert.ok(bad.error.includes('--version failed'), 'existing error wording preserved');

        const found = await driver.probe({
          binaryPath: FAKE_OPENCODE,
          env: h.env,
          userHomeDir: h.home,
        });
        assert.equal(found.installed, true);
        assert.equal(found.executablePath, FAKE_OPENCODE, 'a found override reports the real path');
        assert.equal(found.version, '1.2.0');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'resolvePermission unknown id rejects; disposeSession drains pending',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m5-oc-misc-');
      try {
        const driver = makeDriver(h);
        await assert.rejects(
          driver.resolvePermission('perm_missing', 'allow_once' as PermissionDecision),
          /Unknown permission request/,
        );
        const outcome = h.broker.requestApproval({
          runId: h.runId('run_o_misc'),
          sessionId: 'sess_omisc',
          adapterId: 'opencode',
          toolName: 'bash',
          category: 'bash',
          description: 'x',
          command: 'ls',
        });
        assert.equal(h.broker.pendingCount(), 1);
        await driver.disposeSession('sess_omisc');
        assert.equal(h.broker.pendingCount(), 0);
        const settled = await outcome;
        assert.equal(settled.decision, 'deny');
        assert.equal(settled.expired, true);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('describeOpenCodeBinaryMissing and DriverFrameLog offsets are real', () => {
    assert.equal(
      describeOpenCodeBinaryMissing('opencode'),
      'OpenCode binary not found: "opencode" (set AGENT_DELEGATE_OPENCODE_BIN)',
    );
  });

  it('DriverFrameLog: appends one JSON line per frame with exact offsets, 0600 file, derived <logsDir>/<runId> dir', async () => {
    const h = createLiveHarness('ad-m5-oc-framelog-');
    try {
      // Simulate a supervisor serve log path: <logsDir>/<runId>_serve/agent.jsonl
      const serveDir = path.join(h.paths.logsDir, 'run_fl_serve');
      fs.mkdirSync(serveDir, { recursive: true, mode: 0o700 });
      const serveLog = path.join(serveDir, 'agent.jsonl');
      fs.writeFileSync(serveLog, '', { mode: 0o600 });
      const log = DriverFrameLog.open(serveLog);
      assert.equal(log.filePath, path.join(h.paths.logsDir, 'run_fl', 'driver-events.jsonl'));
      const p1 = log.append('sse', { type: 'message.part.updated', properties: { n: 1 } });
      const p2 = log.append('sse', { type: 'session.idle', properties: { sessionID: 'ses_1' } });
      assert.equal(p1.byteOffset, 0);
      assert.ok(p2.byteOffset > 0);
      assert.equal(readDriverFrame(p1).length, p1.byteLength);
      const f1 = JSON.parse(readDriverFrame(p1)) as {
        seq: number;
        source: string;
        event: { type: string };
      };
      assert.equal(f1.seq, 1);
      assert.equal(f1.source, 'sse');
      assert.equal(f1.event.type, 'message.part.updated');
      const f2 = JSON.parse(readDriverFrame(p2)) as { seq: number };
      assert.equal(f2.seq, 2);
      const stat = fs.statSync(log.filePath);
      if (process.platform !== 'win32') {
        assert.equal(stat.mode & 0o777, 0o600);
        assert.equal(fs.statSync(log.dir).mode & 0o777, 0o700);
      }
      log.close();
      assert.throws(() => log.append('sse', {}), /closed/);
      log.close();
    } finally {
      await h.cleanup();
    }
  });

  it('DriverFrameLog.open derives <logsDir>/<runId> from the serve log basename even when logsDir contains _serve segments', async () => {
    const h = createLiveHarness('ad-m5-oc-framelog2-');
    try {
      // A state root whose own path contains `_serve` must not confuse the
      // derivation: only the BASENAME of the serve run dir is stripped.
      const trickyLogs = path.join(h.tmp, 'state_serve', 'logs');
      const serveDir = path.join(trickyLogs, 'run_fl2_serve');
      fs.mkdirSync(serveDir, { recursive: true, mode: 0o700 });
      const serveLog = path.join(serveDir, 'agent.jsonl');
      fs.writeFileSync(serveLog, '', { mode: 0o600 });
      const log = DriverFrameLog.open(serveLog);
      assert.equal(log.filePath, path.join(trickyLogs, 'run_fl2', 'driver-events.jsonl'));
      assert.ok(!log.filePath.includes('run_fl2_serve'));
      const p = log.append('sse', { type: 'session.idle', properties: { sessionID: 'ses_x' } });
      assert.equal(p.filePath, log.filePath);
      assert.equal(p.byteOffset, 0);
      const frame = JSON.parse(readDriverFrame(p)) as {
        seq: number;
        source: string;
        observedAt: string;
        event: { type: string; properties: { sessionID: string } };
      };
      assert.equal(frame.seq, 1);
      assert.equal(frame.source, 'sse');
      assert.equal(frame.event.type, 'session.idle');
      assert.equal(frame.event.properties.sessionID, 'ses_x');
      assert.equal(Buffer.byteLength(readDriverFrame(p), 'utf8'), p.byteLength);
      log.close();
    } finally {
      await h.cleanup();
    }
  });

  it(
    'W2 R3 regression: DriverFrameLog.open EEXIST after client.start() disposes serve client, retires live secret, and emits turn_failed',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-w2-oc-framelog-eexist-');
      const liveSecrets = new LiveSecretRegistry();
      try {
        const blockedRunId = h.runId('run_o_eexist');
        fs.mkdirSync(h.paths.logsDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(h.paths.logsDir, blockedRunId), 'blocker', 'utf8');

        const driver = makeDriver(h, { liveSecrets, mode: 'serve' });
        const { events, result } = await runTurn(
          driver,
          h,
          '[scenario:happy-chat] blocked frame log',
          {
            runId: blockedRunId,
          },
        );

        assert.equal(result.status, 'failed');
        assert.equal(result.failureReason, 'error');
        assert.match(result.errorMessage ?? '', /EEXIST|already exists/i);
        const failed = firstOfType(events, 'turn_failed');
        assert.ok(failed !== undefined, 'turn_failed event must be emitted');
        assert.equal(failed.reason, 'error');
        assert.ok(!events.some((e) => e.type === 'turn_completed'));
        assert.equal(
          h.spawns.length,
          1,
          'opencode serve must have been spawned before DriverFrameLog.open',
        );
        assert.equal(liveSecrets.size, 0, 'serve password must be retired via client.dispose()');
        assert.deepEqual(liveSecrets.list(), []);
        assert.equal(h.supervisor.activeCount, 0, 'spawned serve child must be stopped and reaped');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-04 & AUD-P0-05: stale resume returns 404 without fallback and permission.asked extracts metadata.filepath for TrustGuard',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-oc-perm-path-');
      try {
        const driver = makeDriver(h);
        const stale = await runTurn(driver, h, 'resume missing', {
          resumeNativeSessionId: 'ses_missing_404',
          env: h.env,
        });
        assert.equal(stale.result.status, 'failed');
        assert.match(stale.result.errorMessage ?? '', /Session not found|404/);

        // Edit inside allowPaths in sandbox_smart -> auto-allowed (no broker prompt)
        const editInScopeEnv = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'permission-hang',
            permissionTool: { permission: 'edit', input: { filepath: 'src/allowed.ts' } },
          }),
        };
        const inScope = await runTurn(driver, h, 'edit allowed', {
          env: editInScopeEnv,
          trustMode: 'sandbox_smart',
          allowPaths: ['src/'],
        });
        assert.equal(inScope.result.status, 'completed');
        assert.match(inScope.result.text, /Approved \(once\) and executed: src\/allowed\.ts/);
        assert.equal(
          inScope.events.some((e) => e.type === 'permission_requested'),
          false,
        );

        // Edit under strict -> asks broker; whitespace-padded filepath -> Layer 0 deny
        const editOosEnv = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'permission-hang',
            permissionTool: { permission: 'edit', input: { filepath: 'docs/outside.md' } },
          }),
        };
        const askHandle = driver.startTurn({
          runId: h.runId('run_oc_edit_ask'),
          sessionId: 'sess_oc_edit_ask',
          prompt: 'edit outside',
          cwd: h.repoDir,
          env: editOosEnv,
          trustMode: 'strict',
          allowPaths: ['src/'],
        });
        const askEvents: Array<{
          type: string;
          requestId?: string;
          targetPaths?: readonly string[];
        }> = [];
        const drain = (async () => {
          for await (const ev of askHandle.events) {
            askEvents.push(
              ev as { type: string; requestId?: string; targetPaths?: readonly string[] },
            );
            if (ev.type === 'permission_requested' && ev.requestId) {
              await driver.resolvePermission(ev.requestId, 'allow_once');
            }
          }
        })();
        const askRes = await askHandle.result;
        await drain;
        assert.equal(askRes.status, 'completed');
        const permEv = askEvents.find((e) => e.type === 'permission_requested');
        assert.deepEqual(permEv?.targetPaths, ['docs/outside.md']);

        // Whitespace-padded metadata.filepath -> TrustGuard Layer 0 denies without asking broker
        const editSpaceEnv = {
          ...h.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'permission-hang',
            permissionTool: { permission: 'edit', input: { filepath: ' src/padded.ts ' } },
          }),
        };
        const padded = await runTurn(driver, h, 'edit padded', {
          env: editSpaceEnv,
          trustMode: 'full_trust',
          allowPaths: ['src/'],
        });
        assert.equal(padded.result.status, 'completed');
        assert.match(padded.result.text, /Permission rejected for: {2}src\/padded\.ts /);
        assert.equal(
          padded.events.some((e) => e.type === 'permission_requested'),
          false,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-02/AUD-P0-05 regression: trimmed metadata.filePath does not mask untrimmed metadata.filepath from Layer 0',
    { timeout: 60_000 },
    async () => {
      const parsed = parsePermissionRecord({
        id: 'perm_mixed_1',
        sessionID: 'ses_mixed_1',
        permission: 'edit',
        patterns: [],
        metadata: { filePath: 'src/a.ts', filepath: 'src/a.ts ' },
      });
      assert.ok(parsed !== null);
      const trustInput = buildOpenCodePermissionTrustInput(parsed);
      assert.deepEqual(trustInput.rawInput['paths'], ['src/a.ts ', 'src/a.ts']);
      const policy = evaluatePermissionPolicy({
        toolName: trustInput.toolName,
        category: trustInput.category,
        rawInput: trustInput.rawInput,
        targetPaths: trustInput.targetPaths,
        context: {
          cwd: '/tmp/workspace',
          trustMode: 'full_trust',
          readOnly: false,
          workspaceBound: true,
          disableAllTools: false,
          interactiveApproval: true,
        },
      });
      assert.equal(policy.decision, 'deny');

      const h = createLiveHarness('ad-m1-oc-perm-mixed-');
      try {
        const mockServe = writeFallbackWrapper(
          h.tmp,
          'opencode-mixed-meta.mjs',
          () => `import http from 'node:http';
const sseClients = new Set();
const sendSse = (obj) => {
  const payload = 'data: ' + JSON.stringify(obj) + '\\n\\n';
  for (const res of sseClients) res.write(payload);
};
let replySeen = null;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c.toString('utf8'); });
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/global/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ healthy: true, version: '1.0.0' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('data: {"type":"server.connected","properties":{}}\\n\\n');
      sseClients.add(res);
      res.once('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && req.url === '/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ses_oc_mixed' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/session/ses_oc_mixed/prompt_async') {
      res.writeHead(204);
      res.end();
      const emitPermission = () => {
        if (sseClients.size === 0) {
          setTimeout(emitPermission, 10);
          return;
        }
        sendSse({
          type: 'permission.asked',
          properties: {
            id: 'perm_oc_mixed',
            sessionID: 'ses_oc_mixed',
            permission: 'edit',
            patterns: [],
            metadata: { filePath: 'src/a.ts', filepath: 'src/a.ts ' },
          },
        });
      };
      setTimeout(emitPermission, 10);
      return;
    }
    if (req.method === 'POST' && req.url === '/permission/perm_oc_mixed/reply') {
      const parsedBody = JSON.parse(body || '{}');
      replySeen = parsedBody.reply ?? null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resolved: true, id: 'perm_oc_mixed', reply: replySeen }));
      sendSse({
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'prt_1',
            sessionID: 'ses_oc_mixed',
            messageID: 'msg_1',
            type: 'text',
            text: 'Reply:' + String(replySeen),
          },
        },
      });
      sendSse({
        type: 'session.idle',
        properties: { sessionID: 'ses_oc_mixed' },
      });
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('opencode server listening on http://127.0.0.1:' + addr.port + '\\n');
});
process.on('SIGTERM', () => {
  for (const res of sseClients) res.end();
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 20);
});
`,
          FAKE_OPENCODE,
        );
        const driver = makeDriver(h, { mode: 'serve' });
        const res = await runTurn(driver, h, 'mixed opencode metadata', {
          env: { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: mockServe },
          trustMode: 'full_trust',
          allowPaths: ['src/'],
        });
        assert.equal(res.result.status, 'completed');
        assert.equal(res.result.text, 'Reply:reject');
        assert.equal(
          res.events.some((e) => e.type === 'permission_requested'),
          false,
        );
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AUD-P0-05 BUG 4 regression: external_directory asks broker under full_trust and denies .git or whitespace-padded patterns',
    { timeout: 60_000 },
    async () => {
      // 1. Unit checks on buildOpenCodePermissionTrustInput + evaluateTrustPolicy
      const parsedOutside = parsePermissionRecord({
        id: 'perm_ext_out',
        sessionID: 'ses_ext_1',
        permission: 'external_directory',
        patterns: ['../outside.ts'],
        metadata: {},
      });
      assert.ok(parsedOutside !== null);
      const outsideInput = buildOpenCodePermissionTrustInput(parsedOutside);
      assert.equal(outsideInput.category, 'edit');
      assert.deepEqual(outsideInput.targetPaths, ['../outside.ts']);
      assert.equal(
        evaluatePermissionPolicy({
          toolName: outsideInput.toolName,
          category: outsideInput.category,
          rawInput: outsideInput.rawInput,
          targetPaths: outsideInput.targetPaths,
          context: {
            cwd: '/tmp/workspace',
            trustMode: 'full_trust',
            readOnly: false,
            workspaceBound: true,
            disableAllTools: false,
            interactiveApproval: true,
          },
        }).decision,
        'ask',
      );

      for (const badPattern of ['.git/config', 'src/a.ts ']) {
        const parsedBad = parsePermissionRecord({
          id: 'perm_ext_bad',
          sessionID: 'ses_ext_1',
          permission: 'external_directory',
          patterns: [badPattern],
          metadata: {},
        });
        assert.ok(parsedBad !== null);
        const badInput = buildOpenCodePermissionTrustInput(parsedBad);
        assert.equal(badInput.category, 'edit');
        assert.equal(
          evaluatePermissionPolicy({
            toolName: badInput.toolName,
            category: badInput.category,
            rawInput: badInput.rawInput,
            targetPaths: badInput.targetPaths,
            context: {
              cwd: '/tmp/workspace',
              trustMode: 'full_trust',
              readOnly: false,
              workspaceBound: true,
              disableAllTools: false,
              interactiveApproval: true,
            },
          }).decision,
          'deny',
        );
      }

      // 2. Live OpenCodeDriver (serve mode) under full_trust
      const h = createLiveHarness('ad-m1-oc-extdir-r3-');
      try {
        const makeExtMock = (
          name: string,
          patterns: readonly string[],
          metadata: Record<string, unknown> = {},
        ) =>
          writeFallbackWrapper(
            h.tmp,
            name,
            () => `import http from 'node:http';
const sseClients = new Set();
const sendSse = (obj) => {
  const payload = 'data: ' + JSON.stringify(obj) + '\\n\\n';
  for (const res of sseClients) res.write(payload);
};
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c.toString('utf8'); });
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/global/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ healthy: true, version: '1.0.0' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('data: {"type":"server.connected","properties":{}}\\n\\n');
      sseClients.add(res);
      res.once('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && req.url === '/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ses_oc_ext' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/session/ses_oc_ext/prompt_async') {
      res.writeHead(204);
      res.end();
      const emitPermission = () => {
        if (sseClients.size === 0) {
          setTimeout(emitPermission, 10);
          return;
        }
        sendSse({
          type: 'permission.asked',
          properties: {
            id: 'perm_oc_ext',
            sessionID: 'ses_oc_ext',
            permission: 'external_directory',
            patterns: ${JSON.stringify(patterns)},
            metadata: ${JSON.stringify(metadata)},
          },
        });
      };
      setTimeout(emitPermission, 10);
      return;
    }
    if (req.method === 'POST' && req.url === '/permission/perm_oc_ext/reply') {
      const parsedBody = JSON.parse(body || '{}');
      const replySeen = parsedBody.reply ?? null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resolved: true, id: 'perm_oc_ext', reply: replySeen }));
      sendSse({
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'prt_1',
            sessionID: 'ses_oc_ext',
            messageID: 'msg_1',
            type: 'text',
            text: 'Reply:' + String(replySeen),
          },
        },
      });
      sendSse({
        type: 'session.idle',
        properties: { sessionID: 'ses_oc_ext' },
      });
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('opencode server listening on http://127.0.0.1:' + addr.port + '\\n');
});
process.on('SIGTERM', () => {
  for (const res of sseClients) res.end();
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 20);
});
`,
            FAKE_OPENCODE,
          );

        const driver = makeDriver(h, { mode: 'serve' });

        // 2a. patterns: ['../outside.ts'] under full_trust -> asks broker, follows allow_once -> Reply:once
        const outsideBin = makeExtMock('oc-ext-outside.mjs', ['../outside.ts']);
        const askAllowHandle = driver.startTurn({
          runId: h.runId('run_oc_ext_allow'),
          sessionId: 'sess_oc_ext_allow',
          prompt: 'external dir allow',
          cwd: h.repoDir,
          env: { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: outsideBin },
          trustMode: 'full_trust',
        });
        const askAllowEvents: CanonicalAgentEvent[] = [];
        const drainAllow = (async () => {
          for await (const ev of askAllowHandle.events) {
            askAllowEvents.push(ev);
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'allow_once');
            }
          }
        })();
        const askAllowRes = await askAllowHandle.result;
        await drainAllow;
        assert.equal(askAllowRes.status, 'completed');
        assert.equal(askAllowRes.text, 'Reply:once');
        assert.equal(
          askAllowEvents.filter(
            (e) => e.type === 'permission_requested' && e.toolName === 'external_directory',
          ).length,
          1,
        );

        // 2b. patterns: ['../outside.ts'] under full_trust -> asks broker, follows deny -> Reply:reject
        const askDenyHandle = driver.startTurn({
          runId: h.runId('run_oc_ext_deny'),
          sessionId: 'sess_oc_ext_deny',
          prompt: 'external dir deny',
          cwd: h.repoDir,
          env: { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: outsideBin },
          trustMode: 'full_trust',
        });
        const askDenyEvents: CanonicalAgentEvent[] = [];
        const drainDeny = (async () => {
          for await (const ev of askDenyHandle.events) {
            askDenyEvents.push(ev);
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'deny');
            }
          }
        })();
        const askDenyRes = await askDenyHandle.result;
        await drainDeny;
        assert.equal(askDenyRes.status, 'completed');
        assert.equal(askDenyRes.text, 'Reply:reject');
        assert.equal(
          askDenyEvents.filter(
            (e) => e.type === 'permission_requested' && e.toolName === 'external_directory',
          ).length,
          1,
        );

        // 2c. patterns: [] (empty) under full_trust -> escalates allow to ask (still emits permission_requested)
        const emptyBin = makeExtMock('oc-ext-empty.mjs', []);
        const askEmptyHandle = driver.startTurn({
          runId: h.runId('run_oc_ext_empty'),
          sessionId: 'sess_oc_ext_empty',
          prompt: 'external dir empty',
          cwd: h.repoDir,
          env: { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: emptyBin },
          trustMode: 'full_trust',
        });
        const askEmptyEvents: CanonicalAgentEvent[] = [];
        const drainEmpty = (async () => {
          for await (const ev of askEmptyHandle.events) {
            askEmptyEvents.push(ev);
            if (ev.type === 'permission_requested') {
              await driver.resolvePermission(ev.requestId, 'deny');
            }
          }
        })();
        const askEmptyRes = await askEmptyHandle.result;
        await drainEmpty;
        assert.equal(askEmptyRes.status, 'completed');
        assert.equal(askEmptyRes.text, 'Reply:reject');
        assert.equal(
          askEmptyEvents.filter(
            (e) => e.type === 'permission_requested' && e.toolName === 'external_directory',
          ).length,
          1,
        );

        // 2d. patterns: ['.git/config'] and ['src/a.ts '] under full_trust -> Reply:reject with 0 permission_requested
        for (const [tag, pat] of [
          ['git', '.git/config'],
          ['space', 'src/a.ts '],
        ] as const) {
          const badBin = makeExtMock(`oc-ext-${tag}.mjs`, [pat]);
          const badRes = await runTurn(driver, h, `external dir ${tag}`, {
            env: { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: badBin },
            trustMode: 'full_trust',
          });
          assert.equal(badRes.result.status, 'completed');
          assert.equal(badRes.result.text, 'Reply:reject');
          assert.equal(
            badRes.events.some((e) => e.type === 'permission_requested'),
            false,
          );
        }
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('M2 OpenCodeDriver — splitOpenCodeModelVariant, --variant, SSE terminal-guard steer & SteerFallbackError', () => {
  it('splitOpenCodeModelVariant strips #variant before parseOpenCodeModelRef and buildRunArgs omits --variant when undefined', () => {
    const explicit = splitOpenCodeModelVariant('anthropic/claude-sonnet-4-5#thinking', 'low');
    assert.deepEqual(explicit, { baseModel: 'anthropic/claude-sonnet-4-5', variant: 'thinking' });
    assert.deepEqual(parseOpenCodeModelRef(explicit.baseModel), {
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4-5',
    });

    const mappedXhigh = splitOpenCodeModelVariant('openai/gpt-5-codex', 'xhigh');
    assert.deepEqual(mappedXhigh, { baseModel: 'openai/gpt-5-codex', variant: 'high' });

    const none = splitOpenCodeModelVariant('openai/gpt-5-codex', undefined);
    assert.deepEqual(none, { baseModel: 'openai/gpt-5-codex', variant: undefined });

    const h = createLiveHarness('ad-m2-oc-runargs-');
    try {
      const driver = makeDriver(h);
      assert.deepEqual(driver.buildRunArgs(undefined, 'anthropic/claude-sonnet-4-5'), [
        'run',
        '--format',
        'json',
        '-m',
        'anthropic/claude-sonnet-4-5',
      ]);
      assert.deepEqual(driver.buildRunArgs(undefined, 'anthropic/claude-sonnet-4-5#thinking'), [
        'run',
        '--format',
        'json',
        '-m',
        'anthropic/claude-sonnet-4-5',
        '--variant',
        'thinking',
      ]);
    } finally {
      void h.cleanup();
    }
  });

  it(
    'serve mode midflight-steer absorbs abort/idle and delivers steered promptAsync; run fallback throws SteerFallbackError',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m2-oc-steer-');
      try {
        const driver = makeDriver(h, { mode: 'serve' });
        const handle = driver.startTurn({
          runId: h.runId('run_oc_steer'),
          sessionId: 'sess_oc_steer',
          prompt: '[scenario:midflight-steer] initial task',
          cwd: h.repoDir,
          env: h.env,
          model: 'anthropic/claude-sonnet-4-5#thinking',
        });
        let steered = false;
        const drain = (async () => {
          for await (const ev of handle.events) {
            if (ev.type === 'text_delta' && !steered) {
              steered = true;
              await handle.steer!('Switch to minimal patch');
            }
          }
        })();
        const result = await handle.result;
        await drain;
        assert.equal(steered, true);
        assert.equal(result.status, 'completed');
        assert.ok(result.text.includes('Initial opencode progress before steer.'));
        assert.ok(result.text.includes('Switch to minimal patch'));

        await assert.rejects(
          () => handle.steer!('too late'),
          (err: unknown) =>
            err instanceof SteerFallbackError && err.code === 'STEER_UNSUPPORTED_FALLBACK',
        );

        // opencode run fallback mode throws SteerFallbackError
        const runDriver = makeDriver(h, { mode: 'run' });
        const runHandle = runDriver.startTurn({
          runId: h.runId('run_oc_run_steer'),
          sessionId: 'sess_oc_run_steer',
          prompt: '[scenario:hang] wait',
          cwd: h.repoDir,
          env: h.env,
          reasoningEffort: 'high',
        });
        let testedRunFallback = false;
        const drainRun = (async () => {
          for await (const ev of runHandle.events) {
            if (ev.type === 'turn_started' && !testedRunFallback) {
              testedRunFallback = true;
              await assert.rejects(
                () => runHandle.steer!('fallback run'),
                (err: unknown) =>
                  err instanceof SteerFallbackError && err.code === 'STEER_UNSUPPORTED_FALLBACK',
              );
              await runHandle.abort();
            }
          }
        })();
        await runHandle.result;
        await drainRun;
        assert.equal(testedRunFallback, true);
        const runArgs = h.spawns.at(-1)!.spec.args!;
        assert.equal(runArgs[runArgs.indexOf('--variant') + 1], 'high');
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'serve mode midflight-steer absorbs delayed trailing session.idle (80ms after MessageAbortedError) before dispatching steered promptAsync',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m2-oc-delayed-idle-');
      try {
        const delayedIdleBin = writeFallbackWrapper(
          h.tmp,
          'oc-delayed-idle.mjs',
          () => `import http from 'node:http';
const sseClients = new Set();
const sendSse = (obj) => {
  const payload = 'data: ' + JSON.stringify(obj) + '\\n\\n';
  for (const res of sseClients) res.write(payload);
};
let promptCount = 0;
let delayedIdleEmitted = false;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c.toString('utf8'); });
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('data: {"type":"server.connected","properties":{}}\\n\\n');
      sseClients.add(res);
      res.once('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && req.url === '/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ses_delayed_idle', title: 'delayed', directory: process.cwd() }));
      return;
    }
    if (req.method === 'POST' && req.url === '/session/ses_delayed_idle/prompt_async') {
      promptCount += 1;
      const parsed = JSON.parse(body || '{}');
      const text = Array.isArray(parsed.parts) ? parsed.parts.map((p) => p.text || '').join('') : '';
      res.writeHead(204);
      res.end();
      if (promptCount === 1) {
        sendSse({ type: 'session.status', properties: { sessionID: 'ses_delayed_idle', status: { type: 'busy' } } });
        sendSse({
          type: 'message.part.updated',
          properties: {
            part: { id: 'prt_1', sessionID: 'ses_delayed_idle', messageID: 'msg_1', type: 'text', text: 'Initial work. ' },
            delta: 'Initial work. ',
          },
        });
      } else {
        const reply = delayedIdleEmitted
          ? 'Steered after delayed idle: ' + text
          : 'ERROR_PROMPT_SENT_BEFORE_DELAYED_IDLE';
        sendSse({ type: 'session.status', properties: { sessionID: 'ses_delayed_idle', status: { type: 'busy' } } });
        sendSse({
          type: 'message.part.updated',
          properties: {
            part: { id: 'prt_2', sessionID: 'ses_delayed_idle', messageID: 'msg_2', type: 'text', text: reply },
            delta: reply,
          },
        });
        sendSse({
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'prt_fin',
              sessionID: 'ses_delayed_idle',
              messageID: 'msg_2',
              type: 'step-finish',
              reason: 'stop',
              cost: 0.001,
              tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          },
        });
        sendSse({ type: 'session.idle', properties: { sessionID: 'ses_delayed_idle' } });
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/session/ses_delayed_idle/abort') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ aborted: true }));
      sendSse({
        type: 'session.error',
        properties: {
          sessionID: 'ses_delayed_idle',
          error: { name: 'MessageAbortedError', data: { message: 'Turn aborted' } },
        },
      });
      setTimeout(() => {
        delayedIdleEmitted = true;
        sendSse({ type: 'session.idle', properties: { sessionID: 'ses_delayed_idle' } });
      }, 80);
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('opencode server listening on http://127.0.0.1:' + addr.port + '\\n');
});
process.on('SIGTERM', () => {
  for (const res of sseClients) res.end();
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 20);
});
`,
          FAKE_OPENCODE,
        );

        const driver = makeDriver(h, { mode: 'serve' });
        const handle = driver.startTurn({
          runId: h.runId('run_oc_delayed_idle'),
          sessionId: 'sess_oc_delayed_idle',
          prompt: 'initial',
          cwd: h.repoDir,
          env: { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: delayedIdleBin },
        });
        let steered = false;
        const drain = (async () => {
          for await (const ev of handle.events) {
            if (ev.type === 'text_delta' && !steered) {
              steered = true;
              await handle.steer!('Delayed idle steer');
            }
          }
        })();
        const result = await handle.result;
        await drain;
        assert.equal(steered, true);
        assert.equal(result.status, 'completed');
        assert.ok(result.text.includes('Initial work.'));
        assert.ok(result.text.includes('Steered after delayed idle: Delayed idle steer'));
        assert.equal(result.text.includes('ERROR_PROMPT_SENT_BEFORE_DELAYED_IDLE'), false);
      } finally {
        await h.cleanup();
      }
    },
  );
});

describe('M1 OpenCodeDriver regressions — AD-10, AD-11, AD-17', () => {
  it(
    'AD-10: serve suppresses user and system message.updated prompt echoes from text_delta and result.text',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-oc-ad10-');
      try {
        const echoServeBin = writeFallbackWrapper(
          h.tmp,
          'oc-ad10-echo.mjs',
          () => `import http from 'node:http';
const sseClients = new Set();
const sendSse = (obj) => {
  const payload = 'data: ' + JSON.stringify(obj) + '\\n\\n';
  for (const res of sseClients) res.write(payload);
};
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c.toString('utf8'); });
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('data: {"type":"server.connected","properties":{}}\\n\\n');
      sseClients.add(res);
      res.once('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && req.url === '/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ses_ad10', title: 'ad10', directory: process.cwd() }));
      return;
    }
    if (req.method === 'POST' && req.url === '/session/ses_ad10/prompt_async') {
      const parsed = JSON.parse(body || '{}');
      const userPrompt = Array.isArray(parsed.parts) ? parsed.parts.map((p) => p.text || '').join('') : '';
      res.writeHead(204);
      res.end();
      const emit = () => {
        if (sseClients.size === 0) {
          setTimeout(emit, 10);
          return;
        }
        sendSse({ type: 'session.status', properties: { sessionID: 'ses_ad10', status: { type: 'busy' } } });
        sendSse({ type: 'message.updated', properties: { info: { id: 'msg_sys_1', sessionID: 'ses_ad10', role: 'system' } } });
        sendSse({ type: 'message.part.updated', properties: { part: { id: 'prt_sys_1', sessionID: 'ses_ad10', messageID: 'msg_sys_1', type: 'text', text: '[System Prompt]' } } });
        sendSse({ type: 'message.updated', properties: { info: { id: 'msg_usr_1', sessionID: 'ses_ad10', role: 'user' } } });
        sendSse({ type: 'message.part.updated', properties: { part: { id: 'prt_usr_1', sessionID: 'ses_ad10', messageID: 'msg_usr_1', type: 'text', text: '' } } });
        sendSse({ type: 'message.part.delta', properties: { sessionID: 'ses_ad10', messageID: 'msg_usr_1', partID: 'prt_usr_1', field: 'text', delta: userPrompt } });
        sendSse({ type: 'message.part.updated', properties: { part: { id: 'prt_usr_1', sessionID: 'ses_ad10', messageID: 'msg_usr_1', type: 'text', text: userPrompt } } });
        sendSse({ type: 'message.updated', properties: { info: { id: 'msg_ast_1', sessionID: 'ses_ad10', role: 'assistant' } } });
        sendSse({ type: 'message.part.delta', properties: { sessionID: 'ses_ad10', messageID: 'msg_ast_1', partID: 'prt_ast_1', field: 'text', delta: 'QA-REPLY-T0' } });
        sendSse({ type: 'message.part.updated', properties: { part: { id: 'prt_ast_1', sessionID: 'ses_ad10', messageID: 'msg_ast_1', type: 'text', text: 'QA-REPLY-T0' } } });
        sendSse({ type: 'session.idle', properties: { sessionID: 'ses_ad10' } });
      };
      setTimeout(emit, 10);
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('opencode server listening on http://127.0.0.1:' + addr.port + '\\n');
});
process.on('SIGTERM', () => {
  for (const res of sseClients) res.end();
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 20);
});
`,
          FAKE_OPENCODE,
        );

        const driver = makeDriver(h, { mode: 'serve' });
        const { events, result } = await runTurn(driver, h, '[Planner Wakeup] QA-T0 reply inline', {
          env: { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: echoServeBin },
        });
        assert.equal(result.status, 'completed');
        assert.equal(result.text, 'QA-REPLY-T0');
        const deltas = events
          .filter((e) => e.type === 'text_delta')
          .map((e) => (e as { delta: string }).delta);
        assert.deepEqual(deltas, ['QA-REPLY-T0']);
      } finally {
        await h.cleanup();
      }
    },
  );

  it(
    'AD-11: warm-pool reuse cycles GET /event across allow_once -> allow_once -> allow_session -> deny even when SSE drops between turns, bounds unexpected SSE close, and cleans up all serve PIDs',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-oc-ad11-');
      try {
        const warmMockBin = writeFallbackWrapper(
          h.tmp,
          'oc-ad11-warm.mjs',
          () => `import http from 'node:http';
let sseConnCounter = 0;
const sseClients = new Set();
const sendSse = (obj) => {
  const payload = 'data: ' + JSON.stringify(obj) + '\\n\\n';
  for (const res of [...sseClients]) {
    if (!res.writableEnded && !res.destroyed) res.write(payload);
  }
};
const sessions = new Map();
let turnSeq = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c.toString('utf8'); });
  req.on('end', () => {
    const url = req.url || '/';
    if (req.method === 'GET' && url === '/global/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ healthy: true, version: '1.19.6-mock' }));
      return;
    }
    if (req.method === 'GET' && url === '/event') {
      sseConnCounter += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('data: {"type":"server.connected","properties":{}}\\n\\n');
      sseClients.add(res);
      res.once('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST' && url === '/session') {
      const id = 'ses_warm_' + (sessions.size + 1);
      sessions.set(id, { id, title: 'warm', directory: process.cwd(), alwaysAllowed: false });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sessions.get(id)));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/session/')) {
      const id = decodeURIComponent(url.slice('/session/'.length));
      const sess = sessions.get(id);
      if (!sess) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(sess));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/prompt_async')) {
      const id = decodeURIComponent(url.slice('/session/'.length, -'/prompt_async'.length));
      const sess = sessions.get(id);
      if (!sess) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const parsed = JSON.parse(body || '{}');
      const prompt = Array.isArray(parsed.parts) ? parsed.parts.map((p) => p.text || '').join('') : '';
      res.writeHead(204);
      res.end();
      if (prompt.includes('[drop-sse-midturn]')) {
        setTimeout(() => {
          for (const clientRes of [...sseClients]) {
            clientRes.end();
          }
          sseClients.clear();
        }, 25);
        return;
      }
      turnSeq += 1;
      const permId = 'perm_warm_' + turnSeq;
      const callId = 'call_warm_' + turnSeq;
      sess.pendingPerm = { id: permId, callId, prompt, sseConn: sseConnCounter };
      if (sess.alwaysAllowed) {
        setTimeout(() => {
          sendSse({ type: 'message.part.updated', properties: { part: { id: 'prt_' + turnSeq, sessionID: id, messageID: 'msg_' + turnSeq, type: 'text', text: 'Auto:' + prompt + ':sse' + sseConnCounter } } });
          sendSse({ type: 'session.idle', properties: { sessionID: id } });
        }, 15);
        return;
      }
      setTimeout(() => {
        sendSse({
          type: 'permission.asked',
          properties: {
            id: permId,
            sessionID: id,
            permission: 'write',
            patterns: ['f.txt'],
            metadata: { filepath: 'f.txt' },
            tool: { callID: callId, messageID: 'msg_' + turnSeq },
          },
        });
      }, 15);
      return;
    }
    if (req.method === 'POST' && url.startsWith('/permission/') && url.endsWith('/reply')) {
      const permId = decodeURIComponent(url.slice('/permission/'.length, -'/reply'.length));
      const parsed = JSON.parse(body || '{}');
      const reply = parsed.reply || 'reject';
      let targetSess = null;
      for (const s of sessions.values()) {
        if (s.pendingPerm && s.pendingPerm.id === permId) {
          targetSess = s;
          break;
        }
      }
      if (!targetSess) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'perm not found' }));
        return;
      }
      if (reply === 'always') {
        targetSess.alwaysAllowed = true;
      }
      const info = targetSess.pendingPerm;
      targetSess.pendingPerm = null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resolved: true, id: permId, reply }));
      sendSse({
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'prt_t_' + permId,
            sessionID: targetSess.id,
            messageID: 'msg_' + permId,
            type: 'text',
            text: 'Reply:' + reply + ':sse' + info.sseConn,
          },
        },
      });
      sendSse({ type: 'session.idle', properties: { sessionID: targetSess.id } });
      // Simulate real-world SSE stream drop right after turn 1 finishes so turn 2 MUST reopen GET /event!
      if (info.prompt.includes('[drop-after-turn]')) {
        setTimeout(() => {
          for (const clientRes of [...sseClients]) {
            clientRes.end();
          }
          sseClients.clear();
        }, 15);
      }
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('opencode server listening on http://127.0.0.1:' + addr.port + '\\n');
});
process.on('SIGTERM', () => {
  for (const res of sseClients) res.end();
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 20);
});
`,
          FAKE_OPENCODE,
        );

        const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: warmMockBin };
        const driver = makeDriver(h, {
          env,
          mode: 'serve',
          persistentSessionPool: true,
          persistentIdleTtlMs: 60_000,
        });

        const runInteractiveTurn = async (
          sessionId: string,
          prompt: string,
          decision: PermissionDecision | null,
          resumeNativeSessionId?: string,
        ) => {
          const handle = driver.startTurn({
            runId: h.runId('run_warm'),
            sessionId,
            prompt,
            cwd: h.repoDir,
            env,
            trustMode: 'strict',
            allowPaths: ['f.txt'],
            ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
          });
          let askedCount = 0;
          const drain = (async () => {
            for await (const ev of handle.events) {
              if (ev.type === 'permission_requested') {
                askedCount += 1;
                await driver.resolvePermission(ev.requestId, decision ?? 'allow_once');
              }
            }
          })();
          const result = await handle.result;
          await drain;
          return { result, askedCount };
        };

        // f1: allow_once -> drops SSE after idle
        const f1 = await runInteractiveTurn('sess_warm_1', 'f1 [drop-after-turn]', 'allow_once');
        assert.equal(f1.result.status, 'completed');
        assert.equal(f1.askedCount, 1);
        assert.equal(f1.result.text, 'Reply:once:sse1');
        assert.equal(h.spawns.length, 1);

        // Give post-idle SSE drop 50ms to occur before Turn 2 acquires the pooled serve client
        await new Promise((r) => setTimeout(r, 60));

        // f2: same session reuse after allow_once -> MUST reopen GET /event (sse2) and prompt again!
        const f2 = await runInteractiveTurn(
          'sess_warm_1',
          'f2 second allow_once',
          'allow_once',
          f1.result.nativeSessionId!,
        );
        assert.equal(f2.result.status, 'completed');
        assert.equal(f2.askedCount, 1);
        assert.equal(f2.result.text, 'Reply:once:sse2');
        assert.equal(h.spawns.length, 1, 'f2 must reuse the exact same warm serve process');
        assert.equal(f2.result.processRunId, f1.result.processRunId);

        // f3: allow_session on new session -> f4 auto-allows without prompting on reused serve
        const f3 = await runInteractiveTurn('sess_warm_2', 'f3 allow_session', 'allow_session');
        assert.equal(f3.result.status, 'completed');
        assert.equal(f3.askedCount, 1);
        assert.equal(h.spawns.length, 2);

        const f4 = await runInteractiveTurn(
          'sess_warm_2',
          'f4 after grant',
          null,
          f3.result.nativeSessionId!,
        );
        assert.equal(f4.result.status, 'completed');
        assert.equal(f4.askedCount, 0);
        assert.match(f4.result.text, /^Auto:f4 after grant:sse/);
        assert.equal(h.spawns.length, 2, 'f4 must reuse sess_warm_2 pooled serve process');

        // Unexpected mid-turn SSE close settles cleanly in bounded time (not 180s) and evicts pooled serve
        const sseDropRes = await runInteractiveTurn(
          'sess_warm_2',
          '[drop-sse-midturn]',
          null,
          f3.result.nativeSessionId!,
        );
        assert.equal(sseDropRes.result.status, 'failed');
        assert.match(sseDropRes.result.errorMessage ?? '', /SSE event stream closed unexpectedly/i);

        await driver.disposeAll();
        assert.equal(
          h.supervisor.activeCount,
          0,
          'disposeAll must leave zero live opencode serve processes',
        );

        // First-turn (non-reused, persistentSessionPool: false) mid-turn SSE drop must also settle fast via onSseClosed
        const nonPooledDriver = makeDriver(h, { env, mode: 'serve', persistentSessionPool: false });
        const startedAt = Date.now();
        const nonPooledDrop = await runTurn(nonPooledDriver, h, '[drop-sse-midturn]', {
          env,
          timeoutMs: 10_000,
        });
        assert.equal(nonPooledDrop.result.status, 'failed');
        assert.match(
          nonPooledDrop.result.errorMessage ?? '',
          /SSE event stream closed unexpectedly/i,
        );
        assert.ok(
          Date.now() - startedAt < 5_000,
          'first-turn SSE drop must not hang until 10s timeoutMs',
        );
        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );

  it('AD-17: buildOpenCodeRunPermissionConfig / buildOpenCodeRunEnv maps trustMode and readOnly/disableAllTools accurately', () => {
    assert.deepEqual(
      buildOpenCodeRunPermissionConfig({ disableAllTools: true, trustMode: 'full_trust' }),
      { '*': 'deny' },
    );
    assert.deepEqual(
      buildOpenCodeRunPermissionConfig({ workspaceBound: false, trustMode: 'full_trust' }),
      {
        edit: 'deny',
        write: 'deny',
        patch: 'deny',
        multiedit: 'deny',
        bash: 'deny',
        read: 'deny',
        glob: 'deny',
        grep: 'deny',
        list: 'deny',
        external_directory: 'deny',
      },
    );
    assert.deepEqual(
      buildOpenCodeRunPermissionConfig({ readOnly: true, trustMode: 'full_trust' }),
      {
        edit: 'deny',
        write: 'deny',
        patch: 'deny',
        multiedit: 'deny',
        bash: 'deny',
        external_directory: 'deny',
        read: 'allow',
        glob: 'allow',
        grep: 'allow',
        list: 'allow',
      },
    );
    assert.deepEqual(buildOpenCodeRunPermissionConfig({ trustMode: 'strict' }), {
      edit: 'ask',
      write: 'ask',
      patch: 'ask',
      multiedit: 'ask',
      bash: 'ask',
      external_directory: 'ask',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    });
    assert.deepEqual(buildOpenCodeRunPermissionConfig({ trustMode: 'sandbox_smart' }), {
      edit: 'allow',
      write: 'allow',
      patch: 'allow',
      multiedit: 'allow',
      bash: 'allow',
      external_directory: 'ask',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    });
    assert.deepEqual(buildOpenCodeRunPermissionConfig({ trustMode: 'full_trust' }), {
      '*': 'allow',
    });

    const env = buildOpenCodeRunEnv({ trustMode: 'sandbox_smart' }, { PATH: '/usr/bin' });
    assert.equal(JSON.parse(env['OPENCODE_PERMISSION'] ?? '{}')['write'], 'allow');
    assert.equal(env['PATH'], '/usr/bin');

    // Pure detector sanity: read ENOENT -> null; mutating permission rejection -> message
    assert.equal(
      detectOpenCodeRunMutatingPermissionRejection(
        {
          type: 'tool_call_finished',
          runId: 'r',
          sessionId: 's',
          timestamp: new Date().toISOString(),
          toolCallId: 'c1',
          toolName: 'read',
          category: 'read',
          output: 'ENOENT: no such file or directory',
          isError: true,
          rawPointer: { filePath: '/tmp/a', byteOffset: 0, byteLength: 10 },
        },
        { trustMode: 'strict' },
      ),
      null,
    );
    assert.ok(
      detectOpenCodeRunMutatingPermissionRejection(
        {
          type: 'tool_call_finished',
          runId: 'r',
          sessionId: 's',
          timestamp: new Date().toISOString(),
          toolCallId: 'c2',
          toolName: 'write',
          category: 'edit',
          output: 'The user rejected permission to use this specific tool call.',
          isError: true,
          rawPointer: { filePath: '/tmp/a', byteOffset: 0, byteLength: 10 },
        },
        { trustMode: 'sandbox_smart' },
      ) !== null,
    );

    // Safety net: tool === 'invalid' attempting a mutating tool under restrictive policy fails; non-mutating does not
    assert.ok(
      detectOpenCodeRunInvalidMutatingToolStart(
        {
          type: 'tool_call_started',
          runId: 'r',
          sessionId: 's',
          timestamp: new Date().toISOString(),
          toolCallId: 'c3',
          toolName: 'invalid',
          category: 'other',
          input: { tool: 'write', error: "Model tried to call unavailable tool 'write'." },
          rawPointer: { filePath: '/tmp/a', byteOffset: 0, byteLength: 10 },
        },
        { trustMode: 'strict' },
      ) !== null,
    );
    assert.equal(
      detectOpenCodeRunInvalidMutatingToolStart(
        {
          type: 'tool_call_started',
          runId: 'r',
          sessionId: 's',
          timestamp: new Date().toISOString(),
          toolCallId: 'c4',
          toolName: 'invalid',
          category: 'other',
          input: { tool: 'read', error: "Model tried to call unavailable tool 'read'." },
          rawPointer: { filePath: '/tmp/a', byteOffset: 0, byteLength: 10 },
        },
        { trustMode: 'strict' },
      ),
      null,
    );
  });

  it(
    'AD-17: opencode run fallback injects OPENCODE_PERMISSION per trustMode, fails on mutating permission rejection, and keeps benign read ENOENT completed',
    { timeout: 60_000 },
    async () => {
      const h = createLiveHarness('ad-m1-oc-ad17-');
      try {
        const runMockBin = writeFallbackWrapper(
          h.tmp,
          'oc-ad17-run.mjs',
          () => `import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const perm = JSON.parse(process.env.OPENCODE_PERMISSION || '{}');
const emit = (obj) => process.stdout.write(JSON.stringify({ timestamp: Date.now(), sessionID: 'ses_run_ad17', ...obj }) + '\\n');
emit({ type: 'step_start', part: { type: 'step-start' } });
if (prompt.includes('CASE_READ_ENOENT')) {
  emit({ type: 'tool_use', part: { type: 'tool', callID: 'call_r1', tool: 'read', state: { status: 'error', input: { filePath: 'missing.txt' }, error: 'ENOENT: no such file or directory' } } });
  emit({ type: 'text', part: { type: 'text', text: 'Missing file observed' } });
} else if (prompt.includes('CASE_BASH_EXIT1')) {
  emit({ type: 'tool_use', part: { type: 'tool', callID: 'call_b1', tool: 'bash', state: { status: 'error', input: { command: 'npm test' }, error: 'Command failed with exit code 1' } } });
  emit({ type: 'text', part: { type: 'text', text: 'Tests failed with exit code 1' } });
} else if (prompt.includes('CASE_WRITE_PERM_EMPTY_STRICT')) {
  emit({ type: 'tool_use', part: { type: 'tool', callID: 'call_w0', tool: 'write', state: { status: 'error', input: { filePath: 'out.txt', content: 'x' } } } });
} else if (prompt.includes('CASE_INVALID_MUTATING_TOOL')) {
  emit({
    type: 'tool_use',
    part: {
      type: 'tool',
      callID: 'call_inv',
      tool: 'invalid',
      state: {
        status: 'completed',
        input: { tool: 'write', error: "Model tried to call unavailable tool 'write'." },
        output: "The arguments provided to the tool are invalid: Model tried to call unavailable tool 'write'.",
      },
    },
  });
  emit({ type: 'text', part: { type: 'text', text: 'Cannot write' } });
} else {
  const writeRule = perm.write ?? perm['*'] ?? 'ask';
  if (writeRule === 'allow') {
    emit({ type: 'tool_use', part: { type: 'tool', callID: 'call_w1', tool: 'write', state: { status: 'completed', input: { filePath: 'out.txt', content: 'x' }, output: 'Wrote file successfully.' } } });
    emit({ type: 'text', part: { type: 'text', text: 'Wrote with rule=' + writeRule } });
  } else {
    emit({ type: 'tool_use', part: { type: 'tool', callID: 'call_w2', tool: 'write', state: { status: 'error', input: { filePath: 'out.txt', content: 'x' }, output: '', error: 'The user rejected permission to use this specific tool call.' } } });
    emit({ type: 'text', part: { type: 'text', text: 'Cannot write' } });
  }
}
emit({ type: 'step_finish', part: { type: 'step-finish', reason: 'stop', cost: 0, tokens: { input: 1, output: 1 } } });
process.exit(0);
`,
          FAKE_OPENCODE,
        );

        const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: runMockBin };
        const driver = makeDriver(h, { env, mode: 'run' });

        // 1. sandbox_smart -> OPENCODE_PERMISSION allows write -> completed
        const smart = await runTurn(driver, h, 'CASE_WRITE_TEST', {
          env,
          trustMode: 'sandbox_smart',
        });
        assert.equal(smart.result.status, 'completed');
        assert.equal(smart.result.text, 'Wrote with rule=allow');
        assert.equal(
          JSON.parse(h.spawns[0]!.spec.env?.['OPENCODE_PERMISSION'] ?? '{}')['write'],
          'allow',
        );

        // 2. full_trust -> OPENCODE_PERMISSION {"*":"allow"} -> completed
        const full = await runTurn(driver, h, 'CASE_WRITE_TEST', { env, trustMode: 'full_trust' });
        assert.equal(full.result.status, 'completed');
        assert.equal(full.result.text, 'Wrote with rule=allow');
        assert.deepEqual(JSON.parse(h.spawns[1]!.spec.env?.['OPENCODE_PERMISSION'] ?? '{}'), {
          '*': 'allow',
        });

        // 3. strict -> OPENCODE_PERMISSION sets write='ask' (auto-rejected by run) -> exit 0 + step_finish MUST map to failed!
        const strictRes = await runTurn(driver, h, 'CASE_WRITE_TEST', { env, trustMode: 'strict' });
        assert.equal(strictRes.result.status, 'failed');
        assert.equal(strictRes.result.failureReason, 'error');
        assert.equal(
          JSON.parse(h.spawns[2]!.spec.env?.['OPENCODE_PERMISSION'] ?? '{}')['write'],
          'ask',
        );
        assert.match(
          strictRes.result.errorMessage ?? '',
          /rejected by permission\/sandbox policy/i,
        );
        assert.equal(
          strictRes.events.some((e) => e.type === 'turn_failed'),
          true,
        );
        assert.equal(
          strictRes.events.some((e) => e.type === 'turn_completed'),
          false,
        );

        // 4. strict with empty error output on write -> still maps to failed!
        const strictEmpty = await runTurn(driver, h, 'CASE_WRITE_PERM_EMPTY_STRICT', {
          env,
          trustMode: 'strict',
        });
        assert.equal(strictEmpty.result.status, 'failed');
        assert.equal(strictEmpty.result.failureReason, 'error');

        // 4b. strict/readOnly where OpenCode emits tool:'invalid' for unavailable mutating 'write' -> still maps to failed!
        const invalidMutating = await runTurn(driver, h, 'CASE_INVALID_MUTATING_TOOL', {
          env,
          trustMode: 'strict',
        });
        assert.equal(invalidMutating.result.status, 'failed');
        assert.equal(invalidMutating.result.failureReason, 'error');
        assert.match(
          invalidMutating.result.errorMessage ?? '',
          /blocked by permission\/sandbox policy/i,
        );

        // 5. Benign read ENOENT (R06) -> MUST still complete without false failure!
        const readEnoent = await runTurn(driver, h, 'CASE_READ_ENOENT', {
          env,
          trustMode: 'strict',
        });
        assert.equal(readEnoent.result.status, 'completed');
        assert.equal(readEnoent.result.text, 'Missing file observed');

        // 6. Benign non-permission bash exit 1 in sandbox_smart -> MUST still complete!
        const bashExit1 = await runTurn(driver, h, 'CASE_BASH_EXIT1', {
          env,
          trustMode: 'sandbox_smart',
        });
        assert.equal(bashExit1.result.status, 'completed');
        assert.equal(bashExit1.result.text, 'Tests failed with exit code 1');

        assert.equal(h.supervisor.activeCount, 0);
      } finally {
        await h.cleanup();
      }
    },
  );
});
