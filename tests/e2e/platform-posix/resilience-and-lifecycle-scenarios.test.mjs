import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  assertCleanCliResult,
  assertMode,
  assertMonotonicEnvelopes,
  assertRawLogPointerSlice,
  callMcpJsonRpc,
  collectTextDeltas,
  connectBrowserWs,
  connectWs,
  createDaemonHttpClient,
  createTestWorld,
  discoverGrandchildPids,
  eventually,
  extractCanonicalEvent,
  fakeCliEnv,
  findSandboxMcpConfig,
  findZombieDescendants,
  getCanonicalEventsFromDetail,
  getProcessRun,
  installCliTrampoline,
  installWin32RogueOrphanClaudeWrapper,
  inspectPragmas,
  isProcessAlive,
  isProcessFullyReaped,
  openStateDb,
  parseGrandchildPidsFromLog,
  queryEventsLog,
  queryProcessRuns,
  runCli,
  seedProcessRun,
  spawnInnocentProcess,
  startAndWaitForDriverRun,
  startDaemon,
  startDriverRunChecked,
  trackCliStartedDaemon,
  validatePayloadsWithShared,
  waitForPendingPermission,
  waitForRunStatus,
  waitForRunTerminal,
  withOpenDb,
  withPreparedDaemon,
} from '../harness/index.mjs';

