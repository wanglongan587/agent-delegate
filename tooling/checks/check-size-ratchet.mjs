#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_BASELINE_PATH = path.join(SCRIPT_DIR, 'size-baseline.json');

export const HARD_LINE_LIMIT = 800;
export const TARGET_LINE_LIMIT = 500;

const PROD_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs', '.css', '.rs']);
const EXCLUDED_DIRS = new Set([
  'dist',
  'dist-test',
  'node_modules',
  'target',
  'staging',
  '__tests__',
  '__fixtures__',
  'test-harness',
]);

/**
 * Strips `#[cfg(test)]` items (such as `#[cfg(test)] mod tests { ... }` or `#[cfg(test)] mod tests;`)
 * from Rust source code before counting production lines.
 */
export function countRustProductionLines(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  if (normalized.trim().length === 0) return 0;
  const lines = normalized.endsWith('\n')
    ? normalized.slice(0, -1).split('\n')
    : normalized.split('\n');

  let prodLines = 0;
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (/^#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(trimmed)) {
      i += 1;
      // Skip additional attributes directly attached to the cfg(test) item
      while (i < lines.length && lines[i].trim().startsWith('#[')) {
        i += 1;
      }
      // Advance until `;` (before `{`) or balance `{ ... }` of the test item
      let braceDepth = 0;
      let startedBlock = false;
      while (i < lines.length) {
        const line = lines[i];
        // Strip // line comments and simple string literals for brace counting
        const codeOnly = line
          .replace(/"(?:\\.|[^"\\])*"/g, '""')
          .replace(/\/\/.*$/, '');
        if (!startedBlock && codeOnly.includes(';') && !codeOnly.includes('{')) {
          i += 1;
          break;
        }
        for (const ch of codeOnly) {
          if (ch === '{') {
            braceDepth += 1;
            startedBlock = true;
          } else if (ch === '}') {
            braceDepth -= 1;
          }
        }
        i += 1;
        if (startedBlock && braceDepth <= 0) {
          break;
        }
      }
      continue;
    }
    prodLines += 1;
    i += 1;
  }
  return prodLines;
}

export function countProductionLines(content, ext) {
  if (ext === '.rs') {
    return countRustProductionLines(content);
  }
  const normalized = content.replace(/\r\n/g, '\n');
  if (normalized.length === 0) return 0;
  return normalized.endsWith('\n')
    ? normalized.slice(0, -1).split('\n').length
    : normalized.split('\n').length;
}

function isGeneratedHeader(content) {
  const head = content.slice(0, 512);
  return /@generated\b/i.test(head);
}

function isExcludedFileName(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.d.ts')) return true;
  if (/\.(?:test|spec)\.[^.]+$/i.test(lower)) return true;
  if (/test-fixture|test-harness/i.test(lower)) return true;
  return false;
}

