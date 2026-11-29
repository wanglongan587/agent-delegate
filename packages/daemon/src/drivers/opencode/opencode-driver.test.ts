import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent, PermissionDecision } from '@agent-delegate/shared';
import { InvalidSessionIdError } from '../core/types.js';
import { LiveSecretRegistry } from '../_shared/live-secret-registry.js';
import { OpenCodeDriver, describeOpenCodeBinaryMissing } from './opencode-driver.js';
import { readDriverFrame, DriverFrameLog } from './driver-frame-log.js';
import {
  checkGitClean,
  collectEvents,
  createLiveHarness,
  FAKE_OPENCODE,
  isPidAlive,
  StubVerifyMounter,
  waitForCondition,
  writeFallbackWrapper,
  type LiveHarness,
} from '../codex/live-test-harness.js';

function types(events: CanonicalAgentEvent[]): string[] {
  return events.map((e) => e.type);
}

function firstOfType<T extends CanonicalAgentEvent['type']>(events: CanonicalAgentEvent[], type: T): Extract<CanonicalAgentEvent, { type: T }> | undefined {
  return events.find((e) => e.type === type) as Extract<CanonicalAgentEvent, { type: T }> | undefined;
}

function makeDriver(h: LiveHarness, opts?: Partial<ConstructorParameters<typeof OpenCodeDriver>[0]>): OpenCodeDriver {
  return new OpenCodeDriver({ supervisor: h.supervisor, mounter: h.mounter, broker: h.broker, env: h.env, ...opts });
}

function runTurn(
  driver: OpenCodeDriver,
  h: LiveHarness,
  prompt: string,
  extra?: Partial<Parameters<OpenCodeDriver['startTurn']>[0]>,
): Promise<{ events: CanonicalAgentEvent[]; result: Awaited<ReturnType<OpenCodeDriver['startTurn']>['result']> }> {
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
  return Promise.all([collectEvents(handle.events), handle.result]).then(([events, result]) => ({ events, result }));
}

