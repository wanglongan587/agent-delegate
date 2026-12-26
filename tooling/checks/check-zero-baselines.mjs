#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

export const BASELINE_FILES = [
  'tooling/checks/hygiene-baseline.json',
  'tooling/checks/size-baseline.json',
  '.depcruise-baseline.json',
  'tooling/checks/quality-baseline.json',
  'tooling/checks/unused-exports-baseline.json',
];

function collectNonEmptyEntries(value, prefix = '') {
  if (Array.isArray(value)) {
    return value.length > 0
      ? [{ field: prefix || '<root>', count: value.length, sample: value[0] }]
      : [];
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return [];
    }
    const found = [];
    for (const [key, child] of entries) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      if (Array.isArray(child)) {
        if (child.length > 0) {
          found.push({ field: nextPrefix, count: child.length, sample: child[0] });
        }
      } else if (child && typeof child === 'object') {
        const keys = Object.keys(child);
        if (keys.length > 0) {
          found.push({ field: nextPrefix, count: keys.length, sample: keys[0] });
        }
      } else {
        found.push({ field: nextPrefix, count: 1, sample: child });
      }
    }
    return found;
  }
  return value ? [{ field: prefix || '<root>', count: 1, sample: value }] : [];
}

export function checkZeroBaselines(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const violations = [];

  for (const relPath of BASELINE_FILES) {
    const absPath = path.join(repoRoot, relPath);
    if (!fs.existsSync(absPath)) {
      violations.push({
        rule: 'missing-baseline-file',
        path: relPath,
        message: `Required zero-tolerance baseline file "${relPath}" is missing.`,
        fix: `Restore "${relPath}" with empty baseline containers ({} / []) so zero-tolerance governance remains enforced.`,
      });
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    } catch (error) {
      violations.push({
        rule: 'invalid-baseline-json',
        path: relPath,
        message: `Baseline file "${relPath}" contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        fix: `Fix JSON syntax in "${relPath}" and ensure all exemption arrays/objects remain empty.`,
      });
      continue;
    }

    for (const entry of collectNonEmptyEntries(parsed)) {
      violations.push({
        rule: 'non-empty-baseline',
        path: relPath,
        message: `Baseline "${relPath}" field "${entry.field}" is non-empty (${entry.count} entr${entry.count === 1 ? 'y' : 'ies'}, e.g. ${JSON.stringify(entry.sample)}).`,
        fix: `Fix the underlying violation instead of adding exemptions, then reset "${entry.field}" in "${relPath}" to an empty container.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: BASELINE_FILES.length,
    violations,
  };
}

export function formatZeroBaselinesReport(result) {
  if (result.ok) {
    return `[check-zero-baselines] OK: All ${result.checkedFiles} governance baseline files are empty (zero-tolerance locked).\n`;
  }
  const lines = [
    `[check-zero-baselines] FAILED with ${result.violations.length} violation(s):`,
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
  const result = checkZeroBaselines();
  const report = formatZeroBaselinesReport(result);
  if (result.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
