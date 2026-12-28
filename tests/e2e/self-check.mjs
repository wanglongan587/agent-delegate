import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  CLI_BIN,
  E2E_ROOT,
  FAKE_BINS,
  REPO_ROOT,
  REQUIRED_STATE_SUBDIRS,
  ResourceTracker,
  SHARED_DIST_INDEX,
  SUBREAPER_SCRIPT,
  assertCleanCliResult,
  assertMode,
  assertMonotonicEnvelopes,
  assertRawLogPointerSlice,
  collectDescendantPids,
  connectWs,
  copyStateDbForIsolatedMutation,
  createDaemonHttpClient,
  createSuiteDaemon,
  createTestWorld,
  discoverGrandchildPids,
  eventually,
  expectDaemonStartupFailure,
  findSandboxMcpConfig,
  hasMcpToolBehavior,
  inspectPragmas,
  isProcessAlive,
  isProcessFullyReaped,
  killProcessTree,
  listTables,
  openSseStream,
  queryEventsLog,
  rawHttpRequest,
  readLinuxBootId,
  readProcStat,
  runCli,
  seedProcessRun,
  snapshotE2ETempDirs,
  spawnCli,
  spawnInnocentProcess,
  spawnStandaloneFakeCli,
  startDaemon,
  withFreshDaemon,
  writeTeeWrapperStub,
} from './harness/index.mjs';
import { executeTestFiles, resolveTestFiles } from './run-e2e.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const COLLECT_PRELOAD_PATH = path.join(__dirname, 'self-check/collect-tests-preload.mjs');
const REF_FIXTURE_PATH = path.join(__dirname, 'self-check/reference-loopback-fixture.mjs');
const RUNNER_PATH = path.join(__dirname, 'run-e2e.mjs');

function walkMjsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkMjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out.sort();
}

function canStartRegex(tok) {
  return (
    tok === '' ||
    /^[=([{:;,!?&|+\-*~^%<>]$/.test(tok) ||
    [
      'return',
      'throw',
      'case',
      'in',
      'of',
      'typeof',
      'void',
      'delete',
      'new',
      'await',
      'yield',
      'else',
      'do',
    ].includes(tok)
  );
}

const isIdentStart = (ch) => /[a-zA-Z_$]/.test(ch);
const isIdentChar = (ch) => /[a-zA-Z0-9_$]/.test(ch);

/**
 * Token-aware JS comment stripper (preserving strings, template literals, and regexes;
 * optionally blanking string/template literal text for code-only assertion checks).
 */
function stripJsComments(source, { blankStrings = false } = {}) {
  const len = source.length;
  let i = 0;
  let out = '';
  const templateBraceStack = [];
  let prevNonWsToken = '';

  const skipTemplateContinuation = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (!blankStrings) out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        out += '${';
        templateBraceStack.push(0);
        i += 2;
        prevNonWsToken = '{';
        return;
      }
      if (ch === '`') {
        out += '`';
        i += 1;
        prevNonWsToken = '`';
        return;
      }
      if (!blankStrings) out += ch;
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          if (!blankStrings) out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          out += quote;
          i += 1;
          break;
        }
        if (!blankStrings) out += source[i];
        i += 1;
      }
      prevNonWsToken = quote;
      continue;
    }
    if (ch === '`') {
      out += '`';
      i += 1;
      skipTemplateContinuation();
      continue;
    }
    if (ch === '}') {
      out += '}';
      if (templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1];
        if (top === 0) {
          templateBraceStack.pop();
          i += 1;
          skipTemplateContinuation();
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
      }
      i += 1;
      prevNonWsToken = '}';
      continue;
    }
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      }
      out += '{';
      i += 1;
      prevNonWsToken = '{';
      continue;
    }
    if (ch === '/' && canStartRegex(prevNonWsToken)) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i])) i += 1;
          break;
        } else if (rc === '\n') {
          break;
        }
        i += 1;
      }
      out += source.slice(start, i);
      prevNonWsToken = '/';
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentChar(source[i])) i += 1;
      const ident = source.slice(start, i);
      out += ident;
      prevNonWsToken = ident;
      continue;
    }
    out += ch;
    prevNonWsToken = ch;
    i += 1;
  }

  return out;
}

/**
 * Token-aware JS security scanner extracting:
 *  - all static `import` / `export ... from` specifiers (regardless of line start / semicolons)
 *  - all dynamic `import(...)` calls (both pure string literals and forbidden non-literal/interpolated calls)
 *  - any code-level `createRequire` reference (skipping comments and string literals like child `node -e` scripts)
 */
function scanCodeSecurity(source) {
  const staticImports = [];
  const dynamicImports = [];
  let hasCreateRequire = false;

  const len = source.length;
  let i = 0;
  const templateBraceStack = [];
  let prevNonWsToken = '';

  const skipWsAndComments = (pos) => {
    let p = pos;
    while (p < len) {
      const ch = source[p];
      if (/\s/.test(ch)) {
        p += 1;
      } else if (ch === '/' && source[p + 1] === '/') {
        p += 2;
        while (p < len && source[p] !== '\n') p += 1;
      } else if (ch === '/' && source[p + 1] === '*') {
        p += 2;
        while (p < len && !(source[p] === '*' && source[p + 1] === '/')) p += 1;
        p += 2;
      } else {
        break;
      }
    }
    return p;
  };

  const readStringLiteral = (pos) => {
    const quote = source[pos];
    if (quote !== "'" && quote !== '"' && quote !== '`') return null;
    let p = pos + 1;
    let value = '';
    while (p < len) {
      const ch = source[p];
      if (ch === '\\') {
        if (p + 1 < len) {
          value += source[p + 1];
          p += 2;
          continue;
        }
        return null;
      }
      if (quote === '`' && ch === '$' && source[p + 1] === '{') {
        return null;
      }
      if (ch === quote) {
        return { value, end: p + 1 };
      }
      value += ch;
      p += 1;
    }
    return null;
  };

  const readIdentAt = (pos) => {
    if (pos >= len || !isIdentStart(source[pos])) return null;
    let p = pos + 1;
    while (p < len && isIdentChar(source[p])) p += 1;
    return { value: source.slice(pos, p), end: p };
  };

  const scanStaticImportTail = (startPos) => {
    let p = skipWsAndComments(startPos);
    if (p >= len) return;
    // Side-effect import: `import 'spec'`
    const directLit = readStringLiteral(p);
    if (directLit) {
      staticImports.push(directLit.value);
      return;
    }
    // Scan forward until `from <string>` or statement terminator
    let braceDepth = 0;
    while (p < len) {
      p = skipWsAndComments(p);
      if (p >= len) return;
      const c = source[p];
      if (c === '{') {
        braceDepth += 1;
        p += 1;
        continue;
      }
      if (c === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        p += 1;
        continue;
      }
      if (braceDepth === 0 && c === ';') return;
      if (c === "'" || c === '"') {
        const lit = readStringLiteral(p);
        if (!lit) return;
        p = lit.end;
        continue;
      }
      const id = readIdentAt(p);
      if (id) {
        p = id.end;
        if (braceDepth === 0 && id.value === 'from') {
          const specPos = skipWsAndComments(p);
          const lit = readStringLiteral(specPos);
          if (lit) {
            staticImports.push(lit.value);
          }
          return;
        }
        continue;
      }
      p += 1;
    }
  };

  const scanStaticReExportTail = (startPos) => {
    let p = skipWsAndComments(startPos);
    if (p >= len) return;
    const ch = source[p];
    if (ch === '*') {
      p = skipWsAndComments(p + 1);
      const maybeAs = readIdentAt(p);
      if (maybeAs && maybeAs.value === 'as') {
        p = skipWsAndComments(maybeAs.end);
        const aliasId = readIdentAt(p);
        if (aliasId) p = skipWsAndComments(aliasId.end);
      }
    } else if (ch === '{') {
      let depth = 1;
      p += 1;
      while (p < len && depth > 0) {
        p = skipWsAndComments(p);
        if (p >= len) return;
        if (source[p] === '{') depth += 1;
        else if (source[p] === '}') depth -= 1;
        p += 1;
      }
      p = skipWsAndComments(p);
    } else {
      return;
    }
    const maybeFrom = readIdentAt(p);
    if (maybeFrom && maybeFrom.value === 'from') {
      const specPos = skipWsAndComments(maybeFrom.end);
      const lit = readStringLiteral(specPos);
      if (lit) {
        staticImports.push(lit.value);
      }
    }
  };

  const skipTemplateContinuation = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        templateBraceStack.push(0);
        i += 2;
        prevNonWsToken = '{';
        return;
      }
      if (ch === '`') {
        i += 1;
        prevNonWsToken = '`';
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const lit = readStringLiteral(i);
      if (lit && prevNonWsToken === '[' && lit.value === 'createRequire') {
        hasCreateRequire = true;
      }
      if (lit) {
        i = lit.end;
      } else {
        i += 1;
      }
      prevNonWsToken = ch;
      continue;
    }
    if (ch === '`') {
      if (prevNonWsToken === '[') {
        const lit = readStringLiteral(i);
        if (lit && lit.value === 'createRequire') {
          hasCreateRequire = true;
        }
      }
      i += 1;
      skipTemplateContinuation();
      continue;
    }
    if (ch === '}') {
      if (templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1];
        if (top === 0) {
          templateBraceStack.pop();
          i += 1;
          skipTemplateContinuation();
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
      }
      i += 1;
      prevNonWsToken = '}';
      continue;
    }
    if (ch === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      }
      i += 1;
      prevNonWsToken = '{';
      continue;
    }
    if (ch === '/' && canStartRegex(prevNonWsToken)) {
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i])) i += 1;
          break;
        } else if (rc === '\n') {
          break;
        }
        i += 1;
      }
      prevNonWsToken = '/';
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentChar(source[i])) i += 1;
      const ident = source.slice(start, i);

      if (ident === 'createRequire') {
        hasCreateRequire = true;
      }

      if (ident === 'import' && prevNonWsToken !== '.') {
        const afterWs = skipWsAndComments(i);
        const nextCh = source[afterWs];
        if (nextCh === '(') {
          const argStart = skipWsAndComments(afterWs + 1);
          const lit = readStringLiteral(argStart);
          const afterLit = lit ? skipWsAndComments(lit.end) : -1;
          if (lit && (source[afterLit] === ')' || source[afterLit] === ',')) {
            dynamicImports.push({ kind: 'dynamic_literal', specifier: lit.value });
          } else {
            dynamicImports.push({
              kind: 'dynamic_non_literal',
              snippet: source.slice(start, Math.min(len, start + 64)).replace(/\s+/g, ' '),
            });
          }
        } else if (nextCh !== '.' && nextCh !== ':') {
          scanStaticImportTail(afterWs);
        }
      } else if (ident === 'export' && prevNonWsToken !== '.') {
        const afterWs = skipWsAndComments(i);
        if (source[afterWs] !== ':') {
          scanStaticReExportTail(afterWs);
        }
      }

      prevNonWsToken = ident;
      continue;
    }
    prevNonWsToken = ch;
    i += 1;
  }

  return { staticImports, dynamicImports, hasCreateRequire };
}

