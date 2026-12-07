import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const WAVE2_E2E_ROOT = __dirname;
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const SUITES_DIR = path.join(WAVE2_E2E_ROOT, 'suites');

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*m/g, '');
}

export function resolveSuiteFiles(suitesDir = SUITES_DIR) {
  if (!fs.existsSync(suitesDir)) {
    return [];
  }
  return fs
    .readdirSync(suitesDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith('.test.mjs'))
    .map((ent) => path.join(suitesDir, ent.name))
    .sort();
}

function parseSpecSummaryCounts(output, files = [], cwd = REPO_ROOT) {
  const cleanOutput = stripAnsi(output);
  const getMetric = (label) => {
    const regex = new RegExp(`^[ℹi]\\s+${label}\\s+(\\d+)\\s*$`, 'gm');
    let match;
    let last = null;
    while ((match = regex.exec(cleanOutput)) !== null) {
      last = Number(match[1]);
    }
    return last;
  };

  const fileCandidates = new Set();
  for (const f of files) {
    fileCandidates.add(f);
    fileCandidates.add(path.resolve(cwd, f));
    fileCandidates.add(path.relative(cwd, f));
  }

  let unmatchedFiles = 0;
  for (const line of cleanOutput.split('\n')) {
    const m = /^✔\s+(.+?)\s+\([\d.]+(?:ms|s)\)\s*$/.exec(line);
    if (m && fileCandidates.has(m[1].trim())) {
      unmatchedFiles += 1;
    }
  }

  const tests = getMetric('tests') ?? 0;
  const suites = getMetric('suites') ?? 0;
  const pass = getMetric('pass') ?? 0;
  const fail = getMetric('fail') ?? 0;
  const cancelled = getMetric('cancelled') ?? 0;
  const skipped = getMetric('skipped') ?? 0;
  const todo = getMetric('todo') ?? 0;

  const leafTests = Math.max(0, tests - unmatchedFiles);
  const leafPass = Math.max(0, pass - unmatchedFiles);

  return {
    tests,
    suites,
    pass,
    fail,
    cancelled,
    skipped,
    todo,
    unmatchedFiles,
    leafTests,
    leafPass,
  };
}

function runNodeTestSuites(
  files,
  { filter, timeoutMs = 180_000, cwd = REPO_ROOT, env = process.env } = {},
) {
  return new Promise((resolve, reject) => {
    const nodeArgs = [
      '--disable-warning=ExperimentalWarning',
      '--test',
      '--test-concurrency=1',
      `--test-timeout=${timeoutMs}`,
      '--test-reporter=spec',
    ];
    if (filter) {
      nodeArgs.push(`--test-name-pattern=${filter}`);
    }
    nodeArgs.push(...files);

    const child = spawn(process.execPath, nodeArgs, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });

    child.on('error', reject);

    child.on('close', (code) => {
      const counts = parseSpecSummaryCounts(`${stdout}\n${stderr}`, files, cwd);
      const ok =
        code === 0 &&
        counts.fail === 0 &&
        counts.cancelled === 0 &&
        counts.skipped === 0 &&
        counts.todo === 0 &&
        counts.leafPass > 0 &&
        counts.leafPass === counts.leafTests;

      resolve({
        ok,
        exitCode: ok ? 0 : code || 1,
        counts,
      });
    });
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        filter: { type: 'string' },
        list: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    });
  } catch (err) {
    process.stderr.write(`[run-e2e-wave2] Invalid arguments: ${err.message}\n`);
    process.exit(1);
  }

  const { values } = parsed;
  if (values.help) {
    process.stdout.write(
      'Usage: node --disable-warning=ExperimentalWarning tests/e2e-wave2/run-e2e-wave2.mjs [--filter <regex>] [--list]\n',
    );
    process.exit(0);
  }

  const suiteFiles = resolveSuiteFiles();
  if (suiteFiles.length === 0) {
    process.stderr.write(`[run-e2e-wave2] No test files found in ${SUITES_DIR}\n`);
    process.exit(1);
  }

  if (values.list) {
    for (const f of suiteFiles) {
      process.stdout.write(`${path.relative(REPO_ROOT, f)}\n`);
    }
    process.exit(0);
  }

  const runTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-w2-e2e-run-'));
  let exitCode = 1;
  try {
    const startedAt = Date.now();
    process.stdout.write(
      `=== [run-e2e-wave2] Executing ${suiteFiles.length} Wave 2 E2E suite(s) (concurrency=1, timeout=180000ms) ===\n`,
    );

    const result = await runNodeTestSuites(suiteFiles, {
      filter: values.filter,
      env: {
        ...process.env,
        TMPDIR: runTmpDir,
        TMP: runTmpDir,
        TEMP: runTmpDir,
      },
    });

    const leakedTempDirs = fs.readdirSync(runTmpDir).sort();
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    const { counts } = result;

    process.stdout.write(
      `\n=== [run-e2e-wave2] Summary (${elapsedSec}s): tests=${counts.leafTests} pass=${counts.leafPass} fail=${counts.fail} cancelled=${counts.cancelled} skipped=${counts.skipped} todo=${counts.todo} ===\n`,
    );

    if (leakedTempDirs.length > 0) {
      process.stderr.write(
        `[run-e2e-wave2] Temp dir leak detected in ${runTmpDir}: ${leakedTempDirs.join(', ')}\n`,
      );
      exitCode = 1;
    } else {
      exitCode = result.ok ? 0 : result.exitCode || 1;
    }
  } finally {
    fs.rmSync(runTmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  process.exit(exitCode);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`[run-e2e-wave2] Fatal error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
