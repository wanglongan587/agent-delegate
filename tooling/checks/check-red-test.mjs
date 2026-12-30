#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

export const REPO_BINDING_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
];

const INDEPENDENT_TEST_PATTERNS = [
  /\.(?:test|spec)\.[^/]+$/i,
  /_test\.go$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /(?:^|\/)tests\/.*\.rs$/i,
  /(?:^|\/)__tests__\//i,
];

const SYNTAX_OR_BUILD_COLLAPSE_PATTERNS = [
  /\b(?:SyntaxError|ParseError|IndentationError|ModuleNotFoundError)\b/,
  /\b(?:Unexpected token|Unterminated string)\b/,
  /\b(?:ERR_INVALID_CONFIG|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED)\b/,
  /\bCannot find (?:module|package)\b/,
  /\berror\[E0432\]/,
  /\bNo test files found\b/i,
  /\btsc\b.*\berror TS\d+:/,
];

export function scrubGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of REPO_BINDING_GIT_ENV_KEYS) delete env[key];
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function isIndependentTestFile(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  return INDEPENDENT_TEST_PATTERNS.some((re) => re.test(normalized));
}

export function isFixTitle(title) {
  return typeof title === 'string' && /^fix(?:\([^)]+\))?!?:/i.test(title.trim());
}

export function hasSyntaxOrModuleCollapse(output) {
  return (
    typeof output === 'string' &&
    output.length > 0 &&
    SYNTAX_OR_BUILD_COLLAPSE_PATTERNS.some((re) => re.test(output))
  );
}

export function partitionRedCheckTargets(changedEntries) {
  const testFiles = [];
  const rustProdFiles = [];
  const otherFiles = [];
  for (const entry of changedEntries) {
    if ((entry.status ?? 'M').trim().toUpperCase().startsWith('D')) continue;
    const rel = String(entry.path ?? '')
      .replace(/\\/g, '/')
      .trim();
    if (!rel) continue;
    if (isIndependentTestFile(rel)) testFiles.push(rel);
    else if (/\.rs$/i.test(rel)) rustProdFiles.push(rel);
    else otherFiles.push(rel);
  }
  return {
    testFiles: [...new Set(testFiles)].sort(),
    rustProdFiles: [...new Set(rustProdFiles)].sort(),
    otherFiles: [...new Set(otherFiles)].sort(),
  };
}

export function evaluateRedCheckExecution(input) {
  const file = input.file;
  const exitCode = input.exitCode ?? 1;
  if (input.buildFailed) {
    return {
      file,
      status: 'failed',
      collapse: true,
      exitCode,
      reason: `Prerequisite build/compile collapsed against baseRef production code: ${String(input.buildOutput ?? '').slice(0, 400)}`,
    };
  }
  if (input.exitCode === 0) {
    return {
      file,
      status: 'failed',
      collapse: false,
      exitCode: 0,
      reason:
        'Fake green: independent test exited 0 against baseRef production code (must fail before fix).',
    };
  }
  if (hasSyntaxOrModuleCollapse(`${input.stdout ?? ''}\n${input.stderr ?? ''}`)) {
    return {
      file,
      status: 'failed',
      collapse: true,
      exitCode,
      reason:
        'Test collapsed due to syntax error, missing module/build, or invalid runner invocation rather than a behavioral failure.',
    };
  }
  return {
    file,
    status: 'passed',
    collapse: false,
    exitCode,
    reason: 'Red Check passed: test failed behaviorally against baseRef production code.',
  };
}