function isInsideE2ERoot(resolvedPath) {
  return resolvedPath === E2E_ROOT || resolvedPath.startsWith(`${E2E_ROOT}${path.sep}`);
}

function validateDynamicImport(entry, file, rel, contextDesc = '') {
  const where = contextDesc ? `${contextDesc} in ${rel}` : rel;
  if (entry.kind === 'dynamic_non_literal') {
    throw new Error(
      `Forbidden non-literal/interpolated dynamic import (${entry.snippet}) in ${where}`,
    );
  }
  const dynSpec = entry.specifier;
  const isNodeBuiltin = dynSpec.startsWith('node:');
  const isRelative = dynSpec.startsWith('./') || dynSpec.startsWith('../');
  const isFileUrl = dynSpec.startsWith('file://');
  if (!isNodeBuiltin && !isRelative && !isFileUrl) {
    throw new Error(`Forbidden dynamic bare/external import("${dynSpec}") in ${where}`);
  }
  if (isRelative) {
    const resolved = path.resolve(path.dirname(file), dynSpec);
    if (!isInsideE2ERoot(resolved)) {
      throw new Error(
        `Forbidden dynamic cross-boundary import("${dynSpec}") -> ${path.relative(REPO_ROOT, resolved)} in ${where}`,
      );
    }
  }
  if (isFileUrl) {
    let resolved;
    try {
      resolved = path.resolve(fileURLToPath(dynSpec));
    } catch {
      throw new Error(`Forbidden invalid file:// dynamic import("${dynSpec}") in ${where}`);
    }
    if (!isInsideE2ERoot(resolved)) {
      throw new Error(
        `Forbidden out-of-boundary file:// dynamic import("${dynSpec}") -> ${resolved} in ${where}`,
      );
    }
  }
}

const RUNTIME_SKIP_TODO_RE =
  /(?:\?\.|\s*\.\s*)(?:skip|todo)\b|\[\s*['"`](?:skip|todo)['"`]\s*\]|\b(?:const|let|var)\s*\{[^}]*\b(?:skip|todo)\b[^}]*\}/;
const DESTRUCTURED_PARAM_SKIP_TODO_RE = /\(\s*\{[^}]*\b(?:skip|todo)\b[^}]*\}\s*(?:[=,)])/;

const TAUTOLOGICAL_PATTERNS = [
  /assert\.ok\(\s*(?:true|1)\s*[,)]/,
  /assert\(\s*(?:true|1)\s*[,)]/,
  /assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\(\s*(true|false|null|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*[,)]/,
  /assert\.(?:deepEqual|deepStrictEqual)\(\s*(\[\s*\]|\{\s*\})\s*,\s*\1\s*[,)]/,
];

const ASSERTION_CALL_RE =
  /\b(assert\.[a-zA-Z]+|assertMode|assertNoGroupOrWorldBits|assertRawLogPointerSlice|assertMonotonicEnvelopes|assertCleanCliResult|assertZeroGitPollution|expectDaemonStartupFailure)\s*\(/;

async function runGateA() {
  const mjsFiles = walkMjsFiles(E2E_ROOT);
  assert.ok(mjsFiles.length > 0, 'Expected .mjs files in tests/e2e');

  for (const file of mjsFiles) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`node --check failed for ${path.relative(REPO_ROOT, file)}:\n${res.stderr}`);
    }
  }

  // Verify harness/paths.mjs canonical bindings
  assert.equal(CLI_BIN, path.join(REPO_ROOT, 'packages/daemon/bin/agent-delegate.js'));
  assert.equal(
    SUBREAPER_SCRIPT,
    path.join(REPO_ROOT, 'packages/daemon/scripts/subreaper-wrapper.py'),
  );
  assert.equal(SHARED_DIST_INDEX, path.join(REPO_ROOT, 'packages/contracts/dist/index.js'));
  assert.equal(FAKE_BINS.claude, path.join(REPO_ROOT, 'packages/test-kit/fake-bins/fake-claude'));
  assert.equal(FAKE_BINS.codex, path.join(REPO_ROOT, 'packages/test-kit/fake-bins/fake-codex'));
  assert.equal(
    FAKE_BINS.opencode,
    path.join(REPO_ROOT, 'packages/test-kit/fake-bins/fake-opencode'),
  );
  assert.equal(FAKE_BINS.pi, path.join(REPO_ROOT, 'packages/test-kit/fake-bins/fake-pi'));

  const selfCheckDir = path.join(E2E_ROOT, 'self-check');
  for (const file of mjsFiles) {
    const rel = path.relative(E2E_ROOT, file);
    const isSelfCheckOwned = file === __filename || file.startsWith(`${selfCheckDir}${path.sep}`);
    const content = fs.readFileSync(file, 'utf8');
    const scan = scanCodeSecurity(content);

    for (const spec of scan.staticImports) {
      const isNodeBuiltin = spec.startsWith('node:');
      const isRelative = spec.startsWith('./') || spec.startsWith('../');
      if (!isNodeBuiltin && !isRelative) {
        throw new Error(`Forbidden external/bare import "${spec}" in ${rel}`);
      }
      if (isRelative) {
        const resolved = path.resolve(path.dirname(file), spec);
        if (!isInsideE2ERoot(resolved)) {
          throw new Error(
            `Forbidden cross-boundary import "${spec}" -> ${path.relative(REPO_ROOT, resolved)} in ${rel}`,
          );
        }
      }
    }

    if (!isSelfCheckOwned) {
      if (scan.hasCreateRequire) {
        throw new Error(`Forbidden createRequire usage in production E2E file ${rel}`);
      }
      for (const dynEntry of scan.dynamicImports) {
        validateDynamicImport(dynEntry, file, rel);
      }
    }

    if (content.includes('packages/daemon/src/')) {
      if (!isSelfCheckOwned) {
        throw new Error(`Forbidden internal packages/daemon/src/* reference in ${rel}`);
      }
    }

    if (!isSelfCheckOwned) {
      if (content.includes('self-check')) {
        throw new Error(`Forbidden reference to "self-check" inside production E2E file ${rel}`);
      }
    }

    if (rel === 'run-e2e.mjs' || /^(?:journeys|platform-posix|platform-windows)[\\/]/.test(rel)) {
      if (content.includes('entrypointBin')) {
        throw new Error(`Production file ${rel} must not override daemon entrypointBin`);
      }
    }
  }

  // Collect all journey/platform test files via registerHooks preload in isolated child process
  const tierFiles = resolveTestFiles({ platform: 'all', suite: 'journeys', e2eRoot: E2E_ROOT });
  const collectorDriver = `
    import { pathToFileURL } from 'node:url';
    const files = JSON.parse(process.env.E2E_TIER_FILES || '[]');
    for (const f of files) {
      globalThis.__E2E_CURRENT_FILE__ = f;
      await import(pathToFileURL(f).href);
    }
    process.stdout.write(JSON.stringify({
      tests: globalThis.__E2E_COLLECTED_TESTS__,
      hooks: globalThis.__E2E_COLLECTED_HOOKS__,
    }) + '\\n');
  `;

  const collectRes = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--import',
      pathToFileURL(COLLECT_PRELOAD_PATH).href,
      '--input-type=module',
      '-e',
      collectorDriver,
    ],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, E2E_TIER_FILES: JSON.stringify(tierFiles) },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );

  if (collectRes.status !== 0) {
    throw new Error(
      `Dynamic test registration probe failed (exit=${collectRes.status}):\n${collectRes.stderr || collectRes.stdout}`,
    );
  }

  const collected = JSON.parse(collectRes.stdout.trim());
  const testsByFile = new Map();
  for (const t of collected.tests) {
    testsByFile.set(t.file, (testsByFile.get(t.file) || 0) + 1);
  }

  for (const file of tierFiles) {
    const count = testsByFile.get(file) || 0;
    if (count < 1) {
      throw new Error(`Test file registered 0 tests: ${path.relative(REPO_ROOT, file)}`);
    }
  }

  for (const testItem of collected.tests) {
    const relFile = path.relative(REPO_ROOT, testItem.file);
    if (testItem.skip) {
      throw new Error(`Forbidden skipped test in ${relFile}: "${testItem.fullTitle}"`);
    }
    if (testItem.todo || !testItem.hasFn) {
      throw new Error(`Forbidden todo/bodyless test in ${relFile}: "${testItem.fullTitle}"`);
    }
    if (testItem.only) {
      throw new Error(`Forbidden .only test in ${relFile}: "${testItem.fullTitle}"`);
    }
    const strippedComments = stripJsComments(testItem.fnSource);
    const codeOnly = stripJsComments(testItem.fnSource, { blankStrings: true });
    if (
      RUNTIME_SKIP_TODO_RE.test(strippedComments) ||
      DESTRUCTURED_PARAM_SKIP_TODO_RE.test(codeOnly)
    ) {
      throw new Error(
        `Forbidden runtime .skip()/.todo() access inside test body in ${relFile}: "${testItem.fullTitle}"`,
      );
    }
    const fnScan = scanCodeSecurity(testItem.fnSource);
    if (fnScan.hasCreateRequire) {
      throw new Error(
        `Forbidden createRequire inside test body in ${relFile}: "${testItem.fullTitle}"`,
      );
    }
    for (const dynEntry of fnScan.dynamicImports) {
      validateDynamicImport(dynEntry, testItem.file, relFile, `test "${testItem.fullTitle}"`);
    }
    const compactLen = strippedComments.replace(/\s+/g, ' ').trim().length;
    if (compactLen < 50) {
      throw new Error(
        `Suspiciously trivial test body (${compactLen} non-comment chars) in ${relFile}: "${testItem.fullTitle}"`,
      );
    }
    for (const badRe of TAUTOLOGICAL_PATTERNS) {
      if (badRe.test(strippedComments)) {
        throw new Error(
          `Forbidden tautological assertion matching ${badRe} in ${relFile}: "${testItem.fullTitle}"`,
        );
      }
    }
    if (!ASSERTION_CALL_RE.test(codeOnly)) {
      throw new Error(
        `Test body lacks direct assertion call in ${relFile}: "${testItem.fullTitle}"`,
      );
    }
  }

  return {
    mjsCount: mjsFiles.length,
    tierFiles,
    collectedTests: collected.tests,
  };
}

