import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  REMOVED_LEGACY_FILES,
  REPO_ROOT,
  REQUIRED_STATE_SUBDIRS,
  assertCleanCliResult,
  assertMode,
  assertMonotonicEnvelopes,
  assertRawLogPointerSlice,
  connectBrowserWs,
  createSkillFixture,
  createSuiteDaemon,
  createTestWorld,
  eventually,
  extractCanonicalEvent,
  fakeCliEnv,
  getCanonicalEventsFromDetail,
  isProcessFullyReaped,
  runCli,
  spawnCli,
  startAndWaitForDriverRun,
  startDriverRunChecked,
  trackCliStartedDaemon,
  validatePayloadsWithShared,
  waitForPendingPermission,
  waitForRunTerminal,
  withPreparedDaemon,
} from '../harness/index.mjs';

function hasNativeArtifacts(dir) {
  if (!fs.existsSync(dir)) return false;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === '.git') continue;
        stack.push(full);
      } else if (ent.isFile() && (ent.name.endsWith('.node') || ent.name === 'binding.gyp')) {
        return true;
      }
    }
  }
  return false;
}

function buildWorktreePiStub() {
  return `
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('pi 0.9.0-wt\\n');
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
  if (combined.includes('[wt-valid]')) {
    fs.writeFileSync(path.join(cwd, 'allowed/a.txt'), 'valid-worktree-change\\n', 'utf8');
  } else if (combined.includes('[wt-invalid]')) {
    fs.writeFileSync(path.join(cwd, 'other/protected.txt'), 'forbidden-worktree-change\\n', 'utf8');
  }

  const sessIdx = args.indexOf('--session');
  const sessPath = sessIdx >= 0 ? args[sessIdx + 1] : null;
  const sid = 'pi_wt_sess_01';
  if (sessPath) {
    fs.mkdirSync(path.dirname(sessPath), { recursive: true });
    fs.appendFileSync(sessPath, JSON.stringify({ type: 'session', id: sid }) + '\\n', { mode: 0o600 });
  }

  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', id: sid });
  emit({ type: 'turn_start' });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'worktree turn complete' } });
  emit({
    type: 'agent_end',
    messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'worktree turn complete' }] }],
  });
  process.stdout.end(() => process.exit(0));
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinText += chunk;
  if (stdinText.includes('[wt-valid]') || stdinText.includes('[wt-invalid]')) {
    if (fallbackTimer) clearTimeout(fallbackTimer);
    fallbackTimer = setTimeout(finish, 25);
  }
});
process.stdin.once('end', finish);
process.stdin.once('error', finish);
if (argsJoined.includes('[wt-valid]') || argsJoined.includes('[wt-invalid]')) {
  fallbackTimer = setTimeout(finish, 80);
} else {
  fallbackTimer = setTimeout(finish, 1500);
}
`;
}

