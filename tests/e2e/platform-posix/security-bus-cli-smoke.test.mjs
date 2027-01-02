import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  assertCleanCliResult,
  assertMode,
  assertMonotonicEnvelopes,
  createSuiteDaemon,
  createTestWorld,
  eventually,
  isProcessFullyReaped,
  runCli,
  seedEventsBatch,
  sleep,
  spawnCli,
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

async function waitForRunCompleted(daemon, runId, timeoutMs = 12_000) {
  await eventually(
    async () => {
      const r = await daemon.http.getDriverRun(runId);
      return r.status === 200 && r.json?.status === 'completed';
    },
    { timeoutMs, message: `Run ${runId} did not complete` },
  );
}

describe('[T1] Loopback HTTP Security, WS First-Frame Auth, Monotonic Replay Bus & Thin CLI (F9-F12)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't1-f09-f12' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T1][F9] Loopback HTTP Security (Bearer + Host + Origin)', () => {
    it('[T1][F9] F9-T1-01: binds 127.0.0.1:<port> and writes 0600 daemon_token (64-hex) & daemon.json inside 0700 stateDir', () => {
      const { daemon } = suiteCtl;
      assertMode(daemon.stateDir, 0o700, 'stateDir');
      assertMode(path.join(daemon.stateDir, 'daemon_token'), 0o600, 'daemon_token');
      assertMode(path.join(daemon.stateDir, 'daemon.json'), 0o600, 'daemon.json');

      const token = daemon.readToken();
      assert.match(token, /^[0-9a-f]{64}$/i);

      const meta = daemon.readDaemonJson();
      assert.equal(meta.host, '127.0.0.1');
      assert.equal(meta.port, daemon.port);
      assert.ok(meta.port > 0);
      assert.equal(meta.pid, daemon.pid);
    });

    it('[T1][F9] F9-T1-02: accepts Origin-less CLI HTTP request with valid Host: 127.0.0.1:<port> and Bearer token (200)', async () => {
      const { daemon } = suiteCtl;
      const res = await daemon.http.getHealth({
        hostHeader: `127.0.0.1:${daemon.port}`,
        originHeader: null,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.pid, daemon.pid);
      assert.equal(res.json.sqliteWal, true);
      assert.equal(typeof res.json.uptimeMs, 'number');
      assert.equal(typeof res.json.supervisorBackend, 'string');
      assert.equal(typeof res.json.latestSeqId, 'number');
    });

    it('[T1][F9] F9-T1-03: accepts same-origin browser HTTP request (Origin: http://127.0.0.1:<port>) with valid Bearer (200)', async () => {
      const { daemon } = suiteCtl;
      const res = await daemon.http.getHealth({
        hostHeader: `127.0.0.1:${daemon.port}`,
        originHeader: `http://127.0.0.1:${daemon.port}`,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
    });

    it('[T1][F9] F9-T1-04: accepts localhost alias (Host: localhost:<port> & Origin: http://localhost:<port>) with valid Bearer (200)', async () => {
      const { daemon } = suiteCtl;
      const res = await daemon.http.getEvents({
        afterSeq: 0,
        limit: 10,
        hostHeader: `localhost:${daemon.port}`,
        originHeader: `http://localhost:${daemon.port}`,
      });
      assert.equal(res.status, 200);
      assert.equal(Array.isArray(res.json.events), true);
      assert.equal(typeof res.json.latestSeqId, 'number');
    });

    it('[T1][F9] F9-T1-05: reuses persisted daemon_token across daemon restarts and authenticates existing clients', async () => {
      await withFreshDaemon({ label: 'f9-token-persist' }, async (daemon1, world) => {
        const token1 = daemon1.readToken();
        await daemon1.stop();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const token2 = daemon2.readToken();
          assert.equal(token2, token1);
          assertMode(
            path.join(daemon2.stateDir, 'daemon_token'),
            0o600,
            'daemon_token after restart',
          );

          const health = await daemon2.http.getHealth({ token: token1 });
          assert.equal(health.status, 200);
          assert.equal(health.json.ok, true);
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T1][F9] F9-T1-06: hardens permissive 0644 daemon_token and 0755 stateDir modes on startup before serving', async () => {
      await withFreshDaemon({ label: 'f9-harden-perms' }, async (daemon1, world) => {
        const token1 = daemon1.readToken();
        await daemon1.stop();

        fs.chmodSync(daemon1.stateDir, 0o755);
        fs.chmodSync(path.join(daemon1.stateDir, 'daemon_token'), 0o644);

        let daemon2 = null;
        try {
          try {
            daemon2 = await startDaemon({
              stateDir: daemon1.stateDir,
              fakeHome: world.fakeHome,
              tracker: world.tracker,
            });
          } catch (err) {
            // Ambiguity Guard #4: refusing startup on exposed 0644 secret is also valid security behavior
            assert.equal(
              Boolean(err?.isMissingEntrypoint),
              false,
              `Daemon entrypoint missing: ${err?.message}`,
            );
            assert.equal(
              Boolean(err?.timedOut),
              false,
              `Daemon timed out instead of rejecting loose permissions: ${err?.message}`,
            );
            assert.equal(
              Number.isInteger(err?.exitCode) && err.exitCode !== 0,
              true,
              `Expected non-zero integer exitCode on loose permissions, got ${String(err?.exitCode)}`,
            );
            assert.doesNotMatch(
              String(err?.stderr || ''),
              /Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError/,
              `Unexpected module/syntax load error: ${err?.stderr}`,
            );
            return;
          }

          assertMode(daemon2.stateDir, 0o700, 'hardened stateDir');
          assertMode(path.join(daemon2.stateDir, 'daemon_token'), 0o600, 'hardened daemon_token');
          assertMode(path.join(daemon2.stateDir, 'daemon.json'), 0o600, 'hardened daemon.json');
          assert.equal(daemon2.readToken(), token1);
        } finally {
          if (daemon2) await daemon2.stop();
        }
      });
    });
  });

  describe('[T1][F10] WebSocket Upgrade & Browser First-Frame Auth (/ws)', () => {
    it('[T1][F10] F10-T1-01: authenticates CLI/Node WS Upgrade immediately via Authorization: Bearer header and stays open >5s', async () => {
      const { daemon } = suiteCtl;
      const ws = await daemon.connectWs({
        originHeader: null,
      });
      try {
        assert.equal(ws.upgraded, true);
        const first = await ws.nextFrame(3000);
        assert.equal(first.json?.type, 'authenticated');
        assert.equal(typeof first.json?.latest_seq_id, 'number');

        await sleep(5250);
        assert.equal(
          ws.isClosed(),
          false,
          'Header-authenticated WS must NOT be closed by 5000ms first-frame timer',
        );
        ws.sendJson({ type: 'ping' });
        const pong = await ws.waitForFrame((m) => m?.type === 'pong', 2000);
        assert.equal(pong.json.type, 'pong');
      } finally {
        await ws.close();
      }
    });

    it('[T1][F10] F10-T1-02: authenticates Browser WS client via First-Frame { type: "auth", token } and cancels 5000ms timeout', async () => {
      const { daemon } = suiteCtl;
      const ws = await daemon.connectWs({
        omitAuth: true,
        originHeader: `http://127.0.0.1:${daemon.port}`,
      });
      try {
        assert.equal(ws.upgraded, true);
        ws.sendJson({ type: 'auth', token: daemon.readToken() });
        const authFrame = await ws.nextFrame(3000);
        assert.equal(authFrame.json?.type, 'authenticated');
        assert.equal(typeof authFrame.json?.latest_seq_id, 'number');

        await sleep(5250);
        assert.equal(
          ws.isClosed(),
          false,
          'Browser WS must remain open beyond 5000ms after valid auth frame',
        );
      } finally {
        await ws.close();
      }
    });

    it('[T1][F10] F10-T1-03: triggers immediate historical replay + replay_complete when Browser auth frame includes after_seq', async () => {
      const { daemon, world } = suiteCtl;
      const startSeq = await daemon.latestSeqId();
      const repo = world.createGitRepo({ label: 'f10-inline-replay' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'pi',
        prompt: '[scenario:happy-chat] seed events for browser replay',
        cwd: repo.repoDir,
      });
      await waitForRunCompleted(daemon, runId);
      const endSeq = await daemon.latestSeqId();
      assert.ok(endSeq >= startSeq + 2);

      const ws = await daemon.connectWs({
        omitAuth: true,
        hostHeader: `localhost:${daemon.port}`,
        originHeader: `http://localhost:${daemon.port}`,
      });
      try {
        assert.equal(ws.upgraded, true);
        ws.sendJson({ type: 'auth', token: daemon.readToken(), after_seq: startSeq });
        const replay = await ws.collectUntilReplayComplete(5000);
        assert.equal(replay.authenticatedFrame?.type, 'authenticated');
        assert.ok(replay.events.length >= 2);
        assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: startSeq + 1 });
        assert.equal(replay.replayCompleteFrame.through_seq_id, endSeq);
      } finally {
        await ws.close();
      }
    });

    it('[T1][F10] F10-T1-04: replays events > after_seq immediately on Header-authenticated /ws?after_seq=<n>', async () => {
      const { daemon, world } = suiteCtl;
      const startSeq = await daemon.latestSeqId();
      const repo = world.createGitRepo({ label: 'f10-query-replay' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] query after_seq test',
        cwd: repo.repoDir,
      });
      await waitForRunCompleted(daemon, runId);
      const endSeq = await daemon.latestSeqId();
      assert.ok(endSeq >= startSeq + 2);

      const pivot = startSeq + 1;
      const ws = await daemon.connectWs({
        path: `/ws?after_seq=${pivot}`,
      });
      try {
        assert.equal(ws.upgraded, true);
        const replay = await ws.collectUntilReplayComplete(5000);
        assert.equal(replay.authenticatedFrame?.type, 'authenticated');
        assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: pivot + 1 });
        assert.equal(replay.events[replay.events.length - 1].seq_id, endSeq);
        assert.equal(replay.replayCompleteFrame.through_seq_id, endSeq);
      } finally {
        await ws.close();
      }
    });

    it('[T1][F10] F10-T1-05: initiates replay + live streaming via post-auth { type: "subscribe", after_seq } frame', async () => {
      const { daemon, world } = suiteCtl;
      const startSeq = await daemon.latestSeqId();
      const repo = world.createGitRepo({ label: 'f10-post-sub' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'pi',
        prompt: '[scenario:happy-chat] pre-subscribe seed',
        cwd: repo.repoDir,
      });
      await waitForRunCompleted(daemon, runId);

      const ws = await daemon.connectWs({
        omitAuth: true,
        originHeader: `http://127.0.0.1:${daemon.port}`,
      });
      try {
        ws.sendJson({ type: 'auth', token: daemon.readToken() });
        const authMsg = await ws.nextFrame(3000);
        assert.equal(authMsg.json?.type, 'authenticated');

        ws.sendJson({ type: 'subscribe', after_seq: startSeq });
        const replay = await ws.collectUntilReplayComplete(5000);
        assert.ok(replay.events.length >= 2);
        assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: startSeq + 1 });

        // Verify live event arrives after replay_complete
        const liveRun = await launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] live after subscribe',
          cwd: repo.repoDir,
        });
        const liveFrame = await ws.waitForFrame(
          (m) => m?.type === 'event' && m.event?.seq_id > replay.replayCompleteFrame.through_seq_id,
          8000,
        );
        assert.equal(liveFrame.json.event.seq_id, replay.replayCompleteFrame.through_seq_id + 1);
        await waitForRunCompleted(daemon, liveRun.runId);
      } finally {
        await ws.close();
      }
    });

    it('[T1][F10] F10-T1-06: quarantines unauthenticated Browser WS socket so zero live events leak prior to auth frame', async () => {
      const { daemon, world } = suiteCtl;
      const seqBefore = await daemon.latestSeqId();
      const repo = world.createGitRepo({ label: 'f10-quarantine' });

      const wsQuarantined = await daemon.connectWs({
        omitAuth: true,
        originHeader: `http://127.0.0.1:${daemon.port}`,
      });
      try {
        assert.equal(wsQuarantined.upgraded, true);

        // Trigger live events while wsQuarantined has NOT authenticated yet
        const { runId } = await launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] must not leak to unauth ws',
          cwd: repo.repoDir,
        });
        await waitForRunCompleted(daemon, runId);
        await sleep(180);

        assert.equal(
          wsQuarantined.frames.length,
          0,
          `Unauthenticated WS leaked ${wsQuarantined.frames.length} frame(s) before auth!`,
        );

        // Now send auth with after_seq and confirm missed events arrive via replay
        wsQuarantined.sendJson({ type: 'auth', token: daemon.readToken(), after_seq: seqBefore });
        const replay = await wsQuarantined.collectUntilReplayComplete(5000);
        assert.ok(replay.events.length >= 2);
        assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: seqBefore + 1 });
      } finally {
        await wsQuarantined.close();
      }
    });
  });

  describe('[T1][F11] Monotonic seq_id WS Bus & Gapless after_seq Replay', () => {
    it('[T1][F11] F11-T1-01: maintains contiguous monotonic seq_id across restarts and paginates GET /api/events', async () => {
      await withFreshDaemon({ label: 'f11-pagination-restart' }, async (daemon1, world) => {
        const repo = world.createGitRepo();
        const r1 = await launchDriverRun(daemon1, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-tools] generate >= 4 events',
          cwd: repo.repoDir,
        });
        await waitForRunCompleted(daemon1, r1.runId);
        const nSeq = await daemon1.latestSeqId();
        assert.ok(nSeq >= 4, `Expected >= 4 events, got ${nSeq}`);

        const page1 = await daemon1.http.getEvents({ afterSeq: 0, limit: 2 });
        assert.equal(page1.status, 200);
        assert.equal(page1.json.events.length, 2);
        assert.deepEqual(
          page1.json.events.map((e) => e.seq_id),
          [1, 2],
        );
        assert.equal(page1.json.latestSeqId, nSeq);

        const page2 = await daemon1.http.getEvents({ afterSeq: 2, limit: 100 });
        assert.equal(page2.status, 200);
        assert.equal(page2.json.events[0].seq_id, 3);
        assert.equal(page2.json.events[page2.json.events.length - 1].seq_id, nSeq);

        const d2 = await daemon1.restart();
        try {
          const r2 = await launchDriverRun(d2, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] post-restart seq continuity',
            cwd: repo.repoDir,
          });
          await waitForRunCompleted(d2, r2.runId);

          const postRestart = await d2.http.getEvents({ afterSeq: nSeq, limit: 50 });
          assert.equal(postRestart.status, 200);
          assert.ok(postRestart.json.events.length >= 1);
          assert.equal(postRestart.json.events[0].seq_id, nSeq + 1);
          assertMonotonicEnvelopes(postRestart.json.events, { expectedFirstSeq: nSeq + 1 });
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T1][F11] F11-T1-02: preserves monotonic seq_id = K + 1 even after tail row K is deleted from events_log', async () => {
      await withFreshDaemon({ label: 'f11-tail-delete' }, async (daemon1, world) => {
        const repo = world.createGitRepo();
        const r1 = await launchDriverRun(daemon1, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] seed before tail delete',
          cwd: repo.repoDir,
        });
        await waitForRunCompleted(daemon1, r1.runId);
        const kSeq = await daemon1.latestSeqId();
        assert.ok(kSeq >= 2);

        await daemon1.stop();
        const db = daemon1.openDb({ readOnly: false });
        db.prepare('DELETE FROM events_log WHERE seq_id = ?').run(kSeq);
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const r2 = await launchDriverRun(daemon2, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] emit after tail delete',
            cwd: repo.repoDir,
          });
          await waitForRunCompleted(daemon2, r2.runId);

          const evRes = await daemon2.http.getEvents({ afterSeq: kSeq - 1, limit: 20 });
          assert.equal(evRes.status, 200);
          assert.equal(
            evRes.json.events[0].seq_id,
            kSeq + 1,
            `Expected next seq_id === ${kSeq + 1} (never reusing deleted ${kSeq})`,
          );
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T1][F11] F11-T1-03: recovers exact missed mid-run delta stream on WS disconnect & reconnect with after_seq', async () => {
      const { daemon, world } = suiteCtl;
      const baselineSeq = await daemon.latestSeqId();
      const repo = world.createGitRepo({ label: 'f11-midrun-reconnect' });

      const ws1 = await daemon.connectWs({ path: `/ws?after_seq=${baselineSeq}` });
      assert.equal(ws1.upgraded, true);
      await ws1.collectUntilReplayComplete(4000);

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] stream deltas while ws disconnects',
        cwd: repo.repoDir,
      });

      const firstLive = await ws1.waitForFrame((m) => m?.type === 'event', 6000);
      const seenSeqM = firstLive.json.event.seq_id;
      await ws1.close();

      await waitForRunCompleted(daemon, runId);
      const finalSeq = await daemon.latestSeqId();
      assert.ok(
        finalSeq > seenSeqM,
        'Expected additional events emitted while WS was disconnected',
      );

      const ws2 = await daemon.connectWs({ path: `/ws?after_seq=${seenSeqM}` });
      try {
        const replay = await ws2.collectUntilReplayComplete(5000);
        assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: seenSeqM + 1 });
        assert.equal(replay.replayCompleteFrame.through_seq_id, finalSeq);

        const httpAll = await daemon.http.getEvents({ afterSeq: baselineSeq, limit: 500 });
        const combinedIds = [seenSeqM, ...replay.events.map((e) => e.seq_id)];
        // Ensure every HTTP event > seenSeqM matches replayed WS stream 1:1
        const expectedTailIds = httpAll.json.events
          .filter((e) => e.seq_id > seenSeqM)
          .map((e) => e.seq_id);
        assert.deepEqual(
          replay.events.map((e) => e.seq_id),
          expectedTailIds,
        );
        assert.ok(combinedIds.length >= 2);
      } finally {
        await ws2.close();
      }
    });

    it('[T1][F11] F11-T1-04: transitions REPLAYING -> LIVE across 600 historical + concurrent live burst with zero gaps or duplicates', async () => {
      await withFreshDaemon({ label: 'f11-interleave-600' }, async (daemon1, world) => {
        await daemon1.stop();

        // Pre-populate 600 historical events to force multi-page SQLite replay
        const db = daemon1.openDb({ readOnly: false });
        seedEventsBatch(db, 600, { eventType: 'test.historical' });
        db.close();

        // Emit discrete tool_use frames so the 40ms/512-char text_delta coalescer
        // does not collapse the concurrent live burst into a single bus event.
        const burstStub = world.writeCliStub(
          'burst-50-claude',
          `#!/usr/bin/env node
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
process.stdin.resume();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-burst', model: 'claude-sonnet-4-5' }) + '\\n');
  for (let i = 0; i < 45; i += 1) {
    process.stdout.write(JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'burst-' + i, name: 'BurstTick', input: { index: i } },
        ],
      },
    }) + '\\n');
    if (i % 5 === 0) await sleep(2);
  }
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'burst-complete' }] },
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-burst', result: 'ok' }) + '\\n', () => {
    process.exit(0);
  });
})();
`,
        );

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          binOverrides: { claude: burstStub },
          tracker: world.tracker,
        });
        try {
          const repo = world.createGitRepo();
          // Launch concurrent live burst and connect WS replay from after_seq=0 simultaneously
          const runPromise = launchDriverRun(daemon2, {
            adapterId: 'claude-code',
            prompt: 'concurrent burst during 600-event replay',
            cwd: repo.repoDir,
          });
          const ws = await daemon2.connectWs({ path: '/ws?after_seq=0' });

          try {
            const { runId } = await runPromise;
            const replay = await ws.collectUntilReplayComplete(15_000);
            await waitForRunCompleted(daemon2, runId, 15_000);

            const targetLatest = await daemon2.latestSeqId();
            assert.ok(targetLatest >= 645, `Expected >= 645 total events, got ${targetLatest}`);

            const receivedEvents = [...replay.events];
            while (
              receivedEvents.length === 0 ||
              receivedEvents[receivedEvents.length - 1].seq_id < targetLatest
            ) {
              const f = await ws.waitForFrame((m) => m?.type === 'event', 8000);
              receivedEvents.push(f.json.event);
            }

            assert.equal(
              receivedEvents.length,
              targetLatest,
              'Must receive exact total count with zero drops/dups',
            );
            assertMonotonicEnvelopes(receivedEvents, { expectedFirstSeq: 1 });
          } finally {
            await ws.close();
          }
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T1][F11] F11-T1-05: handles empty-DB (after_seq=0, latest=0) and caught-up (after_seq=N) cursors cleanly', async () => {
      await withFreshDaemon({ label: 'f11-caught-up' }, async (daemon, world) => {
        // Subcase (a): Fresh DB with 0 events
        const wsEmpty = await daemon.connectWs({ path: '/ws?after_seq=0' });
        try {
          const emptyReplay = await wsEmpty.collectUntilReplayComplete(4000);
          assert.equal(emptyReplay.authenticatedFrame?.latest_seq_id, 0);
          assert.equal(emptyReplay.events.length, 0);
          assert.equal(emptyReplay.replayCompleteFrame?.through_seq_id, 0);
        } finally {
          await wsEmpty.close();
        }

        // Seed N events via run
        const repo = world.createGitRepo();
        const r1 = await launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] seed N events',
          cwd: repo.repoDir,
        });
        await waitForRunCompleted(daemon, r1.runId);
        const nSeq = await daemon.latestSeqId();
        assert.ok(nSeq >= 2);

        // Subcase (b): Caught-up cursor after_seq === N -> 0 replayed events + immediate live N+1
        const wsCaughtUp = await daemon.connectWs({ path: `/ws?after_seq=${nSeq}` });
        try {
          const caughtReplay = await wsCaughtUp.collectUntilReplayComplete(4000);
          assert.equal(caughtReplay.events.length, 0);
          assert.equal(caughtReplay.replayCompleteFrame?.through_seq_id, nSeq);

          const r2 = await launchDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] trigger N+1',
            cwd: repo.repoDir,
          });
          const nextLive = await wsCaughtUp.waitForFrame((m) => m?.type === 'event', 6000);
          assert.equal(nextLive.json.event.seq_id, nSeq + 1);
          await waitForRunCompleted(daemon, r2.runId);
        } finally {
          await wsCaughtUp.close();
        }
      });
    });

    it('[T1][F11] F11-T1-06: replies { type: "pong" } to { type: "ping" } both idle and mid-stream without breaking seq order', async () => {
      const { daemon, world } = suiteCtl;
      const startSeq = await daemon.latestSeqId();
      const ws = await daemon.connectWs({ path: `/ws?after_seq=${startSeq}` });
      try {
        await ws.collectUntilReplayComplete(4000);

        ws.sendJson({ type: 'ping' });
        const pong1 = await ws.waitForFrame((m) => m?.type === 'pong', 3000);
        assert.equal(pong1.json.type, 'pong');

        const repo = world.createGitRepo({ label: 'f11-ping-stream' });
        const { runId } = await launchDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-tools] ping while streaming',
          cwd: repo.repoDir,
        });
        ws.sendJson({ type: 'ping' });
        const pong2 = await ws.waitForFrame((m) => m?.type === 'pong', 5000);
        assert.equal(pong2.json.type, 'pong');

        await waitForRunCompleted(daemon, runId);
        const endSeq = await daemon.latestSeqId();

        const streamed = ws.frames.filter((f) => f.json?.type === 'event').map((f) => f.json.event);
        while (streamed.length === 0 || streamed[streamed.length - 1].seq_id < endSeq) {
          const f = await ws.waitForFrame((m) => m?.type === 'event', 5000);
          streamed.push(f.json.event);
        }
        assertMonotonicEnvelopes(streamed, { expectedFirstSeq: startSeq + 1 });
      } finally {
        await ws.close();
      }
    });
  });

  describe('[T1][F12] Thin agent-delegate CLI Client (Zero node:sqlite Warning)', () => {
    it('[T1][F12] F12-T1-01: CRITICAL — emits strictly empty stderr (zero ExperimentalWarning) under plain node without --disable-warning', async () => {
      const { daemon } = suiteCtl;

      const helpRes = await daemon.runCli(['--help']);
      assertCleanCliResult(helpRes, { expectedExit: 0 });
      assert.ok(helpRes.stdout.length > 0);

      const healthRes = await daemon.runCli(['health', '--json']);
      assertCleanCliResult(healthRes, { expectedExit: 0 });
      assert.equal(healthRes.json?.ok, true);
      assert.equal(healthRes.json?.sqliteWal, true);
      assert.equal(healthRes.json?.pid, daemon.pid);

      const statusRes = await daemon.runCli(['daemon', 'status', '--json']);
      assertCleanCliResult(statusRes, { expectedExit: 0 });
      assert.equal(statusRes.json?.running, true);
      assert.equal(statusRes.json?.pid, daemon.pid);
    });

    it('[T1][F12] F12-T1-02: prints JSON listening readiness line in daemon serve and exits 0 cleanly on SIGTERM', async () => {
      const world = createTestWorld({ label: 'f12-serve-sigterm' });
      try {
        const proc = spawnCli(['daemon', 'serve', '--port', '0', '--state-dir', world.stateDir], {
          omitStateDirFlag: true,
          nodeArgs: ['--disable-warning=ExperimentalWarning'],
          env: {
            HOME: world.fakeHome,
            ...(process.platform === 'win32' ? { USERPROFILE: world.fakeHome } : {}),
          },
          tracker: world.tracker,
        });

        const readyLine = await proc.waitForLine(
          (line) => line.trim().startsWith('{') && line.includes('"listening"'),
          10_000,
        );
        const readyJson = JSON.parse(readyLine);
        assert.equal(readyJson.status, 'listening');
        assert.equal(readyJson.host, '127.0.0.1');
        assert.ok(Number(readyJson.port) > 0);
        assert.equal(Number(readyJson.pid), proc.pid);

        assertMode(path.join(world.stateDir, 'daemon.json'), 0o600, 'daemon.json during serve');

        if (process.platform === 'win32') {
          const stopRes = await runCli(
            ['daemon', 'stop', '--state-dir', world.stateDir, '--json'],
            {
              omitStateDirFlag: true,
              env: { HOME: world.fakeHome, USERPROFILE: world.fakeHome },
              tracker: world.tracker,
            },
          );
          assertCleanCliResult(stopRes, { expectedExit: 0 });
          const exit = await proc.waitForExit(5000);
          assert.equal(
            exit.exitCode,
            0,
            `Expected exit 0 on daemon stop, got ${exit.exitCode}: ${exit.stderr}`,
          );
        } else {
          proc.kill('SIGTERM');
          const exit = await proc.waitForExit(5000);
          assert.equal(
            exit.exitCode,
            0,
            `Expected exit 0 on SIGTERM, got ${exit.exitCode}: ${exit.stderr}`,
          );
        }
      } finally {
        await world.cleanup();
      }
    });

    it('[T1][F12] F12-T1-03: executes full background lifecycle: daemon start --json -> daemon status --json -> daemon stop --json', async () => {
      const world = createTestWorld({ label: 'f12-bg-lifecycle' });
      try {
        const startRes = await runCli(
          ['daemon', 'start', '--port', '0', '--state-dir', world.stateDir, '--json'],
          {
            omitStateDirFlag: true,
            env: {
              HOME: world.fakeHome,
              ...(process.platform === 'win32' ? { USERPROFILE: world.fakeHome } : {}),
            },
            tracker: world.tracker,
          },
        );
        assertCleanCliResult(startRes, { expectedExit: 0 });
        assert.ok(Number(startRes.json?.pid) > 0);
        assert.ok(Number(startRes.json?.port) > 0);
        const bgPid = Number(startRes.json.pid);
        world.tracker.trackPid(bgPid, null, 'bg-daemon-safety-net');

        const statusUp = await runCli(
          ['daemon', 'status', '--state-dir', world.stateDir, '--json'],
          {
            omitStateDirFlag: true,
            env: { HOME: world.fakeHome },
            tracker: world.tracker,
          },
        );
        assertCleanCliResult(statusUp, { expectedExit: 0 });
        assert.equal(statusUp.json?.running, true);
        assert.equal(statusUp.json?.pid, bgPid);
        assert.equal(statusUp.json?.port, Number(startRes.json.port));

        const stopRes = await runCli(['daemon', 'stop', '--state-dir', world.stateDir, '--json'], {
          omitStateDirFlag: true,
          env: { HOME: world.fakeHome },
          tracker: world.tracker,
        });
        assertCleanCliResult(stopRes, { expectedExit: 0 });

        await eventually(() => isProcessFullyReaped(bgPid), {
          timeoutMs: 5000,
          message: `Background daemon PID ${bgPid} did not exit after daemon stop`,
        });

        const statusDown = await runCli(
          ['daemon', 'status', '--state-dir', world.stateDir, '--json'],
          {
            omitStateDirFlag: true,
            env: { HOME: world.fakeHome },
            tracker: world.tracker,
          },
        );
        assert.equal(statusDown.stderr.includes('ExperimentalWarning'), false);
        assert.equal(statusDown.json?.running, false);
      } finally {
        await world.cleanup();
      }
    });

    it('[T1][F12] F12-T1-04: streams NDJSON EventEnvelopes and exits 0 on replay_complete via events watch --replay-only --json', async () => {
      const { daemon, world } = suiteCtl;
      const beforeSeq = await daemon.latestSeqId();
      const repo = world.createGitRepo({ label: 'f12-watch-replay' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] events watch replay',
        cwd: repo.repoDir,
      });
      await waitForRunCompleted(daemon, runId);
      const afterSeq = await daemon.latestSeqId();
      assert.ok(afterSeq >= beforeSeq + 3);

      const pivot = beforeSeq + 1;
      const watchRes = await daemon.runCli([
        'events',
        'watch',
        '--after-seq',
        String(pivot),
        '--replay-only',
        '--json',
      ]);
      assertCleanCliResult(watchRes, { expectedExit: 0 });
      assert.equal(watchRes.ndjson.length, afterSeq - pivot);
      assertMonotonicEnvelopes(watchRes.ndjson, { expectedFirstSeq: pivot + 1 });
      assert.equal(watchRes.ndjson[watchRes.ndjson.length - 1].seq_id, afterSeq);
    });

    it('[T1][F12] F12-T1-05: streams exact N live events and exits 0 automatically via events watch --limit 2 --json', async () => {
      const { daemon, world } = suiteCtl;
      const latest = await daemon.latestSeqId();
      const repo = world.createGitRepo({ label: 'f12-watch-limit' });

      const watcher = daemon.spawnCli([
        'events',
        'watch',
        '--after-seq',
        String(latest),
        '--limit',
        '2',
        '--json',
      ]);

      // Give watcher a brief moment to connect WS before firing live run
      await sleep(150);
      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] emit >= 3 events for --limit 2',
        cwd: repo.repoDir,
      });

      const exit = await watcher.waitForExit(10_000);
      assert.equal(
        exit.exitCode,
        0,
        `events watch --limit 2 exited ${exit.exitCode}: ${exit.stderr}`,
      );
      assert.equal(exit.stderr, '');

      const lines = exit.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.equal(lines.length, 2);
      assert.deepEqual(
        lines.map((e) => e.seq_id),
        [latest + 1, latest + 2],
      );

      await waitForRunCompleted(daemon, runId);
    });

    it('[T1][F12] F12-T1-06: executes thin CLI doctor, run --wait, approve, and abort commands end-to-end with clean stderr', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f12-m5-cli' });

      // 1. doctor --json
      const docRes = await daemon.runCli(['doctor', '--json'], {
        env: {
          AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS.claude,
          AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
          AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
          AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
        },
      });
      assertCleanCliResult(docRes, { expectedExit: 0 });
      assert.ok(docRes.json && typeof docRes.json === 'object');

      // 2. run --wait --json
      const runWaitRes = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        '[scenario:happy-chat] cli run wait',
        '--cwd',
        repo.repoDir,
        '--trust-mode',
        'full_trust',
        '--wait',
        '--json',
      ]);
      assertCleanCliResult(runWaitRes, { expectedExit: 0 });
      assert.ok(runWaitRes.json);

      // 3. [scenario:permission-hang] + approve <requestId> --decision allow_once --json
      const permStart = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        '[scenario:permission-hang] need approval',
        '--cwd',
        repo.repoDir,
        '--trust-mode',
        'strict',
        '--json',
      ]);
      assertCleanCliResult(permStart, { expectedExit: 0 });
      const permRunId = permStart.json?.runId ?? permStart.json?.id;

      let pendingReqId = null;
      await eventually(
        async () => {
          const pRes = await daemon.http.listPermissions();
          const list = pRes.json?.requests || [];
          const pending = list.find(
            (r) => r.status === 'pending' || (!r.decision && !r.resolvedAt),
          );
          if (pending) {
            pendingReqId = pending.requestId ?? pending.id;
            return true;
          }
          return false;
        },
        {
          timeoutMs: 8_000,
          message: 'Expected pending permission request from [scenario:permission-hang]',
        },
      );

      const approveRes = await daemon.runCli([
        'approve',
        pendingReqId,
        '--decision',
        'allow_once',
        '--json',
      ]);
      assertCleanCliResult(approveRes, { expectedExit: 0 });
      await waitForRunCompleted(daemon, permRunId);

      // 4. [scenario:hang] + abort <runId> --json
      const hangStart = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        '[scenario:hang] cli abort test',
        '--cwd',
        repo.repoDir,
        '--trust-mode',
        'full_trust',
        '--json',
      ]);
      assertCleanCliResult(hangStart, { expectedExit: 0 });
      const hangRunId = hangStart.json?.runId ?? hangStart.json?.id;

      await eventually(async () => {
        const r = await daemon.http.getDriverRun(hangRunId);
        return r.json?.status === 'running';
      });

      const abortRes = await daemon.runCli(['abort', hangRunId, '--json']);
      assertCleanCliResult(abortRes, { expectedExit: 0 });
      assert.equal(abortRes.json?.aborted, true);
    });
  });
});