describe('F18 OpenCodeDriver — live fake-opencode (serve + SSE primary)', () => {
  it('happy-chat: turn_started, thinking, text, usage 105/38/12/10 cost 0.0018, turn_completed stop stop; git clean; serve reaped', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-chat-');
    try {
      const driver = makeDriver(h);
      const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] hi there');
      assert.deepEqual(types(events), ['turn_started', 'thinking_delta', 'text_delta', 'usage_updated', 'turn_completed']);
      const started = firstOfType(events, 'turn_started')!;
      assert.match(started.nativeSessionId ?? '', /^ses_/);
      const usage = firstOfType(events, 'usage_updated')!;
      assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.reasoningTokens, usage.costUsd], [105, 38, 12, 10, 0.0018]);
      assert.equal(firstOfType(events, 'turn_completed')!.stopReason, 'stop');
      assert.equal(result.status, 'completed');
      assert.equal(result.stopReason, 'stop');
      assert.equal(result.text, 'Hello from fake-opencode! Echo: hi there');
      assert.equal(result.nativeSessionId, started.nativeSessionId);
      assert.equal(result.processRunId, `${result.runId}_serve`);
      assert.ok(result.logPath?.endsWith(`${result.runId}_serve/agent.jsonl`));
      assert.equal(await checkGitClean(h.repoDir), true);
      // argv: serve --hostname 127.0.0.1 --port 0
      assert.deepEqual(h.spawns[0]!.spec.args, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
      assert.equal(h.spawns[0]!.spec.command, FAKE_OPENCODE);
      // A fresh random OPENCODE_SERVER_PASSWORD is set per serve process and is never in the recorded spec as a static value.
      const pw = h.spawns[0]!.spec.env?.['OPENCODE_SERVER_PASSWORD'];
      assert.ok(typeof pw === 'string' && pw.length >= 20);
      assert.ok(!pw.includes('undefined'));
      assert.equal(h.supervisor.activeCount, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('W2 B1 live-secret lifecycle: the serve password is registered while the serve client lives and unregistered after the turn (size back to 0)', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-secret-');
    const liveSecrets = new LiveSecretRegistry();
    try {
      assert.equal(liveSecrets.size, 0);
      const driver = makeDriver(h, { liveSecrets });

      // (1) Natural completion path: the turn finishes and the client is disposed.
      const { result } = await runTurn(driver, h, '[scenario:happy-chat] hi there', { sessionId: 'sess_osec1' });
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
      const handle = driver.startTurn({ runId: h.runId('run_o_secret2'), sessionId: 'sess_osec2', prompt: '[scenario:hang] wait', cwd: h.repoDir, env: h.env });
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
  });

  it('happy-tools: read tool lifecycle; rawPointer resolves to a real normalized driver frame in driver-events.jsonl', { timeout: 60_000 }, async () => {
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
      assert.equal(started.rawPointer.filePath, path.join(h.paths.logsDir, result.runId!, 'driver-events.jsonl'));
      const raw = readDriverFrame(started.rawPointer);
      const frame = JSON.parse(raw) as { seq: number; source: string; observedAt: string; event: { type: string; properties: Record<string, unknown> } };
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
      assert.equal((JSON.parse(rawFinished) as { event: { properties: { part: { state: { status: string } } } } }).event.properties.part.state.status, 'completed');
      assert.equal(await checkGitClean(h.repoDir), true);
    } finally {
      await h.cleanup();
    }
  });

  it('permission-hang allow_once: permission_requested/resolved, reply once, executed tool, Approved (once) text', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-perm-');
    try {
      const driver = makeDriver(h);
      const handle = driver.startTurn({ runId: h.runId('run_o_perm1'), sessionId: 'sess_operm', prompt: '[scenario:permission-hang] push', cwd: h.repoDir, env: h.env, trustMode: 'strict' });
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
  });

  it('permission-hang deny: tool error + Permission rejected text; turn still completed', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-deny-');
    try {
      const driver = makeDriver(h);
      const handle = driver.startTurn({ runId: h.runId('run_o_deny1'), sessionId: 'sess_odeny', prompt: '[scenario:permission-hang] push', cwd: h.repoDir, env: h.env, trustMode: 'strict' });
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
  });

  it('allow_session cache: second turn replies always with no new permission_requested (200 from /permission reply)', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-cache-');
    try {
      const driver = makeDriver(h);
      const t1 = driver.startTurn({ runId: h.runId('run_o_cache1'), sessionId: 'sess_ocache', prompt: '[scenario:permission-hang] push', cwd: h.repoDir, env: h.env, trustMode: 'strict' });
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

      const t2 = driver.startTurn({ runId: h.runId('run_o_cache2'), sessionId: 'sess_ocache', prompt: '[scenario:permission-hang] push', cwd: h.repoDir, env: h.env, trustMode: 'strict' });
      const [events2, r2] = await Promise.all([collectEvents(t2.events), t2.result]);
      assert.equal(r2.status, 'completed');
      assert.match(r2.text, /Approved \(always\) and executed/);
      assert.ok(!events2.some((e) => e.type === 'permission_requested'));
      assert.equal(await checkGitClean(h.repoDir), true);
    } finally {
      await h.cleanup();
    }
  });

  it('trust policy: full_trust auto-allows (reply once), readOnly auto-denies (reply reject) — no broker rows', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-policy-');
    try {
      const driver = makeDriver(h);
      const full = await runTurn(driver, h, '[scenario:permission-hang] push', { trustMode: 'full_trust', sessionId: 'sess_ofull' });
      assert.equal(full.result.status, 'completed');
      assert.match(full.result.text, /Approved \(once\) and executed: git push origin main/);
      assert.ok(!full.events.some((e) => e.type === 'permission_requested'));
      assert.ok(!full.events.some((e) => e.type === 'permission_resolved'));

      const ro = await runTurn(driver, h, '[scenario:permission-hang] push', { readOnly: true, sessionId: 'sess_oro' });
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
  });

  it('resume-memory across a NEW serve process: POST /session {id} recalls OPEN-42', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-resume-');
    try {
      const driver = makeDriver(h);
      const t1 = await runTurn(driver, h, '[scenario:resume-memory] Remember token is OPEN-42', { sessionId: 'sess_omem' });
      assert.equal(t1.result.status, 'completed');
      const nativeId = t1.result.nativeSessionId!;
      assert.match(nativeId, /^ses_/);
      assert.match(t1.result.text, /Remembered for session ses_/);
      const t2 = await runTurn(driver, h, '[scenario:resume-memory] recall it', { sessionId: 'sess_omem', resumeNativeSessionId: nativeId });
      assert.equal(t2.result.status, 'completed');
      assert.equal(t2.result.nativeSessionId, nativeId);
      assert.match(t2.result.text, new RegExp(`Recalled from session ${nativeId}: OPEN-42`));
      // Two separate serve processes.
      assert.equal(h.spawns.length, 2);
      assert.deepEqual(h.spawns.map((s) => s.spec.args), [['serve', '--hostname', '127.0.0.1', '--port', '0'], ['serve', '--hostname', '127.0.0.1', '--port', '0']]);
      assert.equal(await checkGitClean(h.repoDir), true);
      assert.equal(h.supervisor.activeCount, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('rate-limit: session.error RateLimitError 429 -> failed rate_limited', { timeout: 60_000 }, async () => {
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
  });

  it('exit0-error (serve): session.error UnknownError -> failed error', { timeout: 60_000 }, async () => {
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
  });

  it('no step-finish: turn_completed with stopReason undefined and no usage', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-nostep-');
    try {
      const driver = makeDriver(h);
      const { events, result } = await runTurn(driver, h, '[scenario:opencode-no-step-finish] hi');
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
  });

  it('malformed-jsonl SSE: giant frame split across TCP chunks parsed intact into one text_delta', { timeout: 60_000 }, async () => {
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
  });

  it('crash: serve dies mid-turn -> failed error with exitCode 1 and stderr in message', { timeout: 60_000 }, async () => {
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
  });

  it('hang + abort: POST /abort -> MessageAbortedError -> aborted; serve stopped', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-hang-');
    try {
      const driver = makeDriver(h);
      const handle = driver.startTurn({ runId: h.runId('run_o_hang1'), sessionId: 'sess_ohang', prompt: '[scenario:hang] wait', cwd: h.repoDir, env: h.env });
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
  });

  it('timeoutMs: timed_out and serve reaped', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-timeout-');
    try {
      const driver = makeDriver(h);
      const { result } = await runTurn(driver, h, '[scenario:hang] wait', { timeoutMs: 900, sessionId: 'sess_oto' });
      assert.equal(result.status, 'timed_out');
      assert.equal(result.failureReason, 'error');
      assert.match(result.errorMessage ?? '', /timed out/);
      assert.equal(h.supervisor.activeCount, 0);
      assert.equal(await checkGitClean(h.repoDir), true);
    } finally {
      await h.cleanup();
    }
  });

  it('orphan-grandchild: natural completion reaps the detached grandchild (F6 contract); abort reaps it too', { timeout: 60_000 }, async () => {
    // Force Tier-2 subreaper explicitly so the F6 natural-exit reap contract is
    // asserted against the backend that guarantees it (host auto-detection varies).
    const h = createLiveHarness('ad-m5-oc-orphan-', { backend: 'subreaper' });
    try {
      const driver = makeDriver(h);
      // F6 supervisor contract: the subreaper owns setsid grandchildren and MUST
      // reap them when the managed serve tree exits (SPEC §process-tree; M4
      // supervisor.test.ts natural-exit scenario). SIGKILL in cleanup is a safety net.
      const natural = await runTurn(driver, h, '[scenario:orphan-grandchild] spawn', { sessionId: 'sess_oorph1' });
      assert.equal(natural.result.status, 'completed');
      const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(natural.result.text);
      assert.ok(m?.[1]);
      const pid = Number(m[1]);
      h.orphanPids.push(pid);
      await waitForCondition(() => !isPidAlive(pid), 8000);
      assert.equal(isPidAlive(pid), false, 'supervisor must reap the orphan grandchild after natural clean exit');

      const env = { ...h.env, FAKE_CLI_SCENARIO: JSON.stringify({ scenario: 'orphan-grandchild', delayMs: 15_000, orphanTtlMs: 30_000 }) };
      const handle = driver.startTurn({ runId: h.runId('run_o_orph2'), sessionId: 'sess_oorph2', prompt: 'spawn worker', cwd: h.repoDir, env });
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
  });

  it('binary-missing: probe installed:false; startTurn failed "not found" exitCode null; exactly one spawn', { timeout: 60_000 }, async () => {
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
  });

  it('-prefix native session id and bad sessionId rejected synchronously before spawn', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-guard-');
    try {
      const driver = makeDriver(h);
      // Ids are harness-generated even though the throws happen before any spawn (h.spawns === 0).
      assert.throws(() => driver.startTurn({ runId: h.runId('run_o_g1'), sessionId: 'sess_ok', prompt: 'x', cwd: h.repoDir, env: h.env, resumeNativeSessionId: '-x' }), (e: unknown) => e instanceof InvalidSessionIdError && e.field === 'nativeSessionId');
      assert.throws(() => driver.startTurn({ runId: h.runId('run_o_g2'), sessionId: '-abc', prompt: 'x', cwd: h.repoDir, env: h.env }), (e: unknown) => e instanceof InvalidSessionIdError && e.field === 'sessionId');
      assert.equal(h.spawns.length, 0);
      assert.equal(h.supervisor.activeCount, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('signal abort before spawn -> aborted with no process', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-signal-');
    try {
      const driver = makeDriver(h);
      const ctl = new AbortController();
      ctl.abort(new Error('cancelled'));
      const handle = driver.startTurn({ runId: h.runId('run_o_sig'), sessionId: 'sess_osig', prompt: 'hi', cwd: h.repoDir, env: h.env, signal: ctl.signal });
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

  it('out-of-scope edits: real mounter subclass with forced verification failure -> failed error + outOfScopePaths', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-oos-');
    try {
      const stubMounter = new StubVerifyMounter(h.mounterOptions, {
        ok: false,
        mode: 'git',
        gitStatusClean: false,
        headChanged: false,
        changedPaths: ['evil.txt'],
        outOfScopePaths: ['evil.txt'],
        violations: [{ path: 'evil.txt', reason: 'outside_allow_paths', message: 'outside' }],
      });
      const driver = makeDriver(h, { mounter: stubMounter });
      const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] hi', { allowPaths: ['src'] });
      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.deepEqual(result.outOfScopePaths, ['evil.txt']);
      assert.ok(!events.some((e) => e.type === 'turn_completed'));
      assert.equal(firstOfType(events, 'turn_failed')!.reason, 'error');
    } finally {
      await h.cleanup();
    }
  });

  it('allow_paths post-turn: explicit allowPaths:[] happy turn has no outOfScopePaths; git stays clean', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-allowpaths-');
    try {
      const driver = makeDriver(h);
      const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] hi', { allowPaths: [] });
      assert.equal(result.status, 'completed');
      assert.equal(result.outOfScopePaths, undefined);
      assert.ok(!events.some((e) => e.type === 'turn_failed'));
      assert.equal(await checkGitClean(h.repoDir), true);
    } finally {
      await h.cleanup();
    }
  });

  it('probe: version 1.2.0; authStatus authenticated when isolated HOME auth.json exists', { timeout: 60_000 }, async () => {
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
  });
});

describe('F18 OpenCodeDriver — run fallback (forced and auto)', () => {
  it('mode:"run" forced: argv run --format json - , prompt via stdin; completed with usage', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-run-');
    try {
      const driver = makeDriver(h, { mode: 'run' });
      const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] echo me');
      assert.equal(result.status, 'completed');
      assert.equal(result.exitCode, 0);
      assert.equal(result.text, 'Hello from fake-opencode! Echo: echo me');
      assert.equal(result.stopReason, 'stop');
      assert.deepEqual(types(events), ['turn_started', 'text_delta', 'usage_updated', 'turn_completed']);
      assert.deepEqual(h.spawns[0]!.spec.args, ['run', '--format', 'json', '-']);
      assert.equal(h.spawns[0]!.spec.command, FAKE_OPENCODE);
      assert.equal(result.processRunId, result.runId);
      assert.equal(await checkGitClean(h.repoDir), true);
      assert.equal(h.supervisor.activeCount, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('mode:"run" resume: --session <id> recalls memory; argv asserted', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-run-resume-');
    try {
      const driver = makeDriver(h, { mode: 'run' });
      const t1 = await runTurn(driver, h, '[scenario:resume-memory] Remember token is OPEN-42', { sessionId: 'sess_ormem' });
      assert.equal(t1.result.status, 'completed');
      const id = t1.result.nativeSessionId!;
      const t2 = await runTurn(driver, h, '[scenario:resume-memory] recall', { sessionId: 'sess_ormem', resumeNativeSessionId: id });
      assert.equal(t2.result.status, 'completed');
      assert.equal(t2.result.nativeSessionId, id);
      assert.match(t2.result.text, /Recalled from session .*OPEN-42/);
      assert.deepEqual(h.spawns[1]!.spec.args, ['run', '--format', 'json', '--session', id, '-']);
      assert.equal(await checkGitClean(h.repoDir), true);
    } finally {
      await h.cleanup();
    }
  });

  it('mode:"run" opencode-no-step-finish -> completed with stopReason undefined; exit0-error -> failed exitCode 0; rate-limit -> rate_limited', { timeout: 60_000 }, async () => {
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
  });

  it('mode:"run" hang + abort -> aborted; malformed-jsonl giant text intact', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-run-hang-');
    try {
      const driver = makeDriver(h, { mode: 'run' });
      const handle = driver.startTurn({ runId: h.runId('run_o_runhang'), sessionId: 'sess_runhang', prompt: '[scenario:hang] wait', cwd: h.repoDir, env: h.env });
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
  });

  it('mode:"run" orphan-grandchild: natural exit reaps the detached grandchild (F6 contract); abort reaps it too', { timeout: 60_000 }, async () => {
    // Force Tier-2 subreaper explicitly: the F6 natural-exit reap contract is
    // guaranteed by the subreaper wrapper regardless of host auto-detection.
    const h = createLiveHarness('ad-m5-oc-run-orphan-', { backend: 'subreaper' });
    try {
      const driver = makeDriver(h, { mode: 'run' });
      const natural = await runTurn(driver, h, '[scenario:orphan-grandchild] spawn', { sessionId: 'sess_runorph1' });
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
      assert.equal(isPidAlive(pid), false, 'supervisor must reap the orphan grandchild after natural clean exit');

      // With delayMs the run turn hangs after the tool_use line; abort() -> SIGTERM -> subreaper reaps the grandchild.
      const env = { ...h.env, FAKE_CLI_SCENARIO: JSON.stringify({ scenario: 'orphan-grandchild', delayMs: 15_000, orphanTtlMs: 30_000 }) };
      const handle = driver.startTurn({ runId: h.runId('run_o_runorph2'), sessionId: 'sess_runorph2', prompt: 'spawn worker', cwd: h.repoDir, env });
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
  });

  it('auto-fallback: wrapper exiting 1 on serve -> run fallback completes', { timeout: 60_000 }, async () => {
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
const child = spawn(${JSON.stringify(fake)}, args, { stdio: 'inherit' });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
`,
        FAKE_OPENCODE,
      );
      const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: wrapper };
      const driver = makeDriver(h, { env });
      const { result } = await runTurn(driver, h, '[scenario:happy-chat] fallback please', { env });
      assert.equal(result.status, 'completed');
      assert.equal(result.text, 'Hello from fake-opencode! Echo: fallback please');
      assert.equal(h.spawns.length, 2);
      assert.deepEqual(h.spawns[0]!.spec.args, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
      assert.deepEqual(h.spawns[1]!.spec.args, ['run', '--format', 'json', '-']);
      assert.equal(await checkGitClean(h.repoDir), true);
      assert.equal(h.supervisor.activeCount, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('serve-only mode: serve exit 1 -> failed error, no fallback spawn', { timeout: 60_000 }, async () => {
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
  });
});

describe('F18 OpenCodeDriver — misc contracts', () => {
  it('M6 onProcessSpawned: serve reports <runId>_serve live; run mode reports runId; auto-fallback last call is durable; spawn failure never fires', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m6w1-oc-live-');
    try {
      // 1. Primary serve path: identity reported BEFORE the turn ends, with real log paths.
      const liveRunId = h.runId('run_o_live_id');
      const seen: Array<{ processRunId: string; logPath: string; stderrPath: string }> = [];
      let resultDone = false;
      const driver = makeDriver(h, {
        onProcessSpawned: (info) => {
          assert.equal(resultDone, false, 'onProcessSpawned must fire before the terminal result');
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
      assert.ok(seen[0]!.logPath.endsWith(`${liveRunId}_serve/agent.jsonl`));
      assert.equal(seen[0]!.logPath, result.logPath);
      assert.equal(seen[0]!.stderrPath, result.stderrPath);
      assert.ok(fs.existsSync(seen[0]!.logPath));

      // 2. Forced run mode: identity is the bare runId.
      const runRunId = h.runId('run_o_run_id');
      const runSeen: Array<{ processRunId: string; logPath: string; stderrPath: string }> = [];
      const runDriver = makeDriver(h, { mode: 'run', onProcessSpawned: (info) => runSeen.push(info) });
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
  });

  it('M6 onProcessSpawned: auto-fallback fires for BOTH spawns (serve then durable run); missing binary never fires', { timeout: 60_000 }, async () => {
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
const child = spawn(${JSON.stringify(fake)}, args, { stdio: 'inherit' });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
`,
        FAKE_OPENCODE,
      );
      const env = { ...h.env, AGENT_DELEGATE_OPENCODE_BIN: wrapper };
      const fbRunId = h.runId('run_o_fb_id');
      const seen: string[] = [];
      const driver = makeDriver(h, { env, onProcessSpawned: (info) => seen.push(info.processRunId) });
      const { result } = await runTurn(driver, h, '[scenario:happy-chat] fallback id', { runId: fbRunId, env });
      assert.equal(result.status, 'completed');
      assert.deepEqual(seen, [`${fbRunId}_serve`, fbRunId], 'serve attempt then durable run fallback — last wins');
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
      const failDriver = makeDriver(h, { supervisor: rejectingSupervisor, onProcessSpawned: (info) => failSeen.push(info.processRunId) });
      const fail = await runTurn(failDriver, h, 'hi');
      assert.equal(fail.result.status, 'failed');
      assert.deepEqual(failSeen, [], 'spawn failure must never report a live process');
    } finally {
      await h.cleanup();
    }
  });

  it('M6 T3-16 probe existence: nonexistent override → installed:false + executablePath:null + error; found override → real path', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m6w1-oc-probe-');
    try {
      const driver = makeDriver(h);
      const missing = path.join(h.tmp, 'no-such-opencode-override');
      const bad = await driver.probe({ binaryPath: missing, env: h.env, userHomeDir: h.home });
      assert.equal(bad.installed, false);
      assert.equal(bad.executablePath, null, 'a configured-but-nonexistent override must not be echoed as executablePath');
      assert.equal(bad.version, null);
      assert.ok(typeof bad.error === 'string' && bad.error.length > 0, 'error must be set');
      assert.ok(bad.error.includes('--version failed'), 'existing error wording preserved');

      const found = await driver.probe({ binaryPath: FAKE_OPENCODE, env: h.env, userHomeDir: h.home });
      assert.equal(found.installed, true);
      assert.equal(found.executablePath, FAKE_OPENCODE, 'a found override reports the real path');
      assert.equal(found.version, '1.2.0');
    } finally {
      await h.cleanup();
    }
  });

  it('resolvePermission unknown id rejects; disposeSession drains pending', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-m5-oc-misc-');
    try {
      const driver = makeDriver(h);
      await assert.rejects(driver.resolvePermission('perm_missing', 'allow_once' as PermissionDecision), /Unknown permission request/);
      const outcome = h.broker.requestApproval({ runId: h.runId('run_o_misc'), sessionId: 'sess_omisc', adapterId: 'opencode', toolName: 'bash', category: 'bash', description: 'x', command: 'ls' });
      assert.equal(h.broker.pendingCount(), 1);
      await driver.disposeSession('sess_omisc');
      assert.equal(h.broker.pendingCount(), 0);
      const settled = await outcome;
      assert.equal(settled.decision, 'deny');
      assert.equal(settled.expired, true);
    } finally {
      await h.cleanup();
    }
  });

  it('describeOpenCodeBinaryMissing and DriverFrameLog offsets are real', () => {
    assert.equal(describeOpenCodeBinaryMissing('opencode'), 'OpenCode binary not found: "opencode" (set AGENT_DELEGATE_OPENCODE_BIN)');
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
      const f1 = JSON.parse(readDriverFrame(p1)) as { seq: number; source: string; event: { type: string } };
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
      const frame = JSON.parse(readDriverFrame(p)) as { seq: number; source: string; observedAt: string; event: { type: string; properties: { sessionID: string } } };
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

  it('W2 R3 regression: DriverFrameLog.open EEXIST after client.start() disposes serve client, retires live secret, and emits turn_failed', { timeout: 60_000 }, async () => {
    const h = createLiveHarness('ad-w2-oc-framelog-eexist-');
    const liveSecrets = new LiveSecretRegistry();
    try {
      const blockedRunId = h.runId('run_o_eexist');
      fs.mkdirSync(h.paths.logsDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(h.paths.logsDir, blockedRunId), 'blocker', 'utf8');

      const driver = makeDriver(h, { liveSecrets, mode: 'serve' });
      const { events, result } = await runTurn(driver, h, '[scenario:happy-chat] blocked frame log', {
        runId: blockedRunId,
      });

      assert.equal(result.status, 'failed');
      assert.equal(result.failureReason, 'error');
      assert.match(result.errorMessage ?? '', /EEXIST|already exists/i);
      const failed = firstOfType(events, 'turn_failed');
      assert.ok(failed !== undefined, 'turn_failed event must be emitted');
      assert.equal(failed.reason, 'error');
      assert.ok(!events.some((e) => e.type === 'turn_completed'));
      assert.equal(h.spawns.length, 1, 'opencode serve must have been spawned before DriverFrameLog.open');
      assert.equal(liveSecrets.size, 0, 'serve password must be retired via client.dispose()');
      assert.deepEqual(liveSecrets.list(), []);
      assert.equal(h.supervisor.activeCount, 0, 'spawned serve child must be stopped and reaped');
    } finally {
      await h.cleanup();
    }
  });
});