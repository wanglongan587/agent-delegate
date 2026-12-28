import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  PLANNER_ONLY_MCP_TOOLS,
  REPO_ROOT,
  assertCleanCliResult,
  assertMode,
  assertMonotonicEnvelopes,
  assertRawLogPointerSlice,
  assertSandboxAuthMounted,
  callMcpJsonRpc,
  connectBrowserWs,
  createSkillFixture,
  createSuiteDaemon,
  eventually,
  extractCanonicalEvent,
  extractMcpToolNames,
  findSandboxMcpConfig,
  getCanonicalEventsFromDetail,
  getProcessRun,
  getRunEnvelopesFromApi,
  isProcessFullyReaped,
  queryEventsLog,
  queryProcessRuns,
  readTraceRecords,
  sha256File,
  startAndWaitForDriverRun,
  startDriverRunChecked,
  validatePayloadsWithShared,
  waitForPendingPermission,
  waitForRunStatus,
  waitForRunTerminal,
  walkSandboxEntries,
  withOpenDb,
  withPreparedDaemon,
  writeTeeWrapperStub,
} from '../harness/index.mjs';

function buildScriptedPiAllowPathsStub(tracePath) {
  return `
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify({
  argv: args,
  cwd: process.cwd(),
  piAgentDir: process.env.PI_CODING_AGENT_DIR || null,
}) + '\\n', { mode: 0o600 });

if (args.includes('--version')) {
  process.stdout.write('pi 0.9.0-t306\\n');
  process.exit(0);
}
if (args.includes('--list-models')) {
  process.stdout.write('fixture/deepseek-v3\\n');
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  process.exit(0);
}

const argsJoined = args.join(' ');
let stdinText = '';
let done = false;
let fallbackTimer = null;

function finish() {
  if (done) return;
  done = true;
  if (fallbackTimer) clearTimeout(fallbackTimer);
  const combined = argsJoined + '\\n' + stdinText;
  const cwd = process.cwd();
  if (combined.includes('[edit-allowed]')) {
    fs.writeFileSync(path.join(cwd, 'allowed/a.txt'), 't3-06-allowed-edit\\n', 'utf8');
  } else if (combined.includes('[edit-forbidden]')) {
    fs.writeFileSync(path.join(cwd, 'other/protected.txt'), 't3-06-tampered\\n', 'utf8');
    fs.writeFileSync(path.join(cwd, 'other/rogue.txt'), 't3-06-untracked-rogue\\n', 'utf8');
  }

  const sessIdx = args.indexOf('--session');
  const sessPath = sessIdx >= 0 ? args[sessIdx + 1] : null;
  const sid = 'pi_t306_sess';
  if (sessPath) {
    fs.mkdirSync(path.dirname(sessPath), { recursive: true });
    fs.appendFileSync(sessPath, JSON.stringify({ type: 'session', id: sid }) + '\\n', { mode: 0o600 });
  }

  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', id: sid });
  emit({ type: 'turn_start' });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 't3-06-ok' } });
  emit({
    type: 'agent_end',
    messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 't3-06-ok' }] }],
  });
  process.stdout.end(() => process.exit(0));
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinText += chunk;
  if (stdinText.includes('[edit-allowed]') || stdinText.includes('[edit-forbidden]')) {
    if (fallbackTimer) clearTimeout(fallbackTimer);
    fallbackTimer = setTimeout(finish, 25);
  }
});
process.stdin.once('end', finish);
process.stdin.once('error', finish);
if (argsJoined.includes('[edit-allowed]') || argsJoined.includes('[edit-forbidden]')) {
  fallbackTimer = setTimeout(finish, 80);
} else {
  fallbackTimer = setTimeout(finish, 1500);
}
`;
}

function buildPoisonedCodexStub() {
  return `
process.stdin.resume();
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.42.0-t310\\n');
  process.exit(0);
}
if (args.includes('app-server')) {
  process.stderr.write("error: unknown subcommand 'app-server'\\n");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '--evil-injected-flag' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
process.exit(0);
`;
}