function runGit(repoRoot, args, env, encoding = 'utf8') {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function detectInlineRustTests(repoRoot, baseRef, headRef, rustFiles, env) {
  const skipped = [];
  for (const rel of rustFiles) {
    let diff;
    try {
      diff = runGit(repoRoot, ['diff', '-U0', `${baseRef}...${headRef}`, '--', rel], env);
    } catch {
      continue;
    }
    const inlineAttrRe =
      /#\[\s*(?:cfg\s*\(\s*test\s*\)|(?:::)?(?:[A-Za-z_][A-Za-z0-9_]*::)*test\b)/;
    if (
      diff
        .split(/\r?\n/)
        .some((l) => l.startsWith('+') && !l.startsWith('+++') && inlineAttrRe.test(l))
    ) {
      skipped.push(rel);
    }
  }
  return skipped;
}

function linkNodeModulesIntoWorktree(repoRoot, tempWorktree, cleanupPaths) {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const rootNmSrc = path.join(repoRoot, 'node_modules');
  const rootNmDst = path.join(tempWorktree, 'node_modules');
  if (fs.existsSync(rootNmSrc) && !fs.existsSync(rootNmDst)) {
    fs.symlinkSync(rootNmSrc, rootNmDst, linkType);
    cleanupPaths.push(rootNmDst);
  }
  const pkgsDir = path.join(repoRoot, 'packages');
  if (!fs.existsSync(pkgsDir)) return;
  for (const ent of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const srcNm = path.join(pkgsDir, ent.name, 'node_modules');
    const dstPkg = path.join(tempWorktree, 'packages', ent.name);
    const dstNm = path.join(dstPkg, 'node_modules');
    if (!fs.existsSync(srcNm) || !fs.existsSync(dstPkg) || fs.existsSync(dstNm)) continue;
    fs.mkdirSync(dstNm, { recursive: true });
    cleanupPaths.push(dstNm);
    for (const nmEnt of fs.readdirSync(srcNm, { withFileTypes: true })) {
      const entrySrc = path.join(srcNm, nmEnt.name);
      const entryDst = path.join(dstNm, nmEnt.name);
      if (nmEnt.name !== '@agent-delegate') {
        fs.symlinkSync(entrySrc, entryDst, linkType);
        continue;
      }
      fs.mkdirSync(entryDst, { recursive: true });
      for (const wsEnt of fs.readdirSync(entrySrc, { withFileTypes: true })) {
        const wsTarget = path.join(tempWorktree, 'packages', wsEnt.name);
        fs.symlinkSync(
          fs.existsSync(wsTarget) ? wsTarget : path.join(entrySrc, wsEnt.name),
          path.join(entryDst, wsEnt.name),
          linkType,
        );
      }
    }
  }
}

function runCommand(command, args, cwd, env) {
  const res = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ? res.error.message : null,
  };
}

function resolvePackageBuildAndCompile(tempWorktree, testFiles, env) {
  const tscBin = path.join(tempWorktree, 'node_modules', 'typescript', 'bin', 'tsc');
  const runTestsScript = path.join(tempWorktree, 'scripts', 'run-tests.mjs');
  const pkgFiles = testFiles
    .map((rel) => /^packages\/([^/]+)\/src\/(.+)\.(?:test|spec)\.(ts|tsx|mts|cts)$/i.exec(rel))
    .filter(Boolean);
  if (pkgFiles.length === 0) return { ok: true, output: '' };

  const affectedPkgs = new Set(pkgFiles.map((m) => m[1]));
  const steps = [];
  const addBuild = (pkg) => {
    const dir = path.join(tempWorktree, 'packages', pkg);
    if (fs.existsSync(path.join(dir, 'tsconfig.build.json')) && fs.existsSync(tscBin)) {
      steps.push({ cwd: dir, args: [tscBin, '-b', 'tsconfig.build.json'] });
    }
  };
  addBuild('contracts');
  if (affectedPkgs.has('daemon') || affectedPkgs.has('web') || affectedPkgs.has('desktop')) {
    addBuild('test-kit');
  }
  for (const pkg of affectedPkgs) {
    const pkgDir = path.join(tempWorktree, 'packages', pkg);
    const tsconfigTest = path.join(pkgDir, 'tsconfig.test.json');
    if (!fs.existsSync(tsconfigTest)) continue;
    if (fs.existsSync(runTestsScript)) {
      steps.push({ cwd: pkgDir, args: [runTestsScript, '--compile-only'] });
    } else if (fs.existsSync(tscBin)) {
      steps.push({ cwd: pkgDir, args: [tscBin, '-p', tsconfigTest] });
    }
  }
  const outputs = [];
  for (const step of steps) {
    const res = runCommand(process.execPath, step.args, step.cwd, env);
    for (const part of [res.stdout, res.stderr, res.error]) if (part) outputs.push(part);
    if (res.exitCode !== 0)
      return { ok: false, output: outputs.join('\n'), exitCode: res.exitCode };
  }
  return { ok: true, output: outputs.join('\n') };
}

