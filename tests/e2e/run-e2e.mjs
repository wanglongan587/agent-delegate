import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { E2E_ROOT, REPO_ROOT } from './harness/paths.mjs';

const DEFAULT_E2E_CONCURRENCY = Math.min(
  4,
  Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length),
);
const DEFAULT_E2E_TIMEOUT_MS = 240_000;

export const VALID_TIERS = new Set(['1', '2', '3', '4', 'all']);
export const VALID_PLATFORMS = new Set(['auto', 'all', 'cross']);

const POSIX_ONLY_FILE_PATTERNS = [
  /f04-f06-state-db-supervisor/,
  /f07-f08-streamer-reconciler/,
  /f09-f12-security-bus-cli/,
  /f13-f15-sandbox-core-fakecli/,
  /f18-f20-opencode-pi-doctor/,
  /t3-01-concurrency-sandbox-permissions/,
  /t3-02-recovery-replay-supervisor-cli/,
  /t4-01-workbench-vertical-scenarios/,
  /t4-02-resilience-and-lifecycle-scenarios/,
];

export function resolveTierTestFiles(tier = 'all', e2eRoot = E2E_ROOT, platform = 'all') {
  const normalized = String(tier);
  if (!VALID_TIERS.has(normalized)) {
    throw new Error(
      `Invalid --tier "${tier}". Expected one of: 1, 2, 3, 4, all.`
    );
  }
  const effectivePlatform =
    platform === 'auto' ? (process.platform === 'win32' ? 'cross' : 'all') : platform;
  if (!VALID_PLATFORMS.has(platform)) {
    throw new Error(`Invalid --platform "${platform}". Expected one of: auto, all, cross.`);
  }

  const tierNums = normalized === 'all' ? ['1', '2', '3', '4'] : [normalized];
  const files = [];

  for (const num of tierNums) {
    const dir = path.join(e2eRoot, `tier${num}`);
    if (!fs.existsSync(dir)) continue;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.endsWith('.test.mjs'))
      .filter(
        (ent) =>
          effectivePlatform !== 'cross' ||
          !POSIX_ONLY_FILE_PATTERNS.some((re) => re.test(ent.name)),
      )
      .map((ent) => ent.name)
      .sort();
    for (const name of entries) {
      files.push(path.join(dir, name));
    }
  }

  return files;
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
    // Top-level (0-indented) file pass emitted by Node 22 when a file has 0 matching tests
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
    allowZeroMatches = false,
  } = {}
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
      env: process.env,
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
        else reason = `Pass count (${counts.leafPass}) did not equal total leaf tests (${counts.leafTests})`;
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
        tier: { type: 'string', default: 'all' },
        platform: { type: 'string', default: 'auto' },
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
      'Usage: node --disable-warning=ExperimentalWarning tests/e2e/run-e2e.mjs [--tier 1|2|3|4|all] [--platform auto|all|cross] [--filter <regex>] [--concurrency <n>] [--timeout <ms>] [--list]\n'
    );
    process.exit(0);
  }

  let selectedFiles;
  try {
    selectedFiles = resolveTierTestFiles(values.tier, E2E_ROOT, values.platform);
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

  const tiersToRun = values.tier === 'all' ? ['1', '2', '3', '4'] : [values.tier];
  if (selectedFiles.length === 0) {
    process.stderr.write(`[run-e2e] Error: No test files found for --tier ${values.tier}\n`);
    process.exit(1);
  }

  const aggregate = {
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
  let overallOk = true;
  const startedAt = Date.now();
  const allowPerTierZeroMatches = values.tier === 'all' && Boolean(values.filter);

  for (const tierNum of tiersToRun) {
    const tierFiles = resolveTierTestFiles(tierNum, E2E_ROOT, values.platform);
    if (tierFiles.length === 0) {
      const effectivePlatform =
        values.platform === 'auto'
          ? process.platform === 'win32'
            ? 'cross'
            : 'all'
          : values.platform;
      if (values.tier === 'all' && effectivePlatform !== 'cross') {
        process.stderr.write(`[run-e2e] Error: Tier ${tierNum} has 0 test files.\n`);
        overallOk = false;
        break;
      }
      continue;
    }

    process.stdout.write(
      `\n=== [run-e2e] Executing Tier ${tierNum} (${tierFiles.length} file(s), concurrency=${concurrency}) ===\n`
    );
    const result = await executeTestFiles(tierFiles, {
      concurrency,
      filter: values.filter,
      timeoutMs,
      allowZeroMatches: allowPerTierZeroMatches,
    });

    aggregate.tests += result.counts.tests;
    aggregate.suites += result.counts.suites;
    aggregate.pass += result.counts.pass;
    aggregate.fail += result.counts.fail;
    aggregate.cancelled += result.counts.cancelled;
    aggregate.skipped += result.counts.skipped;
    aggregate.todo += result.counts.todo;
    aggregate.unmatchedFiles += result.counts.unmatchedFiles;
    aggregate.leafTests += result.counts.leafTests;
    aggregate.leafPass += result.counts.leafPass;

    if (!result.ok) {
      overallOk = false;
      process.stderr.write(`[run-e2e] Tier ${tierNum} FAILED: ${result.reason}\n`);
      break;
    }
  }

  if (overallOk && aggregate.leafTests === 0) {
    overallOk = false;
    process.stderr.write(
      `[run-e2e] FAILED: Zero leaf test cases matched${values.filter ? ` --filter "${values.filter}"` : ''}.\n`
    );
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  process.stdout.write(
    `\n=== [run-e2e] Summary (${elapsedSec}s): tests=${aggregate.leafTests} pass=${aggregate.leafPass} fail=${aggregate.fail} skipped=${aggregate.skipped} todo=${aggregate.todo} ===\n`
  );

  process.exit(overallOk && aggregate.leafTests > 0 ? 0 : 1);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`[run-e2e] Fatal error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