describe('[T3] Cross-Feature Combinations: Concurrency, Sandbox, Permissions & Contracts (T3-01..T3-12)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't3-01-conc-perm' });

  before(async () => {
    await suiteCtl.start();
    suiteCtl.world.seedCliAuth({
      claude: { claudeAiOauth: { accessToken: 't3-claude-tok' } },
      codex: { access_token: 't3-codex-tok' },
      opencode: { anthropic: { key: 't3-oc-tok' } },
      piAuth: { anthropic: { key: 't3-pi-tok' } },
      piModels: { providers: { fixture: { models: [{ id: 'deepseek-v3' }] } } },
    });
  });

  after(async () => {
    await suiteCtl.stop();
  });

  it('[T3][F11][F13][F16][F17][F18][F19] T3-01: runs all 4 adapters concurrently on same Git repo with zero pollution and monotonic WS stream', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-01-4adapters' });
    const { skillDir } = createSkillFixture(path.join(daemon.stateDir, 'skills'), 'arch');
    const seqBefore = await daemon.latestSeqId();
    const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    const liveEnvelopes = [];
    const adapters = [
      { adapterId: 'claude-code', sessionId: 'sess-t301-claude', systemPrompt: 'Persona Claude' },
      { adapterId: 'codex', sessionId: 'sess-t301-codex', systemPrompt: 'Persona Codex' },
      { adapterId: 'opencode', sessionId: 'sess-t301-opencode', systemPrompt: 'Persona OpenCode' },
      { adapterId: 'pi', sessionId: 'sess-t301-pi', systemPrompt: 'Persona Pi' },
    ];

    try {
      const results = await Promise.all(
        adapters.map((a) =>
          startAndWaitForDriverRun(daemon, {
            adapterId: a.adapterId,
            sessionId: a.sessionId,
            systemPrompt: a.systemPrompt,
            skillPaths: [skillDir],
            readOnly: true,
            prompt: `[scenario:happy-tools] concurrent review by ${a.adapterId}`,
            cwd: repo.repoDir,
          }),
        ),
      );

      const completedRunIds = new Set(results.map((r) => r.runId));
      for (const r of results) {
        assert.equal(
          r.detail.status,
          'completed',
          `${r.detail.adapterId} failed: ${r.detail.error}`,
        );
        assertMode(path.join(daemon.stateDir, 'sessions', r.sessionId), 0o700);
      }

      const seenCompleted = new Set();
      await eventually(
        async () => {
          while (ws.frames.length > 0) {
            const f = ws.frames.shift();
            if (f?.json?.type === 'event' && f.json.event) {
              liveEnvelopes.push(f.json.event);
              const ex = extractCanonicalEvent(f.json.event);
              if (ex && completedRunIds.has(ex.runId) && ex.canonicalType === 'turn_completed') {
                seenCompleted.add(ex.runId);
              }
            }
          }
          if (seenCompleted.size === completedRunIds.size) return true;
          try {
            const next = await ws.nextFrame(250);
            if (next?.json?.type === 'event' && next.json.event) {
              liveEnvelopes.push(next.json.event);
              const ex = extractCanonicalEvent(next.json.event);
              if (ex && completedRunIds.has(ex.runId) && ex.canonicalType === 'turn_completed') {
                seenCompleted.add(ex.runId);
              }
            }
          } catch {}
          return seenCompleted.size === completedRunIds.size;
        },
        {
          timeoutMs: 8_000,
          intervalMs: 25,
          message: 'Did not receive all 4 turn_completed WS frames',
        },
      );

      assertMonotonicEnvelopes(liveEnvelopes, { expectedFirstSeq: seqBefore + 1 });
      const dbEnvs = withOpenDb(daemon, (db) =>
        queryEventsLog(db, { afterSeq: seqBefore, limit: 2000 }),
      );
      assert.ok(dbEnvs.length >= liveEnvelopes.length);
      for (const r of results) {
        const runEvs = liveEnvelopes.map(extractCanonicalEvent).filter((e) => e?.runId === r.runId);
        assert.ok(runEvs.some((e) => e.canonicalType === 'turn_started'));
        assert.ok(runEvs.some((e) => e.canonicalType === 'turn_completed'));
      }

      assert.equal(fs.existsSync(path.join(repo.repoDir, 'CLAUDE.md')), false);
      assert.equal(fs.existsSync(path.join(repo.repoDir, 'AGENTS.md')), false);
      assert.equal(fs.existsSync(path.join(repo.repoDir, '.mcp.json')), false);
      repo.assertZeroGitPollution('T3-01 concurrent 4-adapter readOnly review');
    } finally {
      await ws.close(1000, 'done');
    }
  });

  it('[T3][F10][F11][F14][F16][F20] T3-02: executes full interactive permission allow_once, 409 idempotency, and deny lifecycle across /ws, REST & /mcp', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-02-perm-life' });
    const seqBefore = await daemon.latestSeqId();
    const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    try {
      // 1. Allow-Once Flow + 409 Idempotency
      const allowRun = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] allow once lifecycle',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const reqFrame1 = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === allowRun.runId && ex?.canonicalType === 'permission_requested';
      }, 10_000);
      const reqId1 = extractCanonicalEvent(reqFrame1.json.event).event.requestId;

      const { request: rec1 } = await waitForPendingPermission(daemon, { runId: allowRun.runId });
      assert.equal(rec1.requestId, reqId1);
      assert.equal(rec1.status, 'pending');
      assert.equal(rec1.decision, null);

      const okResolve = await daemon.http.resolvePermission(reqId1, {
        decision: 'allow_once',
        reason: 'e2e approve',
      });
      assert.equal(okResolve.status, 200);
      assert.equal(okResolve.json.status, 'approved');
      assert.equal(okResolve.json.decision, 'allow_once');

      const dupResolve = await daemon.http.resolvePermission(reqId1, { decision: 'allow_once' });
      assert.equal(dupResolve.status, 409);

      const resolvedFrame1 = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === allowRun.runId && ex?.canonicalType === 'permission_resolved';
      }, 8_000);
      assert.equal(extractCanonicalEvent(resolvedFrame1.json.event).event.decision, 'allow_once');
      assert.equal((await waitForRunTerminal(daemon, allowRun.runId)).status, 'completed');

      // 2. Deny Flow
      const denyRun = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] deny lifecycle',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const reqFrame2 = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === denyRun.runId && ex?.canonicalType === 'permission_requested';
      }, 10_000);
      const reqId2 = extractCanonicalEvent(reqFrame2.json.event).event.requestId;

      const denyRes = await daemon.http.resolvePermission(reqId2, {
        decision: 'deny',
        reason: 'blocked by user',
      });
      assert.equal(denyRes.status, 200);
      assert.equal(denyRes.json.status, 'denied');
      assert.equal(denyRes.json.decision, 'deny');

      const resolvedFrame2 = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === denyRun.runId && ex?.canonicalType === 'permission_resolved';
      }, 8_000);
      assert.equal(extractCanonicalEvent(resolvedFrame2.json.event).event.decision, 'deny');
      await waitForRunTerminal(daemon, denyRun.runId);

      const deniedList = await daemon.http.listPermissions({
        status: 'denied',
        runId: denyRun.runId,
      });
      assert.equal(deniedList.status, 200);
      assert.ok(
        deniedList.json.requests.some((r) => r.requestId === reqId2 && r.status === 'denied'),
      );
    } finally {
      await ws.close(1000, 'done');
    }
  });

  it('[T3][F11][F14][F17][F18][F20] T3-03: handles concurrent cross-driver approvals (codex allow_session + opencode allow_once) without cross-talk', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-03-cross-perm' });
    const seqBefore = await daemon.latestSeqId();
    const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    try {
      const codexSess = 'sess-t303-codex';
      const [codexStart, ocStart] = await Promise.all([
        startDriverRunChecked(daemon, {
          adapterId: 'codex',
          sessionId: codexSess,
          prompt: '[scenario:permission-hang] codex strict gate',
          cwd: repo.repoDir,
          trustMode: 'strict',
          allowPaths: ['allowed'],
        }),
        startDriverRunChecked(daemon, {
          adapterId: 'opencode',
          sessionId: 'sess-t303-opencode',
          prompt: '[scenario:permission-hang] opencode strict gate',
          cwd: repo.repoDir,
          trustMode: 'strict',
          allowPaths: ['allowed'],
        }),
      ]);

      const [{ request: codexReq }, { request: ocReq }] = await Promise.all([
        waitForPendingPermission(daemon, { runId: codexStart.runId }),
        waitForPendingPermission(daemon, { runId: ocStart.runId }),
      ]);
      assert.notEqual(codexReq.requestId, ocReq.requestId);

      const [resCodex, resOc] = await Promise.all([
        daemon.http.resolvePermission(codexReq.requestId, { decision: 'allow_session' }),
        daemon.http.resolvePermission(ocReq.requestId, { decision: 'allow_once' }),
      ]);
      assert.equal(resCodex.status, 200);
      assert.equal(resOc.status, 200);

      const [codexDetail, ocDetail] = await Promise.all([
        waitForRunTerminal(daemon, codexStart.runId),
        waitForRunTerminal(daemon, ocStart.runId),
      ]);
      assert.equal(codexDetail.status, 'completed');
      assert.equal(ocDetail.status, 'completed');

      // Follow-up codex turn on same sessionId continues cleanly without stalling
      const followUp = await startAndWaitForDriverRun(daemon, {
        adapterId: 'codex',
        sessionId: codexSess,
        resumeNativeSessionId: codexDetail.nativeSessionId,
        prompt: '[scenario:happy-tools] follow-up under allow_session',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      assert.equal(followUp.detail.status, 'completed');
    } finally {
      await ws.close(1000, 'done');
    }
  });

  it('[T3][F4][F9][F13][F14][F16] T3-04: enforces session-scoped /mcp token isolation, Planner-tool exclusion, and zero master token leaks in logs/sandbox', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-04-mcp-iso' });
    const sessionId = 'sess-t304-mcp';
    const masterToken = daemon.readToken();

    const { runId } = await startDriverRunChecked(daemon, {
      adapterId: 'claude-code',
      sessionId,
      prompt: '[scenario:permission-hang] inspect live mcp token',
      cwd: repo.repoDir,
      trustMode: 'strict',
      allowPaths: ['allowed'],
    });

    try {
      await waitForPendingPermission(daemon, { runId });
      assertMode(path.join(daemon.stateDir, 'sessions', sessionId), 0o700);
      const mcpCfg = findSandboxMcpConfig(daemon.stateDir, sessionId, { verifyMode: true });
      assertMode(mcpCfg.configPath, 0o600);
      assert.notEqual(mcpCfg.sessionMcpToken, masterToken);

      const detailLive = (await daemon.http.getDriverRun(runId)).json;
      if (detailLive.logPath && fs.existsSync(detailLive.logPath)) {
        assert.equal(fs.readFileSync(detailLive.logPath, 'utf8').includes(masterToken), false);
      }

      assert.equal(
        (
          await daemon.http.mcpRequest(
            'POST',
            { jsonrpc: '2.0', id: 1, method: 'tools/list' },
            { omitAuth: true },
          )
        ).status,
        401,
      );
      const withMaster = await daemon.http.mcpRequest(
        'POST',
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { sessionToken: masterToken },
      );
      assert.equal([401, 403].includes(withMaster.status), true);

      const spoofHost = await daemon.http.mcpRequest(
        'POST',
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { sessionToken: mcpCfg.sessionMcpToken, hostHeader: 'evil.example.com' },
      );
      assert.equal(spoofHost.status, 403);

      const listed = await callMcpJsonRpc(daemon, mcpCfg.sessionMcpToken, {
        method: 'tools/list',
        initFirst: true,
      });
      assert.equal(listed.res.status, 200);
      const toolNames = extractMcpToolNames(listed.json);
      assert.ok(toolNames.includes('approve_tool'));
      for (const forbidden of PLANNER_ONLY_MCP_TOOLS) {
        assert.equal(toolNames.includes(forbidden), false);
      }
    } finally {
      await daemon.http.abortDriverRun(runId).catch(() => {});
      await waitForRunTerminal(daemon, runId).catch(() => {});
    }
  });

  it('[T3][F4][F13][F17][F19] T3-05: reuses read-only auth symlinks (~/.codex/auth.json & ~/.pi/agent/{auth,models}.json) without mutating host files', async () => {
    await withPreparedDaemon(
      't3-05-auth-symlinks',
      (world) => {
        world.seedCliAuth({
          codex: { access_token: 't305-codex-readonly' },
          piAuth: { anthropic: { key: 't305-pi-readonly' } },
          piModels: { providers: { fixture: { models: [{ id: 'm-ro' }] } } },
        });
        return {};
      },
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't3-05-repo' });
        const codexSrc = path.join(world.fakeHome, '.codex/auth.json');
        const piAuthSrc = path.join(world.fakeHome, '.pi/agent/auth.json');
        const piModelsSrc = path.join(world.fakeHome, '.pi/agent/models.json');
        const hashesBefore = [sha256File(codexSrc), sha256File(piAuthSrc), sha256File(piModelsSrc)];

        const [codexRun, piRun] = await Promise.all([
          startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId: 'sess-t305-codex',
            prompt: '[scenario:happy-chat] codex symlink reuse',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            sessionId: 'sess-t305-pi',
            prompt: '[scenario:happy-chat] pi symlink reuse',
            cwd: repo.repoDir,
          }),
        ]);

        assert.equal(codexRun.detail.status, 'completed');
        assert.equal(piRun.detail.status, 'completed');

        const codexWalk = walkSandboxEntries(daemon.stateDir, 'sess-t305-codex');
        assertSandboxAuthMounted(codexWalk, codexSrc, 'auth.json', 'codex auth.json');
        const piWalk = walkSandboxEntries(daemon.stateDir, 'sess-t305-pi');
        assertSandboxAuthMounted(piWalk, piAuthSrc, 'auth.json', 'pi auth.json');
        assertSandboxAuthMounted(piWalk, piModelsSrc, 'models.json', 'pi models.json');

        assertMode(codexSrc, 0o600);
        assertMode(piAuthSrc, 0o600);
        assertMode(piModelsSrc, 0o600);
        assert.deepEqual(
          [sha256File(codexSrc), sha256File(piAuthSrc), sha256File(piModelsSrc)],
          hashesBefore,
        );
        repo.assertZeroGitPollution('T3-05 read-only auth symlink check');
      },
    );
  });

  it('[T3][F13][F14][F19][F20] T3-06: combines pi non-interactive capabilities, readOnly --tools restriction, and post-turn Git diff allow_paths guard', async () => {
    let tracePath = '';
    await withPreparedDaemon(
      't3-06-pi-guard',
      (world) => {
        tracePath = path.join(world.rootDir, 'pi-t306-trace.jsonl');
        const stub = world.writeCliStub('pi-t306-stub', buildScriptedPiAllowPathsStub(tracePath));
        return { binOverrides: { pi: stub } };
      },
      async (daemon, world) => {
        const doc = await daemon.http.getDoctor();
        assert.equal(doc.status, 200);
        assert.equal(
          doc.json.adapters.find((a) => a.adapterId === 'pi')?.capabilities?.interactiveApproval,
          false,
        );

        const repo1 = world.createGitRepo({ label: 't3-06-ro' });
        const roRun = await startAndWaitForDriverRun(daemon, {
          adapterId: 'pi',
          prompt: 'readonly inspect',
          cwd: repo1.repoDir,
          readOnly: true,
        });
        assert.equal(roRun.detail.status, 'completed');

        const traces = readTraceRecords(tracePath).filter((t) => t.argv.includes('--mode'));
        const roArgv = traces[0].argv;
        const toolsIdx = roArgv.indexOf('--tools');
        assert.ok(toolsIdx >= 0);
        const toolsVal = roArgv[toolsIdx + 1] || '';
        assert.doesNotMatch(toolsVal, /\b(edit|write|bash)\b/);
        assert.deepEqual(
          toolsVal
            .split(',')
            .map((s) => s.trim())
            .sort(),
          ['find', 'grep', 'ls', 'read'],
        );

        const repo2 = world.createGitRepo({ label: 't3-06-ok' });
        const okRun = await startAndWaitForDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[edit-allowed] modify inside allowed/',
          cwd: repo2.repoDir,
          allowPaths: ['allowed'],
        });
        assert.equal(okRun.detail.status, 'completed');
        assert.deepEqual(repo2.diffNameOnlyFromBaseline(), ['allowed/a.txt']);

        const repo3 = world.createGitRepo({ label: 't3-06-fail' });
        const failRun = await startAndWaitForDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[edit-forbidden] modify outside allowed/',
          cwd: repo3.repoDir,
          allowPaths: ['allowed'],
        });
        assert.equal(failRun.detail.status, 'failed');
        const failEv = getCanonicalEventsFromDetail(failRun.detail).find(
          (e) => e.type === 'turn_failed',
        );
        assert.ok(failEv && failEv.reason === 'error');
        assert.match(failEv.message, /allow_paths|other\//i);
      },
    );
  });

  it('[T3][F13][F14][F16][F19] T3-07: executes repo-less free-discussion (--no-workspace) and L1 disableAllTools modes cleanly', async () => {
    const { daemon } = suiteCtl;

    const piL1 = await startAndWaitForDriverRun(daemon, {
      adapterId: 'pi',
      prompt: '[scenario:happy-chat] pick next speaker',
      workspaceBound: false,
      disableAllTools: true,
    });
    assert.equal(piL1.detail.status, 'completed');
    const piProc = withOpenDb(daemon, (db) => getProcessRun(db, piL1.detail.processRunId));
    assert.ok(piProc);
    assert.notEqual(piProc.cwd, REPO_ROOT);
    assert.equal(piProc.cwd.startsWith(path.join(daemon.stateDir, 'sessions')), true);

    const cliFree = await daemon.runCli([
      'run',
      '--adapter',
      'claude-code',
      '--prompt',
      '[scenario:happy-chat] free brainstorm',
      '--no-workspace',
      '--read-only',
      '--wait',
      '--json',
    ]);
    assertCleanCliResult(cliFree, { expectedExit: 0 });
    assert.equal(cliFree.json?.status, 'completed');
  });

  it('[T3][F5][F6][F11][F14][F16][F20] T3-08: aborts run suspended in awaiting_permission, cancels pending row, reaps tree & emits turn_failed(aborted)', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-08-abort-perm' });
    const seqBefore = await daemon.latestSeqId();
    const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    try {
      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] abort while awaiting permission',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });

      const reqFrame = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === runId && ex?.canonicalType === 'permission_requested';
      }, 10_000);
      assert.ok(reqFrame);

      const { request } = await waitForPendingPermission(daemon, { runId });
      const runInfo = (await daemon.http.getDriverRun(runId)).json;
      const procBefore = withOpenDb(daemon, (db) => getProcessRun(db, runInfo.processRunId));
      assert.ok(procBefore?.pid);

      const abortRes = await daemon.http.abortDriverRun(runId);
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.aborted, true);

      await waitForRunTerminal(daemon, runId);
      await eventually(() => isProcessFullyReaped(procBefore.pid), {
        timeoutMs: 5000,
        message: `PID ${procBefore.pid} survived abort`,
      });

      const procAfter = withOpenDb(daemon, (db) => getProcessRun(db, runInfo.processRunId));
      assert.equal(procAfter.stop_requested, 1);
      assert.equal(procAfter.status, 'stopped');

      const permAfter = await daemon.http.listPermissions({ runId });
      const permItem = permAfter.json.requests.find((r) => r.requestId === request.requestId);
      assert.ok(permItem && ['expired', 'denied'].includes(permItem.status));

      const lateResolve = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
      });
      assert.equal(lateResolve.status, 409);

      const failFrame = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === runId && ex?.canonicalType === 'turn_failed';
      }, 6_000);
      assert.equal(extractCanonicalEvent(failFrame.json.event).event.reason, 'aborted');
    } finally {
      await ws.close(1000, 'done');
    }
  });

  it('[T3][F14][F15][F16][F17][F18][F19] T3-09: classifies silent exit-0 errors across claude/codex/pi vs OpenCode clean exit-0 without step_finish', async () => {
    await withPreparedDaemon(
      't3-09-exit0-matrix',
      (world) => {
        const tracePath = path.join(world.rootDir, 'oc-t309.jsonl');
        const noServeOc = writeTeeWrapperStub(world, {
          name: 'oc-no-serve-t309',
          targetBin: FAKE_BINS.opencode,
          tracePath,
          rejectSubcommands: ['serve'],
        });
        return { binOverrides: { opencode: noServeOc } };
      },
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't3-09-repo' });

        const [claudeRes, codexRes, piRes, ocRes] = await Promise.all([
          startAndWaitForDriverRun(daemon, {
            adapterId: 'claude-code',
            prompt: '[scenario:exit0-error] claude silent error',
            cwd: repo.repoDir,
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            prompt: '[scenario:exit0-error] codex silent error',
            cwd: repo.repoDir,
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:exit0-error] pi silent error',
            cwd: repo.repoDir,
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'opencode',
            prompt: '[scenario:opencode-no-step-finish] opencode clean eof',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          }),
        ]);

        for (const failed of [claudeRes, codexRes, piRes]) {
          assert.equal(
            failed.detail.status,
            'failed',
            `${failed.detail.adapterId} must fail on exit0-error`,
          );
          assert.ok(
            getCanonicalEventsFromDetail(failed.detail).some(
              (e) => e.type === 'turn_failed' && e.reason === 'error',
            ),
          );
          const pr = withOpenDb(daemon, (db) => getProcessRun(db, failed.detail.processRunId));
          assert.ok(pr, `${failed.detail.adapterId} must have a process_runs row`);
          if (failed.detail.adapterId === 'pi' || pr.exit_code !== null) {
            assert.equal(
              pr.exit_code,
              0,
              `${failed.detail.adapterId} process_runs.exit_code must be 0`,
            );
          }
        }

        assert.equal(ocRes.detail.status, 'completed');
        assert.ok(
          getCanonicalEventsFromDetail(ocRes.detail).some((e) => e.type === 'turn_completed'),
        );
      },
    );
  });

  it('[T3][F3][F14][F16][F17][F20] T3-10: enforces CLI flag-injection & path-traversal defenses across HTTP, CLI, and untrusted CLI output', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-10-inject' });
    const runsBefore = withOpenDb(daemon, (db) => queryProcessRuns(db).length);

    const badBodies = [
      { adapterId: 'claude-code', sessionId: '-bad', prompt: 'hi', cwd: repo.repoDir },
      { adapterId: 'codex', resumeNativeSessionId: '--exec=sh', prompt: 'hi', cwd: repo.repoDir },
      { adapterId: 'claude-code', allowPaths: ['../escape'], prompt: 'hi', cwd: repo.repoDir },
      { adapterId: 'claude-code', allowPaths: ['.git/hooks'], prompt: 'hi', cwd: repo.repoDir },
    ];
    for (const body of badBodies) {
      const res = await daemon.http.startDriverRun(body);
      assert.equal(res.status, 400);
    }
    assert.equal(
      withOpenDb(daemon, (db) => queryProcessRuns(db).length),
      runsBefore,
    );

    const cliBad = await daemon.runCli([
      'run',
      '--adapter',
      'claude-code',
      '--session-id=-bad',
      '--prompt',
      'hi',
    ]);
    assert.notEqual(cliBad.exitCode, 0);
    assert.equal(cliBad.stderr.includes('ExperimentalWarning'), false);

    await withPreparedDaemon(
      't3-10-poison',
      (w) => {
        const stub = w.writeCliStub('codex-t310-poison', buildPoisonedCodexStub());
        return { binOverrides: { codex: stub } };
      },
      async (freshDaemon, w) => {
        const r = w.createGitRepo({ label: 't3-10-poison-repo' });
        const { detail } = await startAndWaitForDriverRun(freshDaemon, {
          adapterId: 'codex',
          prompt: 'emit poisoned thread_id',
          cwd: r.repoDir,
        });
        assert.equal(
          detail.nativeSessionId === null || !detail.nativeSessionId.startsWith('-'),
          true,
          `Must never expose -prefixed nativeSessionId: ${detail.nativeSessionId}`,
        );
        assert.equal(detail.status, 'failed');
      },
    );
  });

  it('[T3][F3][F7][F11][F16][F17][F18][F19][F20] T3-11: validates live Daemon REST DTOs and WS frames against @agent-delegate/contracts Zod schemas', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-11-schemas' });
    const seqBefore = await daemon.latestSeqId();
    const { ws, replay } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    try {
      const [claudeRun, piRun, ocRun] = await Promise.all([
        startAndWaitForDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-tools] schema check',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        }),
        startAndWaitForDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:happy-tools] schema check',
          cwd: repo.repoDir,
        }),
        startAndWaitForDriverRun(daemon, {
          adapterId: 'opencode',
          prompt: '[scenario:happy-chat] schema check',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        }),
      ]);

      const codexStart = await startDriverRunChecked(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:permission-hang] schema check perm',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId: codexStart.runId });
      assert.equal(
        (await daemon.http.resolvePermission(request.requestId, { decision: 'allow_once' })).status,
        200,
      );
      const codexDetail = await waitForRunTerminal(daemon, codexStart.runId);
      assert.equal(codexDetail.status, 'completed');

      ws.sendJson({ type: 'ping' });
      const pongFrame = await ws.waitForFrame((f) => f?.type === 'pong', 3000);

      const health = await daemon.http.getHealth();
      const doctor = await daemon.http.getDoctor();
      const perms = await daemon.http.listPermissions();
      const eventsPage = await daemon.http.getEvents({ afterSeq: seqBefore, limit: 500 });

      const pairs = [
        { label: 'HealthResponse', schemaNames: ['HealthResponse'], value: health.json },
        { label: 'DoctorReport', schemaNames: ['DoctorReport'], value: doctor.json },
        {
          label: 'DriverRunDetail(claude)',
          schemaNames: ['DriverRunDetailResponse'],
          value: claudeRun.detail,
        },
        {
          label: 'DriverRunDetail(pi)',
          schemaNames: ['DriverRunDetailResponse'],
          value: piRun.detail,
        },
        {
          label: 'DriverRunDetail(opencode)',
          schemaNames: ['DriverRunDetailResponse'],
          value: ocRun.detail,
        },
        {
          label: 'DriverRunDetail(codex)',
          schemaNames: ['DriverRunDetailResponse'],
          value: codexDetail,
        },
        {
          label: 'ListPermissionsResponse',
          schemaNames: ['ListPermissionsResponse'],
          value: perms.json,
        },
        {
          label: 'EventsPageResponse',
          schemaNames: ['EventsPageResponse'],
          value: eventsPage.json,
        },
        {
          label: 'WsServerFrame(authenticated)',
          schemaNames: ['WsServerFrame'],
          value: replay.authenticatedFrame,
        },
        {
          label: 'WsServerFrame(replay_complete)',
          schemaNames: ['WsServerFrame'],
          value: replay.replayCompleteFrame,
        },
        { label: 'WsServerFrame(pong)', schemaNames: ['WsServerFrame'], value: pongFrame.json },
      ];
      for (const ev of claudeRun.detail.events.slice(0, 6)) {
        pairs.push({
          label: `Canonical(${ev.type})`,
          schemaNames: ['CanonicalAgentEvent'],
          value: ev,
        });
      }
      const checked = validatePayloadsWithShared(pairs);
      assert.equal(checked.length, pairs.length);
    } finally {
      await ws.close(1000, 'done');
    }
  });

  it('[T3][F5][F7][F11][F13][F16][F17] T3-12: sustains SQLite WAL stress across 6 concurrent runs, SKILL.md symlinks, HTTP pagination & 3 WS subscribers', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-12-wal-stress' });
    const { skillDir } = createSkillFixture(path.join(daemon.stateDir, 'skills'), 'tdd-stress');
    const seqBefore = await daemon.latestSeqId();

    const [{ ws: wsA }, { ws: wsB }, { ws: wsC }] = await Promise.all([
      connectBrowserWs(daemon, { afterSeq: seqBefore }),
      connectBrowserWs(daemon, { afterSeq: seqBefore }),
      connectBrowserWs(daemon, { afterSeq: seqBefore }),
    ]);

    try {
      const specs = [
        { adapterId: 'claude-code', sessionId: 'sess-wal-c1' },
        { adapterId: 'claude-code', sessionId: 'sess-wal-c2' },
        { adapterId: 'claude-code', sessionId: 'sess-wal-c3' },
        { adapterId: 'codex', sessionId: 'sess-wal-x1' },
        { adapterId: 'codex', sessionId: 'sess-wal-x2' },
        { adapterId: 'codex', sessionId: 'sess-wal-x3' },
      ];

      const runsPromise = Promise.all(
        specs.map((s) =>
          startAndWaitForDriverRun(daemon, {
            adapterId: s.adapterId,
            sessionId: s.sessionId,
            skillPaths: [skillDir],
            readOnly: true,
            prompt: `[scenario:happy-tools] stress ${s.sessionId}`,
            cwd: repo.repoDir,
          }),
        ),
      );

      const pollPromise = Promise.all(
        Array.from({ length: 20 }, () => daemon.http.getEvents({ afterSeq: seqBefore, limit: 10 })),
      );

      const [runResults, pollResults] = await Promise.all([runsPromise, pollPromise]);
      for (const p of pollResults) {
        assert.equal(p.status, 200, `SQLite WAL poll failed with HTTP ${p.status}: ${p.text}`);
      }

      const realSkill = fs.realpathSync(skillDir);
      for (const r of runResults) {
        assert.equal(r.detail.status, 'completed');
        const walked = walkSandboxEntries(daemon.stateDir, r.sessionId);
        assert.ok(
          walked.symlinks.some((s) => s.exists && s.realPath && s.realPath.startsWith(realSkill)),
          `Missing SKILL.md symlink in ${r.sessionId}`,
        );
        for (const ev of getCanonicalEventsFromDetail(r.detail)) {
          if (ev.type === 'tool_call_started' || ev.type === 'tool_call_finished') {
            assertRawLogPointerSlice(ev.rawPointer, `T3-12 ${r.sessionId} ${ev.type}`);
          }
        }
      }

      const targetLatest = await daemon.latestSeqId();
      const drainSubscriber = async (subWs) => {
        const envs = [];
        await eventually(
          async () => {
            while (subWs.frames.length > 0) {
              const f = subWs.frames.shift();
              if (f?.json?.type === 'event' && f.json.event) envs.push(f.json.event);
            }
            if (envs.length > 0 && envs[envs.length - 1].seq_id >= targetLatest) return true;
            try {
              const f = await subWs.nextFrame(250);
              if (f?.json?.type === 'event' && f.json.event) envs.push(f.json.event);
            } catch {}
            return envs.length > 0 && envs[envs.length - 1].seq_id >= targetLatest;
          },
          {
            timeoutMs: 8000,
            intervalMs: 20,
            message: `Subscriber did not drain up to seq ${targetLatest}`,
          },
        );
        return envs.filter((e) => e.seq_id <= targetLatest);
      };

      const [envsA, envsB, envsC] = await Promise.all([
        drainSubscriber(wsA),
        drainSubscriber(wsB),
        drainSubscriber(wsC),
      ]);
      assertMonotonicEnvelopes(envsA, { expectedFirstSeq: seqBefore + 1 });
      assert.deepEqual(
        envsA.map((e) => e.seq_id),
        envsB.map((e) => e.seq_id),
      );
      assert.deepEqual(
        envsA.map((e) => e.seq_id),
        envsC.map((e) => e.seq_id),
      );
      repo.assertZeroGitPollution('T3-12 6-run concurrent WAL stress');
    } finally {
      await Promise.all([
        wsA.close(1000, 'done'),
        wsB.close(1000, 'done'),
        wsC.close(1000, 'done'),
      ]);
    }
  });
});
