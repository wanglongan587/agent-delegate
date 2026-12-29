import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveStatePaths } from '../../config/index.js';
import { defaultVerifyCommandRunner } from './verify-command-runner.js';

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
});