function runGateB(collectedTests, phase) {
  const tierCounts = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const featureMatrix = {};
  for (let f = 1; f <= 20; f += 1) {
    featureMatrix[`F${f}`] = { 1: 0, 2: 0, 3: 0, 4: 0, total: 0 };
  }

  for (const testItem of collectedTests) {
    const relFile = path.relative(E2E_ROOT, testItem.file);
    const dirTierMatch = /^tier([1-4])[\\/]/.exec(relFile);
    if (!dirTierMatch) {
      throw new Error(`Test file outside tier1..tier4: ${relFile}`);
    }
    const dirTier = Number(dirTierMatch[1]);

    // Parse [T<k>] and [F<n>] strictly from leaf testItem.name (never inherited parent describe tags)
    const leafName = testItem.name || '';
    const tierTagMatches = [...leafName.matchAll(/\[T([1-4])\]/g)].map((m) => Number(m[1]));
    if (tierTagMatches.length === 0) {
      throw new Error(`Missing [T1..T4] tag in leaf test title "${leafName}" (${relFile})`);
    }
    for (const titleTier of tierTagMatches) {
      if (titleTier !== dirTier) {
        throw new Error(
          `Tier tag [T${titleTier}] mismatches directory tier${dirTier} in leaf test title "${leafName}" (${relFile})`,
        );
      }
    }

    const featureTags = [...leafName.matchAll(/\[F(\d{1,2})\]/g)].map((m) => Number(m[1]));
    const uniqueFeatures = [...new Set(featureTags)].filter((n) => n >= 1 && n <= 20);
    if (uniqueFeatures.length === 0) {
      throw new Error(`Missing [F1..F20] tag in leaf test title "${leafName}" (${relFile})`);
    }

    tierCounts[dirTier] += 1;
    for (const fNum of uniqueFeatures) {
      featureMatrix[`F${fNum}`][dirTier] += 1;
      featureMatrix[`F${fNum}`].total += 1;
    }
  }

  const grandTotal = collectedTests.length;
  const failures = [];

  if (phase === 'iter1') {
    for (let f = 1; f <= 12; f += 1) {
      const key = `F${f}`;
      if (featureMatrix[key][1] < 5) {
        failures.push(`${key} Tier 1 count = ${featureMatrix[key][1]} (required >= 5)`);
      }
      if (featureMatrix[key][2] < 5) {
        failures.push(`${key} Tier 2 count = ${featureMatrix[key][2]} (required >= 5)`);
      }
    }
    if (tierCounts[1] < 60) failures.push(`Tier 1 total = ${tierCounts[1]} (required >= 60)`);
    if (tierCounts[2] < 60) failures.push(`Tier 2 total = ${tierCounts[2]} (required >= 60)`);
    if (grandTotal < 120) failures.push(`Grand total = ${grandTotal} (required >= 120)`);
  } else {
    for (let f = 1; f <= 20; f += 1) {
      const key = `F${f}`;
      if (featureMatrix[key][1] < 5) {
        failures.push(`${key} Tier 1 count = ${featureMatrix[key][1]} (required >= 5)`);
      }
      if (featureMatrix[key][2] < 5) {
        failures.push(`${key} Tier 2 count = ${featureMatrix[key][2]} (required >= 5)`);
      }
    }
    if (tierCounts[1] < 100) failures.push(`Tier 1 total = ${tierCounts[1]} (required >= 100)`);
    if (tierCounts[2] < 100) failures.push(`Tier 2 total = ${tierCounts[2]} (required >= 100)`);
    if (tierCounts[3] < 20) failures.push(`Tier 3 total = ${tierCounts[3]} (required >= 20)`);
    if (tierCounts[4] < 10) failures.push(`Tier 4 total = ${tierCounts[4]} (required >= 10)`);
    if (grandTotal < 230) failures.push(`Grand total = ${grandTotal} (required >= 230)`);
  }

  if (failures.length > 0) {
    throw new Error(`Coverage threshold gate (${phase}) failed:\n  - ${failures.join('\n  - ')}`);
  }

  return { tierCounts, grandTotal, featureMatrix };
}

