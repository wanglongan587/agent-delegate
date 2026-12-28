import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  assertCleanCliResult,
  assertMonotonicEnvelopes,
  createSuiteDaemon,
  createTestWorld,
  eventually,
  runCli,
  seedEventsBatch,
  sleep,
  startDaemon,
  withFreshDaemon,
} from '../harness/index.mjs';

async function launchDriverRun(
  daemon,
  { adapterId = 'claude-code', prompt, cwd, trustMode = 'full_trust' },
) {
  const body = { adapterId, prompt, cwd, trustMode };
  let res = await daemon.http.startDriverRun(body);
  if (res.status === 400 && /adapter\b/i.test(res.text) && !/adapterId/i.test(res.text)) {
    res = await daemon.http.startDriverRun({ adapter: adapterId, prompt, cwd, trustMode });
  }
  assert.equal([200, 201, 202].includes(res.status), true, `startDriverRun failed: ${res.text}`);
  return { runId: res.json?.runId ?? res.json?.id, json: res.json };
}

describe('[T2] Security Attacks, WS Policy Close (1008), Replay Edges & CLI Negative Tests (F9-F12)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't2-f09-f12' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T2][F9] HTTP Perimeter Security Attacks (401 Bearer & 403 DNS Rebinding / CSRF)', () => {
    it('[T2][F9] F9-T2-01: rejects missing, Basic, empty Bearer, or scheme-less Authorization headers with 401 and leaks zero secret', async () => {
      const { daemon } = suiteCtl;
      const realToken = daemon.readToken();

      const cases = [
        { label: 'missing header', opts: { omitAuth: true } },
        { label: 'Basic scheme', opts: { authorizationHeader: 'Basic dXNlcjpwYXNz' } },
        { label: 'empty Bearer', opts: { authorizationHeader: 'Bearer ' } },
        { label: 'raw token without Bearer', opts: { authorizationHeader: realToken } },
      ];

      for (const c of cases) {
        const res = await daemon.http.getHealth(c.opts);
        assert.equal(
          res.status,
          401,
          `Expected 401 for ${c.label}, got ${res.status}: ${res.text}`,
        );
        assert.equal(
          res.text.includes(realToken),
          false,
          `Secret leaked in 401 body for ${c.label}`,
        );
        assert.equal(
          JSON.stringify(res.headers).includes(realToken),
          false,
          `Secret leaked in 401 headers for ${c.label}`,
        );
      }
    });

    it('[T2][F9] F9-T2-02: rejects 1-char, 63-char, 8 KiB, and flipped-nibble Bearer tokens with 401 (zero timingSafeEqual 500 RangeError)', async () => {
      const { daemon } = suiteCtl;
      const realToken = daemon.readToken();
      const lastChar = realToken[63].toLowerCase();
      const flippedToken = realToken.slice(0, 63) + (lastChar === '0' ? '1' : '0');

      const badTokens = ['x', realToken.slice(0, 63), 'a'.repeat(8192), flippedToken];

      for (const tok of badTokens) {
        const res = await daemon.http.getHealth({ token: tok });
        assert.equal(
          res.status,
          401,
          `Expected 401 for token len=${tok.length}, got ${res.status} (must check byteLength before timingSafeEqual!)`,
        );
      }
    });

    it('[T2][F9] F9-T2-03: blocks DNS rebinding via spoofed Host header with 403 Forbidden even when valid Bearer token is attached', async () => {
      const { daemon } = suiteCtl;
      const spoofedHosts = [
        'attacker.com',
        `attacker.com:${daemon.port}`,
        `127.0.0.1.evil.test:${daemon.port}`,
        `127.0.0.1:${daemon.port === 65535 ? 65534 : daemon.port + 1}`,
      ];

      for (const evilHost of spoofedHosts) {
        const res = await daemon.http.getHealth({
          hostHeader: evilHost,
          token: daemon.readToken(),
        });
        assert.equal(
          res.status,
          403,
          `Expected 403 Forbidden for spoofed Host "${evilHost}" (even with valid Bearer), got ${res.status}`,
        );
      }
    });

    it('[T2][F9] F9-T2-04: blocks cross-origin CSRF (evil Origin, subdomain spoof, wrong port) with 403 Forbidden', async () => {
      const { daemon } = suiteCtl;
      const wrongPort = daemon.port === 65535 ? 65534 : daemon.port + 1;
      const evilOrigins = [
        'https://evil.example',
        `http://localhost.evil.example:${daemon.port}`,
        `http://127.0.0.1:${wrongPort}`,
      ];

      for (const evilOrigin of evilOrigins) {
        const getRes = await daemon.http.getHealth({
          originHeader: evilOrigin,
          token: daemon.readToken(),
        });
        assert.equal(getRes.status, 403, `Expected 403 GET /api/health for Origin "${evilOrigin}"`);

        const postRes = await daemon.http.scanDoctor({
          originHeader: evilOrigin,
          token: daemon.readToken(),
        });
        assert.equal(
          postRes.status,
          403,
          `Expected 403 POST /api/doctor/scan for Origin "${evilOrigin}"`,
        );
      }
    });

    it('[T2][F9] F9-T2-05: blocks sandboxed iframe / data-URI Origin: null CSRF requests with 403 Forbidden', async () => {
      const { daemon } = suiteCtl;

      const resHealth = await daemon.http.getHealth({
        originHeader: 'null',
        token: daemon.readToken(),
      });
      assert.equal(
        resHealth.status,
        403,
        'Origin: null must be rejected with 403 on GET /api/health',
      );

      const resRun = await daemon.http.startDriverRun(
        { adapterId: 'pi', prompt: 'csrf attempt', cwd: '/tmp' },
        { originHeader: 'null', token: daemon.readToken() },
      );
      assert.equal(
        resRun.status,
        403,
        'Origin: null must be rejected with 403 on POST /api/driver-runs',
      );
    });

    it('[T2][F9] F9-T2-06: rejects master daemon_token and unauthenticated requests on session-scoped /mcp endpoint (401/403)', async () => {
      const { daemon } = suiteCtl;
      const rpcPayload = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

      const withMasterToken = await daemon.http.mcpRequest('POST', rpcPayload, {
        sessionToken: daemon.readToken(),
      });
      assert.equal(
        [401, 403].includes(withMasterToken.status),
        true,
        `Master daemon_token must NOT be accepted on session-scoped /mcp (got ${withMasterToken.status})`,
      );

      const withoutAuth = await daemon.http.mcpRequest('POST', rpcPayload, {
        omitAuth: true,
      });
      assert.equal(
        [401, 403].includes(withoutAuth.status),
        true,
        `Unauthenticated /mcp request must return 401 or 403 (got ${withoutAuth.status})`,
      );
    });
  });

  describe('[T2][F10] WebSocket Upgrade Perimeter & First-Frame 1008 Policy Enforcement', () => {
    it('[T2][F10] F10-T2-01: rejects WS Upgrade with evil Origin, Origin: null, or spoofed Host with pre-upgrade HTTP 403', async () => {
      const { daemon } = suiteCtl;

      const evilOriginWs = await daemon.connectWs({
        originHeader: 'https://evil.example',
        token: daemon.readToken(),
      });
      assert.equal(evilOriginWs.upgraded, false);
      assert.equal(evilOriginWs.status, 403);

      const nullOriginWs = await daemon.connectWs({
        originHeader: 'null',
        token: daemon.readToken(),
      });
      assert.equal(nullOriginWs.upgraded, false);
      assert.equal(nullOriginWs.status, 403);

      const spoofHostWs = await daemon.connectWs({
        hostHeader: `attacker.com:${daemon.port}`,
        token: daemon.readToken(),
      });
      assert.equal(spoofHostWs.upgraded, false);
      assert.equal(spoofHostWs.status, 403);
    });

    it('[T2][F10] F10-T2-02: rejects WS Upgrade carrying invalid Bearer or Basic Authorization header with pre-upgrade HTTP 401', async () => {
      const { daemon } = suiteCtl;

      const badBearer = await daemon.connectWs({
        token: 'wrong-bearer-token',
      });
      assert.equal(badBearer.upgraded, false);
      assert.equal(badBearer.status, 401);

      const basicAuth = await daemon.connectWs({
        authorizationHeader: 'Basic Zm9vOmJhcg==',
      });
      assert.equal(basicAuth.upgraded, false);
      assert.equal(basicAuth.status, 401);
    });

    it('[T2][F10] F10-T2-03: closes Browser WS with RFC6455 code 1008 when First-Frame token is wrong or wrong-length', async () => {
      const { daemon } = suiteCtl;

      for (const badTok of ['0'.repeat(64), 'short']) {
        const ws = await daemon.connectWs({ omitAuth: true });
        assert.equal(ws.upgraded, true);
        ws.sendJson({ type: 'auth', token: badTok });
        const closed = await ws.waitForClose(4000);
        assert.equal(
          closed.code,
          1008,
          `Expected WS close 1008 for bad token len=${badTok.length}, got ${closed.code}`,
        );
        const gotAuthenticated = ws.frames.some((f) => f.json?.type === 'authenticated');
        assert.equal(gotAuthenticated, false, 'Must NEVER emit authenticated on invalid token');
      }
    });

    it('[T2][F10] F10-T2-04: closes Browser WS with RFC6455 code 1008 when first frame is subscribe or ping instead of auth', async () => {
      const { daemon } = suiteCtl;

      for (const firstFrame of [{ type: 'subscribe', after_seq: 0 }, { type: 'ping' }]) {
        const ws = await daemon.connectWs({ omitAuth: true });
        assert.equal(ws.upgraded, true);
        ws.sendJson(firstFrame);
        const closed = await ws.waitForClose(4000);
        assert.equal(
          closed.code,
          1008,
          `Expected WS close 1008 on non-auth first frame ${JSON.stringify(firstFrame)}, got ${closed.code}`,
        );
        const leakedEvents = ws.frames.filter((f) => f.json?.type === 'event');
        assert.equal(leakedEvents.length, 0);
      }
    });

    it('[T2][F10] F10-T2-05: closes Browser WS with RFC6455 code 1008 on malformed JSON or non-string token first frame', async () => {
      const { daemon } = suiteCtl;

      const wsBadJson = await daemon.connectWs({ omitAuth: true });
      assert.equal(wsBadJson.upgraded, true);
      wsBadJson.sendRaw('{not_valid_json');
      const close1 = await wsBadJson.waitForClose(4000);
      assert.equal(close1.code, 1008);

      const wsBadSchema = await daemon.connectWs({ omitAuth: true });
      assert.equal(wsBadSchema.upgraded, true);
      wsBadSchema.sendJson({ type: 'auth', token: 12345 });
      const close2 = await wsBadSchema.waitForClose(4000);
      assert.equal(close2.code, 1008);

      const health = await daemon.http.getHealth();
      assert.equal(health.status, 200, 'Daemon must remain healthy after malformed WS frames');
    });

    it('[T2][F10] F10-T2-06: closes idle unauthenticated Browser WS automatically with code 1008 after ~5000ms auth timeout', async () => {
      const { daemon } = suiteCtl;
      const wsIdle = await daemon.connectWs({ omitAuth: true });
      assert.equal(wsIdle.upgraded, true);

      const closeInfo = await wsIdle.waitForClose(7500);
      assert.equal(
        closeInfo.code,
        1008,
        `Expected WS close code 1008 on auth timeout, got ${closeInfo.code}`,
      );
      assert.ok(
        closeInfo.elapsedMs >= 4400 && closeInfo.elapsedMs <= 6800,
        `Expected ~5000ms auth timeout window, got ${closeInfo.elapsedMs}ms`,
      );
    });
  });

  describe('[T2][F11] Truncated Replay, Future Cursor Resync, Invalid Cursors & Backpressure', () => {
    it('[T2][F11] F11-T2-01: emits replay_truncated before remaining replay when historical prefix rows were purged', async () => {
      await withFreshDaemon({ label: 'f11-truncated' }, async (daemon1, world) => {
        await daemon1.stop();

        const db = daemon1.openDb({ readOnly: false });
        seedEventsBatch(db, 20, { eventType: 'test.ring' });
        db.prepare('DELETE FROM events_log WHERE seq_id <= 10').run();
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const ws = await daemon2.connectWs({ path: '/ws?after_seq=4' });
          try {
            const replay = await ws.collectUntilReplayComplete(5000);
            assert.ok(
              replay.truncatedFrame,
              'Expected replay_truncated frame when after_seq=4 < earliest=11',
            );
            assert.equal(replay.truncatedFrame.requested_after_seq, 4);
            assert.equal(replay.truncatedFrame.earliest_seq_id, 11);
            assert.equal(replay.truncatedFrame.latest_seq_id, 20);

            assert.equal(replay.events.length, 10);
            assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: 11 });
            assert.equal(replay.replayCompleteFrame.through_seq_id, 20);
          } finally {
            await ws.close();
          }
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T2][F11] F11-T2-02: resyncs future after_seq (> latestSeqId) without stalling subsequent live event delivery', async () => {
      await withFreshDaemon({ label: 'f11-future-seq' }, async (daemon1, world) => {
        await daemon1.stop();
        const db = daemon1.openDb({ readOnly: false });
        seedEventsBatch(db, 5, { eventType: 'test.initial' });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const ws = await daemon2.connectWs({ path: '/ws?after_seq=9999' });
          try {
            const replay = await ws.collectUntilReplayComplete(5000);
            assert.equal(replay.authenticatedFrame?.latest_seq_id, 5);
            assert.equal(replay.events.length, 0);
            assert.equal(replay.replayCompleteFrame?.through_seq_id, 5);

            // Publish live event 6 -> cursor must be clamped to 5 so event 6 IS delivered!
            const repo = world.createGitRepo();
            const run = await launchDriverRun(daemon2, {
              adapterId: 'pi',
              prompt: '[scenario:happy-chat] verify live seq 6 delivered',
              cwd: repo.repoDir,
            });
            const liveEvt = await ws.waitForFrame((m) => m?.type === 'event', 6000);
            assert.equal(
              liveEvt.json.event.seq_id,
              6,
              'Future after_seq must clamp cursor to latestSeqId so new live events are not dropped',
            );
            await eventually(async () => {
              const r = await daemon2.http.getDriverRun(run.runId);
              return r.json?.status === 'completed';
            });
          } finally {
            await ws.close();
          }
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T2][F11] F11-T2-03: rejects negative, NaN, float, or non-numeric after_seq and invalid limit on HTTP and WS', async () => {
      const { daemon } = suiteCtl;

      for (const badQuery of [
        'after_seq=-1',
        'after_seq=NaN',
        'after_seq=1.5',
        'after_seq=abc',
        'limit=0',
        'limit=-10',
        'limit=abc',
      ]) {
        const res = await daemon.http.getEvents({ rawQuery: badQuery });
        assert.equal(
          res.status,
          400,
          `Expected 400 on GET /api/events?${badQuery}, got ${res.status}`,
        );
      }

      for (const badSub of [
        { type: 'subscribe', after_seq: -1 },
        { type: 'subscribe', after_seq: 'abc' },
        { type: 'subscribe', after_seq: 2.5 },
      ]) {
        const ws = await daemon.connectWs();
        assert.equal(ws.upgraded, true);
        await ws.nextFrame(3000); // authenticated
        ws.sendJson(badSub);
        // Must either receive an error frame and/or close with 1008
        const pClose = ws.waitForClose(3000).then((c) => ({ kind: 'close', code: c.code }));
        const pErr = ws
          .waitForFrame((m) => m?.type === 'error', 3000)
          .then(
            (f) => ({ kind: 'error', frame: f.json }),
            (err) => (err?.closeCode !== undefined ? pClose : Promise.reject(err)),
          );
        pClose.catch(() => {});
        pErr.catch(() => {});
        const outcome = await Promise.race([pClose, pErr]);
        if (outcome.kind === 'close') {
          assert.equal(outcome.code, 1008);
        } else {
          assert.equal(outcome.frame.type, 'error');
        }
        await ws.close();
      }
    });

    it('[T2][F11] F11-T2-04: isolates paused slow TCP WS consumer so fast WS subscribers receive 100% of burst without stalling', async () => {
      await withFreshDaemon({ label: 'f11-slow-consumer' }, async (daemon, world) => {
        const heavyBurstStub = world.writeCliStub(
          'heavy-burst-claude',
          `#!/usr/bin/env node
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
process.stdin.resume();
const pad = 'P'.repeat(1600);
const writeAll = async () => {
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-heavy', model: 'claude-sonnet-4-5' }) + '\\n');
  for (let i = 0; i < 600; i += 1) {
    const line = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: i + ':' + pad }] },
    }) + '\\n';
    if (!process.stdout.write(line)) {
      await new Promise((r) => process.stdout.once('drain', r));
    }
  }
  // Flush the tail explicitly, then exit FROM the callback: on a pipe, process.stdout is
  // asynchronous, so an immediate process.exit(0) discards whatever is still queued (measured
  // 11.8-62 KB of this burst), losing the result frame and failing the run with a truthful
  // "exited with code 0 without a result frame". No assertion changes; only the write is now
  // sequenced before exit.
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-heavy', result: 'done' }) + '\\n', () => {
    process.exit(0);
  });
};
writeAll();
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: heavyBurstStub } });
        try {
          const startSeq = await d2.latestSeqId();
          const fastClient = await d2.connectWs({ path: `/ws?after_seq=${startSeq}` });
          const slowClient = await d2.connectWs({ path: `/ws?after_seq=${startSeq}` });

          try {
            await fastClient.collectUntilReplayComplete(4000);
            await slowClient.collectUntilReplayComplete(4000);

            // Pause TCP reads on slowClient to induce kernel/socket backpressure
            slowClient.pauseSocket();

            const repo = world.createGitRepo();
            const { runId } = await launchDriverRun(d2, {
              adapterId: 'claude-code',
              prompt: 'burst 600 ~1.6KB frames (~1MB+) with paused slow consumer',
              cwd: repo.repoDir,
            });

            await eventually(
              async () => {
                const r = await d2.http.getDriverRun(runId);
                return r.json?.status === 'completed';
              },
              { timeoutMs: 15_000 },
            );

            const health = await d2.http.getHealth();
            assert.equal(
              health.status,
              200,
              'GET /api/health must stay responsive under slow WS consumer',
            );
            const finalSeq = health.json.latestSeqId;
            assert.ok(finalSeq >= startSeq + 600);

            const fastEvents = fastClient.frames
              .filter((f) => f.json?.type === 'event')
              .map((f) => f.json.event);
            while (fastEvents.length === 0 || fastEvents[fastEvents.length - 1].seq_id < finalSeq) {
              const f = await fastClient.waitForFrame((m) => m?.type === 'event', 8000);
              fastEvents.push(f.json.event);
            }
            assert.equal(fastEvents.length, finalSeq - startSeq);
            assertMonotonicEnvelopes(fastEvents, { expectedFirstSeq: startSeq + 1 });
          } finally {
            slowClient.destroy();
            await fastClient.close();
          }
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T2][F11] F11-T2-05: survives 10 abrupt TCP socket.destroy() resets mid-replay of 1,500 events without leaking or crashing', async () => {
      await withFreshDaemon({ label: 'f11-abrupt-rst' }, async (daemon1, world) => {
        await daemon1.stop();
        const db = daemon1.openDb({ readOnly: false });
        seedEventsBatch(db, 1500, { eventType: 'test.rst_replay' });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const clients = await Promise.all(
            Array.from({ length: 10 }, () => daemon2.connectWs({ path: '/ws?after_seq=0' })),
          );
          for (const c of clients) {
            c.destroy();
          }
          await sleep(150);

          const survivor = await daemon2.connectWs({ path: '/ws?after_seq=0' });
          try {
            const replay = await survivor.collectUntilReplayComplete(12_000);
            assert.equal(replay.events.length, 1500);
            assert.equal(replay.replayCompleteFrame.through_seq_id, 1500);
          } finally {
            await survivor.close();
          }
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T2][F11] F11-T2-06: enforces an upper page limit bound on GET /api/events?limit=999999', async () => {
      await withFreshDaemon({ label: 'f11-limit-cap' }, async (daemon1, world) => {
        await daemon1.stop();
        const db = daemon1.openDb({ readOnly: false });
        try {
          seedEventsBatch(db, 5500, { eventType: 'test.cap' });
        } finally {
          db.close();
        }

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const res = await daemon2.http.getEvents({ afterSeq: 0, limit: 999999 });
          assert.equal(
            res.status === 200 || res.status === 400,
            true,
            `Expected 200 (clamped) or 400 (out-of-range), got ${res.status}`,
          );
          if (res.status === 200) {
            assert.ok(
              Array.isArray(res.json?.events) &&
                res.json.events.length > 0 &&
                res.json.events.length <= 5000,
              `Expected clamped page size in 1..5000 (MAX_EVENTS_PAGE_LIMIT), got ${res.json?.events?.length}`,
            );
          }
        } finally {
          await daemon2.stop();
        }
      });
    });
  });

  describe('[T2][F12] Thin CLI Idempotency, Stale daemon.json Recovery, Token Mismatch & Flag Errors', () => {
    it('[T2][F12] F12-T2-01: reuses healthy running daemon idempotently when daemon start is called twice', async () => {
      const world = createTestWorld({ label: 'f12-idempotent-start' });
      try {
        const first = await runCli(
          ['daemon', 'start', '--port', '0', '--state-dir', world.stateDir, '--json'],
          { omitStateDirFlag: true, env: { HOME: world.fakeHome }, tracker: world.tracker },
        );
        assertCleanCliResult(first, { expectedExit: 0 });
        const pid1 = Number(first.json.pid);
        const port1 = Number(first.json.port);
        world.tracker.trackPid(pid1, null, 'idempotent-bg-daemon');

        const second = await runCli(
          ['daemon', 'start', '--port', '0', '--state-dir', world.stateDir, '--json'],
          { omitStateDirFlag: true, env: { HOME: world.fakeHome }, tracker: world.tracker },
        );
        assertCleanCliResult(second, { expectedExit: 0 });
        assert.equal(
          Number(second.json.pid),
          pid1,
          'Second daemon start must reuse existing healthy daemon PID',
        );
        assert.equal(
          Number(second.json.port),
          port1,
          'Second daemon start must reuse existing healthy daemon port',
        );

        await runCli(['daemon', 'stop', '--state-dir', world.stateDir, '--json'], {
          omitStateDirFlag: true,
          env: { HOME: world.fakeHome },
          tracker: world.tracker,
        });
      } finally {
        await world.cleanup();
      }
    });

    it('[T2][F12] F12-T2-02: detects stale daemon.json (dead PID) in health/status and recovers cleanly on daemon start', async () => {
      const world = createTestWorld({ label: 'f12-stale-json', preCreateStateDir: true });
      try {
        fs.writeFileSync(path.join(world.stateDir, 'daemon_token'), `${'a'.repeat(64)}\n`, {
          mode: 0o600,
        });
        fs.writeFileSync(
          path.join(world.stateDir, 'daemon.json'),
          JSON.stringify({
            pid: 999998,
            host: '127.0.0.1',
            port: 65431,
            startedAt: '2026-11-26T00:00:00.000Z',
            version: '0.1.0',
          }),
          { mode: 0o600 },
        );

        const healthStale = await runCli(['health', '--state-dir', world.stateDir, '--json'], {
          omitStateDirFlag: true,
          env: { HOME: world.fakeHome },
          tracker: world.tracker,
        });
        assert.notEqual(
          healthStale.exitCode,
          0,
          'health against stale dead daemon.json must exit non-zero',
        );
        assert.equal(healthStale.stderr.includes('ExperimentalWarning'), false);

        const statusStale = await runCli(
          ['daemon', 'status', '--state-dir', world.stateDir, '--json'],
          {
            omitStateDirFlag: true,
            env: { HOME: world.fakeHome },
            tracker: world.tracker,
          },
        );
        assert.equal(statusStale.stderr.includes('ExperimentalWarning'), false);
        if (statusStale.json) {
          assert.equal(statusStale.json.running, false);
        } else {
          assert.notEqual(statusStale.exitCode, 0);
        }

        const recovered = await runCli(
          ['daemon', 'start', '--port', '0', '--state-dir', world.stateDir, '--json'],
          { omitStateDirFlag: true, env: { HOME: world.fakeHome }, tracker: world.tracker },
        );
        assertCleanCliResult(recovered, { expectedExit: 0 });
        const newPid = Number(recovered.json.pid);
        assert.ok(newPid > 0 && newPid !== 999998);
        world.tracker.trackPid(newPid, null, 'recovered-bg-daemon');

        await runCli(['daemon', 'stop', '--state-dir', world.stateDir, '--json'], {
          omitStateDirFlag: true,
          env: { HOME: world.fakeHome },
          tracker: world.tracker,
        });
      } finally {
        await world.cleanup();
      }
    });

    it('[T2][F12] F12-T2-03: exits non-zero without hanging when on-disk daemon_token mismatches running daemon', async () => {
      await withFreshDaemon({ label: 'f12-token-mismatch' }, async (daemon) => {
        const tokenPath = path.join(daemon.stateDir, 'daemon_token');
        fs.writeFileSync(tokenPath, `${'f'.repeat(64)}\n`, { mode: 0o600 });

        const badHealth = await daemon.runCli(['health'], { timeoutMs: 6000 });
        assert.equal(badHealth.timedOut, false);
        assert.notEqual(badHealth.exitCode, 0);
        assert.equal(badHealth.stderr.includes('ExperimentalWarning'), false);

        const badWatch = await daemon.runCli(['events', 'watch', '--replay-only'], {
          timeoutMs: 6000,
        });
        assert.equal(badWatch.timedOut, false);
        assert.notEqual(badWatch.exitCode, 0);
        assert.equal(badWatch.stderr.includes('ExperimentalWarning'), false);
      });
    });

    it('[T2][F12] F12-T2-04: overrides AGENT_DELEGATE_STATE_DIR env var when --state-dir CLI flag is supplied', async () => {
      await withFreshDaemon({ label: 'f12-dir-override' }, async (daemonB) => {
        const res = await runCli(['health', '--state-dir', daemonB.stateDir, '--json'], {
          omitStateDirFlag: true,
          env: {
            AGENT_DELEGATE_STATE_DIR: suiteCtl.daemon.stateDir,
          },
          tracker: suiteCtl.world.tracker,
        });
        assertCleanCliResult(res, { expectedExit: 0 });
        assert.equal(res.json.pid, daemonB.pid);
        assert.notEqual(res.json.pid, suiteCtl.daemon.pid);
      });
    });

    it('[T2][F12] F12-T2-05: exits 0 promptly without hanging on events watch --after-seq 0 --replay-only when DB is empty', async () => {
      await withFreshDaemon({ label: 'f12-empty-replay' }, async (daemon) => {
        const latest = await daemon.latestSeqId();
        assert.equal(latest, 0);

        const res = await daemon.runCli(
          ['events', 'watch', '--after-seq', '0', '--replay-only', '--json'],
          { timeoutMs: 5000 },
        );
        assert.equal(res.timedOut, false, 'events watch --replay-only on empty DB must not hang');
        assertCleanCliResult(res, { expectedExit: 0 });
        assert.equal(res.stdout.trim(), '');
      });
    });

    it('[T2][F12] F12-T2-06: fails fast with non-zero exit and zero ExperimentalWarning on invalid subcommands or flags', async () => {
      const invalidInvocations = [
        ['unknown-subcommand-xyz'],
        ['events', 'watch', '--after-seq', '-5'],
        ['events', 'watch', '--limit', '0'],
        ['approve', 'req-1', '--decision', 'invalid_choice'],
      ];

      for (const args of invalidInvocations) {
        const res = await suiteCtl.daemon.runCli(args, { timeoutMs: 5000 });
        assert.equal(res.timedOut, false, `CLI hung on invalid args: ${args.join(' ')}`);
        assert.notEqual(
          res.exitCode,
          0,
          `Expected non-zero exit for invalid args: ${args.join(' ')}`,
        );
        assert.equal(
          res.stderr.includes('ExperimentalWarning'),
          false,
          `ExperimentalWarning leaked on invalid CLI args ${args.join(' ')}: ${res.stderr}`,
        );
        assert.ok(
          res.stderr.trim().length > 0 || res.stdout.trim().length > 0,
          `Expected concise error/usage message for ${args.join(' ')}`,
        );
      }
    });
  });
});
