import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { E2E_ROOT, REPO_ROOT } from './harness/paths.mjs';

const DEFAULT_E2E_CONCURRENCY = Math.min(
  4,
  Math.max(
    1,
    typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
  ),
);
const DEFAULT_E2E_TIMEOUT_MS = 240_000;

export const VALID_PLATFORMS = new Set(['auto', 'all', 'cross', 'posix', 'windows']);
export const VALID_SUITES = new Set(['all', 'journeys', 'browser']);

export function resolveTestFiles({
  platform = 'auto',
  suite = 'all',
  e2eRoot = E2E_ROOT,
  hostPlatform = process.platform,
} = {}) {
  if (!VALID_PLATFORMS.has(platform)) {
    throw new Error(
      `Invalid --platform "${platform}". Expected one of: auto, all, cross, posix, windows.`,
    );
  }
  if (!VALID_SUITES.has(suite)) {
    throw new Error(`Invalid --suite "${suite}". Expected one of: all, journeys, browser.`);
  }

  const dirs = [];
  if (suite === 'all' || suite === 'journeys') {
    if (platform === 'auto') {
      dirs.push('journeys');
      dirs.push(hostPlatform === 'win32' ? 'platform-windows' : 'platform-posix');
    } else if (platform === 'all') {
      dirs.push('journeys', 'platform-posix', 'platform-windows');
    } else if (platform === 'cross') {
      dirs.push('journeys');
    } else if (platform === 'posix') {
      dirs.push('platform-posix');
    } else if (platform === 'windows') {
      dirs.push('platform-windows');
    }
  }

  const files = [];
  for (const relDir of dirs) {
    const dir = path.join(e2eRoot, relDir);
    if (!fs.existsSync(dir)) continue;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.endsWith('.test.mjs'))
      .map((ent) => ent.name)
      .sort();
    for (const name of entries) {
      files.push(path.join(dir, name));
    }
  }

  return files;
}

export function resolveBrowserScripts(e2eRoot = E2E_ROOT) {
  const dir = path.join(e2eRoot, 'browser');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith('.mjs'))
    .map((ent) => path.join(dir, ent.name))
    .sort();
}

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*m/g, '');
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