describe('[T4] Real-World Workbench Vertical Application Scenarios (T4-01..T4-06)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't4-01-workbench' });

  before(async () => {
    await suiteCtl.start();
    suiteCtl.world.seedCliAuth({
      claude: { claudeAiOauth: { accessToken: 't4-claude-tok' } },
      codex: { access_token: 't4-codex-tok' },
      opencode: { anthropic: { key: 't4-oc-tok' } },
      piAuth: { anthropic: { key: 't4-pi-tok' } },
      piModels: { providers: { fixture: { models: [{ id: 'deepseek-v3' }] } } },
    });
  });

  after(async () => {
    await suiteCtl.stop();
  });

  it('[T4][F1][F2][F3][F4][F9][F12][F20] T4-01: first-run onboarding journey (monorepo guardrail -> daemon start -> 0700/0600 init -> Doctor + auth -> daemon stop)', async () => {
    // 1. Pure-Node 3-package workspace & zero legacy/native checks
    for (const pkg of ['packages/contracts', 'packages/daemon', 'packages/web']) {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, pkg, 'package.json')),
        true,
        `Missing ${pkg}/package.json`,
      );
    }
    for (const legacy of REMOVED_LEGACY_FILES) {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, legacy)),
        false,
        `Legacy v1 file must not exist: ${legacy}`,
      );
    }
    assert.equal(
      hasNativeArtifacts(path.join(REPO_ROOT, 'node_modules')),
      false,
      'Zero .node/binding.gyp native artifacts allowed',
    );

    const world = createTestWorld({ label: 't4-01-onboard' });
    const cliEnv = fakeCliEnv(world.fakeHome);

    try {
      // 2. Start daemon via Thin CLI with empty fakeHome
      const startRes = await runCli(['daemon', 'start', '--port', '0', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(startRes, { expectedExit: 0 });
      const bgPid = trackCliStartedDaemon(world, world.stateDir, startRes.json);

      // 3. Verify 0700 state root, 9 subdirs, 0600 daemon_token & daemon.json
      assertMode(world.stateDir, 0o700, 'T4-01 stateDir');
      for (const sub of REQUIRED_STATE_SUBDIRS) {
        assertMode(path.join(world.stateDir, sub), 0o700, `T4-01 subdir ${sub}`);
      }
      assertMode(path.join(world.stateDir, 'daemon_token'), 0o600, 'T4-01 daemon_token');
      assertMode(path.join(world.stateDir, 'daemon.json'), 0o600, 'T4-01 daemon.json');

      // 4. Initial doctor before seeding credentials
      const docInitial = await runCli(['doctor', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(docInitial, { expectedExit: 0 });
      assert.equal(docInitial.json?.git?.installed, true);
      assert.equal(docInitial.json?.adapters?.length, 5);
      assert.equal(
        docInitial.json.adapters.every((a) => a.installed === true),
        true,
      );

      // 5. Seed 0600 host credentials & refresh Doctor
      world.seedCliAuth({
        claude: { claudeAiOauth: { accessToken: 'onboard-claude-tok' } },
        codex: { access_token: 'onboard-codex-tok' },
        piAuth: { anthropic: { key: 'onboard-pi-tok' } },
        piModels: { providers: { fixture: { models: [{ id: 'deepseek-v3' }] } } },
      });
      const docRefreshed = await runCli(['doctor', '--refresh', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(docRefreshed, { expectedExit: 0 });
      const byId = Object.fromEntries(docRefreshed.json.adapters.map((a) => [a.adapterId, a]));
      assert.equal(byId['claude-code'].authStatus, 'authenticated');
      assert.equal(byId.codex.authStatus, 'authenticated');
      assert.equal(byId.pi.authStatus, 'authenticated');
      validatePayloadsWithShared([
        { label: 'T4-01 DoctorReport', schemaNames: ['DoctorReport'], value: docRefreshed.json },
      ]);

      // 6. Clean CLI daemon stop & full reaping
      const stopRes = await runCli(['daemon', 'stop', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(stopRes, { expectedExit: 0 });
      await eventually(() => isProcessFullyReaped(bgPid), {
        timeoutMs: 5000,
        message: `T4-01 daemon PID ${bgPid} survived daemon stop`,
      });
    } finally {
      await world.cleanup();
    }
  });

  it('[T4][F7][F10][F11][F13][F16][F17][F18][F19] T4-02: 4-adapter read-only group room exploration with trajectory byte-slicing and zero repo pollution', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't4-02-group-room' });
    const { skillDir } = createSkillFixture(path.join(daemon.stateDir, 'skills'), 'review-arch');
    const seqBefore = await daemon.latestSeqId();
    const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    try {
      const roster = [
        {
          adapterId: 'claude-code',
          sessionId: 'room-claude-02',
          systemPrompt: 'Systems Architect',
        },
        { adapterId: 'codex', sessionId: 'room-codex-02', systemPrompt: 'Security Auditor' },
        {
          adapterId: 'opencode',
          sessionId: 'room-opencode-02',
          systemPrompt: 'Performance Engineer',
        },
        { adapterId: 'pi', sessionId: 'room-pi-02', systemPrompt: 'QA Specialist' },
      ];

      const results = await Promise.all(
        roster.map((agent) =>
          startAndWaitForDriverRun(daemon, {
            adapterId: agent.adapterId,
            sessionId: agent.sessionId,
            systemPrompt: agent.systemPrompt,
            skillPaths: [skillDir],
            readOnly: true,
            prompt: `[scenario:happy-tools] architecture review (${agent.adapterId})`,
            cwd: repo.repoDir,
          }),
        ),
      );

      const targetIds = new Set(results.map((r) => r.runId));
      const completedSeen = new Set();
      const wsEnvs = [];
      await eventually(
        async () => {
          while (ws.frames.length > 0) {
            const f = ws.frames.shift();
            if (f?.json?.type === 'event' && f.json.event) {
              wsEnvs.push(f.json.event);
              const ex = extractCanonicalEvent(f.json.event);
              if (ex && targetIds.has(ex.runId) && ex.canonicalType === 'turn_completed') {
                completedSeen.add(ex.runId);
              }
            }
          }
          if (completedSeen.size === targetIds.size) return true;
          try {
            const next = await ws.nextFrame(250);
            if (next?.json?.type === 'event' && next.json.event) {
              wsEnvs.push(next.json.event);
              const ex = extractCanonicalEvent(next.json.event);
              if (ex && targetIds.has(ex.runId) && ex.canonicalType === 'turn_completed') {
                completedSeen.add(ex.runId);
              }
            }
          } catch {}
          return completedSeen.size === targetIds.size;
        },
        {
          timeoutMs: 8000,
          intervalMs: 25,
          message: 'All 4 group room turns must stream turn_completed',
        },
      );

      assertMonotonicEnvelopes(wsEnvs, { expectedFirstSeq: seqBefore + 1 });

      for (const r of results) {
        assert.equal(r.detail.status, 'completed');
        assertMode(path.join(daemon.stateDir, 'sessions', r.sessionId), 0o700);
        assertMode(r.detail.logPath, 0o600);
        const toolEvents = getCanonicalEventsFromDetail(r.detail).filter(
          (e) => e.type === 'tool_call_started' || e.type === 'tool_call_finished',
        );
        assert.ok(
          toolEvents.length >= 2,
          `Expected >= 2 trajectory tool events for ${r.detail.adapterId}`,
        );
        for (const ev of toolEvents) {
          assertRawLogPointerSlice(ev.rawPointer, `T4-02 ${r.detail.adapterId} ${ev.type}`);
        }
      }

      repo.assertZeroGitPollution('T4-02 4-adapter read-only group room');
    } finally {
      await ws.close(1000, 'done');
    }
  });

  it('[T4][F10][F11][F13][F14][F16][F20] T4-03: gated autonomy sandbox_smart journey (live WS permission deny -> Turn 2 allow_once -> audit trail)', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't4-03-gated-autonomy' });
    const sessionId = 'sess-t403-gated';
    const seqBefore = await daemon.latestSeqId();
    const { ws } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    try {
      // Turn 1: User denies out-of-scope permission request
      const turn1 = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:permission-hang] turn 1 gated action',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });

      const req1Frame = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === turn1.runId && ex?.canonicalType === 'permission_requested';
      }, 10_000);
      const reqId1 = extractCanonicalEvent(req1Frame.json.event).event.requestId;
      await waitForPendingPermission(daemon, { runId: turn1.runId });

      const denyRes = await daemon.http.resolvePermission(reqId1, {
        decision: 'deny',
        reason: 'Do not touch outside allowed/',
      });
      assert.equal(denyRes.status, 200);
      assert.equal(denyRes.json.status, 'denied');

      const resolved1 = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === turn1.runId && ex?.canonicalType === 'permission_resolved';
      }, 8_000);
      assert.equal(extractCanonicalEvent(resolved1.json.event).event.decision, 'deny');
      const detail1 = await waitForRunTerminal(daemon, turn1.runId);
      repo.assertZeroGitPollution('T4-03 Turn 1 denied run must leave business repo clean');

      // Turn 2: Resumes session & user approves allow_once
      const turn2 = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        sessionId,
        ...(detail1.nativeSessionId ? { resumeNativeSessionId: detail1.nativeSessionId } : {}),
        prompt: '[scenario:permission-hang] turn 2 approved migration',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });

      const req2Frame = await ws.waitForFrame((f) => {
        if (f?.type !== 'event') return false;
        const ex = extractCanonicalEvent(f.event);
        return ex?.runId === turn2.runId && ex?.canonicalType === 'permission_requested';
      }, 10_000);
      const reqId2 = extractCanonicalEvent(req2Frame.json.event).event.requestId;

      const allowRes = await daemon.http.resolvePermission(reqId2, {
        decision: 'allow_once',
        reason: 'Approved migration',
      });
      assert.equal(allowRes.status, 200);
      assert.equal(allowRes.json.status, 'approved');

      const detail2 = await waitForRunTerminal(daemon, turn2.runId);
      assert.equal(detail2.status, 'completed');

      const audit = await daemon.http.listPermissions({ sessionId });
      assert.equal(audit.status, 200);
      const deniedCount = audit.json.requests.filter((r) => r.status === 'denied').length;
      const approvedCount = audit.json.requests.filter((r) => r.status === 'approved').length;
      assert.equal(deniedCount, 1);
      assert.equal(approvedCount, 1);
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
          fs.existsSync(path.join(repo.repoDir, forbidden)),
          false,
          `T4-03 Turn 2 leaked agent-delegate config/sandbox artifact "${forbidden}" into business repo`,
        );
      }
    } finally {
      await ws.close(1000, 'done');
    }
  });

  it('[T4][F7][F10][F11][F16][F17] T4-04: browser SPA tab refresh & offline reconnect mid-execution with gapless after_seq cursor catch-up', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't4-04-tab-refresh' });
    const baselineSeq = await daemon.latestSeqId();

    // Tab 1 connects, starts parallel claude-code & codex runs, reads initial frames, and closes
    const { ws: tab1 } = await connectBrowserWs(daemon, { afterSeq: baselineSeq });
    const cStart = await startDriverRunChecked(daemon, {
      adapterId: 'claude-code',
      prompt: '[scenario:happy-tools] tab 1 claude work',
      cwd: repo.repoDir,
      trustMode: 'full_trust',
    });
    const xStart = await startDriverRunChecked(daemon, {
      adapterId: 'codex',
      sessionId: 'sess-t404-codex',
      prompt: '[scenario:happy-tools] tab 1 codex work',
      cwd: repo.repoDir,
      trustMode: 'full_trust',
    });

    const tab1Events = [];
    for (let i = 0; i < 3; i += 1) {
      const f = await tab1.waitForFrame((m) => m?.type === 'event', 8_000);
      tab1Events.push(f.json.event);
    }
    const lastSeenSeq = tab1Events[tab1Events.length - 1].seq_id;
    await tab1.close(1000, 'refresh');

    // Background completes Turn 1 runs with zero WS clients connected, then starts Turn 2 codex
    const [cDetail, xDetail1] = await Promise.all([
      waitForRunTerminal(daemon, cStart.runId),
      waitForRunTerminal(daemon, xStart.runId),
    ]);
    assert.equal(cDetail.status, 'completed');
    assert.equal(xDetail1.status, 'completed');

    const xTurn2Start = await startDriverRunChecked(daemon, {
      adapterId: 'codex',
      sessionId: 'sess-t404-codex',
      resumeNativeSessionId: xDetail1.nativeSessionId,
      prompt: '[scenario:happy-tools] tab 2 overlapping live turn',
      cwd: repo.repoDir,
      trustMode: 'full_trust',
    });

    // Tab 2 reconnects from lastSeenSeq, receives replay + live Turn 2 frames
    const { ws: tab2, replay } = await connectBrowserWs(daemon, { afterSeq: lastSeenSeq });
    try {
      const xDetail2 = await waitForRunTerminal(daemon, xTurn2Start.runId);
      assert.equal(xDetail2.status, 'completed');
      const headSeq = await daemon.latestSeqId();

      const tab2Events = [...replay.events];
      await eventually(
        async () => {
          while (tab2.frames.length > 0) {
            const f = tab2.frames.shift();
            if (f?.json?.type === 'event' && f.json.event) tab2Events.push(f.json.event);
          }
          const curLast =
            tab2Events.length > 0 ? tab2Events[tab2Events.length - 1].seq_id : lastSeenSeq;
          if (curLast >= headSeq) return true;
          try {
            const next = await tab2.nextFrame(250);
            if (next?.json?.type === 'event' && next.json.event) tab2Events.push(next.json.event);
          } catch {}
          const updated =
            tab2Events.length > 0 ? tab2Events[tab2Events.length - 1].seq_id : lastSeenSeq;
          return updated >= headSeq;
        },
        {
          timeoutMs: 8000,
          intervalMs: 20,
          message: `Tab 2 did not catch up to headSeq=${headSeq}`,
        },
      );

      const combined = [...tab1Events, ...tab2Events].filter((e) => e.seq_id <= headSeq);
      assertMonotonicEnvelopes(combined, { expectedFirstSeq: baselineSeq + 1 });

      const httpAll = await daemon.http.getEvents({ afterSeq: baselineSeq, limit: 2000 });
      assert.equal(httpAll.status, 200);
      const expectedSeqs = httpAll.json.events
        .filter((e) => e.seq_id <= headSeq)
        .map((e) => e.seq_id);
      assert.deepEqual(
        combined.map((e) => e.seq_id),
        expectedSeqs,
      );

      for (const detail of [cDetail, xDetail1, xDetail2]) {
        for (const ev of getCanonicalEventsFromDetail(detail)) {
          if (ev.type === 'tool_call_started' || ev.type === 'tool_call_finished') {
            assertRawLogPointerSlice(ev.rawPointer, `T4-04 ${ev.type}`);
          }
        }
      }
    } finally {
      await tab2.close(1000, 'done');
    }
  });

  it('[T4][F9][F11][F12][F14][F17][F20] T4-05: terminal-first operator cockpit exclusively via Thin CLI (events watch, health, doctor, run, approve, abort)', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't4-05-cli-cockpit' });
    const seqBefore = await daemon.latestSeqId();

    const watcher = daemon.spawnCli([
      'events',
      'watch',
      '--after-seq',
      String(seqBefore),
      '--json',
    ]);
    try {
      const healthCli = await daemon.runCli(['health', '--json']);
      assertCleanCliResult(healthCli, { expectedExit: 0 });
      assert.equal(healthCli.json?.ok, true);

      const doctorCli = await daemon.runCli(['doctor', '--json']);
      assertCleanCliResult(doctorCli, { expectedExit: 0 });
      assert.equal(doctorCli.json?.adapters?.length, 5);

      // Non-blocking codex permission-gated run -> CLI approve allow_session
      const permStartCli = await daemon.runCli([
        'run',
        '--adapter',
        'codex',
        '--prompt',
        '[scenario:permission-hang] cli gate',
        '--cwd',
        repo.repoDir,
        '--trust-mode',
        'strict',
        '--json',
      ]);
      assertCleanCliResult(permStartCli, { expectedExit: 0 });
      const permRunId = permStartCli.json?.runId;
      assert.ok(permRunId);

      const reqLine = await watcher.waitForLine((line) => {
        try {
          const ex = extractCanonicalEvent(JSON.parse(line));
          return ex?.runId === permRunId && ex?.canonicalType === 'permission_requested';
        } catch {
          return false;
        }
      }, 10_000);
      const reqId = extractCanonicalEvent(JSON.parse(reqLine)).event.requestId;
      assert.ok(reqId);

      const approveCli = await daemon.runCli([
        'approve',
        reqId,
        '--decision',
        'allow_session',
        '--json',
      ]);
      assertCleanCliResult(approveCli, { expectedExit: 0 });

      await watcher.waitForLine((line) => {
        try {
          const ex = extractCanonicalEvent(JSON.parse(line));
          return ex?.runId === permRunId && ex?.canonicalType === 'turn_completed';
        } catch {
          return false;
        }
      }, 10_000);

      // Blocking read-only summary run
      const syncCli = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        '[scenario:happy-chat] sync summary',
        '--cwd',
        repo.repoDir,
        '--read-only',
        '--wait',
        '--json',
      ]);
      assertCleanCliResult(syncCli, { expectedExit: 0 });
      assert.equal(syncCli.json?.status, 'completed');

      // Hang run + CLI abort -> watcher sees turn_failed(aborted)
      const hangCli = await daemon.runCli([
        'run',
        '--adapter',
        'claude-code',
        '--prompt',
        '[scenario:hang] cancel from cockpit',
        '--cwd',
        repo.repoDir,
        '--json',
      ]);
      assertCleanCliResult(hangCli, { expectedExit: 0 });
      const hangRunId = hangCli.json?.runId;

      const abortCli = await daemon.runCli(['abort', hangRunId, '--json']);
      assertCleanCliResult(abortCli, { expectedExit: 0 });
      await watcher.waitForLine((line) => {
        try {
          const ex = extractCanonicalEvent(JSON.parse(line));
          return (
            ex?.runId === hangRunId &&
            ex?.canonicalType === 'turn_failed' &&
            ex?.event?.reason === 'aborted'
          );
        } catch {
          return false;
        }
      }, 10_000);

      assert.equal(watcher.getStderr(), '', 'events watch must emit zero stderr warnings');
    } finally {
      watcher.kill('SIGTERM');
      await watcher.waitForExit(4000).catch(() => {});
    }
  });

  it('[T4][F13][F14][F16][F18][F19][F20] T4-06: two-stage Git worktree subtask guardrail journey (read-only main reviewers + pi allow_paths pass/reject)', async () => {
    await withPreparedDaemon(
      't4-06-worktrees',
      (world) => {
        const piStub = world.writeCliStub('pi-t406-wt', buildWorktreePiStub());
        return { binOverrides: { pi: piStub } };
      },
      async (daemon, world) => {
        const mainRepo = world.createGitRepo({ label: 't4-06-main' });
        const wtBase = path.join(daemon.stateDir, 'worktrees/subtasks');
        const wtValid = path.join(wtBase, 'wt-valid');
        const wtInvalid = path.join(wtBase, 'wt-invalid');

        const gitEnv = {
          PATH: process.env.PATH || '/usr/bin:/bin',
          GIT_AUTHOR_NAME: 'E2E Worktree',
          GIT_AUTHOR_EMAIL: 'wt@agent-delegate.local',
          GIT_COMMITTER_NAME: 'E2E Worktree',
          GIT_COMMITTER_EMAIL: 'wt@agent-delegate.local',
        };
        const addValid = spawnSync('git', ['worktree', 'add', '-b', 'subtask/valid', wtValid], {
          cwd: mainRepo.repoDir,
          env: gitEnv,
          encoding: 'utf8',
        });
        assert.equal(addValid.status, 0, `git worktree add wt-valid failed: ${addValid.stderr}`);

        const addInvalid = spawnSync(
          'git',
          ['worktree', 'add', '-b', 'subtask/invalid', wtInvalid],
          {
            cwd: mainRepo.repoDir,
            env: gitEnv,
            encoding: 'utf8',
          },
        );
        assert.equal(
          addInvalid.status,
          0,
          `git worktree add wt-invalid failed: ${addInvalid.stderr}`,
        );

        const [claudeRev, ocRev, piValid, piInvalid] = await Promise.all([
          startAndWaitForDriverRun(daemon, {
            adapterId: 'claude-code',
            readOnly: true,
            prompt: '[scenario:happy-chat] review main repo',
            cwd: mainRepo.repoDir,
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'opencode',
            readOnly: true,
            prompt: '[scenario:happy-chat] review main repo',
            cwd: mainRepo.repoDir,
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[wt-valid] edit allowed/a.txt',
            cwd: wtValid,
            allowPaths: ['allowed'],
            trustMode: 'sandbox_smart',
          }),
          startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[wt-invalid] edit other/protected.txt',
            cwd: wtInvalid,
            allowPaths: ['allowed'],
            trustMode: 'sandbox_smart',
          }),
        ]);

        assert.equal(claudeRev.detail.status, 'completed');
        assert.equal(ocRev.detail.status, 'completed');
        assert.equal(piValid.detail.status, 'completed');
        assert.equal(piInvalid.detail.status, 'failed');
        assert.ok(
          getCanonicalEventsFromDetail(piInvalid.detail).some(
            (e) => e.type === 'turn_failed' && e.reason === 'error',
          ),
        );
        mainRepo.assertZeroGitPollution(
          'T4-06 mainRepo must remain spotless across subtask worktrees',
        );
      },
    );
  });
});
