import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatCleanStderrFailure, runWithCleanStderr } from './run-with-clean-stderr.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const STDERR_MIRROR_URL = pathToFileURL(
  path.resolve(THIS_DIR, '../../scripts/stderr-mirror-reporter.mjs'),
).href;

describe('tooling/checks/run-with-clean-stderr', () => {
  it('succeeds when child process exits 0 and writes nothing to stderr', async () => {
    const res = await runWithCleanStderr(
      process.execPath,
      ['-e', 'process.stdout.write("all clean\\n");'],
      { captureStdout: true, forwardStderr: false },
    );
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.wroteToStderr, false);
    assert.equal(res.stdoutText, 'all clean\n');
  });

  it('fails with exitCode 1 and repair guidance when child exits 0 but writes a warning to stderr', async () => {
    const res = await runWithCleanStderr(
      process.execPath,
      ['-e', 'console.error("Warning: Each child in a list should have a unique key prop.");'],
      { captureStdout: true, forwardStderr: false },
    );
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.wroteToStderr, true);
    const formatted = formatCleanStderrFailure(res.stderrText);
    assert.match(formatted, /How to fix:/);
    assert.match(formatted, /unique key prop/);
  });

  it('catches console.error inside isolated node:test worker subprocesses via stderr-mirror-reporter', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-clean-stderr-worker-'));
    try {
      const sampleTest = path.join(tmpDir, 'worker-leak.test.mjs');
      fs.writeFileSync(
        sampleTest,
        [
          "import { it } from 'node:test';",
          "it('leaks stderr inside child worker', () => {",
          "  console.error('React act(...) warning inside isolated worker');",
          '});',
          '',
        ].join('\n'),
      );

      const res = await runWithCleanStderr(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--test',
          '--test-reporter=spec',
          '--test-reporter-destination=stdout',
          `--test-reporter=${STDERR_MIRROR_URL}`,
          '--test-reporter-destination=stderr',
          sampleTest,
        ],
        { captureStdout: true, forwardStderr: false, env: { NODE_TEST_CONTEXT: undefined } },
      );
      assert.equal(res.ok, false);
      assert.equal(res.exitCode, 1);
      assert.equal(res.wroteToStderr, true);
      assert.match(res.stderrText, /React act\(\.\.\.\) warning inside isolated worker/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('propagates non-zero child exit code directly', async () => {
    const res = await runWithCleanStderr(
      process.execPath,
      ['-e', 'process.exit(5);'],
      { captureStdout: true, forwardStderr: false },
    );
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 5);
  });
});