export function executeTestFiles(
  files,
  {
    concurrency = DEFAULT_E2E_CONCURRENCY,
    filter,
    timeoutMs = DEFAULT_E2E_TIMEOUT_MS,
    quiet = false,
    cwd = REPO_ROOT,
    env = process.env,
    allowZeroMatches = false,
  } = {},
) {
  if (!Array.isArray(files) || files.length === 0) {
    return Promise.resolve({
      ok: false,
      exitCode: 1,
      reason: 'Zero test files matched selection',
      counts: {
        tests: 0,
        suites: 0,
        pass: 0,
        fail: 0,
        cancelled: 0,
        skipped: 0,
        todo: 0,
        unmatchedFiles: 0,
        leafTests: 0,
        leafPass: 0,
      },
      stdout: '',
      stderr: '',
    });
  }

  return new Promise((resolve, reject) => {
    const nodeArgs = [
      '--disable-warning=ExperimentalWarning',
      '--test',
      `--test-concurrency=${Math.max(1, Number(concurrency) || DEFAULT_E2E_CONCURRENCY)}`,
      `--test-timeout=${Math.max(1000, Number(timeoutMs) || DEFAULT_E2E_TIMEOUT_MS)}`,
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
      if (!quiet) process.stdout.write(chunk);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (!quiet) process.stderr.write(chunk);
    });

    child.on('error', reject);

    child.on('close', (code) => {
      const counts = parseSpecSummaryCounts(`${stdout}\n${stderr}`, files, cwd);
      const hasEnoughLeafTests = allowZeroMatches ? counts.leafTests >= 0 : counts.leafTests > 0;
      const ok =
        code === 0 &&
        hasEnoughLeafTests &&
        counts.leafPass === counts.leafTests &&
        counts.fail === 0 &&
        counts.cancelled === 0 &&
        counts.skipped === 0 &&
        counts.todo === 0;

      let reason = null;
      if (!ok) {
        if (code !== 0) reason = `node --test exited with code ${code}`;
        else if (counts.leafTests === 0)
          reason = filter
            ? `Zero leaf test cases matched --filter "${filter}"`
            : 'Zero leaf test cases executed';
        else if (counts.fail > 0 || counts.cancelled > 0)
          reason = `${counts.fail + counts.cancelled} test(s) failed/cancelled`;
        else if (counts.skipped > 0 || counts.todo > 0)
          reason = `${counts.skipped + counts.todo} test(s) were skipped/todo (forbidden)`;
        else
          reason = `Pass count (${counts.leafPass}) did not equal total leaf tests (${counts.leafTests})`;
      }

      resolve({
        ok,
        exitCode: ok ? 0 : code || 1,
        reason,
        counts,
        stdout,
        stderr,
      });
    });
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        platform: { type: 'string', default: 'auto' },
        suite: { type: 'string', default: 'all' },
        filter: { type: 'string' },
        concurrency: {
          type: 'string',
          default: process.env.E2E_CONCURRENCY || String(DEFAULT_E2E_CONCURRENCY),
        },
        timeout: { type: 'string', default: String(DEFAULT_E2E_TIMEOUT_MS) },
        list: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    });
  } catch (err) {
    process.stderr.write(`[run-e2e] Invalid arguments: ${err.message}\n`);
    process.exit(1);
  }

  const { values } = parsed;
  if (values.help) {
    process.stdout.write(
      'Usage: node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs [--platform auto|all|cross|posix|windows] [--suite all|journeys|browser] [--filter <regex>] [--concurrency <n>] [--timeout <ms>] [--list]\n',
    );
    process.exit(0);
  }

  let selectedFiles;
  try {
    selectedFiles =
      values.suite === 'browser'
        ? resolveBrowserScripts(E2E_ROOT)
        : resolveTestFiles({ platform: values.platform, suite: values.suite, e2eRoot: E2E_ROOT });
  } catch (err) {
    process.stderr.write(`[run-e2e] ${err.message}\n`);
    process.exit(1);
  }

  if (values.list) {
    for (const file of selectedFiles) {
      process.stdout.write(`${path.relative(REPO_ROOT, file)}\n`);
    }
    process.exit(0);
  }

  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    process.stderr.write(`[run-e2e] Invalid --concurrency: ${values.concurrency}\n`);
    process.exit(1);
  }

  const timeoutMs = Number(values.timeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) {
    process.stderr.write(`[run-e2e] Invalid --timeout: ${values.timeout}\n`);
    process.exit(1);
  }

  if (values.suite === 'browser') {
    let ok = true;
    for (const script of selectedFiles) {
      process.stdout.write(
        `\n=== [run-e2e] Executing browser script ${path.relative(REPO_ROOT, script)} ===\n`,
      );
      const code = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
          cwd: REPO_ROOT,
          env: process.env,
          stdio: 'inherit',
        });
        child.on('error', reject);
        child.on('close', (c) => resolve(c ?? 1));
      });
      if (code !== 0) {
        ok = false;
        break;
      }
    }
    process.exit(ok ? 0 : 1);
  }

  if (selectedFiles.length === 0) {
    process.stderr.write(
      `[run-e2e] Error: No test files found for --platform ${values.platform} --suite ${values.suite}\n`,
    );
    process.exit(1);
  }

  const runTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-e2e-run-'));
  let exitCode;
  try {
    const startedAt = Date.now();
    // Run repo-mutating build/typecheck smoke file alone first so parallel E2E servers
    // never race against `pnpm -r build` rewriting dist/.
    const serialFiles = selectedFiles.filter(
      (f) => path.basename(f) === 'foundation-contracts-smoke.test.mjs',
    );
    const parallelFiles = selectedFiles.filter(
      (f) => path.basename(f) !== 'foundation-contracts-smoke.test.mjs',
    );
    const batches = [];
    if (serialFiles.length > 0) batches.push({ files: serialFiles, concurrency: 1 });
    if (parallelFiles.length > 0) batches.push({ files: parallelFiles, concurrency });

    const counts = {
      tests: 0,
      suites: 0,
      pass: 0,
      fail: 0,
      cancelled: 0,
      skipped: 0,
      todo: 0,
      unmatchedFiles: 0,
      leafTests: 0,
      leafPass: 0,
    };
    let ok = true;
    let reason = null;
    let lastExitCode = 0;

    process.stdout.write(
      `\n=== [run-e2e] Executing ${selectedFiles.length} E2E file(s) (platform=${values.platform}, suite=${values.suite}, concurrency=${concurrency}) ===\n`,
    );
    for (const batch of batches) {
      const result = await executeTestFiles(batch.files, {
        concurrency: batch.concurrency,
        filter: values.filter,
        timeoutMs,
        allowZeroMatches: batches.length > 1 && Boolean(values.filter),
        env: {
          ...process.env,
          TMPDIR: runTmpDir,
          TMP: runTmpDir,
          TEMP: runTmpDir,
        },
      });
      for (const key of Object.keys(counts)) {
        counts[key] += result.counts[key];
      }
      if (!result.ok) {
        ok = false;
        reason = result.reason;
        lastExitCode = result.exitCode || 1;
        break;
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    process.stdout.write(
      `\n=== [run-e2e] Summary (${elapsedSec}s): tests=${counts.leafTests} pass=${counts.leafPass} fail=${counts.fail} cancelled=${counts.cancelled} skipped=${counts.skipped} todo=${counts.todo} ===\n`,
    );

    if (!ok) {
      process.stderr.write(`[run-e2e] FAILED: ${reason}\n`);
      exitCode = lastExitCode || 1;
    } else if (counts.leafTests === 0) {
      process.stderr.write(
        `[run-e2e] FAILED: Zero leaf test cases matched${values.filter ? ` --filter "${values.filter}"` : ''}.\n`,
      );
      exitCode = 1;
    } else {
      const leakedTempDirs = fs
        .readdirSync(runTmpDir)
        .filter((name) => name !== 'node-compile-cache')
        .sort();
      if (leakedTempDirs.length > 0) {
        process.stderr.write(
          `[run-e2e] Temp dir leak detected in ${runTmpDir}: ${leakedTempDirs.join(', ')}\n`,
        );
        exitCode = 1;
      } else {
        exitCode = 0;
      }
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
    process.stderr.write(`[run-e2e] Fatal error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
