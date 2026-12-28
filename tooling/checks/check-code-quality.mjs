#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import prettier from 'prettier';
import stylelint from 'stylelint';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_BASELINE_PATH = path.join(SCRIPT_DIR, 'quality-baseline.json');

function collectTestFiles(repoRoot) {
  const results = [];
  for (const top of ['packages', 'tests']) {
    const base = path.join(repoRoot, top);
    if (!fs.existsSync(base)) continue;
    function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (['node_modules', 'dist', 'dist-test', 'target', 'staging'].includes(ent.name)) {
            continue;
          }
          walk(full);
        } else if (ent.isFile() && /\.(?:test|spec)\.(?:ts|tsx|mts|mjs)$/.test(ent.name)) {
          results.push(path.relative(repoRoot, full).replace(/\\/g, '/'));
        }
      }
    }
    walk(base);
  }
  return results.sort();
}

const TEMP_DIR_CALL_RE =
  /^(?:mkdtempSync|mkdtemp|tmpdir|createTempRepo|createTempGitRepo|createGitRepo|initializeStateRoot|createTempDir|createHarness|makeTemp\w*)$/;
const TEMP_PATH_IDENT_RE =
  /^(?:repoDir|repoPath|tmp|tmpDir|tmpRoot|tmpDesktop|tmpIcons|stateDir|sandboxDir|sbDir|folderDir|folderPath|worktreePath|integrationPath|integrationWorktreePath|subtaskWorktreePath|logPath|stderrPath|stdoutPath|sessionPath|mcpConfigPath|codexConfigPath|piSessionPath|gitConfigPath|evidenceFile|dir|wt|wt2|wtFs|integ|restored|p1)$/;