function buildTestInvocation(tempWorktree, relPath) {
  const pkgTsMatch = /^packages\/([^/]+)\/src\/(.+)\.(ts|tsx|mts|cts)$/i.exec(relPath);
  if (pkgTsMatch) {
    return {
      command: process.execPath,
      args: [
        '--disable-warning=ExperimentalWarning',
        '--test',
        `packages/${pkgTsMatch[1]}/dist-test/${pkgTsMatch[2]}.js`,
      ],
      cwd: tempWorktree,
    };
  }
  if (/_test\.go$/i.test(relPath)) {
    const dir = path.posix.dirname(relPath);
    return { command: 'go', args: ['test', dir === '.' ? './.' : `./${dir}`], cwd: tempWorktree };
  }
  if (/test_[^/]+\.py$/i.test(relPath)) {
    return { command: 'python', args: ['-m', 'pytest', relPath], cwd: tempWorktree };
  }
  const rsMatch = /(?:^|\/)tests\/([^/]+)\.rs$/i.exec(relPath);
  if (rsMatch) {
    return { command: 'cargo', args: ['test', '--test', rsMatch[1]], cwd: tempWorktree };
  }
  return {
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', '--test', relPath],
    cwd: tempWorktree,
  };
}

export function checkRedTestsAgainstBase(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const baseRef = options.baseRef ?? 'origin/main';
  const headRef = options.headRef ?? 'HEAD';
  const env = scrubGitEnv(options.env ?? process.env);

  let prTitle = options.prTitle ?? '';
  if (!prTitle) {
    try {
      prTitle = runGit(repoRoot, ['log', '-1', '--format=%s', headRef], env).trim();
    } catch {
      prTitle = '';
    }
  }

  let testFiles = [];
  let inlineSkippedFiles = [];
  const makeResult = (ok, status, reason, results = []) => ({
    ok,
    status,
    baseRef,
    headRef,
    prTitle,
    testFiles,
    inlineSkippedFiles,
    results,
    reason,
  });

  let diffRaw;
  try {
    diffRaw = runGit(repoRoot, ['diff', '--name-status', `${baseRef}...${headRef}`], env);
  } catch (err) {
    return makeResult(false, 'failed', `Unable to diff ${baseRef}...${headRef}: ${err.message}`);
  }

  const entries = diffRaw
    .split(/\r?\n/)
    .map((line) => line.trim().split('\t'))
    .filter((parts) => parts.length >= 2)
    .map((parts) => ({ status: parts[0], path: parts.length >= 3 ? parts[2] : parts[1] }));
  const partitioned = partitionRedCheckTargets(entries);
  testFiles = partitioned.testFiles;
  inlineSkippedFiles = detectInlineRustTests(
    repoRoot,
    baseRef,
    headRef,
    partitioned.rustProdFiles,
    env,
  );

  if (options.requireRedCheck !== true && !isFixTitle(prTitle)) {
    const status =
      inlineSkippedFiles.length > 0 && testFiles.length === 0 ? 'skipped' : 'not_required';
    return makeResult(
      true,
      status,
      'Red Check applies to fix(*) commits/PRs or explicit --require invocations.',
    );
  }

  if (testFiles.length === 0) {
    if (inlineSkippedFiles.length > 0) {
      return makeResult(
        true,
        'skipped',
        'Skipped: Rust inline #[cfg(test)] edits cannot be isolated by path-level checkout without AST splitting; prefer independent tests/*.rs.',
      );
    }
    return makeResult(
      !options.requireTestFiles,
      options.requireTestFiles ? 'failed' : 'not_run',
      options.requireTestFiles
        ? 'No independent test files changed in fix(*) diff.'
        : 'No independent test files changed.',
    );
  }

  const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-red-check-'));
  const tempWorktree = path.join(tempParent, 'wt');
  const cleanupLinks = [];
  try {
    runGit(repoRoot, ['worktree', 'add', '--detach', tempWorktree, baseRef], env);
    for (const rel of testFiles) {
      const blob = runGit(repoRoot, ['show', `${headRef}:${rel}`], env, null);
      const dest = path.join(tempWorktree, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, blob);
    }
    linkNodeModulesIntoWorktree(repoRoot, tempWorktree, cleanupLinks);

    const buildRes = resolvePackageBuildAndCompile(tempWorktree, testFiles, env);
    if (!buildRes.ok) {
      return makeResult(
        false,
        'failed',
        'Prerequisite build or test compilation failed in ephemeral baseRef worktree.',
        testFiles.map((file) =>
          evaluateRedCheckExecution({
            file,
            buildFailed: true,
            buildOutput: buildRes.output,
            exitCode: buildRes.exitCode,
          }),
        ),
      );
    }

    const results = testFiles.map((rel) => {
      const inv = buildTestInvocation(tempWorktree, rel);
      const runRes = runCommand(inv.command, inv.args, inv.cwd, env);
      return evaluateRedCheckExecution({
        file: rel,
        buildFailed: false,
        exitCode: runRes.exitCode,
        stdout: runRes.stdout,
        stderr: `${runRes.stderr}${runRes.error ? `\n${runRes.error}` : ''}`,
      });
    });
    const allPassed = results.every((r) => r.status === 'passed');
    return makeResult(
      allPassed,
      allPassed ? 'passed' : 'failed',
      allPassed
        ? `Red Check passed across ${results.length} independent test file(s).`
        : 'One or more independent test files failed Red Check (fake green or syntax/build collapse).',
      results,
    );
  } finally {
    for (const linkPath of cleanupLinks) {
      try {
        fs.rmSync(linkPath, { recursive: true, force: true });
      } catch {}
    }
    try {
      runGit(repoRoot, ['worktree', 'remove', '--force', tempWorktree], env);
    } catch {}
    try {
      fs.rmSync(tempParent, { recursive: true, force: true });
    } catch {}
    try {
      runGit(repoRoot, ['worktree', 'prune'], env);
    } catch {}
  }
}

