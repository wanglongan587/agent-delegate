import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  assertRawLogPointerSlice,
  eventually,
  extractCanonicalEvent,
  getProcessRun,
  isProcessAlive,
  isProcessFullyReaped,
  queryProcessRuns,
  readLinuxBootId,
  readProcStat,
  seedProcessRun,
  spawnInnocentProcess,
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

async function waitForRunTerminal(daemon, runId, timeoutMs = 15_000) {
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

describe('[T2] Boundary, Resilience & PID-Reuse Safety Tests for Streamer & Reconciler (F7-F8)', () => {
  describe('[T2][F7] Malformed JSONL, Giant Frames, Missing EOF Newline, CRLF, OOM Cap & EPIPE', () => {
    it('[T2][F7] F7-T2-01: survives [scenario:malformed-jsonl] banner & broken JSON lines while keeping exact RawLogPointer alignment', async () => {
      await withFreshDaemon({ label: 'f7-malformed' }, async (daemon, world) => {
        const repo = world.createGitRepo();
        const seqBefore = await daemon.latestSeqId();

        // First exercise Fake CLI [scenario:malformed-jsonl] directly
        const fakeRun = await launchDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:malformed-jsonl] test resilience',
          cwd: repo.repoDir,
        });
        const fakeDetail = await waitForRunTerminal(daemon, fakeRun.runId);
        assert.equal(fakeDetail.status, 'completed');

        // Also verify exact byte-offset alignment past explicit non-JSON banner & truncated JSON line
        const bannerStub = world.writeCliStub(
          'malformed-offset-claude',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
process.stdin.resume();
fs.writeSync(1, 'CLI starting up... warning banner\\n');
fs.writeSync(1, JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-mal-1', model: 'claude-sonnet-4-5' }) + '\\n');
fs.writeSync(1, '{broken_truncated_json_line: [1, 2\\n');
fs.writeSync(1, JSON.stringify({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 'tc_after_bad', name: 'Read', input: { path: 'a.txt' } }] },
}) + '\\n');
fs.writeSync(1, JSON.stringify({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: 'tc_after_bad', content: 'ok', is_error: false }] },
}) + '\\n');
fs.writeSync(1, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-mal-1', result: 'recovered' }) + '\\n');
process.exit(0);
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: bannerStub } });
        try {
          const seq2 = await d2.latestSeqId();
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: 'malformed alignment',
            cwd: repo.repoDir,
          });
          const detail = await waitForRunTerminal(d2, runId);
          assert.equal(detail.status, 'completed');

          const rawFile = fs.readFileSync(detail.logPath, 'utf8');
          assert.equal(rawFile.includes('CLI starting up... warning banner'), true);
          assert.equal(rawFile.includes('{broken_truncated_json_line'), true);

          const evRes = await d2.http.getEvents({ afterSeq: seq2, limit: 100 });
          const toolEvents = evRes.json.events
            .map(extractCanonicalEvent)
            .filter(
              (e) =>
                e?.canonicalType === 'tool_call_started' ||
                e?.canonicalType === 'tool_call_finished',
            );
          assert.equal(toolEvents.length, 2);
          for (const te of toolEvents) {
            const sliced = assertRawLogPointerSlice(te.event.rawPointer, 'post-malformed pointer');
            assert.equal(sliced.text.includes('tc_after_bad'), true);
          }
        } finally {
          await d2.stop();
        }
        assert.ok(seqBefore >= 0);
      });
    });

    it('[T2][F7] F7-T2-02: reassembles a giant 1.5 MiB single-line JSONL frame (>64 KiB OS pipe buffer) with exact byte offsets', async () => {
      await withFreshDaemon({ label: 'f7-giant-line' }, async (daemon, world) => {
        const giantStub = world.writeCliStub(
          'giant-line-claude',
          `#!/usr/bin/env node
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
process.stdin.resume();
const writeLine = (obj) => new Promise((resolve, reject) => {
  const ok = process.stdout.write(JSON.stringify(obj) + '\\n', (err) => err ? reject(err) : resolve());
  if (!ok) process.stdout.once('drain', resolve);
});
(async () => {
  await writeLine({ type: 'system', subtype: 'init', session_id: 's-giant', model: 'claude-sonnet-4-5' });
  await writeLine({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tc_giant_1', name: 'Read', input: { path: 'huge.log' } }] },
  });
  const bigOutput = 'G'.repeat(1_550_000);
  await writeLine({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tc_giant_1', content: bigOutput, is_error: false }] },
  });
  await writeLine({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tc_after_giant_2', name: 'Read', input: { path: 'after.txt' } }] },
  });
  await writeLine({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tc_after_giant_2', content: 'small', is_error: false }] },
  });
  await writeLine({ type: 'result', subtype: 'success', is_error: false, session_id: 's-giant', result: 'done' });
  process.exit(0);
})();
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: giantStub } });
        try {
          const repo = world.createGitRepo();
          const seqBefore = await d2.latestSeqId();
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: 'giant 1.5 MiB line',
            cwd: repo.repoDir,
          });
          const detail = await waitForRunTerminal(d2, runId, 20_000);
          assert.equal(detail.status, 'completed');

          const evRes = await d2.http.getEvents({ afterSeq: seqBefore, limit: 200 });
          const toolEvents = evRes.json.events
            .map(extractCanonicalEvent)
            .filter(
              (e) =>
                e?.canonicalType === 'tool_call_started' ||
                e?.canonicalType === 'tool_call_finished',
            );

          const giantFinish = toolEvents.find(
            (e) => e.canonicalType === 'tool_call_finished' && e.event.toolCallId === 'tc_giant_1',
          );
          assert.ok(giantFinish, 'Expected giant tool_call_finished event');
          assert.ok(
            giantFinish.event.rawPointer.byteLength >= 1_550_000,
            `Expected giant pointer byteLength >= 1.55MB, got ${giantFinish.event.rawPointer.byteLength}`,
          );
          assertRawLogPointerSlice(giantFinish.event.rawPointer, 'giant 1.5 MiB pointer');

          const secondStart = toolEvents.find(
            (e) =>
              e.canonicalType === 'tool_call_started' && e.event.toolCallId === 'tc_after_giant_2',
          );
          assert.ok(secondStart, 'Expected second tool_call_started after giant frame');
          const slicedSecond = assertRawLogPointerSlice(
            secondStart.event.rawPointer,
            'pointer after giant frame',
          );
          assert.equal(slicedSecond.text.includes('tc_after_giant_2'), true);
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T2][F7] F7-T2-03: flushes final stdout JSONL frame lacking a trailing newline (0x0a) at process EOF', async () => {
      await withFreshDaemon({ label: 'f7-no-trailing-nl' }, async (daemon, world) => {
        const noTrailingNlStub = world.writeCliStub(
          'no-nl-claude',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
process.stdin.resume();
fs.writeSync(1, JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-eof', model: 'claude-sonnet-4-5' }) + '\\n');
fs.writeSync(1, JSON.stringify({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 'tc_eof_1', name: 'Read', input: { path: 'README.md' } }] },
}) + '\\n');
fs.writeSync(1, JSON.stringify({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: 'tc_eof_1', content: 'ok', is_error: false }] },
}) + '\\n');
// Deliberately omit trailing \\n on final result frame!
fs.writeSync(1, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-eof', result: 'flushed_on_eof' }));
process.exit(0);
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: noTrailingNlStub } });
        try {
          const repo = world.createGitRepo();
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: 'final line without newline',
            cwd: repo.repoDir,
          });
          const detail = await waitForRunTerminal(d2, runId);
          assert.equal(
            detail.status,
            'completed',
            'Final JSONL frame without trailing \\n must be flushed at EOF',
          );

          const logContent = fs.readFileSync(detail.logPath, 'utf8');
          assert.equal(logContent.includes('flushed_on_eof'), true);
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T2][F7] F7-T2-04: handles CRLF (\\r\\n) line endings without JSON syntax errors or -1 byte-per-line offset drift', async () => {
      await withFreshDaemon({ label: 'f7-crlf' }, async (daemon, world) => {
        const crlfStub = world.writeCliStub(
          'crlf-claude',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
process.stdin.resume();
const lines = [
  { type: 'system', subtype: 'init', session_id: 's-crlf', model: 'claude-sonnet-4-5' },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'line1' }] } },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'line2' }] } },
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tc_crlf_1', name: 'Read', input: { path: 'a.txt' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tc_crlf_1', content: 'ok', is_error: false }] } },
  { type: 'result', subtype: 'success', is_error: false, session_id: 's-crlf', result: 'done' },
];
for (const obj of lines) {
  fs.writeSync(1, JSON.stringify(obj) + '\\r\\n');
}
process.exit(0);
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: crlfStub } });
        try {
          const repo = world.createGitRepo();
          const seqBefore = await d2.latestSeqId();
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: 'crlf offsets',
            cwd: repo.repoDir,
          });
          const detail = await waitForRunTerminal(d2, runId);
          assert.equal(detail.status, 'completed');

          const evRes = await d2.http.getEvents({ afterSeq: seqBefore, limit: 100 });
          const toolEvents = evRes.json.events
            .map(extractCanonicalEvent)
            .filter(
              (e) =>
                e?.canonicalType === 'tool_call_started' ||
                e?.canonicalType === 'tool_call_finished',
            );
          assert.equal(toolEvents.length, 2);
          for (const te of toolEvents) {
            const sliced = assertRawLogPointerSlice(te.event.rawPointer, 'CRLF pointer');
            assert.equal(sliced.text.includes('tc_crlf_1'), true);
          }
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T2][F7] F7-T2-05: guards against unbounded 40 MiB newline-less stdout stream without crashing Daemon via OOM', async () => {
      await withFreshDaemon({ label: 'f7-oom-cap' }, async (daemon, world) => {
        const runawayStub = world.writeCliStub(
          'runaway-40mb-claude',
          `#!/usr/bin/env node
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
if (process.argv[2] === 'auth' || process.argv.includes('--help') || process.argv.includes('-h')) {
  process.exit(1);
}
process.stdin.resume();
process.stdout.on('error', () => process.exit(1));
const chunk = Buffer.alloc(1024 * 1024, 0x41); // 1 MiB of 'A' with ZERO 0x0a bytes
let sent = 0;
const pump = () => {
  while (sent < 40) {
    sent += 1;
    if (!process.stdout.write(chunk)) {
      process.stdout.once('drain', pump);
      return;
    }
  }
  process.exit(1);
};
pump();
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: runawayStub } });
        try {
          const repo = world.createGitRepo();
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: 'trigger 40MB newline-less stream',
            cwd: repo.repoDir,
          });

          await waitForRunTerminal(d2, runId, 20_000);

          const health = await d2.http.getHealth();
          assert.equal(
            health.status,
            200,
            'Daemon must remain healthy after unbounded line guard triggers',
          );
          assert.equal(health.json.ok, true);
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T2][F7] F7-T2-06: handles immediate child stdin close & exit (EPIPE) without unhandled daemon error', async () => {
      await withFreshDaemon({ label: 'f7-epipe' }, async (daemon, world) => {
        const epipeStub = world.writeCliStub(
          'epipe-claude',
          `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('2.1.0');
  process.exit(0);
}
if (process.argv[2] === 'auth' || process.argv.includes('--help') || process.argv.includes('-h')) {
  process.exit(1);
}
try { fs.closeSync(0); } catch {}
process.stderr.write('Immediate exit closing stdin\\n');
process.exit(1);
`,
        );

        const d2 = await daemon.restart({ binOverrides: { claude: epipeStub } });
        try {
          const repo = world.createGitRepo();
          // Pass large prompt to maximize write pressure onto closed child stdin pipe
          const bigPrompt = 'PROMPT_PAYLOAD_'.repeat(8000);
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'claude-code',
            prompt: bigPrompt,
            cwd: repo.repoDir,
          });

          const detail = await waitForRunTerminal(d2, runId);
          assert.equal(detail.status, 'failed');

          const health = await d2.http.getHealth();
          assert.equal(health.status, 200, 'Daemon must survive EPIPE on child stdin cleanly');
          assert.equal(health.json.ok, true);
        } finally {
          await d2.stop();
        }
      });
    });
  });

  describe('[T2][F8] PID-Reuse Safety, Reboot boot_id Guard, SIGKILL Orphan Reap, Zombies & Weird comm', () => {
    it('[T2][F8] F8-T2-01: CRITICAL — never signals an innocent live process when process_start_ticks mismatches (recycled PID)', async () => {
      await withFreshDaemon({ label: 'f8-pid-recycle' }, async (daemon1, world) => {
        await daemon1.stop();

        const innocent = await spawnInnocentProcess({
          tempDir: world.rootDir,
          tracker: world.tracker,
        });
        assert.equal(innocent.isAlive(), true);

        const db = daemon1.openDb({ readOnly: false });
        seedProcessRun(db, {
          id: 'pr-recycled-pid',
          status: 'running',
          stop_requested: 0,
          pid: innocent.pid,
          pgid: innocent.pgid,
          boot_id: innocent.bootId,
          // Mismatched start ticks (simulating OS kernel recycling PID to a newer innocent process)
          process_start_ticks: String(Number(innocent.startTicks) + 99999),
        });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const checkDb = daemon2.openDb({ readOnly: true });
          const row = getProcessRun(checkDb, 'pr-recycled-pid');
          checkDb.close();

          assert.equal(row.status, 'failed');
          assert.ok(row.finished_at);
          assert.equal(innocent.isAlive(), true, 'Innocent recycled-PID process MUST remain alive');
          assert.equal(innocent.wasSignaled(), false, 'Zero signals may be sent to recycled PID');
        } finally {
          await daemon2.stop();
          await innocent.stop();
        }
      });
    });

    it('[T2][F8] F8-T2-02: CRITICAL — never signals an innocent live process on boot_id mismatch even if PID & ticks collide', async () => {
      await withFreshDaemon({ label: 'f8-bootid-mismatch' }, async (daemon1, world) => {
        await daemon1.stop();

        const innocent = await spawnInnocentProcess({
          tempDir: world.rootDir,
          tracker: world.tracker,
        });

        const db = daemon1.openDb({ readOnly: false });
        seedProcessRun(db, {
          id: 'pr-reboot-collision',
          status: 'running',
          stop_requested: 0,
          pid: innocent.pid,
          pgid: innocent.pgid,
          boot_id: '00000000-0000-4000-8000-000000000000',
          process_start_ticks: innocent.startTicks, // Exact ticks collision, but different boot_id!
        });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const checkDb = daemon2.openDb({ readOnly: true });
          const row = getProcessRun(checkDb, 'pr-reboot-collision');
          checkDb.close();

          assert.equal(row.status, 'failed');
          assert.ok(row.finished_at);
          assert.equal(innocent.isAlive(), true, 'Post-reboot live process MUST remain alive');
          assert.equal(
            innocent.wasSignaled(),
            false,
            'Zero signals may be sent when boot_id differs',
          );
        } finally {
          await daemon2.stop();
          await innocent.stop();
        }
      });
    });

    it('[T2][F8] F8-T2-03: terminates and reconciles genuinely orphaned live child (matching boot_id + ticks) after SIGKILL of Daemon #1', async () => {
      await withFreshDaemon(
        { label: 'f8-sigkill-daemon', supervisorBackend: 'process_group' },
        async (daemon1, world) => {
          // Use a stub that ignores stdin EOF so child stays alive when Daemon #1 is SIGKILLed
          const survivorStub = world.writeCliStub(
            'survivor-hang-pi',
            `#!/usr/bin/env node
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('0.5.0');
  process.exit(0);
}
if (process.argv.includes('--list-models')) {
  console.log('anthropic/claude-sonnet-4-5');
  process.exit(0);
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.exit(0);
}
process.stdin.resume();
process.stdout.write(JSON.stringify({ type: 'session', id: 's-surv-1' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn_start' }) + '\\n');
setInterval(() => {}, 1000);
`,
          );

          const d1 = await daemon1.restart({
            supervisorBackend: 'process_group',
            binOverrides: { pi: survivorStub },
          });

          const repo = world.createGitRepo();
          const { runId } = await launchDriverRun(d1, {
            adapterId: 'pi',
            prompt: 'hang across daemon sigkill',
            cwd: repo.repoDir,
          });

          let orphanRow = null;
          await eventually(async () => {
            const db = d1.openDb({ readOnly: true });
            try {
              const rows = queryProcessRuns(db).filter((r) => r.status === 'running' && r.pid > 0);
              if (rows.length > 0) {
                orphanRow = rows[rows.length - 1];
                return true;
              }
              return false;
            } finally {
              db.close();
            }
          });

          const orphanPid = orphanRow.pid;
          world.tracker.trackPid(orphanPid, orphanRow.pgid, 'safety-net-orphan');

          // Abruptly SIGKILL Daemon #1 without graceful shutdown
          await d1.kill9();
          if (process.platform === 'linux') {
            assert.equal(
              isProcessAlive(orphanPid),
              true,
              `Detached child ${orphanPid} should still be alive right after daemon SIGKILL`,
            );
          }
          assert.ok(runId);

          // Boot Daemon #2 on the same stateDir -> startup reconciler must reconcile/reap orphanRow!
          const daemon2 = await startDaemon({
            stateDir: d1.stateDir,
            fakeHome: world.fakeHome,
            supervisorBackend: 'process_group',
            tracker: world.tracker,
          });
          try {
            if (process.platform === 'linux') {
              await eventually(() => isProcessFullyReaped(orphanPid), {
                timeoutMs: 8_000,
                message: `Daemon #2 startup reconciler failed to reap orphaned child PID ${orphanPid}`,
              });
            }

            let reconciled;
            const checkDb = daemon2.openDb({ readOnly: true });
            try {
              reconciled = getProcessRun(checkDb, orphanRow.id);
            } finally {
              checkDb.close();
            }
            assert.equal(['failed', 'stopped'].includes(reconciled.status), true);
            assert.ok(reconciled.finished_at);

            const evRes = await daemon2.http.getEvents({ afterSeq: 0, limit: 200 });
            const recEvt = evRes.json.events.find((e) => e.event_type === 'process.reconciled');
            assert.ok(recEvt, 'Expected process.reconciled audit event');
          } finally {
            await daemon2.stop();
          }
        },
      );
    });

    it('[T2][F8] F8-T2-04: treats zombie process (state === "Z" in /proc/<pid>/stat) as dead during startup reconciliation', async () => {
      await withFreshDaemon({ label: 'f8-zombie-reconcile' }, async (daemon1, world) => {
        await daemon1.stop();

        if (process.platform !== 'linux') {
          assert.equal(readProcStat(process.pid), null, 'Non-Linux hosts have no /proc/<pid>/stat');
          const db = daemon1.openDb({ readOnly: false });
          seedProcessRun(db, {
            id: 'pr-dead-nonlinux',
            status: 'running',
            stop_requested: 0,
            pid: 99999999,
            pgid: 99999999,
            boot_id: null,
            process_start_ticks: null,
          });
          db.close();
          const daemon2 = await startDaemon({
            stateDir: daemon1.stateDir,
            fakeHome: world.fakeHome,
            tracker: world.tracker,
          });
          try {
            const checkDb = daemon2.openDb({ readOnly: true });
            const row = getProcessRun(checkDb, 'pr-dead-nonlinux');
            checkDb.close();
            assert.equal(row.status, 'failed');
            assert.ok(row.finished_at);
          } finally {
            await daemon2.stop();
          }
          return;
        }

        // Create a real Linux zombie process via python3 os.fork() where child _exits immediately while parent holds off waitpid
        const zombieHolder = spawn(
          'python3',
          [
            '-c',
            `
import os, sys, time
pid = os.fork()
if pid == 0:
    os._exit(0)
sys.stdout.write(str(pid) + "\\n")
sys.stdout.flush()
time.sleep(30)
`,
          ],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        world.tracker.trackProcess(zombieHolder, { label: 'zombie-holder' });

        const zpid = await new Promise((resolve, reject) => {
          let out = '';
          zombieHolder.stdout.on('data', (c) => {
            out += c.toString('utf8');
            if (out.includes('\n')) resolve(Number(out.trim()));
          });
          zombieHolder.once('error', reject);
        });

        let zStat = null;
        await eventually(
          () => {
            zStat = readProcStat(zpid);
            return Boolean(zStat && zStat.state === 'Z');
          },
          { timeoutMs: 3_000, message: `Expected child ${zpid} to enter 'Z' zombie state` },
        );

        const db = daemon1.openDb({ readOnly: false });
        seedProcessRun(db, {
          id: 'pr-zombie-1',
          status: 'running',
          stop_requested: 0,
          pid: zpid,
          pgid: zStat.pgid,
          boot_id: readLinuxBootId(),
          process_start_ticks: zStat.startTicks,
        });
        db.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const checkDb = daemon2.openDb({ readOnly: true });
          const row = getProcessRun(checkDb, 'pr-zombie-1');
          checkDb.close();
          assert.equal(
            row.status,
            'failed',
            'Zombie process must be reconciled immediately as dead/failed',
          );
          assert.ok(row.finished_at);
        } finally {
          await daemon2.stop();
          try {
            zombieHolder.kill('SIGKILL');
          } catch {}
        }
      });
    });

    it('[T2][F8] F8-T2-05: parses numeric process_start_ticks accurately when executable comm contains spaces and ") "', async () => {
      await withFreshDaemon({ label: 'f8-weird-comm' }, async (daemon, world) => {
        if (process.platform !== 'linux') {
          // On non-Linux, verify custom binary paths containing spaces and ") " execute and reconcile cleanly.
          const spacedPi = world.writeCliStub(
            'evil ) nm (2)',
            `if (process.argv.includes('--version') || process.argv.includes('-v')) { console.log('0.5.0'); process.exit(0); }
if (process.argv.includes('--list-models')) { console.log('anthropic/claude-sonnet-4-5'); process.exit(0); }
if (process.argv.includes('--help') || process.argv.includes('-h')) { process.exit(0); }
process.stdin.resume();
process.stdout.write(JSON.stringify({ type: 'session', id: 's-comm' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn_start' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [] }) + '\\n');
process.exit(0);
`,
          );
          const d2 = await daemon.restart({
            supervisorBackend: 'process_group',
            binOverrides: { pi: spacedPi },
          });
          try {
            const repo = world.createGitRepo();
            const { runId } = await launchDriverRun(d2, {
              adapterId: 'pi',
              prompt: 'test spaced binary name',
              cwd: repo.repoDir,
            });
            await waitForRunTerminal(d2, runId);
          } finally {
            await d2.stop();
          }
          return;
        }
        // Linux TASK_COMM_LEN is 16 bytes (max 15 chars): "evil ) nm (2)" = 13 chars containing spaces + ") "!
        // Create a symlink to node named "evil ) nm (2)" and a tiny wrapper invoking it so kernel comm = "evil ) nm (2)"
        const weirdNodeLink = path.join(world.stubsDir, 'evil ) nm (2)');
        fs.symlinkSync(process.execPath, weirdNodeLink);

        const weirdPiScript = path.join(world.stubsDir, 'weird-pi-entry.cjs');
        fs.writeFileSync(
          weirdPiScript,
          `
if (process.argv.includes('--version') || process.argv.includes('-v')) { console.log('0.5.0'); process.exit(0); }
if (process.argv.includes('--list-models')) { console.log('anthropic/claude-sonnet-4-5'); process.exit(0); }
if (process.argv.includes('--help') || process.argv.includes('-h')) { process.exit(0); }
process.stdin.resume();
process.stdout.write(JSON.stringify({ type: 'session', id: 's-comm' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn_start' }) + '\\n');
setInterval(() => {}, 1000);
`,
          'utf8',
        );

        const execWrapper = world.writeCliStub(
          'weird-comm-launcher',
          `#!/bin/sh
exec ${JSON.stringify(weirdNodeLink)} ${JSON.stringify(weirdPiScript)} "$@"
`,
        );

        const d2 = await daemon.restart({
          supervisorBackend: 'process_group',
          binOverrides: { pi: execWrapper },
        });
        try {
          const repo = world.createGitRepo();
          const { runId } = await launchDriverRun(d2, {
            adapterId: 'pi',
            prompt: 'test weird comm stat parsing',
            cwd: repo.repoDir,
          });

          let row = null;
          await eventually(async () => {
            const db = d2.openDb({ readOnly: true });
            try {
              const rows = queryProcessRuns(db).filter((r) => r.status === 'running' && r.pid > 0);
              if (rows.length > 0) {
                row = rows[rows.length - 1];
                return true;
              }
              return false;
            } finally {
              db.close();
            }
          });

          const liveStat = readProcStat(row.pid);
          assert.ok(liveStat);
          assert.equal(
            liveStat.comm.includes(') '),
            true,
            `Expected comm to contain ") ", got "${liveStat.comm}"`,
          );
          assert.match(
            String(row.process_start_ticks || ''),
            /^\d+$/,
            `process_start_ticks must be pure digits via lastIndexOf(") "), got "${row.process_start_ticks}"`,
          );
          assert.equal(String(row.process_start_ticks), liveStat.startTicks);

          await d2.http.abortDriverRun(runId);
          await waitForRunTerminal(d2, runId);
        } finally {
          await d2.stop();
        }
      });
    });

    it('[T2][F8] F8-T2-06: reconciles pre-spawn crash row (status="starting", pid=NULL, ticks=NULL) cleanly without null-pointer crash', async () => {
      await withFreshDaemon({ label: 'f8-null-starting' }, async (daemon1, world) => {
        await daemon1.stop();

        const db = daemon1.openDb({ readOnly: false });
        seedProcessRun(db, {
          id: 'pr-null-starting',
          status: 'starting',
          pid: null,
          pgid: null,
          boot_id: null,
          process_start_ticks: null,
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
          const row = getProcessRun(checkDb, 'pr-null-starting');
          checkDb.close();

          assert.equal(row.status, 'failed');
          assert.ok(row.finished_at);

          const evRes = await daemon2.http.getEvents({ afterSeq: 0, limit: 100 });
          const recEvt = evRes.json.events.find(
            (e) =>
              e.event_type === 'process.reconciled' &&
              (e.run_id === 'pr-null-starting' ||
                JSON.stringify(e.payload).includes('pr-null-starting')),
          );
          assert.ok(
            recEvt,
            'Expected process.reconciled event for pre-spawn null-PID starting row',
          );
        } finally {
          await daemon2.stop();
        }
      });
    });
  });
});