const SOURCE_EXT_RE = /\.(?:css|tsx|ts|rs)$/;
const SOURCE_DIR_RE = /(?:^|\/)(?:styles|components|src-tauri\/src)(?:\/|$)/;

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function exprContainsTempFactory(node) {
  let found = false;
  function walk(n) {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      const name = ts.isIdentifier(e)
        ? e.text
        : ts.isPropertyAccessExpression(e)
          ? e.name.text
          : '';
      if (TEMP_DIR_CALL_RE.test(name)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

export function detectSourceTextReadInTest(relPath, content) {
  if (!/\b(?:readFileSync|readFile)\b/.test(content)) return false;
  const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);

  const bindings = new Map();
  const tempVars = new Set();

  function collectBindings(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text;
      if (!bindings.has(name)) {
        bindings.set(name, node.initializer);
      }
      if (exprContainsTempFactory(node.initializer) || TEMP_PATH_IDENT_RE.test(name)) {
        tempVars.add(name);
      }
    }
    ts.forEachChild(node, collectBindings);
  }
  collectBindings(sf);

  function referencesTempRoot(node, depth = 0, seen = new Set()) {
    if (!node || depth > 4) return false;
    const u = unwrapExpr(node);
    if (ts.isIdentifier(u)) {
      if (TEMP_PATH_IDENT_RE.test(u.text) || tempVars.has(u.text)) return true;
      if (seen.has(u.text)) return false;
      const bound = bindings.get(u.text);
      if (bound) {
        seen.add(u.text);
        return referencesTempRoot(bound, depth + 1, seen);
      }
      return false;
    }
    if (ts.isPropertyAccessExpression(u)) {
      if (TEMP_PATH_IDENT_RE.test(u.name.text)) return true;
      return referencesTempRoot(u.expression, depth + 1, seen);
    }
    if (exprContainsTempFactory(u)) return true;
    let found = false;
    ts.forEachChild(u, (child) => {
      if (!found && referencesTempRoot(child, depth + 1, seen)) {
        found = true;
      }
    });
    return found;
  }

  function referencesSourceLiteral(node, depth = 0, seen = new Set()) {
    if (!node || depth > 4) return false;
    const u = unwrapExpr(node);
    if (ts.isStringLiteralLike(u)) {
      const text = u.text.replace(/\\/g, '/');
      if (SOURCE_EXT_RE.test(text) || SOURCE_DIR_RE.test(text)) {
        return true;
      }
      return false;
    }
    if (ts.isTemplateExpression(u)) {
      const combined = [u.head.text, ...u.templateSpans.map((s) => s.literal.text)]
        .join('')
        .replace(/\\/g, '/');
      if (SOURCE_EXT_RE.test(combined) || SOURCE_DIR_RE.test(combined)) {
        return true;
      }
    }
    if (ts.isIdentifier(u)) {
      if (seen.has(u.text)) return false;
      const bound = bindings.get(u.text);
      if (bound) {
        seen.add(u.text);
        return referencesSourceLiteral(bound, depth + 1, seen);
      }
      return false;
    }
    let found = false;
    ts.forEachChild(u, (child) => {
      if (!found && referencesSourceLiteral(child, depth + 1, seen)) {
        found = true;
      }
    });
    return found;
  }

  let detected = false;
  function visit(node) {
    if (detected) return;
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const expr = node.expression;
      const isReadCall =
        (ts.isIdentifier(expr) && (expr.text === 'readFileSync' || expr.text === 'readFile')) ||
        (ts.isPropertyAccessExpression(expr) &&
          (expr.name.text === 'readFileSync' || expr.name.text === 'readFile'));
      if (isReadCall) {
        const arg0 = node.arguments[0];
        const isTempReceiver =
          ts.isPropertyAccessExpression(expr) && referencesTempRoot(expr.expression);
        if (!isTempReceiver && !referencesTempRoot(arg0) && referencesSourceLiteral(arg0)) {
          detected = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return detected;
}

const PRETTIER_EXT_RE = /\.(?:ts|tsx|mts|mjs|js|jsx|cjs|css|json|md|yml|yaml)$/i;
const PRETTIER_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-test',
  'coverage',
  '.cache',
  'target',
  'staging',
]);

function collectPrettierCandidateFiles(repoRoot) {
  const results = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(repoRoot, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        if (PRETTIER_SKIP_DIRS.has(ent.name) || rel === 'tooling/prototype') continue;
        walk(full);
      } else if (ent.isFile() && PRETTIER_EXT_RE.test(ent.name)) {
        results.push({ abs: full, rel });
      }
    }
  }
  walk(repoRoot);
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function checkCodeQuality(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const baselinePath = options.baselinePath ?? DEFAULT_BASELINE_PATH;
  const eslintPatterns = options.eslintPatterns ?? [
    'packages/**/*.{ts,tsx,mjs}',
    'tests/**/*.{ts,tsx,mjs}',
    'tooling/**/*.mjs',
    'scripts/**/*.mjs',
  ];
  const cssPattern = options.cssPattern ?? 'packages/**/*.css';

  let baseline = {
    eslintExemptions: {},
    stylelintExemptions: {},
    sourceTextTestExemptions: [],
  };
  if (baselinePath && fs.existsSync(baselinePath)) {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    baseline = {
      eslintExemptions: parsed.eslintExemptions ?? {},
      stylelintExemptions: parsed.stylelintExemptions ?? {},
      sourceTextTestExemptions: Array.isArray(parsed.sourceTextTestExemptions)
        ? parsed.sourceTextTestExemptions
        : [],
    };
  }

  const violations = [];

  // 1. ESLint programmatic check
  const eslint = new ESLint({
    cwd: repoRoot,
    errorOnUnmatchedPattern: false,
    overrideConfigFile: options.eslintConfigPath ?? path.join(repoRoot, 'eslint.config.mjs'),
  });
  const eslintResults = await eslint.lintFiles(eslintPatterns);
  const actualEslintCounts = new Map();

  for (const fileRes of eslintResults) {
    const errs = fileRes.messages.filter((m) => m.severity === 2);
    if (errs.length === 0) continue;
    const rel = path.relative(repoRoot, fileRes.filePath).replace(/\\/g, '/');
    actualEslintCounts.set(rel, errs.length);
    const allowed = Number(baseline.eslintExemptions[rel] ?? 0);
    if (errs.length > allowed) {
      const sample = errs[0];
      violations.push({
        rule: `eslint:${sample.ruleId ?? 'syntax'}`,
        path: `${rel}:${sample.line}:${sample.column}`,
        message: `${sample.message} (file has ${errs.length} ESLint error(s), allowed <= ${allowed})`,
        fix: `Fix the ESLint [${sample.ruleId ?? 'syntax'}] error at ${rel}:${sample.line} rather than disabling rules.`,
      });
    }
  }

  for (const [rel, allowedCount] of Object.entries(baseline.eslintExemptions)) {
    const actual = actualEslintCounts.get(rel) ?? 0;
    if (actual === 0) {
      violations.push({
        rule: 'stale-quality-exemption',
        path: 'tooling/checks/quality-baseline.json',
        message: `Stale eslintExemptions entry "${rel}" now has 0 ESLint errors`,
        fix: `Remove "${rel}" from "eslintExemptions" in tooling/checks/quality-baseline.json to lock the ratchet.`,
      });
    } else if (actual < Number(allowedCount)) {
      violations.push({
        rule: 'ratchet-not-tightened',
        path: 'tooling/checks/quality-baseline.json',
        message: `ESLint errors in "${rel}" dropped from ${allowedCount} to ${actual}`,
        fix: `Lower eslintExemptions["${rel}"] from ${allowedCount} to ${actual} in tooling/checks/quality-baseline.json.`,
      });
    }
  }

  // 2. Stylelint programmatic check (including declaration-no-important)
  const hasCssFiles = fs.globSync(cssPattern, { cwd: repoRoot }).length > 0;
  const actualStyleCounts = new Map();
  if (hasCssFiles) {
    const styleRes = await stylelint.lint({
      cwd: repoRoot,
      files: cssPattern,
      configFile: options.stylelintConfigPath ?? path.join(repoRoot, '.stylelintrc.json'),
    });

    for (const fileRes of styleRes.results) {
      const errs = fileRes.warnings.filter((w) => w.severity === 'error');
      if (errs.length === 0) continue;
      const rel = path.relative(repoRoot, fileRes.source).replace(/\\/g, '/');
      actualStyleCounts.set(rel, errs.length);
      const allowed = Number(baseline.stylelintExemptions[rel] ?? 0);
      if (errs.length > allowed) {
        const sample = errs[0];
        violations.push({
          rule: `stylelint:${sample.rule}`,
          path: `${rel}:${sample.line}:${sample.column}`,
          message: `${sample.text} (file has ${errs.length} Stylelint error(s), allowed <= ${allowed})`,
          fix:
            sample.rule === 'declaration-no-important'
              ? `Eliminate !important at ${rel}:${sample.line} by ordering styles via CSS @layer (reset, tokens, base, ui, features, utilities).`
              : `Fix Stylelint [${sample.rule}] error at ${rel}:${sample.line}.`,
        });
      }
    }

    // 2b. CSS @layer & Design-System static invariants across packages/web/**/*.css
    const layersEntry = path.join(repoRoot, 'packages/web/src/client/shared/styles/layers.css');
    if (fs.existsSync(layersEntry)) {
      const layersRaw = fs
        .readFileSync(layersEntry, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .trim();
      if (
        !/@layer\s+reset\s*,\s*tokens\s*,\s*base\s*,\s*ui\s*,\s*features\s*,\s*utilities\s*;/.test(
          layersRaw,
        )
      ) {
        violations.push({
          rule: 'css-layer-order',
          path: 'packages/web/src/client/shared/styles/layers.css',
          message:
            'layers.css must declare canonical "@layer reset, tokens, base, ui, features, utilities;"',
          fix: 'Restore "@layer reset, tokens, base, ui, features, utilities;" at the top of packages/web/src/client/shared/styles/layers.css.',
        });
      }
      for (const relCss of fs
        .globSync(cssPattern, { cwd: repoRoot })
        .map((p) => p.replace(/\\/g, '/'))
        .filter((p) => !/(?:^|\/)(?:node_modules|dist|dist-test|target|staging)(?:\/|$)/.test(p))
        .sort()) {
        if (relCss === 'packages/web/src/client/shared/styles/layers.css') continue;
        const rawCss = fs.readFileSync(path.join(repoRoot, relCss), 'utf8');
        const strippedCss = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
        if (!/@layer\s+(?:reset|tokens|base|ui|features|utilities)\s*\{/.test(strippedCss)) {
          violations.push({
            rule: 'css-missing-layer',
            path: relCss,
            message: `Stylesheet "${relCss}" contains unlayered CSS rules outside @layer`,
            fix: `Wrap all rules in "${relCss}" inside @layer <reset|tokens|base|ui|features|utilities> { ... }.`,
          });
        }
        if (/(?:-webkit-font-smoothing|-moz-osx-font-smoothing)\s*:/.test(strippedCss)) {
          violations.push({
            rule: 'css-no-font-smoothing',
            path: relCss,
            message: `Stylesheet "${relCss}" declares forbidden font-smoothing (breaks Windows ClearType)`,
            fix: `Remove -webkit-font-smoothing / -moz-osx-font-smoothing from "${relCss}".`,
          });
        }
        if (/(?:linear|radial|conic)-gradient\s*\(/i.test(strippedCss)) {
          violations.push({
            rule: 'css-no-gradient',
            path: relCss,
            message: `Stylesheet "${relCss}" uses a CSS gradient (forbidden by flat rational surface tokens)`,
            fix: `Replace gradient in "${relCss}" with solid semantic surface tokens from tokens.css.`,
          });
        }
      }
    }
  }

  // 2c. Web client TSX/TS inline typography & ClearType static invariants
  const webClientDir = path.join(repoRoot, 'packages/web/src/client');
  if (fs.existsSync(webClientDir)) {
    for (const relTsx of fs
      .globSync('packages/web/src/client/**/*.{ts,tsx}', { cwd: repoRoot })
      .map((p) => p.replace(/\\/g, '/'))
      .filter((p) => !/\.(?:test|spec)\.[jt]sx?$/.test(p))
      .sort()) {
      const rawTsx = fs.readFileSync(path.join(repoRoot, relTsx), 'utf8');
      if (/font-smoothing|WebkitFontSmoothing|MozOsxFontSmoothing/.test(rawTsx)) {
        violations.push({
          rule: 'web-no-font-smoothing',
          path: relTsx,
          message: `Web client module "${relTsx}" uses forbidden font-smoothing style`,
          fix: `Remove inline font-smoothing from "${relTsx}" to preserve Windows ClearType legibility.`,
        });
      }
      for (const m of rawTsx.matchAll(/fontSize:\s*['"]?(\d+(?:\.\d+)?)px/g)) {
        if (Number(m[1]) < 13) {
          violations.push({
            rule: 'web-min-font-size',
            path: relTsx,
            message: `Web client module "${relTsx}" sets inline fontSize "${m[1]}px" (< 13px minimum)`,
            fix: `Use design-system typography tokens (>= 13px) in "${relTsx}".`,
          });
        }
      }
    }
  }

  for (const [rel, allowedCount] of Object.entries(baseline.stylelintExemptions)) {
    const actual = actualStyleCounts.get(rel) ?? 0;
    if (actual === 0) {
      violations.push({
        rule: 'stale-quality-exemption',
        path: 'tooling/checks/quality-baseline.json',
        message: `Stale stylelintExemptions entry "${rel}" now has 0 Stylelint errors`,
        fix: `Remove "${rel}" from "stylelintExemptions" in tooling/checks/quality-baseline.json to lock the ratchet.`,
      });
    } else if (actual < Number(allowedCount)) {
      violations.push({
        rule: 'ratchet-not-tightened',
        path: 'tooling/checks/quality-baseline.json',
        message: `Stylelint errors in "${rel}" dropped from ${allowedCount} to ${actual}`,
        fix: `Lower stylelintExemptions["${rel}"] from ${allowedCount} to ${actual} in tooling/checks/quality-baseline.json.`,
      });
    }
  }

  // 3. AST ban on readFileSync source/CSS text regex tests
  const sourceTextSet = new Set(baseline.sourceTextTestExemptions);
  const usedSourceText = new Set();
  const detectedSourceTextTests = [];

  for (const rel of collectTestFiles(repoRoot)) {
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    if (detectSourceTextReadInTest(rel, content)) {
      detectedSourceTextTests.push(rel);
      if (sourceTextSet.has(rel)) {
        usedSourceText.add(rel);
      } else {
        violations.push({
          rule: 'no-source-text-test',
          path: rel,
          message: `Test "${rel}" reads .ts/.tsx/.css/.rs source text via readFileSync for string/regex assertions`,
          fix: `Rewrite "${rel}" to test real behavioral contracts (DOM interaction, API calls, or pure functions), or move static invariants into tooling/checks/.`,
        });
      }
    }
  }

  for (const entry of baseline.sourceTextTestExemptions) {
    if (!usedSourceText.has(entry)) {
      violations.push({
        rule: 'stale-quality-exemption',
        path: 'tooling/checks/quality-baseline.json',
        message: `Stale sourceTextTestExemptions entry "${entry}" no longer reads source/CSS text`,
        fix: `Remove "${entry}" from "sourceTextTestExemptions" in tooling/checks/quality-baseline.json to lock the ratchet.`,
      });
    }
  }

  // 4. Prettier formatting check (active when prettier config is provided or exists in repoRoot)
  const resolvedPrettierConfigPath =
    options.prettierConfigPath ??
    (fs.existsSync(path.join(repoRoot, '.prettierrc.json'))
      ? path.join(repoRoot, '.prettierrc.json')
      : null);
  let prettierFileCount = 0;
  if (resolvedPrettierConfigPath) {
    const prettierConfig =
      (await prettier.resolveConfig(repoRoot, {
        config: resolvedPrettierConfigPath,
        editorconfig: true,
      })) ?? {};
    const ignorePath =
      options.prettierIgnorePath ??
      (fs.existsSync(path.join(repoRoot, '.prettierignore'))
        ? path.join(repoRoot, '.prettierignore')
        : undefined);
    const candidates = collectPrettierCandidateFiles(repoRoot);
    const BATCH_SIZE = 24;
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async ({ abs, rel }) => {
          const info = await prettier.getFileInfo(abs, {
            ignorePath,
            resolveConfig: false,
          });
          if (info.ignored || !info.inferredParser) return;
          prettierFileCount += 1;
          const raw = fs.readFileSync(abs, 'utf8');
          const ok = await prettier.check(raw, {
            ...prettierConfig,
            filepath: abs,
            parser: info.inferredParser,
          });
          if (!ok) {
            violations.push({
              rule: 'prettier',
              path: rel,
              message: `File "${rel}" is not formatted according to .prettierrc.json`,
              fix: `Run \`pnpm exec prettier --write "${rel}"\` (or \`pnpm exec prettier --write .\`).`,
            });
          }
        }),
      );
    }
  }

  return {
    ok: violations.length === 0,
    eslintFileCount: eslintResults.length,
    prettierFileCount,
    actualEslintCounts: Object.fromEntries([...actualEslintCounts.entries()].sort()),
    actualStyleCounts: Object.fromEntries([...actualStyleCounts.entries()].sort()),
    detectedSourceTextTests,
    violations,
  };
}

export function formatCodeQualityReport(result) {
  if (result.ok) {
    const prettierPart =
      result.prettierFileCount > 0 ? `, Prettier (${result.prettierFileCount} files)` : '';
    return `[check-code-quality] OK: ESLint (${result.eslintFileCount} files), Stylelint (!important gate)${prettierPart}, and no-source-text-test AST checks passed.\n`;
  }
  const lines = [`[check-code-quality] FAILED with ${result.violations.length} violation(s):`, ''];
  for (const [idx, v] of result.violations.entries()) {
    lines.push(`  ${idx + 1}. [${v.rule}] ${v.path}`);
    lines.push(`     Problem: ${v.message}`);
    lines.push(`     How to fix: ${v.fix}`);
  }
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkCodeQuality();
  const report = formatCodeQualityReport(result);
  if (result.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
