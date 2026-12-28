#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cruise } from 'dependency-cruiser';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_REPO_ROOT, '.depcruise.cjs');
const DEFAULT_BASELINE_PATH = path.join(DEFAULT_REPO_ROOT, '.depcruise-baseline.json');

function violationFingerprint(v) {
  const cycle = Array.isArray(v.cycle) && v.cycle.length > 0
    ? v.cycle.map((c) => (typeof c === 'string' ? c : c.name)).join(' -> ')
    : '';
  return `${v.rule?.name ?? 'unknown'}::${v.from}::${v.to}${cycle ? `::[${cycle}]` : ''}`;
}

function fixGuidanceForRule(ruleName, v) {
  switch (ruleName) {
    case 'no-circular':
      return `Break the circular dependency (${v.from} -> ${v.to}) by extracting shared value types/policies into domain/ or inverting control through an interface in ports/.`;
    case 'no-prod-to-test-or-testkit':
      return `Move shared production utilities out of "${v.to}" into a non-test module, or move test-only code out of "${v.from}".`;
    case 'contracts-isomorphic-isolation':
    case 'contracts-no-upper-packages':
    case 'contracts-no-node-builtins':
      return `Keep packages/contracts 100% pure Zod schemas; move Node/platform or upper-package logic out of "${v.from}".`;
    case 'daemon-domain-no-node-io':
      return `Remove Node I/O import "${v.to}" from pure domain module "${v.from}"; move I/O behind a ports/ interface implemented in adapters/.`;
    case 'daemon-composition-no-cli':
      return `Move shared utility "${v.to}" out of cli/ into config/ or ports/ so composition/ never depends on cli/.`;
    case 'daemon-cli-direction':
      return `Keep cli/ decoupled from "${v.to}"; use HTTP client endpoints, config/, or ports/ instead.`;
    case 'no-cross-package-deep-import':
      return `Replace deep cross-package relative import "${v.to}" in "${v.from}" with the target package's public workspace specifier (@agent-delegate/<pkg>).`;
    case 'daemon-no-reverse-into-server-or-transport':
      return `Do not import HTTP/WS transport module "${v.to}" from "${v.from}". Sink pure utilities (e.g. log-redaction) into domain/security/ and orchestration services into application/.`;
    default:
      return `Refactor "${v.from}" -> "${v.to}" to obey the unidirectional layer matrix in ARCHITECTURE.md and .depcruise.cjs (rule: ${ruleName}).`;
  }
}

export async function checkDepcruise(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const configPath = path.resolve(options.configPath ?? path.join(repoRoot, '.depcruise.cjs'));
  const baselinePath = options.baselinePath ?? path.join(repoRoot, '.depcruise-baseline.json');
  const scanTargets = options.scanTargets ?? ['packages'];

  const prevCwd = process.cwd();
  let cruiseOutput;
  try {
    process.chdir(repoRoot);
    delete require.cache[require.resolve(configPath)];
    const config = require(configPath);
    const { enhancedResolveOptions, ...cruiseOpts } = config.options ?? {};
    const res = await cruise(
      scanTargets,
      {
        ...cruiseOpts,
        validate: true,
        ruleSet: {
          forbidden: config.forbidden ?? [],
          allowed: config.allowed,
          allowedSeverity: config.allowedSeverity,
          required: config.required,
        },
      },
      enhancedResolveOptions,
    );
    cruiseOutput = typeof res.output === 'string' ? JSON.parse(res.output) : res.output;
  } finally {
    process.chdir(prevCwd);
  }

  const rawViolations = cruiseOutput?.summary?.violations ?? [];

  let baselineEntries = [];
  if (baselinePath && fs.existsSync(baselinePath)) {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    if (Array.isArray(parsed.violations)) {
      baselineEntries = parsed.violations;
    }
  }
  const baselineSet = new Set(baselineEntries);
  const usedBaseline = new Set();
  const detectedFingerprints = [];
  const violations = [];

  for (const v of rawViolations) {
    const fp = violationFingerprint(v);
    detectedFingerprints.push(fp);
    if (baselineSet.has(fp)) {
      usedBaseline.add(fp);
    } else {
      const ruleName = v.rule?.name ?? 'architecture-boundary';
      violations.push({
        rule: ruleName,
        path: `${v.from} -> ${v.to}`,
        fingerprint: fp,
        message: `New architecture dependency violation [${ruleName}]: ${v.from} -> ${v.to}`,
        fix: fixGuidanceForRule(ruleName, v),
      });
    }
  }

  for (const entry of baselineEntries) {
    if (!usedBaseline.has(entry)) {
      violations.push({
        rule: 'stale-depcruise-exemption',
        path: '.depcruise-baseline.json',
        fingerprint: entry,
        message: `Resolved dependency violation "${entry}" is still listed in .depcruise-baseline.json`,
        fix: `Remove "${entry}" from "violations" in .depcruise-baseline.json so resolved architecture cycles/leaks can never regress.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    cruisedModules: cruiseOutput?.summary?.totalCruised ?? 0,
    baselinedCount: baselineEntries.length,
    detectedFingerprints: [...new Set(detectedFingerprints)].sort(),
    violations,
  };
}

export function formatDepcruiseReport(result) {
  if (result.ok) {
    return `[check-depcruise] OK: Cruised ${result.cruisedModules} modules (${result.baselinedCount} ratcheted legacy dependency violations).\n`;
  }
  const lines = [
    `[check-depcruise] FAILED with ${result.violations.length} violation(s):`,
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
  const result = await checkDepcruise();
  const report = formatDepcruiseReport(result);
  if (result.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