async function runGateC(phase) {
  const listByTier = {};
  for (const tier of ['1', '2', '3', '4', 'all']) {
    const res = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', RUNNER_PATH, '--tier', tier, '--list'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(
      res.status,
      0,
      `run-e2e.mjs --tier ${tier} --list exited ${res.status}: ${res.stderr}`,
    );
    listByTier[tier] = res.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  assert.ok(listByTier['1'].length >= 4, 'Expected >= 4 Tier 1 test files');
  assert.ok(listByTier['2'].length >= 4, 'Expected >= 4 Tier 2 test files');
  if (phase === 'final') {
    assert.ok(listByTier['3'].length >= 1, 'Expected >= 1 Tier 3 test file in final phase');
    assert.ok(listByTier['4'].length >= 1, 'Expected >= 1 Tier 4 test file in final phase');
  }

  const combined = [...listByTier['1'], ...listByTier['2'], ...listByTier['3'], ...listByTier['4']];
  assert.deepEqual(
    listByTier.all,
    combined,
    '--tier all --list must equal exact ordered union of Tiers 1..4',
  );
  assert.equal(
    new Set(combined).size,
    combined.length,
    'Tier 1..4 file lists must be strictly disjoint',
  );

  const invalidRes = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', RUNNER_PATH, '--tier', 'invalid'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
  );
  assert.notEqual(invalidRes.status, 0, 'Expected --tier invalid to exit non-zero');

  // Verify executeTestFiles engine pass=0, fail=1, skip=rejected, empty=rejected
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ad-e2e-gatec-${process.pid}-`));
  try {
    const passSpec = path.join(tmpDir, 'pass.test.mjs');
    const failSpec = path.join(tmpDir, 'fail.test.mjs');
    const skipSpec = path.join(tmpDir, 'skip.test.mjs');

    fs.writeFileSync(
      passSpec,
      `import { describe, it } from 'node:test';\nimport assert from 'node:assert/strict';\ndescribe('p', () => { it('ok', () => { assert.equal(2 + 2, 4); }); });\n`,
    );
    fs.writeFileSync(
      failSpec,
      `import { describe, it } from 'node:test';\nimport assert from 'node:assert/strict';\ndescribe('f', () => { it('boom', () => { assert.equal(2 + 2, 5); }); });\n`,
    );
    fs.writeFileSync(
      skipSpec,
      `import { describe, it } from 'node:test';\ndescribe('s', () => { it.skip('skipped', () => {}); });\n`,
    );

    const passRun = await executeTestFiles([passSpec], { concurrency: 1, quiet: true });
    assert.equal(passRun.ok, true, `Expected passing spec to succeed: ${passRun.reason}`);
    assert.equal(passRun.exitCode, 0);
    assert.equal(passRun.counts.leafTests, 1);
    assert.equal(passRun.counts.leafPass, 1);

    const zeroMatchRun = await executeTestFiles([passSpec], {
      concurrency: 1,
      filter: 'NON_EXISTENT_XYZ',
      quiet: true,
    });
    assert.equal(zeroMatchRun.ok, false, 'Expected zero-match filter in executeTestFiles to fail');
    assert.notEqual(zeroMatchRun.exitCode, 0);
    assert.equal(zeroMatchRun.counts.leafTests, 0);

    const failRun = await executeTestFiles([failSpec], { concurrency: 1, quiet: true });
    assert.equal(failRun.ok, false, 'Expected failing spec to return ok=false');
    assert.notEqual(failRun.exitCode, 0);

    const skipRun = await executeTestFiles([skipSpec], { concurrency: 1, quiet: true });
    assert.equal(skipRun.ok, false, 'Expected skipped spec to be rejected by runner');

    const emptyRun = await executeTestFiles([], { concurrency: 1, quiet: true });
    assert.equal(emptyRun.ok, false, 'Expected empty spec list to return ok=false');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Verify live CLI runner exits non-zero when --filter matches 0 leaf tests
  const zeroFilterCli = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      RUNNER_PATH,
      '--tier',
      '1',
      '--filter',
      'NON_EXISTENT_XYZ',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
  );
  assert.notEqual(
    zeroFilterCli.status,
    0,
    `Expected run-e2e.mjs --tier 1 --filter "NON_EXISTENT_XYZ" to exit non-zero, got ${zeroFilterCli.status}`,
  );

  return { listedFiles: listByTier.all.length };
}

async function runGateD() {
  const gateLabel = `gated-${process.pid}`;
  const gatePrefix = `ad-e2e-${gateLabel}-`;
  const preTempDirs = snapshotE2ETempDirs(gatePrefix);
  const preChildren = new Set(collectDescendantPids(process.pid));
  const spawnedTestPids = [];

  await withFreshDaemon(
    {
      label: gateLabel,
      entrypointBin: REF_FIXTURE_PATH,
      useFakeClis: false,
      env: { REF_WS_AUTH_TIMEOUT_MS: '350' },
    },
    async (daemon, world) => {
      spawnedTestPids.push(daemon.pid);

      // 1. Verify stateDir + 0700 subdirs + 0600 daemon_token & daemon.json
      assertMode(daemon.stateDir, 0o700, 'stateDir');
      for (const sub of REQUIRED_STATE_SUBDIRS) {
        assertMode(path.join(daemon.stateDir, sub), 0o700, `subdir ${sub}`);
      }
      assertMode(path.join(daemon.stateDir, 'daemon_token'), 0o600, 'daemon_token');
      assertMode(path.join(daemon.stateDir, 'daemon.json'), 0o600, 'daemon.json');

      // 2. Verify http-client: 200, 401, 403 spoofed Host, 403 evil/null Origin, /mcp token separation, SSE
      const healthOk = await daemon.http.getHealth();
      assert.equal(healthOk.status, 200);
      assert.equal(healthOk.json.ok, true);
      assert.equal(healthOk.json.pid, daemon.pid);

      const healthNoAuth = await daemon.http.getHealth({ omitAuth: true });
      assert.equal(healthNoAuth.status, 401);

      const healthBadAuth = await daemon.http.getHealth({ token: 'short' });
      assert.equal(healthBadAuth.status, 401);

      const healthEvilHost = await daemon.http.getHealth({ hostHeader: 'evil.example.com' });
      assert.equal(
        healthEvilHost.status,
        403,
        'http-client must transmit spoofed Host header verbatim without undici stripping',
      );

      const healthEvilOrigin = await daemon.http.getHealth({
        originHeader: 'https://evil.example.com',
      });
      assert.equal(healthEvilOrigin.status, 403);

      const healthNullOrigin = await daemon.http.getHealth({ originHeader: 'null' });
      assert.equal(healthNullOrigin.status, 403);

      const mcpWithMaster = await daemon.http.mcpRequest(
        'POST',
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { sessionToken: daemon.readToken() },
      );
      assert.equal(mcpWithMaster.status, 403);

      const mcpWithSession = await daemon.http.mcpRequest(
        'POST',
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { sessionToken: 'session-scoped-mcp-token-ref' },
      );
      assert.equal(mcpWithSession.status, 200);
      assert.deepEqual(mcpWithSession.mcpJson?.result?.tools, ['approve_tool']);

      // Verify mcpRequest SSE response parsing with trailing JSON-RPC notification & { token } non-fallback
      const mcpSse = await daemon.http.mcpRequest(
        'POST',
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'approve_tool', trailingNotification: true },
        },
        { sessionToken: 'session-scoped-mcp-token-ref' },
      );
      assert.equal(mcpSse.status, 200);
      assert.equal(mcpSse.text.includes('data:'), true, 'mcpRequest must preserve raw SSE text');
      assert.equal(mcpSse.text.includes('notifications/message'), true);
      assert.equal(mcpSse.mcpJson?.result?.via, 'sse');
      assert.equal(mcpSse.json?.result?.behavior, 'allow');

      const mcpViaTokenOpt = await daemon.http.mcpRequest(
        'POST',
        { jsonrpc: '2.0', id: 3, method: 'tools/list' },
        { token: 'session-scoped-mcp-token-ref' },
      );
      assert.equal(mcpViaTokenOpt.status, 200);

      const mcpViaBadTokenOpt = await daemon.http.mcpRequest(
        'POST',
        { jsonrpc: '2.0', id: 4, method: 'tools/list' },
        { token: 'wrong-session-token' },
      );
      assert.equal(mcpViaBadTokenOpt.status, 403);

      // Verify listPermissions backward compatibility & query params
      const permAll = await daemon.http.listPermissions();
      assert.equal(permAll.status, 200);
      assert.deepEqual(permAll.json?.query, {});
      const permFiltered = await daemon.http.listPermissions({
        status: 'pending',
        runId: 'run-42',
        sessionId: 'sess-7',
      });
      assert.equal(permFiltered.status, 200);
      assert.deepEqual(permFiltered.json?.query, {
        status: 'pending',
        runId: 'run-42',
        sessionId: 'sess-7',
      });

      const sse = await openSseStream({
        connectHost: daemon.host,
        connectPort: daemon.port,
        path: '/api/sse-test',
        token: daemon.readToken(),
        tracker: world.tracker,
      });
      assert.equal(sse.ok, true);
      const sse1 = await sse.nextEvent(3000);
      const sse2 = await sse.nextEvent(3000);
      assert.equal(sse1.event, 'delta');
      assert.deepEqual(sse1.json, { chunk: 'alpha' });
      assert.equal(sse2.event, 'done');
      sse.close();

      // 3. Verify cli-runner: clean stderr without --disable-warning
      const cliHealth = await daemon.runCli(['health', '--json']);
      assertCleanCliResult(cliHealth, { expectedExit: 0 });
      assert.equal(cliHealth.json.ok, true);

      // 4. Verify ws-client: pre-upgrade 401 vs 403, post-upgrade 1008 close, replay + >126B 16-bit frame
      const ws403Host = await daemon.connectWs({ hostHeader: 'attacker.example' });
      assert.equal(ws403Host.upgraded, false);
      assert.equal(ws403Host.status, 403);

      const ws403Origin = await daemon.connectWs({ originHeader: 'https://evil.example' });
      assert.equal(ws403Origin.upgraded, false);
      assert.equal(ws403Origin.status, 403);

      const ws401BadToken = await daemon.connectWs({ token: 'wrong-bearer' });
      assert.equal(ws401BadToken.upgraded, false);
      assert.equal(ws401BadToken.status, 401);

      const wsBadFirstFrame = await daemon.connectWs({ omitAuth: true });
      assert.equal(wsBadFirstFrame.upgraded, true);
      wsBadFirstFrame.sendJson({ type: 'auth', token: 'invalid' });
      const badClose = await wsBadFirstFrame.waitForClose(3000);
      assert.equal(badClose.code, 1008);

      const wsTimeout = await daemon.connectWs({ omitAuth: true });
      assert.equal(wsTimeout.upgraded, true);
      const timeoutClose = await wsTimeout.waitForClose(3000);
      assert.equal(timeoutClose.code, 1008);

      // Publish 2 events and replay via Browser First-Frame auth
      await daemon.http.request('POST', '/api/test-publish', {
        body: { eventType: 'agent.text_delta', payload: { delta: 'one' } },
      });
      await daemon.http.request('POST', '/api/test-publish', {
        body: { eventType: 'agent.text_delta', payload: { delta: 'two' } },
      });

      const wsLive = await daemon.connectWs({
        omitAuth: true,
        originHeader: `http://127.0.0.1:${daemon.port}`,
      });
      assert.equal(wsLive.upgraded, true);
      wsLive.sendJson({ type: 'auth', token: daemon.readToken(), after_seq: 0 });
      const replay = await wsLive.collectUntilReplayComplete(3000);
      assert.equal(replay.authenticatedFrame.latest_seq_id, 2);
      assert.equal(replay.events.length, 2);
      assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: 1 });
      assert.equal(replay.replayCompleteFrame.through_seq_id, 2);

      wsLive.sendJson({ type: 'ping' });
      const pongFrame = await wsLive.waitForFrame((m) => m?.type === 'pong', 2000);
      assert.equal(pongFrame.json.type, 'pong');

      wsLive.sendJson({ type: 'echo_large', size: 2500 });
      const largeFrame = await wsLive.waitForFrame((m) => m?.type === 'large_echo', 3000);
      assert.equal(largeFrame.json.data.length, 2500);

      // Verify F11-T2-03 close-race pattern resolves cleanly on RFC6455 1008 close without unhandled rejection
      wsLive.sendJson({ type: 'subscribe', after_seq: -1 });
      const pCloseRace = wsLive.waitForClose(3000).then((c) => ({ kind: 'close', code: c.code }));
      const pErrRace = wsLive
        .waitForFrame((m) => m?.type === 'error', 3000)
        .then(
          (f) => ({ kind: 'error', frame: f.json }),
          (err) => (err?.closeCode !== undefined ? pCloseRace : Promise.reject(err)),
        );
      pCloseRace.catch(() => {});
      pErrRace.catch(() => {});
      const raceOutcome = await Promise.race([pCloseRace, pErrRace]);
      assert.equal(raceOutcome.kind, 'close');
      assert.equal(raceOutcome.code, 1008);

      await wsLive.close(1000, 'done');

      // 5. Verify sqlite-inspector WAL & FK enforcement
      const roDb = daemon.openDb({ readOnly: true });
      try {
        const pragmas = inspectPragmas(roDb);
        assert.equal(pragmas.journalMode, 'wal');
        const tables = listTables(roDb);
        assert.ok(tables.includes('events_log'));
        const evRows = queryEventsLog(roDb, { afterSeq: 0 });
        assert.equal(evRows.length, 2);
      } finally {
        roDb.close();
      }

      const copyDb = copyStateDbForIsolatedMutation(
        daemon.stateDir,
        path.join(world.rootDir, 'db-copy'),
        world.tracker,
      );
      try {
        assert.throws(() => {
          copyDb
            .prepare('INSERT INTO channels (id, workspace_id, title) VALUES (?, ?, ?)')
            .run('ch-orphan', 'missing-ws', 'Orphan');
        }, /FOREIGN KEY constraint failed/);
        seedProcessRun(copyDb, { id: 'pr-1' });
      } finally {
        copyDb.close();
      }

      // 6. Verify temp-env Git repo, multi-byte UTF-8 RawLogPointer slice & rejection of arrays/multi-line slices
      const gitRepo = world.createGitRepo();
      gitRepo.assertZeroGitPollution();
      fs.writeFileSync(path.join(gitRepo.repoDir, 'untracked.tmp'), 'dirty\n');
      assert.notEqual(gitRepo.gitStatusPorcelain(), '');

      const logFile = path.join(daemon.stateDir, 'logs/sample-agent.jsonl');
      const line1 = Buffer.from(
        JSON.stringify({ type: 'init', note: '中文🚀前缀' }) + '\n',
        'utf8',
      );
      const line2Payload = { type: 'tool_call_started', tool: 'read', text: '测试🧪字节偏移' };
      const line2Json = Buffer.from(JSON.stringify(line2Payload), 'utf8');
      const line3 = Buffer.from('\n' + JSON.stringify({ type: 'done' }) + '\n', 'utf8');
      fs.writeFileSync(logFile, Buffer.concat([line1, line2Json, line3]), { mode: 0o600 });

      const sliced = assertRawLogPointerSlice(
        {
          filePath: logFile,
          byteOffset: line1.length,
          byteLength: line2Json.length,
        },
        'Gate D UTF-8 RawLogPointer',
      );
      assert.deepEqual(sliced.json, line2Payload);

      const badSliceLog = path.join(daemon.stateDir, 'logs/bad-slices.jsonl');
      const arrBuf = Buffer.from('[1,2,3]\n', 'utf8');
      const leadBlankBuf = Buffer.from('\n{"a":1}\n', 'utf8');
      const trailBlankBuf = Buffer.from('{"a":1}\n\n', 'utf8');
      fs.writeFileSync(badSliceLog, Buffer.concat([arrBuf, leadBlankBuf, trailBlankBuf]), {
        mode: 0o600,
      });
      assert.throws(
        () =>
          assertRawLogPointerSlice(
            { filePath: badSliceLog, byteOffset: 0, byteLength: arrBuf.length },
            'reject JSON array',
          ),
        /plain JSON object/i,
      );
      assert.throws(
        () =>
          assertRawLogPointerSlice(
            { filePath: badSliceLog, byteOffset: arrBuf.length, byteLength: leadBlankBuf.length },
            'reject leading blank line',
          ),
        /single line|0x0a/i,
      );
      assert.throws(
        () =>
          assertRawLogPointerSlice(
            {
              filePath: badSliceLog,
              byteOffset: arrBuf.length + leadBlankBuf.length,
              byteLength: trailBlankBuf.length,
            },
            'reject trailing blank line',
          ),
        /single line|0x0a/i,
      );

      // Verify findSandboxMcpConfig helper (0600 enforcement + token extraction)
      const sampleSandboxDir = path.join(daemon.stateDir, 'sessions', 'sess-gate-d');
      fs.mkdirSync(sampleSandboxDir, { recursive: true, mode: 0o700 });
      const sampleMcpPath = path.join(sampleSandboxDir, 'mcp.json');
      fs.writeFileSync(
        sampleMcpPath,
        JSON.stringify({
          mcpServers: {
            delegate: {
              url: `http://127.0.0.1:${daemon.port}/mcp`,
              headers: { Authorization: 'Bearer gate-d-session-token-987654' },
            },
          },
        }),
        { mode: 0o600 },
      );
      fs.chmodSync(sampleMcpPath, 0o600);
      const mcpFound = findSandboxMcpConfig(daemon.stateDir, 'sess-gate-d');
      assert.equal(mcpFound.configPath, sampleMcpPath);
      assert.equal(mcpFound.sessionMcpToken, 'gate-d-session-token-987654');
      assert.equal(mcpFound.mcpUrl, `http://127.0.0.1:${daemon.port}/mcp`);

      // 7. Verify wire-level regression probes: mid-body TCP close, WS timeout, case-insensitive headers & openSseStream hostHeader: null
      const startRawServer = (handler) =>
        new Promise((resolve, reject) => {
          const srv = net.createServer(handler);
          srv.once('error', reject);
          srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
        });

      const closeRawServer = (srv) =>
        new Promise((resolve) => {
          srv.close(() => resolve());
        });

      // 7a. rawHttpRequest rejects promptly on premature mid-body TCP close
      const midCloseSrv = await startRawServer((sock) => {
        sock.once('data', () => {
          sock.write('HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{"partial":');
          setTimeout(() => sock.end(), 10);
        });
      });
      try {
        const started = Date.now();
        await assert.rejects(
          () =>
            rawHttpRequest({
              connectHost: '127.0.0.1',
              connectPort: midCloseSrv.port,
              path: '/truncated',
              timeoutMs: 1200,
              tracker: world.tracker,
            }),
          /aborted|prematurely|closed|ended|incomplete/i,
        );
        assert.ok(
          Date.now() - started < 1000,
          'rawHttpRequest must reject promptly before timeout',
        );
      } finally {
        await closeRawServer(midCloseSrv.server);
      }

      // 7b. connectWs rejects promptly on handshake timeout and on truncated pre-upgrade response
      const stallSockets = new Set();
      const stallSrv = await startRawServer((sock) => {
        stallSockets.add(sock);
        sock.once('close', () => stallSockets.delete(sock));
      });
      try {
        const started = Date.now();
        await assert.rejects(
          () =>
            connectWs({
              host: '127.0.0.1',
              port: stallSrv.port,
              path: '/ws',
              timeoutMs: 120,
              tracker: world.tracker,
            }),
          /timed out/i,
        );
        assert.ok(Date.now() - started < 1000, 'connectWs handshake timeout must reject promptly');
      } finally {
        for (const s of stallSockets) s.destroy();
        await closeRawServer(stallSrv.server);
      }

      const truncWsSrv = await startRawServer((sock) => {
        sock.once('data', () => {
          sock.write('HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello');
          setTimeout(() => sock.end(), 10);
        });
      });
      try {
        await assert.rejects(
          () =>
            connectWs({
              host: '127.0.0.1',
              port: truncWsSrv.port,
              path: '/ws',
              timeoutMs: 1200,
              tracker: world.tracker,
            }),
          /aborted|prematurely|closed|ended|incomplete/i,
        );
      } finally {
        await closeRawServer(truncWsSrv.server);
      }

      // 7c. Case-insensitive header override & openSseStream hostHeader: null wire fidelity
      const capturedWire = [];
      const echoSrv = await startRawServer((sock) => {
        let reqBuf = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
          reqBuf += chunk;
          if (reqBuf.includes('\r\n\r\n')) {
            const hdrBlock = reqBuf.split('\r\n\r\n')[0];
            capturedWire.push(hdrBlock);
            const body = JSON.stringify({ ok: true });
            sock.end(
              `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            );
          }
        });
      });
      try {
        await rawHttpRequest({
          connectHost: '127.0.0.1',
          connectPort: echoSrv.port,
          path: '/hdr-http',
          headers: { origin: 'https://stale-lowercase', host: 'stale.host' },
          originHeader: null,
          hostHeader: 'override.http.test',
          tracker: world.tracker,
        });
        const sseHdrRes = await openSseStream({
          connectHost: '127.0.0.1',
          connectPort: echoSrv.port,
          path: '/hdr-sse',
          headers: { origin: 'https://stale-sse' },
          hostHeader: null,
          originHeader: null,
          tracker: world.tracker,
        });
        sseHdrRes.close();
        await connectWs({
          host: '127.0.0.1',
          port: echoSrv.port,
          path: '/hdr-ws',
          headers: { origin: 'https://stale-ws', host: 'stale.ws' },
          originHeader: null,
          hostHeader: 'override.ws.test',
          tracker: world.tracker,
        });

        // Also verify mcpRequest({ token }), getHealth/mcpRequest({ headers: { Authorization } }), and daemon.connectWs never leak master daemon_token
        const customMcpClient = createDaemonHttpClient({
          host: '127.0.0.1',
          port: echoSrv.port,
          getToken: () => 'MASTER_SECRET_SHOULD_NOT_BE_SENT',
          tracker: world.tracker,
        });
        await customMcpClient.mcpRequest(
          'POST',
          { jsonrpc: '2.0', id: 9, method: 'tools/list' },
          {
            token: 'EXPLICIT_MCP_TOKEN_ONLY',
          },
        );
        await customMcpClient.getHealth({
          headers: { Authorization: 'Bearer CUSTOM_HEALTH_HDR' },
        });
        await customMcpClient.mcpRequest(
          'POST',
          { jsonrpc: '2.0', id: 10, method: 'tools/list' },
          {
            headers: { authorization: null },
          },
        );
        const wsMasterToken = daemon.readToken();
        await daemon.connectWs({
          host: '127.0.0.1',
          port: echoSrv.port,
          path: '/hdr-ws-custom',
          headers: { Authorization: 'Bearer CUSTOM_WS_HDR' },
        });
        await daemon.connectWs({
          host: '127.0.0.1',
          port: echoSrv.port,
          path: '/hdr-ws-null',
          headers: { authorization: null },
        });
        await daemon.connectWs({
          host: '127.0.0.1',
          port: echoSrv.port,
          path: '/hdr-ws-undef-token',
          token: undefined,
        });
        await daemon.connectWs({
          host: '127.0.0.1',
          port: echoSrv.port,
          path: '/hdr-ws-null-token-strip',
          token: null,
          headers: { Authorization: 'Bearer SHOULD_BE_STRIPPED' },
        });

        assert.equal(capturedWire.length, 10);
        assert.match(capturedWire[0], /\r\nHost: override\.http\.test\b/);
        assert.doesNotMatch(capturedWire[0], /\r\norigin:/i);
        assert.doesNotMatch(
          capturedWire[1],
          /\r\nhost:/i,
          'openSseStream hostHeader: null must omit Host',
        );
        assert.doesNotMatch(capturedWire[1], /\r\norigin:/i);
        assert.match(capturedWire[2], /\r\nHost: override\.ws\.test\b/);
        assert.doesNotMatch(capturedWire[2], /\r\norigin:/i);
        assert.match(capturedWire[3], /\r\nAuthorization: Bearer EXPLICIT_MCP_TOKEN_ONLY\b/);
        assert.doesNotMatch(capturedWire[3], /MASTER_SECRET_SHOULD_NOT_BE_SENT/);
        assert.match(capturedWire[4], /\r\nAuthorization: Bearer CUSTOM_HEALTH_HDR\b/);
        assert.doesNotMatch(capturedWire[4], /MASTER_SECRET_SHOULD_NOT_BE_SENT/);
        assert.doesNotMatch(capturedWire[5], /\r\nauthorization:/i);
        assert.doesNotMatch(capturedWire[5], /MASTER_SECRET_SHOULD_NOT_BE_SENT/);
        assert.match(capturedWire[6], /\r\nAuthorization: Bearer CUSTOM_WS_HDR\b/);
        assert.equal(
          capturedWire[6].includes(wsMasterToken),
          false,
          'daemon.connectWs leaked master token',
        );
        assert.doesNotMatch(capturedWire[7], /\r\nauthorization:/i);
        assert.equal(
          capturedWire[7].includes(wsMasterToken),
          false,
          'daemon.connectWs leaked master token on null auth',
        );
        assert.equal(
          capturedWire[8].split('\r\n').includes(`Authorization: Bearer ${wsMasterToken}`),
          true,
          'daemon.connectWs({ token: undefined }) must default to master daemon_token',
        );
        assert.doesNotMatch(capturedWire[9], /\r\nauthorization:/i);
        assert.doesNotMatch(capturedWire[9], /SHOULD_BE_STRIPPED/);
        assert.equal(
          capturedWire[9].includes(wsMasterToken),
          false,
          'daemon.connectWs({ token: null }) leaked master token',
        );
      } finally {
        await closeRawServer(echoSrv.server);
      }

      // 8. Verify expectDaemonStartupFailure rejects missing binaries & hanging scripts (reaping detached children)
      await assert.rejects(
        () =>
          expectDaemonStartupFailure({
            entrypointBin: '/nonexistent/ad-e2e-missing-daemon.js',
            stateDir: path.join(world.rootDir, 'missing-bin-state'),
            fakeHome: world.fakeHome,
            tracker: world.tracker,
          }),
        (err) => err?.isMissingEntrypoint === true,
      );

      const hangGcPath = path.join(world.rootDir, 'hang-gc-pid.json');
      const hangScript = world.writeCliStub(
        'hang-with-detached-child',
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const gc = spawn('/bin/sh', ['-c', 'trap "" TERM; exec sleep 60'], {
  detached: true,
  stdio: 'ignore',
});
gc.unref();
fs.writeFileSync(${JSON.stringify(hangGcPath)}, JSON.stringify({ gcPid: gc.pid }));
setInterval(() => {}, 1000);
`,
      );
      await assert.rejects(
        () =>
          expectDaemonStartupFailure({
            entrypointBin: hangScript,
            stateDir: path.join(world.rootDir, 'hang-state'),
            fakeHome: world.fakeHome,
            startupTimeoutMs: 700,
          }),
        /timed out/i,
      );
      assert.equal(
        fs.existsSync(hangGcPath),
        true,
        'Expected hang-with-detached-child stub to write grandchild PID before timeout',
      );
      const { gcPid: hangGcPid } = JSON.parse(fs.readFileSync(hangGcPath, 'utf8'));
      spawnedTestPids.push(hangGcPid);
      await eventually(() => isProcessFullyReaped(hangGcPid), {
        timeoutMs: 3000,
        message: `Detached child ${hangGcPid} survived startDaemon timeout cleanup without tracker`,
      });

      // Verify createSuiteDaemon().start() cleans up temp dirs immediately when startup fails
      const badSuiteLabel = `${gateLabel}-bad-suite`;
      const dirsBeforeSuiteFail = new Set(snapshotE2ETempDirs(`ad-e2e-${badSuiteLabel}-`));
      const badSuite = createSuiteDaemon({
        label: badSuiteLabel,
        entrypointBin: '/nonexistent/ad-e2e-missing-suite-daemon.js',
      });
      await assert.rejects(
        () => badSuite.start(),
        (err) => err?.isMissingEntrypoint === true,
      );
      const leakedByBadSuite = snapshotE2ETempDirs(`ad-e2e-${badSuiteLabel}-`).filter(
        (d) => !dirsBeforeSuiteFail.has(d),
      );
      assert.deepEqual(
        leakedByBadSuite,
        [],
        `createSuiteDaemon().start() leaked temp dirs on error: ${leakedByBadSuite.join(', ')}`,
      );

      // 9. Verify proc-inspector & ResourceTracker child+grandchild tree reap
      const bootId = readLinuxBootId();
      assert.match(bootId, /^[0-9a-f-]{36}$/i);

      const innocent = await spawnInnocentProcess({
        tempDir: world.rootDir,
        tracker: world.tracker,
      });
      spawnedTestPids.push(innocent.pid);
      assert.equal(innocent.isAlive(), true);
      assert.match(innocent.startTicks, /^\d+$/);
      assert.equal(innocent.wasSignaled(), false);
      await innocent.stop();
      assert.equal(isProcessFullyReaped(innocent.pid), true);

      // Spawn parent + SIGTERM-ignoring grandchild and reap via dedicated ResourceTracker
      const subTracker = new ResourceTracker('gated-tree');
      const treeParent = spawn(
        process.execPath,
        [
          '-e',
          `
          const { spawn } = require('node:child_process');
          const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
            detached: true,
            stdio: 'ignore',
          });
          process.stdout.write(JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }) + '\\n');
          setInterval(() => {}, 1000);
          `,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      subTracker.trackProcess(treeParent);
      const treeIds = await new Promise((resolve, reject) => {
        let out = '';
        treeParent.stdout.on('data', (c) => {
          out += c.toString('utf8');
          if (out.includes('\n')) resolve(JSON.parse(out.trim()));
        });
        treeParent.once('error', reject);
      });
      spawnedTestPids.push(treeIds.parentPid, treeIds.grandchildPid);
      assert.equal(isProcessAlive(treeIds.grandchildPid), true);
      assert.ok(readProcStat(treeIds.grandchildPid)?.startTicks);

      await subTracker.cleanup();
      await eventually(
        () =>
          isProcessFullyReaped(treeIds.parentPid) && isProcessFullyReaped(treeIds.grandchildPid),
        {
          timeoutMs: 3000,
          message: 'Expected parent + SIGTERM-ignoring grandchild to be fully reaped',
        },
      );

      // 10. Regression probes: writeTeeWrapperStub (SIGTERM, >128 KiB drain, EPIPE, -c flag rejectSubcommands)
      const teeTracePath = path.join(world.rootDir, 'tee-regression.jsonl');
      const teeTarget = world.writeCliStub(
        'tee-regression-target',
        `#!/usr/bin/env node
const mode = process.argv[2] || 'sleep';
if (mode === 'sleep') {
  process.stdout.write('READY\\n');
  setInterval(() => {}, 1000);
} else if (mode === 'burst') {
  const payload = 'X'.repeat(1024);
  const lines = 192; // > 192 KiB
  let idx = 0;
  function writeNext() {
    while (idx < lines) {
      const ok = process.stdout.write(JSON.stringify({ seq: idx, data: payload }) + '\\n');
      idx += 1;
      if (!ok) {
        process.stdout.once('drain', writeNext);
        return;
      }
    }
    process.stdout.end(() => process.exit(0));
  }
  writeNext();
} else if (mode === 'early-exit') {
  process.stdin.destroy();
  setTimeout(() => process.exit(0), 20);
} else if (mode === 'paused-burst') {
  const chunk = 'B'.repeat(64 * 1024);
  for (let i = 0; i < 32; i += 1) {
    process.stdout.write(chunk);
  }
  process.stderr.write('BURST_STARTED\\n');
  setInterval(() => {}, 1000);
} else if (mode === 'paused-exit0') {
  const chunk = 'E'.repeat(64 * 1024);
  let i = 0;
  function writeExit0() {
    while (i < 32) {
      i += 1;
      if (!process.stdout.write(chunk)) {
        process.stdout.once('drain', writeExit0);
        return;
      }
    }
    process.stderr.write('PAUSED_EXIT0_DONE\\n');
    process.stdout.end(() => process.exit(0));
  }
  writeExit0();
} else if (mode === 'paused-trap-sigterm') {
  process.on('SIGTERM', () => process.exit(143));
  const chunk = 'T'.repeat(64 * 1024);
  let i = 0;
  function writeTrap() {
    while (i < 32) {
      i += 1;
      if (!process.stdout.write(chunk)) {
        process.stdout.once('drain', writeTrap);
        return;
      }
    }
    process.stderr.write('PAUSED_TRAP_READY\\n');
  }
  writeTrap();
  setInterval(() => {}, 1000);
} else {
  process.stdout.write('OK:' + process.argv.slice(2).join(' ') + '\\n');
  process.exit(0);
}
`,
      );
      const teeBin = writeTeeWrapperStub(world, {
        name: 'tee-regression-wrapper',
        targetBin: teeTarget,
        tracePath: teeTracePath,
        rejectSubcommands: ['app-server'],
      });

      // 10a. Global-flag bypass check: `-c sandbox=ro app-server` must exit 2
      const teeRejectRes = await spawnStandaloneFakeCli(
        teeBin,
        ['-c', 'sandbox=ro', 'app-server'],
        {
          timeoutMs: 3000,
          tracker: world.tracker,
        },
      );
      assert.equal(
        teeRejectRes.exitCode,
        2,
        `Expected -c sandbox=ro app-server to exit 2, got ${teeRejectRes.exitCode}`,
      );

      // 10b. SIGTERM clean exit with open stdin (must terminate promptly with signal=SIGTERM)
      const teeSigChild = spawn(teeBin, ['sleep'], { stdio: ['pipe', 'pipe', 'pipe'] });
      world.tracker.trackProcess(teeSigChild, { label: 'tee-sigterm' });
      spawnedTestPids.push(teeSigChild.pid);
      await new Promise((resolve, reject) => {
        let buf = '';
        const t = setTimeout(() => reject(new Error('tee-sigterm READY timeout')), 3000);
        teeSigChild.stdout.on('data', (c) => {
          buf += c.toString('utf8');
          if (buf.includes('READY')) {
            clearTimeout(t);
            resolve();
          }
        });
      });
      const teeSigExit = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('writeTeeWrapperStub hung on SIGTERM')), 1500);
        teeSigChild.once('close', (code, signal) => {
          clearTimeout(t);
          resolve({ code, signal });
        });
        teeSigChild.kill('SIGTERM');
      });
      assert.equal(
        teeSigExit.signal,
        'SIGTERM',
        `Expected SIGTERM exit, got ${JSON.stringify(teeSigExit)}`,
      );

      // 10c. >128 KiB stdout burst under brief parent read pause: 0 bytes dropped
      const teeBurstChild = spawn(teeBin, ['burst'], { stdio: ['ignore', 'pipe', 'pipe'] });
      world.tracker.trackProcess(teeBurstChild, { label: 'tee-burst' });
      const burstChunks = [];
      teeBurstChild.stdout.pause();
      await new Promise((r) => setTimeout(r, 40));
      teeBurstChild.stdout.on('data', (c) => burstChunks.push(Buffer.from(c)));
      teeBurstChild.stdout.resume();
      const burstExit = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('tee-burst timed out')), 4000);
        teeBurstChild.once('close', (code, signal) => {
          clearTimeout(t);
          resolve({ code, signal });
        });
      });
      assert.equal(burstExit.code, 0);
      const burstLines = Buffer.concat(burstChunks).toString('utf8').trim().split('\n');
      assert.equal(
        burstLines.length,
        192,
        `Expected 192 lines (>192 KiB) without truncation, got ${burstLines.length}`,
      );

      // 10d. Early-exit child stdin EPIPE survival
      const teeEpipeRes = await spawnStandaloneFakeCli(teeBin, ['early-exit'], {
        input: 'Z'.repeat(200_000),
        timeoutMs: 3000,
        tracker: world.tracker,
      });
      assert.equal(
        teeEpipeRes.exitCode,
        0,
        `Expected early-exit tee wrapper exit 0, stderr=${teeEpipeRes.stderr}`,
      );
      assert.doesNotMatch(teeEpipeRes.stderr, /EPIPE|Unhandled/);

      // 10e. SIGTERM under paused 2 MiB saturated stdout must NOT hang in flushStream
      const teePausedChild = spawn(teeBin, ['paused-burst'], { stdio: ['pipe', 'pipe', 'pipe'] });
      world.tracker.trackProcess(teePausedChild, { label: 'tee-paused-sigterm' });
      spawnedTestPids.push(teePausedChild.pid);
      teePausedChild.stdout.pause();
      await new Promise((resolve, reject) => {
        let errBuf = '';
        const t = setTimeout(
          () => reject(new Error('tee-paused-sigterm BURST_STARTED timeout')),
          3000,
        );
        teePausedChild.stderr.on('data', (c) => {
          errBuf += c.toString('utf8');
          if (errBuf.includes('BURST_STARTED')) {
            clearTimeout(t);
            resolve();
          }
        });
      });
      await new Promise((r) => setTimeout(r, 60));
      const teePausedExit = await new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error('writeTeeWrapperStub hung on SIGTERM under paused stdout')),
          1500,
        );
        teePausedChild.once('exit', (code, signal) => {
          clearTimeout(t);
          resolve({ code, signal });
        });
        teePausedChild.kill('SIGTERM');
      });
      try {
        teePausedChild.stdout.destroy();
      } catch {}
      assert.equal(
        teePausedExit.signal,
        'SIGTERM',
        `Expected SIGTERM exit under paused stdout, got ${JSON.stringify(teePausedExit)}`,
      );

      // 10f. R4-BUG-1 Probe 2C-1: target emits 2 MiB & exits 0 under paused stdout, then SIGTERM terminates wrapper immediately
      const teeExit0Child = spawn(teeBin, ['paused-exit0'], { stdio: ['pipe', 'pipe', 'pipe'] });
      world.tracker.trackProcess(teeExit0Child, { label: 'tee-paused-exit0-sigterm' });
      spawnedTestPids.push(teeExit0Child.pid);
      teeExit0Child.stdout.pause();
      await new Promise((resolve, reject) => {
        let errBuf = '';
        const t = setTimeout(
          () => reject(new Error('tee-paused-exit0 PAUSED_EXIT0_DONE timeout')),
          3000,
        );
        teeExit0Child.stderr.on('data', (c) => {
          errBuf += c.toString('utf8');
          if (errBuf.includes('PAUSED_EXIT0_DONE')) {
            clearTimeout(t);
            resolve();
          }
        });
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        teeExit0Child.exitCode,
        null,
        'Expected teeWrapper to be waiting in flushStream before SIGTERM',
      );
      assert.equal(
        teeExit0Child.signalCode,
        null,
        'Expected teeWrapper to be alive before SIGTERM',
      );
      const teeExit0Res = await new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error('writeTeeWrapperStub hung in flushStream after exit-0 + SIGTERM')),
          1500,
        );
        teeExit0Child.once('exit', (code, signal) => {
          clearTimeout(t);
          resolve({ code, signal });
        });
        teeExit0Child.kill('SIGTERM');
      });
      try {
        teeExit0Child.stdout.destroy();
        teeExit0Child.stderr.destroy();
      } catch {}
      assert.equal(
        teeExit0Res.signal,
        'SIGTERM',
        `Expected SIGTERM exit in Probe 2C-1, got ${JSON.stringify(teeExit0Res)}`,
      );

      // 10g. R4-BUG-1 Probe 2C-2: target traps SIGTERM -> process.exit(143) under paused 2 MiB stdout must NOT hang in flushStream
      const teeTrapChild = spawn(teeBin, ['paused-trap-sigterm'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      world.tracker.trackProcess(teeTrapChild, { label: 'tee-paused-trap-sigterm' });
      spawnedTestPids.push(teeTrapChild.pid);
      teeTrapChild.stdout.pause();
      await new Promise((resolve, reject) => {
        let errBuf = '';
        const t = setTimeout(
          () => reject(new Error('tee-paused-trap PAUSED_TRAP_READY timeout')),
          3000,
        );
        teeTrapChild.stderr.on('data', (c) => {
          errBuf += c.toString('utf8');
          if (errBuf.includes('PAUSED_TRAP_READY')) {
            clearTimeout(t);
            resolve();
          }
        });
      });
      await new Promise((r) => setTimeout(r, 60));
      const teeTrapRes = await new Promise((resolve, reject) => {
        const t = setTimeout(
          () =>
            reject(
              new Error(
                'writeTeeWrapperStub hung in flushStream when target trapped SIGTERM -> exit(143)',
              ),
            ),
          1500,
        );
        teeTrapChild.once('exit', (code, signal) => {
          clearTimeout(t);
          resolve({ code, signal });
        });
        teeTrapChild.kill('SIGTERM');
      });
      try {
        teeTrapChild.stdout.destroy();
        teeTrapChild.stderr.destroy();
      } catch {}
      assert.equal(
        teeTrapRes.code,
        143,
        `Expected exit code 143 in Probe 2C-2, got ${JSON.stringify(teeTrapRes)}`,
      );

      // 11. Regression probe: discoverGrandchildPids (no false positives before setsid spawn; finds setsid grandchild; own-PGID safe)
      const gcTriggerFile = path.join(world.rootDir, 'gc-trigger.flag');
      const gcOutFile = path.join(world.rootDir, 'gc-sim.json');
      const fakeDaemonSim = spawn(
        process.execPath,
        [
          '-e',
          `
          const fs = require('node:fs');
          const { spawn } = require('node:child_process');
          const subreaperSim = spawn(process.execPath, ['-e', \`
            const fs = require('node:fs');
            const { spawn } = require('node:child_process');
            const cliSim = spawn(process.execPath, ['-e', \\\`
              const fs = require('node:fs');
              const { spawn } = require('node:child_process');
              const trigger = ${JSON.stringify(gcTriggerFile)};
              const out = ${JSON.stringify(gcOutFile)};
              let spawned = false;
              setInterval(() => {
                if (!spawned && fs.existsSync(trigger)) {
                  spawned = true;
                  const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
                    detached: true,
                    stdio: 'ignore',
                  });
                  gc.unref();
                  fs.writeFileSync(out, JSON.stringify({ cliPid: process.pid, gcPid: gc.pid }));
                }
              }, 20);
            \\\`], { stdio: 'ignore' });
            process.stdout.write(JSON.stringify({ subreaperPid: process.pid, cliPid: cliSim.pid }) + '\\\\n');
            setInterval(() => {}, 1000);
          \`], { stdio: ['ignore', 'pipe', 'ignore'] });
          subreaperSim.stdout.once('data', (d) => process.stdout.write(d));
          setInterval(() => {}, 1000);
          `,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const gcTracker = new ResourceTracker('gated-discover');
      gcTracker.trackProcess(fakeDaemonSim);
      const simIds = await new Promise((resolve, reject) => {
        let out = '';
        const t = setTimeout(() => reject(new Error('gc sim startup timeout')), 3000);
        fakeDaemonSim.stdout.on('data', (c) => {
          out += c.toString('utf8');
          if (out.includes('\n')) {
            clearTimeout(t);
            resolve(JSON.parse(out.trim()));
          }
        });
      });
      spawnedTestPids.push(fakeDaemonSim.pid, simIds.subreaperPid, simIds.cliPid);
      // Before setsid grandchild spawns, discoverGrandchildPids must return [] for BOTH supervisedPid=subreaper and supervisedPid=cli
      assert.deepEqual(
        discoverGrandchildPids(fakeDaemonSim.pid, simIds.subreaperPid, gcTracker),
        [],
      );
      assert.deepEqual(discoverGrandchildPids(fakeDaemonSim.pid, simIds.cliPid, gcTracker), []);
      fs.writeFileSync(gcTriggerFile, 'go');
      await eventually(() => fs.existsSync(gcOutFile), {
        timeoutMs: 3000,
        message: 'Timed out waiting for simulated setsid grandchild',
      });
      const { gcPid: simGcPid } = JSON.parse(fs.readFileSync(gcOutFile, 'utf8'));
      spawnedTestPids.push(simGcPid);
      const discovered = discoverGrandchildPids(fakeDaemonSim.pid, simIds.cliPid, gcTracker);
      assert.deepEqual(discovered, [simGcPid]);
      await gcTracker.cleanup();
      await eventually(
        () => isProcessFullyReaped(simGcPid) && isProcessFullyReaped(fakeDaemonSim.pid),
        {
          timeoutMs: 3000,
          message: 'Expected simulated daemon + setsid grandchild to be reaped',
        },
      );

      // 12. Regression probe: runCli & spawnStandaloneFakeCli timeout with pipe-inheriting detached grandchild + spawnCli final carry line
      const pipeGcFile1 = path.join(world.rootDir, 'pipe-gc-1.json');
      const pipeGcFile2 = path.join(world.rootDir, 'pipe-gc-2.json');
      const pipeHangStub = world.writeCliStub(
        'pipe-gc-hang',
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const outPath = process.argv[2];
const gc = spawn('/bin/sh', ['-c', 'trap "" TERM; exec sleep 60'], {
  detached: true,
  stdio: ['ignore', process.stdout, process.stderr],
});
fs.writeFileSync(outPath, JSON.stringify({ gcPid: gc.pid }));
setInterval(() => {}, 1000);
`,
      );
      const standaloneTimeoutRes = await spawnStandaloneFakeCli(pipeHangStub, [pipeGcFile1], {
        timeoutMs: 650,
        tracker: world.tracker,
      });
      assert.equal(standaloneTimeoutRes.timedOut, true);
      assert.equal(
        fs.existsSync(pipeGcFile1),
        true,
        'Expected pipe-gc-hang (standalone) to write grandchild PID before timeout',
      );
      const { gcPid: pipeGcPid1 } = JSON.parse(fs.readFileSync(pipeGcFile1, 'utf8'));
      spawnedTestPids.push(pipeGcPid1);
      assert.equal(
        isProcessFullyReaped(pipeGcPid1),
        true,
        `spawnStandaloneFakeCli leaked grandchild ${pipeGcPid1}`,
      );

      const cliTimeoutRes = await runCli([pipeGcFile2], {
        cliBin: pipeHangStub,
        omitStateDirFlag: true,
        timeoutMs: 650,
        tracker: world.tracker,
      });
      assert.equal(cliTimeoutRes.timedOut, true);
      assert.equal(
        fs.existsSync(pipeGcFile2),
        true,
        'Expected pipe-gc-hang (runCli) to write grandchild PID before timeout',
      );
      const { gcPid: pipeGcPid2 } = JSON.parse(fs.readFileSync(pipeGcFile2, 'utf8'));
      spawnedTestPids.push(pipeGcPid2);
      assert.equal(
        isProcessFullyReaped(pipeGcPid2),
        true,
        `runCli leaked grandchild ${pipeGcPid2}`,
      );

      const noNewlineStub = world.writeCliStub(
        'no-newline-cli',
        `#!/usr/bin/env node\nprocess.stdout.write('FINAL_LINE_WITHOUT_NEWLINE');\n`,
      );
      const spawnedLineCli = spawnCli([], {
        cliBin: noNewlineStub,
        omitStateDirFlag: true,
        tracker: world.tracker,
      });
      const matchedFinal = await spawnedLineCli.waitForLine(
        (l) => l === 'FINAL_LINE_WITHOUT_NEWLINE',
        2000,
      );
      assert.equal(matchedFinal, 'FINAL_LINE_WITHOUT_NEWLINE');
      await spawnedLineCli.waitForExit(2000);

      // 13. Regression probe: standalone killProcessTree reaps great-grandchild spawned during grace & never signals own PGID
      const gcReadyFile = path.join(world.rootDir, 'gc-ready.flag');
      const ggcFile = path.join(world.rootDir, 'ggc-pid.json');
      const ggcParent = spawn(
        process.execPath,
        [
          '-e',
          `
          const fs = require('node:fs');
          const { spawn } = require('node:child_process');
          const readyPath = ${JSON.stringify(gcReadyFile)};
          const gc = spawn(process.execPath, ['-e', \`
            const fs = require('node:fs');
            const { spawn } = require('node:child_process');
            let spawnedGgc = false;
            process.on('SIGTERM', () => {
              if (!spawnedGgc) {
                spawnedGgc = true;
                const ggc = spawn('/bin/sh', ['-c', 'trap "" TERM; exec sleep 60'], {
                  detached: true,
                  stdio: 'ignore',
                });
                ggc.unref();
                fs.writeFileSync(${JSON.stringify(ggcFile)}, JSON.stringify({ gcPid: process.pid, ggcPid: ggc.pid }));
              }
            });
            fs.writeFileSync(${JSON.stringify(gcReadyFile)}, 'ready');
            setInterval(() => {}, 1000);
          \`], { detached: true, stdio: 'ignore' });
          gc.unref();
          const waitReady = setInterval(() => {
            if (fs.existsSync(readyPath)) {
              clearInterval(waitReady);
              process.stdout.write(JSON.stringify({ parentPid: process.pid, gcPid: gc.pid }) + '\\n');
            }
          }, 15);
          setInterval(() => {}, 1000);
          `,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const ggcStart = await new Promise((resolve, reject) => {
        let out = '';
        const t = setTimeout(() => reject(new Error('ggcParent startup timeout')), 4000);
        ggcParent.stdout.on('data', (c) => {
          out += c.toString('utf8');
          if (out.includes('\n')) {
            clearTimeout(t);
            resolve(JSON.parse(out.trim()));
          }
        });
      });
      spawnedTestPids.push(ggcStart.parentPid, ggcStart.gcPid);
      await killProcessTree(ggcStart.parentPid, { graceMs: 400 });
      assert.equal(isProcessFullyReaped(ggcStart.parentPid), true);
      assert.equal(isProcessFullyReaped(ggcStart.gcPid), true);
      assert.equal(
        fs.existsSync(ggcFile),
        true,
        'Expected gc SIGTERM handler to spawn great-grandchild and write ggcFile during grace',
      );
      const { ggcPid } = JSON.parse(fs.readFileSync(ggcFile, 'utf8'));
      spawnedTestPids.push(ggcPid);
      assert.equal(
        isProcessFullyReaped(ggcPid),
        true,
        `Standalone killProcessTree leaked great-grandchild ${ggcPid} spawned during grace`,
      );

      // 14. Regression probe: daemon.stop() and daemon.kill9() must never hang or leak on pipe-inheriting child
      const pipeDaemonStub = world.writeCliStub(
        'pipe-daemon-stub',
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const pidOut = process.env.PIPE_DAEMON_PID_OUT;
const gc = spawn('/bin/sh', ['-c', 'trap "" TERM; exec sleep 60'], {
  detached: true,
  stdio: ['ignore', process.stdout, process.stderr],
});
gc.unref();
fs.writeFileSync(pidOut, JSON.stringify({ stubPid: process.pid, gcPid: gc.pid }));
process.on('SIGTERM', () => process.exit(0));
process.stdout.write(JSON.stringify({
  status: 'listening',
  host: '127.0.0.1',
  port: 19999,
  pid: process.pid,
  stateDir: process.env.AGENT_DELEGATE_STATE_DIR,
}) + '\\n');
setInterval(() => {}, 1000);
`,
      );
      const pipeStopPidFile = path.join(world.rootDir, 'pipe-daemon-stop.json');
      const dPipeStop = await startDaemon({
        entrypointBin: pipeDaemonStub,
        stateDir: path.join(world.rootDir, 'pipe-daemon-stop-state'),
        fakeHome: world.fakeHome,
        env: { PIPE_DAEMON_PID_OUT: pipeStopPidFile },
      });
      const pipeStopIds = JSON.parse(fs.readFileSync(pipeStopPidFile, 'utf8'));
      spawnedTestPids.push(pipeStopIds.stubPid, pipeStopIds.gcPid);
      await new Promise((r) => setTimeout(r, 50));
      const stopRes = await Promise.race([
        dPipeStop.stop({ graceMs: 150 }),
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error('daemon.stop() hung on pipe-inheriting child')), 3000),
        ),
      ]);
      assert.equal(stopRes.exitCode, 0);
      assert.equal(
        isProcessFullyReaped(pipeStopIds.stubPid),
        true,
        'pipe-daemon stub should be reaped after stop()',
      );
      assert.equal(
        isProcessFullyReaped(pipeStopIds.gcPid),
        true,
        'pipe-inheriting child should be reaped after stop()',
      );

      const pipeKill9PidFile = path.join(world.rootDir, 'pipe-daemon-kill9.json');
      const dPipeKill9 = await startDaemon({
        entrypointBin: pipeDaemonStub,
        stateDir: path.join(world.rootDir, 'pipe-daemon-kill9-state'),
        fakeHome: world.fakeHome,
        env: { PIPE_DAEMON_PID_OUT: pipeKill9PidFile },
      });
      const pipeKill9Ids = JSON.parse(fs.readFileSync(pipeKill9PidFile, 'utf8'));
      spawnedTestPids.push(pipeKill9Ids.stubPid, pipeKill9Ids.gcPid);
      await new Promise((r) => setTimeout(r, 50));
      await Promise.race([
        dPipeKill9.kill9(),
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error('daemon.kill9() hung on pipe-inheriting child')), 2500),
        ),
      ]);
      assert.equal(
        isProcessFullyReaped(pipeKill9Ids.stubPid),
        true,
        'pipe-daemon stub should be reaped after kill9()',
      );
      await killProcessTree(pipeKill9Ids.gcPid, { graceMs: 100 });
      assert.equal(isProcessFullyReaped(pipeKill9Ids.gcPid), true);

      // 14b. R4-BUG-2 regression probe: daemon.stop() must reap non-pipe-inheriting (stdio: 'ignore') setsid SIGTERM-ignoring grandchild
      const ignoreDaemonStub = world.writeCliStub(
        'ignore-daemon-stub',
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const pidOut = process.env.IGNORE_DAEMON_PID_OUT;
const gc = spawn('/bin/sh', ['-c', 'trap "" TERM; exec sleep 60'], {
  detached: true,
  stdio: 'ignore',
});
gc.unref();
fs.writeFileSync(pidOut, JSON.stringify({ stubPid: process.pid, gcPid: gc.pid }));
process.on('SIGTERM', () => process.exit(0));
process.stdout.write(JSON.stringify({
  status: 'listening',
  host: '127.0.0.1',
  port: 19998,
  pid: process.pid,
  stateDir: process.env.AGENT_DELEGATE_STATE_DIR,
}) + '\\n');
setInterval(() => {}, 1000);
`,
      );
      const ignoreStopPidFile = path.join(world.rootDir, 'ignore-daemon-stop.json');
      const dIgnoreStop = await startDaemon({
        entrypointBin: ignoreDaemonStub,
        stateDir: path.join(world.rootDir, 'ignore-daemon-stop-state'),
        fakeHome: world.fakeHome,
        env: { IGNORE_DAEMON_PID_OUT: ignoreStopPidFile },
      });
      const ignoreStopIds = JSON.parse(fs.readFileSync(ignoreStopPidFile, 'utf8'));
      spawnedTestPids.push(ignoreStopIds.stubPid, ignoreStopIds.gcPid);
      await new Promise((r) => setTimeout(r, 50));
      const ignoreStopRes = await Promise.race([
        dIgnoreStop.stop({ graceMs: 200 }),
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error('daemon.stop() hung on ignore-stdio setsid child')), 3000),
        ),
      ]);
      assert.equal(ignoreStopRes.exitCode, 0);
      assert.equal(
        isProcessFullyReaped(ignoreStopIds.stubPid),
        true,
        'ignore-daemon stub should be reaped after stop()',
      );
      assert.equal(
        isProcessFullyReaped(ignoreStopIds.gcPid),
        true,
        `Non-pipe-inheriting setsid grandchild ${ignoreStopIds.gcPid} leaked past daemon.stop()`,
      );

      // 15. R4-NEW-BUG-1 regression probe: hasMcpToolBehavior on standard MCP content[].text without structuredContent
      const stdAllowResult = {
        content: [
          { type: 'text', text: '{"behavior":"allow","decision":"allow_session","emoji":"🚀"}' },
        ],
      };
      const stdDenyResult = {
        content: [{ type: 'text', text: '{"behavior":"deny","message":"Session aborted"}' }],
      };
      const sneakyDenyResult = {
        content: [
          {
            type: 'text',
            text: '{"behavior":"deny","message":"rejected \\"behavior\\":\\"allow\\""}',
          },
        ],
      };
      assert.equal(hasMcpToolBehavior(stdAllowResult, 'allow'), true);
      assert.equal(hasMcpToolBehavior(stdAllowResult, 'deny'), false);
      assert.equal(hasMcpToolBehavior(stdDenyResult, 'deny'), true);
      assert.equal(hasMcpToolBehavior(stdDenyResult, 'allow'), false);
      assert.equal(hasMcpToolBehavior(sneakyDenyResult, 'allow'), false);
      assert.equal(hasMcpToolBehavior(sneakyDenyResult, 'deny'), true);
      assert.equal(hasMcpToolBehavior({ behavior: 'allow' }, 'allow'), true);
      assert.equal(hasMcpToolBehavior({ structuredContent: { behavior: 'deny' } }, 'deny'), true);
      assert.equal(hasMcpToolBehavior('Decision: {"behavior": "allow"}', 'allow'), true);
      assert.equal(hasMcpToolBehavior(null, 'allow'), false);

      // Own-PGID safety check: ResourceTracker.cleanup() must NEVER signal ownPgid
      const ownPgid = readProcStat(process.pid)?.pgid ?? null;
      let ownReceivedSigterm = false;
      const sigtermGuard = () => {
        ownReceivedSigterm = true;
      };
      process.on('SIGTERM', sigtermGuard);
      try {
        const pgidTracker = new ResourceTracker('gated-own-pgid');
        if (ownPgid && ownPgid > 1) {
          pgidTracker.trackPid(99999999, ownPgid, 'own-pgid-must-not-kill');
        }
        await pgidTracker.cleanup();
      } finally {
        process.removeListener('SIGTERM', sigtermGuard);
      }
      assert.equal(
        ownReceivedSigterm,
        false,
        'ResourceTracker.cleanup() must NEVER signal own PGID',
      );
    },
  );

  // Post-Gate-D leak verification: zero surviving test PIDs & zero leaked PID-scoped temp dirs
  for (const pid of spawnedTestPids) {
    await eventually(() => isProcessFullyReaped(pid), {
      timeoutMs: 3000,
      message: `Leaked test PID ${pid} survived Gate D teardown`,
    });
  }

  const postChildren = collectDescendantPids(process.pid).filter((p) => !preChildren.has(p));
  assert.deepEqual(
    postChildren,
    [],
    `Gate D leaked descendant child PIDs: ${postChildren.join(', ')}`,
  );

  const postTempDirs = snapshotE2ETempDirs(gatePrefix);
  const leakedDirs = postTempDirs.filter((d) => !preTempDirs.includes(d));
  assert.deepEqual(
    leakedDirs,
    [],
    `Gate D leaked /tmp/${gatePrefix}* directories: ${leakedDirs.join(', ')}`,
  );

  return { verifiedPidsReaped: spawnedTestPids.length, leakedDirs: 0 };
}

