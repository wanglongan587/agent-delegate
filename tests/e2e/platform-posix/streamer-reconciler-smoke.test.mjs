import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  assertMode,
  assertRawLogPointerSlice,
  createSuiteDaemon,
  eventually,
  extractCanonicalEvent,
  getProcessRun,
  isProcessFullyReaped,
  queryProcessRuns,
  readLinuxBootId,
  readProcStartTicks,
  seedProcessRun,
  startDaemon,
  withFreshDaemon,
} from '../harness/index.mjs';

async function launchDriverRun(
  daemon,
  {
    adapterId = 'claude-code',
    prompt,
    cwd,
    sessionId,
    resumeNativeSessionId,
    resume,
    trustMode = 'full_trust',
  },
) {
  const effectiveResume = resumeNativeSessionId ?? resume;
  const body = {
    adapterId,
    prompt,
    cwd,
    trustMode,
    ...(sessionId ? { sessionId } : {}),
    ...(effectiveResume ? { resumeNativeSessionId: effectiveResume } : {}),
  };
  let res = await daemon.http.startDriverRun(body);
  if (res.status === 400 && /adapter\b/i.test(res.text) && !/adapterId/i.test(res.text)) {
    const { adapterId: _drop, ...rest } = body;
    res = await daemon.http.startDriverRun({ adapter: adapterId, ...rest });
  }
  if (
    res.status === 400 &&
    effectiveResume &&
    /\bresume\b/i.test(res.text) &&
    !/resumeNativeSessionId/i.test(res.text)
  ) {
    const { resumeNativeSessionId: _dropResume, ...rest } = body;
    res = await daemon.http.startDriverRun({ ...rest, resume: effectiveResume });
  }
  assert.equal(
    [200, 201, 202].includes(res.status),
    true,
    `Expected 202 from POST /api/driver-runs, got ${res.status}: ${res.text}`,
  );
  const runId = res.json?.runId ?? res.json?.id;
  assert.equal(typeof runId, 'string');
  return { runId, sessionId: res.json?.sessionId, json: res.json };
}

async function waitForRunTerminal(daemon, runId, timeoutMs = 12_000) {
  let latest = null;
  await eventually(
    async () => {
      const res = await daemon.http.getDriverRun(runId);
      if (res.status !== 200) return false;
      latest = res.json;
      return ['completed', 'failed', 'aborted', 'stopped', 'cancelled'].includes(latest?.status);
    },
    { timeoutMs, message: `Run ${runId} did not reach terminal status` },
  );
  return latest;
}

