#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

export const WARN_NET_LINES = 400;
export const HARD_BLOCK_NET_LINES = 1500;
export const BYPASS_LABEL = 'large-change-approved';

const GENERATED_OR_BASELINE_PATTERNS = [
  /^pnpm-lock\.yaml$/,
  /\.snapshot\.json$/,
  /-baseline\.json$/,
  /^\.depcruise-baseline\.json$/,
  /^packages\/desktop\/src-tauri\/icons\//,
  /^packages\/desktop\/src-tauri\/Cargo\.lock$/,
];

export function isGeneratedOrBaselineFile(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  return GENERATED_OR_BASELINE_PATTERNS.some((re) => re.test(normalized));
}

export function evaluatePrNumstat(numstatText, options = {}) {
  const labels = new Set((options.labels ?? []).map((l) => String(l).trim()));
  const warnLimit = options.warnLimit ?? WARN_NET_LINES;
  const hardLimit = options.hardLimit ?? HARD_BLOCK_NET_LINES;

  let added = 0;
  let deleted = 0;
  let countedFiles = 0;
  let skippedGeneratedFiles = 0;

  for (const rawLine of numstatText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [addStr, delStr, rawPath] = parts;
    const filePath = rawPath.replace(/\{[^}]*=>\s*([^}]*)\}/g, '$1').trim();
    if (isGeneratedOrBaselineFile(filePath)) {
      skippedGeneratedFiles += 1;
      continue;
    }
    if (addStr === '-' || delStr === '-') {
      continue;
    }
    countedFiles += 1;
    added += Number(addStr) || 0;
    deleted += Number(delStr) || 0;
  }

  const grossAdded = added;
  const netDelta = added - deleted;
  const netChanged = netDelta;
  const hasBypass = labels.has(BYPASS_LABEL);
  const warning =
    netChanged > warnLimit
      ? `[check-pr-size] WARNING: PR net delta is ${netChanged} non-generated lines (+${grossAdded} / -${deleted}, > ${warnLimit} Small-CL target across ${countedFiles} file(s)). Consider splitting structural refactors from feature logic.`
      : null;

  if (netChanged > hardLimit && !hasBypass) {
    return {
      ok: false,
      added,
      deleted,
      grossAdded,
      netDelta,
      netChanged,
      countedFiles,
      skippedGeneratedFiles,
      warning,
      error:
        `[check-pr-size] FAILED: PR net delta is ${netChanged} non-generated lines (+${grossAdded} / -${deleted}, > ${hardLimit} hard limit).\n` +
        `How to fix: Split this PR into smaller atomic PRs (<= ${warnLimit} lines recommended), or have a maintainer attach the "${BYPASS_LABEL}" label for reviewed structural migrations.`,
    };
  }

  return {
    ok: true,
    added,
    deleted,
    grossAdded,
    netDelta,
    netChanged,
    countedFiles,
    skippedGeneratedFiles,
    warning,
    error: null,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const baseRef = process.env.PR_BASE_REF || process.argv[2] || 'origin/main';
  const rawLabels = (process.env.PR_LABELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  let numstat = '';
  try {
    numstat = execFileSync('git', ['diff', '--numstat', `${baseRef}...HEAD`], {
      cwd: DEFAULT_REPO_ROOT,
      encoding: 'utf8',
    });
  } catch (err) {
    process.stderr.write(
      `[check-pr-size] Unable to compute git diff against ${baseRef}: ${err.message}\n` +
        'How to fix: Fetch the base branch (`git fetch origin main --depth=50`) before running check-pr-size.\n',
    );
    process.exit(1);
  }

  const res = evaluatePrNumstat(numstat, { labels: rawLabels });
  if (res.warning) {
    process.stdout.write(`${res.warning}\n`);
  }
  if (!res.ok) {
    process.stderr.write(`${res.error}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `[check-pr-size] OK: +${res.added} / -${res.deleted} non-generated lines across ${res.countedFiles} file(s) (${res.skippedGeneratedFiles} generated/baseline file(s) excluded).\n`,
  );
}
