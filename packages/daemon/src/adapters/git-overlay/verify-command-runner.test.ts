import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveStatePaths } from '../../config/index.js';
import type { WorktreeSlotIsolationPort } from '../../ports/worktree-isolation.js';
import { createVerifyCommandRunner, defaultVerifyCommandRunner } from './verify-command-runner.js';

describe('adapters/git-overlay/verify-command-runner chronological log streaming', () => {
  it('streams stdout+stderr chronologically to verify-<subtaskRunId>.log and paginates', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-verify-log-'));
    try {
      const statePaths = resolveStatePaths(tmp);
      fs.mkdirSync(statePaths.logsDir, { recursive: true });
      const js =
        "process.stdout.write('s1\\n');setTimeout(()=>{process.stderr.write('e2\\n');setTimeout(()=>{process.stdout.write('s3\\n');process.exit(2)},25)},25)";
      const res = await defaultVerifyCommandRunner.runVerifyCommandProcess({
        command: `node -e "${js}"`,
        cwd: tmp,
        timeoutMs: 10_000,
        subtaskRunId: 'sr_c',
        statePaths,
      });
      assert.equal(res.exitCode, 2);
      assert.equal(res.logPath, path.join(statePaths.logsDir, 'verify-sr_c.log'));
      const raw = fs.readFileSync(res.logPath!, 'utf8');
      const [i1, i2, i3] = ['s1', 'e2', 's3'].map((s) => raw.indexOf(s));
      assert.ok(i1! >= 0 && i2! > i1! && i3! > i2! && /e2/.test(res.outputTail));
      const run = {
        id: 'sr_c',
        processRunId: null,
        verifyOutputTail: 't',
        startedAt: '2026-01-01T00:00:00Z',
        finishedAt: '2026-01-01T00:00:01Z',
      } as never;
      const page = defaultVerifyCommandRunner.readSubtaskRunLogPageFromDisk!({
        statePaths,
        processRunsRepo: undefined,
        run,
        tailLines: 2,
      });
      assert.deepEqual(
        page.entries.map((e) => e.text),
        ['e2', 's3'],
      );
      assert.equal(page.hasMore, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('acquires/releases workspace compile lock and injects WorktreeSlotIsolationPort env vars', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-verify-slot-'));
    try {
      const slotTmp = path.join(tmp, 'slot-tmp');
      fs.mkdirSync(slotTmp, { recursive: true });
      let active = 0;
      let maxActive = 0;
      let acquired = 0;
      let released = 0;
      const waiters: Array<() => void> = [];
      const isolation: WorktreeSlotIsolationPort = {
        getWorktreeSlotEnv: () => ({
          slot: 7,
          portOffset: 700,
          tmpDir: slotTmp,
          env: {
            AD_WORKTREE_SLOT: '7',
            AD_PORT_OFFSET: '700',
            TMPDIR: slotTmp,
            TMP: slotTmp,
            TEMP: slotTmp,
          },
        }),
        acquireWorkspaceCompileLock: async () => {
          acquired += 1;
          if (active >= 1) {
            await new Promise<void>((res) => waiters.push(res));
          } else {
            active += 1;
          }
          maxActive = Math.max(maxActive, active);
          let done = false;
          return () => {
            if (done) return;
            done = true;
            released += 1;
            const next = waiters.shift();
            if (next) next();
            else active = Math.max(0, active - 1);
          };
        },
      };
      const runner = createVerifyCommandRunner({ worktreeSlotIsolation: isolation });
      const checkScript = path.join(tmp, 'check-env.mjs');
      fs.writeFileSync(
        checkScript,
        `if (process.env.AD_WORKTREE_SLOT !== '7' || process.env.AD_PORT_OFFSET !== '700' || process.env.TMPDIR !== ${JSON.stringify(slotTmp)}) process.exit(9);\n`,
        'utf8',
      );
      const [r1, r2] = await Promise.all([
        runner.runVerifyCommandProcess({
          command: `node ${JSON.stringify(checkScript)}`,
          cwd: tmp,
          timeoutMs: 10_000,
          workspaceId: 'ws_slot_verify',
        }),
        runner.runVerifyCommandProcess({
          command: 'node -e "process.exit(3)"',
          cwd: tmp,
          timeoutMs: 10_000,
          workspaceId: 'ws_slot_verify',
        }),
      ]);
      assert.equal(r1.exitCode, 0, r1.outputTail);
      assert.equal(r2.exitCode, 3, r2.outputTail);
      assert.equal(maxActive, 1);
      assert.equal(acquired, 2);
      assert.equal(released, 2);
      assert.equal(active, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('aborts promptly via AbortSignal when stopWin32ProcessTreeFn is omitted', async () => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 80);
    const t0 = Date.now();
    try {
      const res = await defaultVerifyCommandRunner.runVerifyCommandProcess({
        command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`,
        cwd: process.cwd(),
        timeoutMs: 10000,
        signal: ac.signal,
      });
      const elapsed = Date.now() - t0;
      assert.notEqual(res.exitCode, 0);
      assert.ok(elapsed < 1000, `expected < 1000ms abort, took ${String(elapsed)}ms`);
    } finally {
      clearTimeout(timer);
    }
  });
});