export function collectProductionModules(repoRoot) {
  const packagesDir = path.join(repoRoot, 'packages');
  const modules = new Map();
  if (!fs.existsSync(packagesDir)) return modules;

  for (const pkgEntry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkgEntry.isDirectory()) continue;
    if (pkgEntry.name === 'test-kit') continue;

    const pkgRoot = path.join(packagesDir, pkgEntry.name);
    const pkgJsonPath = path.join(pkgRoot, 'package.json');
    let owner = `@agent-delegate/${pkgEntry.name}`;
    if (fs.existsSync(pkgJsonPath)) {
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (typeof pkgJson.name === 'string' && pkgJson.name.length > 0) {
        owner = pkgJson.name;
      }
    }

    function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (EXCLUDED_DIRS.has(ent.name)) continue;
          walk(full);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!PROD_EXTENSIONS.has(ext)) continue;
          if (isExcludedFileName(ent.name)) continue;
          const content = fs.readFileSync(full, 'utf8');
          if (isGeneratedHeader(content)) continue;
          const lines = countProductionLines(content, ext);
          const relPath = path.relative(repoRoot, full).replace(/\\/g, '/');
          modules.set(relPath, { owner, lines, ext });
        }
      }
    }

    walk(pkgRoot);
  }

  return new Map([...modules.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function checkSizeRatchet(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const baselinePath = options.baselinePath ?? DEFAULT_BASELINE_PATH;

  let baselineModules = {};
  if (baselinePath && fs.existsSync(baselinePath)) {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    if (parsed && typeof parsed.modules === 'object' && parsed.modules !== null) {
      baselineModules = parsed.modules;
    }
  }

  const modules = collectProductionModules(repoRoot);
  const violations = [];

  for (const [relPath, mod] of modules.entries()) {
    if (mod.lines > HARD_LINE_LIMIT && !Object.prototype.hasOwnProperty.call(baselineModules, relPath)) {
      violations.push({
        rule: 'exceeds-hard-limit',
        path: relPath,
        message: `New oversized production file (${mod.lines} lines > ${HARD_LINE_LIMIT} hard limit; target <= ${TARGET_LINE_LIMIT})`,
        fix: `Split "${relPath}" into focused single-responsibility modules (<= ${TARGET_LINE_LIMIT} lines each). Do not add new entries to size-baseline.json.`,
      });
    }
  }

  for (const [relPath, exception] of Object.entries(baselineModules)) {
    const mod = modules.get(relPath);
    if (!mod) {
      violations.push({
        rule: 'stale-deleted-module',
        path: relPath,
        message: `Baselined file "${relPath}" no longer exists as a production source module`,
        fix: `Remove "${relPath}" from "modules" in tooling/checks/size-baseline.json so the ratchet locks permanently.`,
      });
      continue;
    }

    const owner = typeof exception?.owner === 'string' ? exception.owner : '';
    const splitPlan = typeof exception?.splitPlan === 'string' ? exception.splitPlan.trim() : '';
    const maxLines = Number(exception?.lines);

    if (owner !== mod.owner || splitPlan.length < 30 || !Number.isInteger(maxLines)) {
      violations.push({
        rule: 'invalid-baseline-metadata',
        path: relPath,
        message: `Baseline entry for "${relPath}" has invalid metadata (owner="${owner}", expected "${mod.owner}"; splitPlan length=${splitPlan.length}, min 30)`,
        fix: `Set owner="${mod.owner}", integer lines=${mod.lines}, and a >=30-char concrete splitPlan in tooling/checks/size-baseline.json.`,
      });
      continue;
    }

    if (mod.lines <= HARD_LINE_LIMIT) {
      violations.push({
        rule: 'stale-resolved-module',
        path: relPath,
        message: `Baselined file "${relPath}" is now ${mod.lines} lines (<= ${HARD_LINE_LIMIT} hard limit)`,
        fix: `Remove "${relPath}" from tooling/checks/size-baseline.json immediately to lock in the split.`,
      });
    } else if (mod.lines > maxLines) {
      violations.push({
        rule: 'ratchet-regression',
        path: relPath,
        message: `Oversized production file "${relPath}" grew from ${maxLines} to ${mod.lines} lines`,
        fix: `Extract newly added logic out of "${relPath}" into a dedicated <${TARGET_LINE_LIMIT}-line module so "${relPath}" stays <= ${maxLines} lines.`,
      });
    } else if (mod.lines < maxLines) {
      violations.push({
        rule: 'ratchet-not-tightened',
        path: relPath,
        message: `Oversized file "${relPath}" shrank from ${maxLines} to ${mod.lines} lines without tightening size-baseline.json`,
        fix: `Lower "${relPath}".lines from ${maxLines} to ${mod.lines} in tooling/checks/size-baseline.json so removed debt cannot grow back.`,
      });
    }
  }

  let aboveTargetCount = 0;
  let aboveHardCount = 0;
  for (const mod of modules.values()) {
    if (mod.lines > TARGET_LINE_LIMIT) aboveTargetCount += 1;
    if (mod.lines > HARD_LINE_LIMIT) aboveHardCount += 1;
  }

  return {
    ok: violations.length === 0,
    totalModules: modules.size,
    aboveTargetCount,
    aboveHardCount,
    baselinedCount: Object.keys(baselineModules).length,
    violations,
    modules,
  };
}

export function formatSizeRatchetReport(result) {
  if (result.ok) {
    return `[check-size-ratchet] OK: ${result.totalModules} production files checked (${result.aboveTargetCount} > ${TARGET_LINE_LIMIT} target, ${result.baselinedCount} ratcheted > ${HARD_LINE_LIMIT} hard limit).\n`;
  }
  const lines = [
    `[check-size-ratchet] FAILED with ${result.violations.length} violation(s):`,
    '',
  ];
  for (const [idx, v] of result.violations.entries()) {
    lines.push(`  ${idx + 1}. [${v.rule}] ${v.path}`);
    lines.push(`     Problem: ${v.message}`);
    lines.push(`     How to fix: ${v.fix}`);
  }
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkSizeRatchet();
  const report = formatSizeRatchetReport(result);
  if (result.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