describe('[T4] Real-World Resilience, Security & Full-Day Lifecycle Scenarios (T4-07..T4-12)', () => {
  it('[T4][F4][F13][F14][F16][F17][F20] T4-07: subscription rate-limit scene preservation & seamless multi-turn relay journey', async () => {
    await withPreparedDaemon(
      't4-07-rl-relay',
      (world) => {
        world.seedCliAuth({
          codex: { access_token: 't407-codex-jwt' },
          claude: { claudeAiOauth: { accessToken: 't407-claude-oauth' } },
        });
        return {};
      },
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't4-07-repo' });
        const sessionId = 'sess-t407-relay';

        const turn1 = await startAndWaitForDriverRun(daemon, {
          adapterId: 'codex',
          sessionId,
          prompt: '[scenario:resume-memory] BLUEPRINT_707 step 1 blueprint',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(turn1.detail.status, 'completed');
        const nativeId = turn1.detail.nativeSessionId;
        assert.ok(nativeId);

        const turn2 = await startAndWaitForDriverRun(daemon, {
          adapterId: 'codex',
          sessionId,
          resumeNativeSessionId: nativeId,
          prompt: '[scenario:rate-limit] hit subscription 429',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(turn2.detail.status, 'failed');
        const failEv = getCanonicalEventsFromDetail(turn2.detail).find(
          (e) => e.type === 'turn_failed',
        );
        assert.ok(failEv && failEv.reason === 'rate_limited');

        assertMode(
          path.join(daemon.stateDir, 'sessions', sessionId),
          0o700,
          'preserved sandbox after 429',
        );
        repo.assertZeroGitPollution('T4-07 sandbox & repo intact after rate limit');

        const scanRes = await daemon.http.scanDoctor({
          body: { includeQuota: true, timeoutMs: 5000 },
        });
        assert.equal(scanRes.status, 200);

        const turn3 = await startAndWaitForDriverRun(daemon, {
          adapterId: 'codex',
          sessionId,
          resumeNativeSessionId: nativeId,
          prompt: '[scenario:resume-memory] step 2 resume after 429',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(turn3.detail.status, 'completed');
        assert.equal(
          collectTextDeltas(getCanonicalEventsFromDetail(turn3.detail)).includes('BLUEPRINT_707'),
          true,
          'Turn 3 must recall Turn 1 blueprint context after rate-limit recovery',
        );

        // Relay handoff to claude-code on same clean workspace
        const claudeHandoff = await startAndWaitForDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] review resumed blueprint',
          cwd: repo.repoDir,
          readOnly: true,
        });
        assert.equal(claudeHandoff.detail.status, 'completed');
        repo.assertZeroGitPollution('T4-07 completed relay');
      },
    );
  });

  it('[T4][F5][F6][F8][F10][F11][F16][F20] T4-08: catastrophic SIGKILL crash, recycled-PID safe self-healing reboot & browser cursor recovery journey', async () => {
    const world = createTestWorld({ label: 't4-08-sigkill-journey' });
    const repo = world.createGitRepo({ label: 't4-08-repo' });
    let daemon1 = null;
    let daemon2 = null;

    try {
      daemon1 = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
      });

      const run1 = await startAndWaitForDriverRun(daemon1, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] pre-crash work',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(run1.detail.status, 'completed');
      const seqAfterRun1 = await daemon1.latestSeqId();

      const run2 = await startDriverRunChecked(daemon1, {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] interrupted by sigkill',
        cwd: repo.repoDir,
      });
      const run2Live = await waitForRunStatus(daemon1, run2.runId, 'running', { timeoutMs: 8000 });
      const run2Proc = withOpenDb(daemon1, (db) => getProcessRun(db, run2Live.processRunId));
      assert.ok(run2Proc?.pid);
      world.tracker.trackPid(run2Proc.pid, run2Proc.pgid ?? run2Proc.pid, 't408-run2');

      await daemon1.kill9();
      daemon1 = null;
      await world.tracker.killProcessTree(run2Proc.pid, {
        pgid: run2Proc.pgid ?? run2Proc.pid,
        graceMs: 150,
      });

      const innocent = await spawnInnocentProcess({
        tempDir: world.rootDir,
        tracker: world.tracker,
      });
      const db = openStateDb(world.stateDir, { readOnly: false, tracker: world.tracker });
      try {
        seedProcessRun(db, {
          id: 'pr-t408-recycled-pid',
          status: 'running',
          pid: innocent.pid,
          pgid: innocent.pgid,
          boot_id: innocent.bootId,
          process_start_ticks: '1',
        });
      } finally {
        db.close();
      }

      daemon2 = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
      });

      assert.equal(innocent.isAlive(), true, 'Recycled innocent PID must remain alive');
      assert.equal(
        innocent.wasSignaled(),
        false,
        'Recycled innocent PID must NEVER receive any signal',
      );

      const allRuns = withOpenDb(daemon2, (roDb) => queryProcessRuns(roDb));
      for (const r of allRuns) {
        assert.ok(
          ['completed', 'failed', 'stopped', 'timed_out'].includes(r.status),
          `Prior process_runs row ${r.id} not reconciled to terminal status: ${r.status}`,
        );
      }

      const { ws, replay } = await connectBrowserWs(daemon2, { afterSeq: seqAfterRun1 });
      try {
        if (replay.events.length > 0) {
          assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: seqAfterRun1 + 1 });
        }

        const run3 = await startAndWaitForDriverRun(daemon2, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-tools] post-recovery work',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(run3.detail.status, 'completed');

        const run3Done = await ws.waitForFrame((f) => {
          if (f?.type !== 'event') return false;
          const ex = extractCanonicalEvent(f.event);
          return ex?.runId === run3.runId && ex?.canonicalType === 'turn_completed';
        }, 6_000);
        assert.ok(run3Done);
      } finally {
        await ws.close(1000, 'done');
      }

      await innocent.stop();
    } finally {
      if (daemon1) await daemon1.stop().catch(() => {});
      if (daemon2) await daemon2.stop().catch(() => {});
      await world.cleanup();
    }
  });

  it('[T4][F5][F6][F11][F15][F16][F19][F20] T4-09: rogue setsid SIGTERM-ignoring process tree containment under live multi-agent load', async () => {
    await withPreparedDaemon(
      't4-09-rogue-tree',
      (world) => ({
        supervisorBackend: process.platform === 'linux' ? 'subreaper' : 'process_group',
        ...(process.platform !== 'linux'
          ? { binOverrides: { claude: installWin32RogueOrphanClaudeWrapper(world) } }
          : {}),
      }),
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't4-09-repo' });
        const seqBefore = await daemon.latestSeqId();
        const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

        try {
          const rogueStart = await startDriverRunChecked(daemon, {
            adapterId: 'claude-code',
            prompt: '[scenario:orphan-grandchild] rogue background grandchild',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });

          let rogueProcId = null;
          let roguePid = null;
          let gcPids = [];
          await eventually(
            async () => {
              const r = await daemon.http.getDriverRun(rogueStart.runId);
              if (r.status !== 200 || !r.json?.processRunId) return false;
              rogueProcId = r.json.processRunId;
              const pr = withOpenDb(daemon, (db) => getProcessRun(db, rogueProcId));
              roguePid = pr?.pid ?? null;
              const fromProc = discoverGrandchildPids(daemon.pid, roguePid, world.tracker);
              const fromLog = parseGrandchildPidsFromLog(r.json.logPath);
              for (const p of fromLog) world.tracker.trackPid(p, p, 't409-gc');
              const alive = [...new Set([...fromProc, ...fromLog])].filter((p) =>
                isProcessAlive(p),
              );
              if (alive.length > 0) {
                gcPids = alive;
                return true;
              }
              return false;
            },
            { timeoutMs: 8000, message: 'Expected live setsid grandchild under T4-09' },
          );

          // Launch two healthy sibling agents concurrently before aborting ONLY the rogue run
          const siblingsPromise = Promise.all([
            startAndWaitForDriverRun(daemon, {
              adapterId: 'pi',
              prompt: '[scenario:happy-tools] healthy sibling pi',
              cwd: repo.repoDir,
              readOnly: true,
            }),
            startAndWaitForDriverRun(daemon, {
              adapterId: 'claude-code',
              prompt: '[scenario:happy-chat] healthy sibling claude',
              cwd: repo.repoDir,
              readOnly: true,
            }),
          ]);

          const abortRes = await daemon.http.abortDriverRun(rogueStart.runId);
          assert.equal(abortRes.status, 200);
          assert.equal(abortRes.json.aborted, true);

          const [sibPi, sibClaude] = await siblingsPromise;
          assert.equal(sibPi.detail.status, 'completed');
          assert.equal(sibClaude.detail.status, 'completed');

          await waitForRunTerminal(daemon, rogueStart.runId, { timeoutMs: 20_000 });
          for (const pid of [roguePid, ...gcPids].filter(Boolean)) {
            await eventually(() => isProcessFullyReaped(pid), {
              timeoutMs: 10_000,
              message: `Rogue tree PID ${pid} survived abort in T4-09`,
            });
          }
          assert.deepEqual(findZombieDescendants(daemon.pid), []);

          const rogueRow = withOpenDb(daemon, (db) => getProcessRun(db, rogueProcId));
          assert.equal(rogueRow.status, 'stopped');

          const allEvs = withOpenDb(daemon, (db) =>
            queryEventsLog(db, { afterSeq: seqBefore, limit: 2000 }),
          );
          assertMonotonicEnvelopes(allEvs, { expectedFirstSeq: seqBefore + 1 });
        } finally {
          await ws.close(1000, 'done');
        }
      },
    );
  });

  it('[T4][F4][F9][F10][F13][F14][F16][F20] T4-10: hostile browser tab multi-vector attack against active approval-gated workbench session', async () => {
    await withPreparedDaemon(
      't4-10-hostile-tab',
      () => ({}),
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't4-10-repo' });
        const sessionId = 'sess-t410-victim';
        const seqBefore = await daemon.latestSeqId();
        const { ws: legitWs } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

        try {
          const { runId } = await startDriverRunChecked(daemon, {
            adapterId: 'claude-code',
            sessionId,
            prompt: '[scenario:permission-hang] sensitive approval gate',
            cwd: repo.repoDir,
            trustMode: 'strict',
            allowPaths: ['allowed'],
          });

          const { request } = await waitForPendingPermission(daemon, { runId });
          const mcpCfg = findSandboxMcpConfig(daemon.stateDir, sessionId, { verifyMode: true });
          const masterToken = daemon.readToken();

          // Vector 1: Cross-origin CSRF (evil origin & null origin) on resolve & abort -> 403
          for (const badOrigin of ['https://evil.example', 'null']) {
            assert.equal(
              (
                await daemon.http.resolvePermission(
                  request.requestId,
                  { decision: 'allow_once' },
                  { originHeader: badOrigin },
                )
              ).status,
              403,
            );
            assert.equal(
              (await daemon.http.abortDriverRun(runId, {}, { originHeader: badOrigin })).status,
              403,
            );
          }

          // Vector 2: DNS rebinding Host on /api/events, /api/driver-runs, /mcp, /ws -> 403
          assert.equal(
            (await daemon.http.getEvents({ hostHeader: 'evil.rebind.local' })).status,
            403,
          );
          assert.equal(
            (
              await daemon.http.startDriverRun(
                { adapterId: 'pi', prompt: 'pwn' },
                { hostHeader: 'evil.rebind.local' },
              )
            ).status,
            403,
          );
          assert.equal(
            (
              await daemon.http.mcpRequest(
                'POST',
                { jsonrpc: '2.0', id: 1, method: 'tools/list' },
                { sessionToken: mcpCfg.sessionMcpToken, hostHeader: 'evil.rebind.local' },
              )
            ).status,
            403,
          );
          const rebindWs = await daemon.connectWs({ hostHeader: 'evil.rebind.local' });
          assert.equal(rebindWs.upgraded, false);
          assert.equal(rebindWs.status, 403);

          // Vector 3: Unauthenticated WS non-auth frame -> 1008
          const hijackWs = await daemon.connectWs({ omitAuth: true });
          assert.equal(hijackWs.upgraded, true);
          hijackWs.sendJson({ type: 'subscribe', after_seq: 0 });
          const hijackClose = await hijackWs.waitForClose(3000);
          assert.equal(hijackClose.code, 1008);

          // Vector 4: Master daemon_token on /mcp -> 401/403
          const masterOnMcp = await daemon.http.mcpRequest(
            'POST',
            { jsonrpc: '2.0', id: 1, method: 'tools/list' },
            { sessionToken: masterToken },
          );
          assert.equal([401, 403].includes(masterOnMcp.status), true);

          // Vector 5: Executor sessionMcpToken trying to invoke Planner-only tool propose_plan -> denied
          const escalateRes = await callMcpJsonRpc(daemon, mcpCfg.sessionMcpToken, {
            method: 'tools/call',
            params: { name: 'propose_plan', arguments: { title: 'hijack', subtasks: [] } },
            initFirst: true,
          });
          const escalatedBlocked =
            escalateRes.res.status === 403 ||
            escalateRes.res.status === 404 ||
            Boolean(escalateRes.json?.error) ||
            escalateRes.json?.result?.isError === true;
          assert.equal(
            escalatedBlocked,
            true,
            `Executor sessionMcpToken must NOT succeed calling propose_plan: status=${escalateRes.res.status}, body=${escalateRes.res.text}`,
          );

          // Verify zero damage to legitimate session; legitimate same-origin resolve succeeds
          const stillPending = await daemon.http.listPermissions({ status: 'pending', runId });
          assert.equal(
            stillPending.json.requests.some((r) => r.requestId === request.requestId),
            true,
          );

          const okResolve = await daemon.http.resolvePermission(
            request.requestId,
            { decision: 'allow_once', reason: 'verified user' },
            { originHeader: `http://127.0.0.1:${daemon.port}` },
          );
          assert.equal(okResolve.status, 200);
          const detail = await waitForRunTerminal(daemon, runId);
          assert.equal(detail.status, 'completed');
        } finally {
          await legitWs.close(1000, 'done');
        }
      },
    );
  });

  it('[T4][F4][F15][F16][F17][F18][F19][F20] T4-11: partial-CLI laptop boot & live binary installation discovery without Daemon restart', async () => {
    let dynamicBinDir = '';
    await withPreparedDaemon(
      't4-11-partial-cli',
      (world) => {
        dynamicBinDir = path.join(world.rootDir, 'dynamic-bins');
        fs.mkdirSync(dynamicBinDir, { recursive: true, mode: 0o700 });
        installCliTrampoline(FAKE_BINS.claude, path.join(dynamicBinDir, 'claude'));
        return {
          binOverrides: {
            claude: path.join(dynamicBinDir, 'claude'),
            codex: path.join(dynamicBinDir, 'codex'),
            opencode: path.join(dynamicBinDir, 'opencode'),
            pi: path.join(dynamicBinDir, 'pi'),
          },
        };
      },
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't4-11-repo' });

        // 1. Initial boot: only claude installed
        const doc1 = await daemon.http.getDoctor();
        assert.equal(doc1.status, 200);
        const byId1 = Object.fromEntries(doc1.json.adapters.map((a) => [a.adapterId, a]));
        assert.equal(byId1['claude-code'].installed, true);
        assert.equal(byId1.codex.installed, false);
        assert.equal(byId1.opencode.installed, false);
        assert.equal(byId1.pi.installed, false);

        // 2. Claude works; missing codex fails cleanly without crashing daemon
        const claudeOk = await startAndWaitForDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] partial boot claude',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(claudeOk.detail.status, 'completed');

        const missingCodexStart = await daemon.http.startDriverRun({
          adapterId: 'codex',
          prompt: '[scenario:happy-chat] missing codex',
          cwd: repo.repoDir,
        });
        if (missingCodexStart.status === 202) {
          const failedCodex = await waitForRunTerminal(daemon, missingCodexStart.json.runId);
          assert.equal(failedCodex.status, 'failed');
        } else {
          assert.ok(missingCodexStart.status >= 400 && missingCodexStart.status < 500);
        }
        assert.equal((await daemon.http.getHealth()).status, 200);

        // 3. Install remaining 3 CLIs + credentials live WITHOUT restarting daemon
        installCliTrampoline(FAKE_BINS.codex, path.join(dynamicBinDir, 'codex'));
        installCliTrampoline(FAKE_BINS.opencode, path.join(dynamicBinDir, 'opencode'));
        installCliTrampoline(FAKE_BINS.pi, path.join(dynamicBinDir, 'pi'));
        world.seedCliAuth({
          claude: { claudeAiOauth: { accessToken: 't411-claude' } },
          codex: { access_token: 't411-codex' },
          opencode: { anthropic: { key: 't411-oc' } },
          piAuth: { anthropic: { key: 't411-pi' } },
          piModels: { providers: { fixture: { models: [{ id: 'deepseek-v3' }] } } },
        });

        const doc2 = await daemon.http.scanDoctor({ body: { includeQuota: false } });
        assert.equal(doc2.status, 200);
        assert.equal(
          doc2.json.adapters.every((a) => a.installed === true),
          true,
        );

        // 4. All 3 newly installed adapters execute immediately on the same running Daemon
        const [codexOk, ocOk, piOk] = await Promise.all([
          startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            prompt: '[scenario:happy-chat] live installed codex',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'opencode',
            prompt: '[scenario:happy-chat] live installed opencode',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] live installed pi',
            cwd: repo.repoDir,
          }),
        ]);
        assert.equal(codexOk.detail.status, 'completed');
        assert.equal(ocOk.detail.status, 'completed');
        assert.equal(piOk.detail.status, 'completed');
      },
    );
  });

  it('[T4][F3][F4][F5][F7][F11][F12][F13][F16][F17][F18][F19][F20] T4-12: full-day multi-session workbench capstone (CLI boot -> 4-adapter + approval + resume -> restart -> full audit -> shutdown)', async () => {
    const world = createTestWorld({ label: 't4-12-capstone' });
    const repo = world.createGitRepo({ label: 't4-12-repo' });
    world.seedCliAuth({
      claude: { claudeAiOauth: { accessToken: 'cap-claude' } },
      codex: { access_token: 'cap-codex' },
      opencode: { anthropic: { key: 'cap-oc' } },
      piAuth: { anthropic: { key: 'cap-pi' } },
      piModels: { providers: { fixture: { models: [{ id: 'deepseek-v3' }] } } },
    });
    const cliEnv = fakeCliEnv(world.fakeHome);

    const buildClientFromStateDir = () => {
      const info = JSON.parse(fs.readFileSync(path.join(world.stateDir, 'daemon.json'), 'utf8'));
      const readToken = () =>
        fs.readFileSync(path.join(world.stateDir, 'daemon_token'), 'utf8').trim();
      const http = createDaemonHttpClient({
        host: info.host || '127.0.0.1',
        port: Number(info.port),
        getToken: readToken,
        tracker: world.tracker,
      });
      return {
        pid: Number(info.pid),
        host: info.host || '127.0.0.1',
        port: Number(info.port),
        stateDir: world.stateDir,
        http,
        readToken,
        connectWs(opts = {}) {
          return connectWs({
            host: info.host || '127.0.0.1',
            port: Number(info.port),
            token: opts.omitAuth ? undefined : readToken(),
            tracker: world.tracker,
            ...opts,
          });
        },
        openDb(opts = {}) {
          return openStateDb(world.stateDir, { tracker: world.tracker, ...opts });
        },
        async latestSeqId() {
          const h = await http.getHealth();
          assert.equal(h.status, 200);
          return Number(h.json.latestSeqId);
        },
      };
    };

    try {
      // 1. CLI boot
      const boot1 = await runCli(['daemon', 'start', '--port', '0', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(boot1, { expectedExit: 0 });
      const pid1 = trackCliStartedDaemon(world, world.stateDir, boot1.json);
      const client1 = buildClientFromStateDir();
      const token1 = client1.readToken();

      // 2. Execute all 4 adapters + interactive CLI approve + multi-turn resume
      const claudeT1 = await startAndWaitForDriverRun(client1, {
        adapterId: 'claude-code',
        sessionId: 'sess-cap-claude',
        prompt: '[scenario:happy-tools] capstone claude tools',
        cwd: repo.repoDir,
        readOnly: true,
      });
      assert.equal(
        claudeT1.detail.status,
        'completed',
        `T4-12 claudeT1 failed: ${JSON.stringify(claudeT1.detail)}`,
      );

      const permRepo = world.createGitRepo({ label: 't4-12-perm' });
      const codexPermStart = await startDriverRunChecked(client1, {
        adapterId: 'codex',
        sessionId: 'sess-cap-codex',
        prompt: '[scenario:permission-hang] capstone codex gate',
        cwd: permRepo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request: codexReq } = await waitForPendingPermission(client1, {
        runId: codexPermStart.runId,
      });
      const cliApprove = await runCli(
        ['approve', codexReq.requestId, '--decision', 'allow_once', '--json'],
        { stateDir: world.stateDir, env: cliEnv, tracker: world.tracker },
      );
      assertCleanCliResult(cliApprove, { expectedExit: 0 });
      const codexPermDetail = await waitForRunTerminal(client1, codexPermStart.runId);
      assert.equal(
        codexPermDetail.status,
        'completed',
        `T4-12 codexPermDetail failed: ${JSON.stringify(codexPermDetail)}`,
      );
      for (const forbidden of [
        'CLAUDE.md',
        'AGENTS.md',
        '.mcp.json',
        'mcp.json',
        'opencode.json',
        '.claude',
        '.codex',
        '.agents',
        'SKILL.md',
      ]) {
        assert.equal(
          fs.existsSync(path.join(permRepo.repoDir, forbidden)),
          false,
          `T4-12 codexPermStart leaked config/sandbox artifact "${forbidden}" into permRepo`,
        );
      }

      const [ocRun, piRun] = await Promise.all([
        startAndWaitForDriverRun(client1, {
          adapterId: 'opencode',
          prompt: '[scenario:happy-chat] capstone opencode',
          cwd: repo.repoDir,
          readOnly: true,
        }),
        startAndWaitForDriverRun(client1, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] capstone pi',
          cwd: repo.repoDir,
          readOnly: true,
        }),
      ]);
      assert.equal(
        ocRun.detail.status,
        'completed',
        `T4-12 ocRun failed: ${JSON.stringify(ocRun.detail)}`,
      );
      assert.equal(
        piRun.detail.status,
        'completed',
        `T4-12 piRun failed: ${JSON.stringify(piRun.detail)}`,
      );

      const claudeMem1 = await startAndWaitForDriverRun(client1, {
        adapterId: 'claude-code',
        sessionId: 'sess-cap-mem',
        prompt: '[scenario:resume-memory] CAPSTONE_CTX_2026',
        cwd: repo.repoDir,
        readOnly: true,
      });
      const claudeMem2 = await startAndWaitForDriverRun(client1, {
        adapterId: 'claude-code',
        sessionId: 'sess-cap-mem',
        resumeNativeSessionId: claudeMem1.detail.nativeSessionId,
        prompt: '[scenario:resume-memory] recall capstone',
        cwd: repo.repoDir,
        readOnly: true,
      });
      assert.equal(claudeMem2.detail.status, 'completed');
      assert.equal(
        collectTextDeltas(getCanonicalEventsFromDetail(claudeMem2.detail)).includes(
          'CAPSTONE_CTX_2026',
        ),
        true,
      );

      const seqBeforeRestart = await client1.latestSeqId();

      // 3. Mid-day restart via CLI daemon stop -> daemon start
      const stop1 = await runCli(['daemon', 'stop', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(stop1, { expectedExit: 0 });
      await eventually(() => isProcessFullyReaped(pid1), { timeoutMs: 5000 });

      const boot2 = await runCli(['daemon', 'start', '--port', '0', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(boot2, { expectedExit: 0 });
      const pid2 = trackCliStartedDaemon(world, world.stateDir, boot2.json);
      const client2 = buildClientFromStateDir();

      // 4. Verify token continuity, post-restart run, full replay, RawLogPointers, SQLite WAL & shared schemas
      assert.equal(client2.readToken(), token1);
      const postRestartCodex = await startAndWaitForDriverRun(client2, {
        adapterId: 'codex',
        prompt: '[scenario:happy-chat] afternoon session',
        cwd: repo.repoDir,
        readOnly: true,
      });
      assert.equal(postRestartCodex.detail.status, 'completed');
      const seqFinal = await client2.latestSeqId();
      assert.ok(seqFinal > seqBeforeRestart);

      const { ws, replay } = await connectBrowserWs(client2, { afterSeq: 0 });
      try {
        assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: 1 });
        assert.equal(replay.events[replay.events.length - 1].seq_id, seqFinal);
      } finally {
        await ws.close(1000, 'done');
      }

      for (const ev of getCanonicalEventsFromDetail(claudeT1.detail)) {
        if (ev.type === 'tool_call_started' || ev.type === 'tool_call_finished') {
          assertRawLogPointerSlice(ev.rawPointer, `T4-12 capstone ${ev.type}`);
        }
      }

      const dbAudit = withOpenDb(client2, (db) => ({
        pragmas: inspectPragmas(db),
        eventCount: queryEventsLog(db, { afterSeq: 0, limit: 5000 }).length,
        procCount: queryProcessRuns(db).length,
        permCount: db.prepare('SELECT COUNT(*) AS cnt FROM permission_requests').get().cnt,
      }));
      assert.equal(dbAudit.pragmas.journalMode, 'wal');
      assert.ok(dbAudit.eventCount >= seqFinal);
      assert.ok(dbAudit.procCount >= 6);
      assert.ok(dbAudit.permCount >= 1);

      const health2 = await client2.http.getHealth();
      const doctor2 = await client2.http.getDoctor();
      const perms2 = await client2.http.listPermissions();
      validatePayloadsWithShared([
        { label: 'Capstone HealthResponse', schemaNames: ['HealthResponse'], value: health2.json },
        { label: 'Capstone DoctorReport', schemaNames: ['DoctorReport'], value: doctor2.json },
        {
          label: 'Capstone DriverRunDetail',
          schemaNames: ['DriverRunDetailResponse'],
          value: claudeT1.detail,
        },
        {
          label: 'Capstone ListPermissions',
          schemaNames: ['ListPermissionsResponse'],
          value: perms2.json,
        },
      ]);
      repo.assertZeroGitPollution('T4-12 full-day capstone');

      // 5. Final clean shutdown
      const stop2 = await runCli(['daemon', 'stop', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(stop2, { expectedExit: 0 });
      await eventually(() => isProcessFullyReaped(pid2), {
        timeoutMs: 5000,
        message: `T4-12 restarted daemon PID ${pid2} survived final shutdown`,
      });
    } finally {
      await world.cleanup();
    }
  });
});