export function formatRedCheckReport(result) {
  const skippedNote =
    result.inlineSkippedFiles.length > 0
      ? ` (Skipped inline Rust tests: ${result.inlineSkippedFiles.join(', ')})`
      : '';
  if (result.ok) {
    return `[check-red-test] ${result.status.toUpperCase()}: ${result.reason}${skippedNote}\n`;
  }
  const lines = [`[check-red-test] FAILED: ${result.reason}${skippedNote}`];
  for (const r of result.results) {
    if (r.status !== 'passed') lines.push(`  - ${r.file} (exit=${r.exitCode}): ${r.reason}`);
  }
  lines.push(
    'How to fix: Ensure fix(*) independent test files compile cleanly against baseRef and fail on a real behavioral assertion before applying the fix.',
  );
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let baseRef = process.env.PR_BASE_REF || 'origin/main';
  let prTitle = process.env.PR_TITLE || '';
  let requireRedCheck = false;
  let requireTestFiles = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--base' && args[i + 1]) baseRef = args[++i];
    else if (args[i] === '--title' && args[i + 1]) prTitle = args[++i];
    else if (args[i] === '--require') requireRedCheck = true;
    else if (args[i] === '--require-test-files') {
      requireRedCheck = true;
      requireTestFiles = true;
    }
  }
  const res = checkRedTestsAgainstBase({
    repoRoot: DEFAULT_REPO_ROOT,
    baseRef,
    prTitle,
    requireRedCheck,
    requireTestFiles,
  });
  const report = formatRedCheckReport(res);
  process[res.ok ? 'stdout' : 'stderr'].write(report);
  process.exit(res.ok ? 0 : 1);
}