describe('[T1] Bidirectional Stdio, .jsonl Byte-Offset Streamer & Crash Reconciler (F7-F8)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't1-f07-f08' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T1][F7] Bidirectional Stdio & .jsonl Byte-Offset Streamer', () => {
    it('[T1][F7] F7-T1-01: creates per-run log directory (0700) and agent.jsonl / stderr.log (0600)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f7-modes' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] verify log permissions',
        cwd: repo.repoDir,
      });

      const detail = await waitForRunTerminal(daemon, runId);
      assert.equal(detail.status, 'completed');
      assert.equal(typeof detail.logPath, 'string');
      assert.equal(typeof detail.stderrPath, 'string');
      assert.equal(path.basename(detail.logPath), 'agent.jsonl');
      assert.equal(path.basename(detail.stderrPath), 'stderr.log');
      assert.equal(
        detail.logPath.startsWith(path.join(daemon.stateDir, 'logs')),
        true,
        `logPath must reside under <stateDir>/logs: ${detail.logPath}`,
      );

      const runLogDir = path.dirname(detail.logPath);
      assertMode(runLogDir, 0o700, 'per-run log directory');
      assertMode(detail.logPath, 0o600, 'agent.jsonl');
      assertMode(detail.stderrPath, 0o600, 'stderr.log');
    });

    it('[T1][F7] F7-T1-02: emits exact fs.readSync RawLogPointer byte slices on tool_call_started & tool_call_finished', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f7-ascii-slice' });
      const seqBefore = await daemon.latestSeqId();

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] verify raw pointers',
        cwd: repo.repoDir,
      });

      const detail = await waitForRunTerminal(daemon, runId);
      assert.equal(detail.status, 'completed');

      const eventsRes = await daemon.http.getEvents({ afterSeq: seqBefore, limit: 500 });
      assert.equal(eventsRes.status, 200);

      const toolEvents = eventsRes.json.events
        .map(extractCanonicalEvent)
        .filter(
          (e) =>
            e &&
            e.runId === runId &&
            (e.canonicalType === 'tool_call_started' || e.canonicalType === 'tool_call_finished'),
        );

      assert.ok(
        toolEvents.length >= 2,
        `Expected >= 2 tool_call_* events, got ${toolEvents.length}`,
      );
      const hasStarted = toolEvents.some((e) => e.canonicalType === 'tool_call_started');
      const hasFinished = toolEvents.some((e) => e.canonicalType === 'tool_call_finished');
      assert.equal(hasStarted, true, 'Expected tool_call_started event');
      assert.equal(hasFinished, true, 'Expected tool_call_finished event');

      for (const item of toolEvents) {
        const ptr = item.event.rawPointer;
        assert.equal(ptr.filePath, detail.logPath);
        const sliced = assertRawLogPointerSlice(
          ptr,
          `${item.canonicalType} (${item.event.toolCallId})`,
        );
        assert.equal(
          sliced.text.includes(item.event.toolCallId),
          true,
          `Sliced raw JSON line must contain toolCallId "${item.event.toolCallId}": ${sliced.text}`,
        );
      }
    });

    it('[T1][F7] F7-T1-03: preserves exact RawLogPointer byte offsets when 3-byte CJK & 4-byte emoji split mid-codepoint across pipe reads', async () => {
      await withFreshDaemon({ label: 'f7-utf8-split' }, async (daemon, world) => {
        const splitClaude = world.writeCliStub(
          'utf8-split-claude',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
// Consume stdin cleanly if written
process.stdin.resume();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const initLine = Buffer.from(JSON.stringify({
    type: 'system',
    subtype: 'init',
    session_id: 'sess-utf8-1',
    model: 'claude-sonnet-4-5',
    tools: ['Read'],
  }) + '\\n', 'utf8');
  fs.writeSync(1, initLine);

  const msgText = '文件🚀测试🎉中文路径校验';
  const assistantLine = Buffer.from(JSON.stringify({
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: msgText },
        { type: 'tool_use', id: 'toolu_utf8_01', name: 'Read', input: { file_path: 'README.md', note: msgText } },
      ],
    },
  }) + '\\n', 'utf8');

  // Locate 4-byte 🚀 (0xF0 0x9F 0x9A 0x80) and 3-byte 中 (0xE4 0xB8 0xAD) and split mid-character!
  const rocketIdx = assistantLine.indexOf(Buffer.from([0xf0, 0x9f, 0x9a, 0x80]));
  const zhongIdx = assistantLine.indexOf(Buffer.from([0xe4, 0xb8, 0xad]));
  const cut1 = rocketIdx + 2; // 2 bytes into 4-byte emoji
  const cut2 = zhongIdx + 1;  // 1 byte into 3-byte CJK character

  fs.writeSync(1, assistantLine.subarray(0, cut1));
  await sleep(18);
  fs.writeSync(1, assistantLine.subarray(cut1, cut2));
  await sleep(18);
  fs.writeSync(1, assistantLine.subarray(cut2));

  const toolResultLine = Buffer.from(JSON.stringify({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_utf8_01', content: '内容🚀正常', is_error: false },
      ],
    },
  }) + '\\n', 'utf8');
  fs.writeSync(1, toolResultLine);

  const resultLine = Buffer.from(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'sess-utf8-1',
    result: msgText,
  }) + '\\n', 'utf8');
  fs.writeSync(1, resultLine);
  process.exit(0);
})();
`,
        );

        const daemonUtf8 = await daemon.restart({
          binOverrides: { claude: splitClaude },
        });
        try {
          const repo = world.createGitRepo();
          const seqBefore = await daemonUtf8.latestSeqId();
          const { runId } = await launchDriverRun(daemonUtf8, {
            adapterId: 'claude-code',
            prompt: 'test utf8 split',
            cwd: repo.repoDir,
          });

          const detail = await waitForRunTerminal(daemonUtf8, runId);
          assert.equal(detail.status, 'completed');

          const eventsRes = await daemonUtf8.http.getEvents({ afterSeq: seqBefore, limit: 200 });
          const canonicals = eventsRes.json.events.map(extractCanonicalEvent).filter(Boolean);

          for (const c of canonicals) {
            const serialized = JSON.stringify(c.event);
            assert.equal(
              serialized.includes('\ufffd'),
              false,
              `UTF-8 replacement character U+FFFD leaked into event ${c.canonicalType}: ${serialized}`,
            );
          }

          const toolEvents = canonicals.filter(
            (c) =>
              c.canonicalType === 'tool_call_started' || c.canonicalType === 'tool_call_finished',
          );
          assert.equal(toolEvents.length, 2);
          for (const te of toolEvents) {
            const sliced = assertRawLogPointerSlice(
              te.event.rawPointer,
              `UTF-8 split ${te.canonicalType}`,
            );
            assert.equal(sliced.text.includes('🚀'), true);
          }
        } finally {
          await daemonUtf8.stop();
        }
      });
    });

    it('[T1][F7] F7-T1-04: streams bidirectional stdin frames and echoes interactive payload cleanly', async () => {
      await withFreshDaemon({ label: 'f7-bidir-stdin' }, async (daemon, world) => {
        const echoStdinClaude = world.writeCliStub(
          'stdin-echo-claude',
          `#!/usr/bin/env node
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
let buf = '';
let handled = false;
const finishWithPrompt = (promptText) => {
  if (handled) return;
  handled = true;
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-stdin-1', model: 'claude-sonnet-4-5' }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'ECHO_STDIN:' + promptText }] },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: 'sess-stdin-1',
    result: 'ECHO_STDIN:' + promptText,
  }) + '\\n');
  process.exit(0);
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const nl = buf.indexOf('\\n');
  if (nl >= 0) {
    const firstLine = buf.slice(0, nl).trim();
    try {
      const parsed = JSON.parse(firstLine);
      const content = parsed?.message?.content ?? parsed?.content ?? firstLine;
      finishWithPrompt(typeof content === 'string' ? content : JSON.stringify(content));
    } catch {
      finishWithPrompt(firstLine);
    }
  }
});
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: echoStdinClaude } });
        try {
          const repo = world.createGitRepo();
          const seqBefore = await d2.latestSeqId();
          const marker = `BIDIR_TOKEN_${Date.now()}`;
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: marker,
            cwd: repo.repoDir,
          });

          const detail = await waitForRunTerminal(d2, runId);
          assert.equal(detail.status, 'completed');

          const eventsRes = await d2.http.getEvents({ afterSeq: seqBefore, limit: 100 });
          const textDeltas = eventsRes.json.events
            .map(extractCanonicalEvent)
            .filter((e) => e?.canonicalType === 'text_delta')
            .map((e) => e.event.delta)
            .join('');
          assert.equal(
            textDeltas.includes(`ECHO_STDIN:`) && textDeltas.includes(marker),
            true,
            `Expected echoed stdin marker "${marker}" in text_delta stream, got: ${textDeltas}`,
          );
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T1][F7] F7-T1-05: isolates interleaved stderr diagnostics exclusively into stderr.log without shifting agent.jsonl offsets', async () => {
      await withFreshDaemon({ label: 'f7-stderr-iso' }, async (daemon, world) => {
        const interleavedClaude = world.writeCliStub(
          'interleaved-stderr-claude',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
process.stdin.resume();

fs.writeSync(1, JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-iso', model: 'claude-sonnet-4-5' }) + '\\n');
for (let i = 0; i < 20; i += 1) {
  fs.writeSync(2, 'STDERR_DIAG_LINE_' + String(i).padStart(2, '0') + '_中文🚀\\n');
  if (i < 10) {
    const tcId = 'tc_iso_' + i;
    fs.writeSync(1, JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: tcId, name: 'Read', input: { idx: i } }] },
    }) + '\\n');
    fs.writeSync(1, JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: tcId, content: 'ok-' + i, is_error: false }] },
    }) + '\\n');
  }
}
fs.writeSync(1, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-iso', result: 'ok' }) + '\\n');
process.exit(0);
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: interleavedClaude } });
        try {
          const repo = world.createGitRepo();
          const seqBefore = await d2.latestSeqId();
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: 'interleaved stdout stderr',
            cwd: repo.repoDir,
          });

          const detail = await waitForRunTerminal(d2, runId);
          assert.equal(detail.status, 'completed');

          const agentLogText = fs.readFileSync(detail.logPath, 'utf8');
          const stderrLogText = fs.readFileSync(detail.stderrPath, 'utf8');

          assert.equal(
            agentLogText.includes('STDERR_DIAG_LINE_'),
            false,
            'stderr leaked into agent.jsonl',
          );
          for (let i = 0; i < 20; i += 1) {
            const expectedTag = `STDERR_DIAG_LINE_${String(i).padStart(2, '0')}_中文🚀`;
            assert.equal(
              stderrLogText.includes(expectedTag),
              true,
              `Missing ${expectedTag} in stderr.log`,
            );
          }
          assert.equal(
            stderrLogText.includes('"tool_use"'),
            false,
            'stdout JSONL leaked into stderr.log',
          );

          const eventsRes = await d2.http.getEvents({ afterSeq: seqBefore, limit: 500 });
          const toolEvents = eventsRes.json.events
            .map(extractCanonicalEvent)
            .filter(
              (e) =>
                e?.canonicalType === 'tool_call_started' ||
                e?.canonicalType === 'tool_call_finished',
            );
          assert.equal(toolEvents.length, 20);
          for (const te of toolEvents) {
            assertRawLogPointerSlice(te.event.rawPointer, `interleaved ${te.event.toolCallId}`);
          }
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T1][F7] F7-T1-06: isolates per-run agent.jsonl files across multi-turn resume without cross-run offset drift', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f7-multirun' });

      const turn1 = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] turn 1',
        cwd: repo.repoDir,
      });
      const detail1 = await waitForRunTerminal(daemon, turn1.runId);
      assert.equal(detail1.status, 'completed');
      const turn1LogBytesBefore = fs.readFileSync(detail1.logPath);

      const seqBeforeTurn2 = await daemon.latestSeqId();
      const turn2 = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] turn 2',
        cwd: repo.repoDir,
        sessionId: detail1.sessionId,
        resumeNativeSessionId: detail1.nativeSessionId,
      });
      const detail2 = await waitForRunTerminal(daemon, turn2.runId);
      assert.equal(detail2.status, 'completed');

      assert.notEqual(
        detail2.logPath,
        detail1.logPath,
        'Each run must write its own independent agent.jsonl',
      );
      assert.deepEqual(
        fs.readFileSync(detail1.logPath),
        turn1LogBytesBefore,
        'Turn 1 agent.jsonl must remain immutable during Turn 2',
      );

      const eventsRes = await daemon.http.getEvents({ afterSeq: seqBeforeTurn2, limit: 200 });
      const turn2ToolEvents = eventsRes.json.events
        .map(extractCanonicalEvent)
        .filter(
          (e) =>
            e?.runId === turn2.runId &&
            (e.canonicalType === 'tool_call_started' || e.canonicalType === 'tool_call_finished'),
        );
      assert.ok(turn2ToolEvents.length >= 2);
      for (const te of turn2ToolEvents) {
        assert.equal(te.event.rawPointer.filePath, detail2.logPath);
        assertRawLogPointerSlice(te.event.rawPointer, 'Turn 2 pointer');
      }
    });
  });

  describe('[T1][F8] process_runs OS Identity Persistence & Startup Crash Reconciliation', () => {
    it('[T1][F8] F8-T1-01: persists live OS identity tuple (pid, pgid, boot_id, process_start_ticks) while run is active', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f8-live-tuple' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] inspect live process_runs tuple',
        cwd: repo.repoDir,
      });

      let activeRow = null;
      await eventually(
        async () => {
          const detailRes = await daemon.http.getDriverRun(runId);
          const db = daemon.openDb({ readOnly: true });
          try {
            const procId = detailRes.json?.processRunId;
            const rows = queryProcessRuns(db);
            activeRow = procId
              ? rows.find((r) => r.id === procId)
              : rows.find((r) => r.status === 'running' && r.pid > 0);
            return Boolean(activeRow && activeRow.status === 'running' && activeRow.pid > 0);
          } finally {
            db.close();
          }
        },
        { timeoutMs: 8_000, message: 'Expected active running row in process_runs' },
      );

      try {
        assert.equal(activeRow.status, 'running');
        assert.ok(Number.isInteger(activeRow.pid) && activeRow.pid > 0);
        assert.ok(Number.isInteger(activeRow.pgid) && activeRow.pgid > 0);
        assert.equal(activeRow.boot_id, readLinuxBootId());
        const liveTicks = readProcStartTicks(activeRow.pid);
        if (liveTicks !== null) {
          assert.equal(String(activeRow.process_start_ticks), liveTicks);
        }
        assert.equal(Array.isArray(JSON.parse(activeRow.command_json)), true);
        assert.equal(activeRow.finished_at, null);
      } finally {
        await daemon.http.abortDriverRun(runId);
        await waitForRunTerminal(daemon, runId);
      }
    });

    it('[T1][F8] F8-T1-02: transitions process_runs cleanly to completed (exit_code=0, signal=null) on normal finish', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f8-normal-done' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'pi',
        prompt: '[scenario:happy-chat] normal completion',
        cwd: repo.repoDir,
      });
      const detail = await waitForRunTerminal(daemon, runId);
      assert.equal(detail.status, 'completed');

      const db = daemon.openDb({ readOnly: true });
      try {
        const rows = queryProcessRuns(db);
        const row = detail.processRunId
          ? rows.find((r) => r.id === detail.processRunId)
          : rows[rows.length - 1];
        assert.ok(row);
        assert.equal(row.status, 'completed');
        assert.equal(row.exit_code, 0);
        assert.equal(row.signal, null);
        assert.equal(row.stop_requested, 0);
        assert.ok(Date.parse(row.finished_at) >= Date.parse(row.started_at));
      } finally {
        db.close();
      }
    });

    it('[T1][F8] F8-T1-03: transitions process_runs via stop_requested=1 to stopped on user abort', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f8-user-abort' });

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] abort me cleanly',
        cwd: repo.repoDir,
      });

      await eventually(async () => {
        const r = await daemon.http.getDriverRun(runId);
        return r.json?.status === 'running';
      });

      const detailRunning = (await daemon.http.getDriverRun(runId)).json;
      const abortRes = await daemon.http.abortDriverRun(runId);
      assert.equal(abortRes.status, 200);
      await waitForRunTerminal(daemon, runId);

      let row;
      const db = daemon.openDb({ readOnly: true });
      try {
        const rows = queryProcessRuns(db);
        row = detailRunning?.processRunId
          ? rows.find((r) => r.id === detailRunning.processRunId)
          : rows[rows.length - 1];
        assert.ok(row);
        assert.equal(row.stop_requested, 1);
        assert.equal(row.status, 'stopped');
        assert.ok(row.finished_at);
      } finally {
        db.close();
      }
      await eventually(() => isProcessFullyReaped(row.pid), { timeoutMs: 5_000 });
    });

    it('[T1][F8] F8-T1-04: reconciles stale dead "running" (stop_requested=0) row to "failed" and emits process.reconciled', async () => {
      await withFreshDaemon({ label: 'f8-reconcile-failed' }, async (daemon1, world) => {
        await daemon1.stop();

        const db = daemon1.openDb({ readOnly: false });
        seedProcessRun(db, {
          id: 'pr-dead-running-1',
          status: 'running',
          stop_requested: 0,
          pid: 999991,
          pgid: 999991,
          boot_id: readLinuxBootId(),
          process_start_ticks: '888888',
        });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const checkDb = daemon2.openDb({ readOnly: true });
          const reconciled = getProcessRun(checkDb, 'pr-dead-running-1');
          checkDb.close();

          assert.equal(reconciled.status, 'failed');
          assert.ok(reconciled.finished_at, 'finished_at must be populated upon reconciliation');

          const evRes = await daemon2.http.getEvents({ afterSeq: 0, limit: 100 });
          assert.equal(evRes.status, 200);
          const recEvt = evRes.json.events.find(
            (e) =>
              e.event_type === 'process.reconciled' &&
              (e.run_id === 'pr-dead-running-1' ||
                JSON.stringify(e.payload).includes('pr-dead-running-1')),
          );
          assert.ok(recEvt, 'Expected process.reconciled event in events_log');
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T1][F8] F8-T1-05: reconciles stale dead "stopping" (stop_requested=1) row to "stopped" and emits process.reconciled', async () => {
      await withFreshDaemon({ label: 'f8-reconcile-stopped' }, async (daemon1, world) => {
        await daemon1.stop();

        const db = daemon1.openDb({ readOnly: false });
        seedProcessRun(db, {
          id: 'pr-dead-stopping-1',
          status: 'stopping',
          stop_requested: 1,
          pid: 999992,
          pgid: 999992,
          boot_id: readLinuxBootId(),
          process_start_ticks: '777777',
        });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const checkDb = daemon2.openDb({ readOnly: true });
          const reconciled = getProcessRun(checkDb, 'pr-dead-stopping-1');
          checkDb.close();

          assert.equal(
            reconciled.status,
            'stopped',
            'stop_requested=1 row must reconcile to "stopped", not "failed"',
          );
          assert.ok(reconciled.finished_at);

          const evRes = await daemon2.http.getEvents({ afterSeq: 0, limit: 100 });
          const recEvt = evRes.json.events.find(
            (e) =>
              e.event_type === 'process.reconciled' &&
              (e.run_id === 'pr-dead-stopping-1' ||
                JSON.stringify(e.payload).includes('pr-dead-stopping-1')),
          );
          assert.ok(recEvt, 'Expected process.reconciled event for stopping row');
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T1][F8] F8-T1-06: leaves already-terminal rows (completed, failed, stopped, timed_out) untouched on startup', async () => {
      await withFreshDaemon({ label: 'f8-terminal-untouched' }, async (daemon1, world) => {
        await daemon1.stop();

        const fixedFinishedAt = '2026-11-26T00:01:02.000Z';
        const terminalStatuses = ['completed', 'failed', 'stopped', 'timed_out'];
        const db = daemon1.openDb({ readOnly: false });
        for (const st of terminalStatuses) {
          seedProcessRun(db, {
            id: `pr-term-${st}`,
            status: st,
            exit_code: st === 'completed' ? 0 : 1,
            finished_at: fixedFinishedAt,
          });
        }
        seedProcessRun(db, {
          id: 'pr-stale-active',
          status: 'running',
          pid: 999993,
          boot_id: readLinuxBootId(),
          finished_at: null,
        });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const checkDb = daemon2.openDb({ readOnly: true });
          for (const st of terminalStatuses) {
            const row = getProcessRun(checkDb, `pr-term-${st}`);
            assert.equal(row.status, st, `Terminal status "${st}" must not be modified`);
            assert.equal(
              row.finished_at,
              fixedFinishedAt,
              `Terminal finished_at for "${st}" must not change`,
            );
          }
          const activeRow = getProcessRun(checkDb, 'pr-stale-active');
          assert.equal(activeRow.status, 'failed');
          checkDb.close();

          const evRes = await daemon2.http.getEvents({ afterSeq: 0, limit: 100 });
          const recEvents = evRes.json.events.filter((e) => e.event_type === 'process.reconciled');
          assert.equal(
            recEvents.length,
            1,
            `Expected exactly 1 process.reconciled event (for stale active row), got ${recEvents.length}`,
          );
        } finally {
          await daemon2.stop();
        }
      });
    });
  });
});