async function main() {
  const { values } = parseArgs({
    options: {
      phase: { type: 'string', default: 'final' },
    },
    strict: true,
  });

  if (values.phase !== 'final' && values.phase !== 'iter1') {
    process.stderr.write(
      `[self-check] Invalid --phase "${values.phase}". Expected "final" or "iter1".\n`,
    );
    process.exit(1);
  }

  let hasFailure = false;
  let gateAResult = null;

  try {
    gateAResult = await runGateA();
    process.stdout.write(
      `[PASS] Gate (a): Syntax, Import Purity & Real Assertions (${gateAResult.mjsCount} .mjs files, ${gateAResult.collectedTests.length} registered tests, 0 skip/todo/only)\n`,
    );
  } catch (err) {
    hasFailure = true;
    process.stderr.write(`[FAIL] Gate (a): ${err.message}\n`);
  }

  if (gateAResult) {
    try {
      const gateBResult = runGateB(gateAResult.collectedTests, values.phase);
      process.stdout.write(
        `[PASS] Gate (b) [phase=${values.phase}]: Coverage Matrix Validated (T1=${gateBResult.tierCounts[1]}, T2=${gateBResult.tierCounts[2]}, T3=${gateBResult.tierCounts[3]}, T4=${gateBResult.tierCounts[4]}, Total=${gateBResult.grandTotal})\n`,
      );
    } catch (err) {
      hasFailure = true;
      process.stderr.write(`[FAIL] Gate (b) [phase=${values.phase}]: ${err.message}\n`);
    }
  } else {
    hasFailure = true;
    process.stderr.write('[SKIP] Gate (b): Skipped due to Gate (a) failure\n');
  }

  try {
    const gateCResult = await runGateC(values.phase);
    process.stdout.write(
      `[PASS] Gate (c): Runner --tier Filtering & Exit-Code Semantics (${gateCResult.listedFiles} tier file(s) indexed)\n`,
    );
  } catch (err) {
    hasFailure = true;
    process.stderr.write(`[FAIL] Gate (c): ${err.message}\n`);
  }

  try {
    const gateDResult = await runGateD();
    process.stdout.write(
      `[PASS] Gate (d): Live Loopback Harness Self-Tests & Zero-Leak Check (${gateDResult.verifiedPidsReaped} PIDs reaped, 0 leaked /tmp dirs)\n`,
    );
  } catch (err) {
    hasFailure = true;
    process.stderr.write(`[FAIL] Gate (d): ${err.message}\n`);
  }

  process.exit(hasFailure ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(`[self-check] Unhandled fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
