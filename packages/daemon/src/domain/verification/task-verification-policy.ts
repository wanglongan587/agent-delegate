import type { VerificationTaskKind } from '@agent-delegate/contracts';

interface ChangedTestPartition {
  readonly testFiles: readonly string[];
  readonly inlineSkippedFiles: readonly string[];
  readonly productionFiles: readonly string[];
}

const INDEPENDENT_TEST_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)__tests__\//i,
  /\.(?:test|spec)\.[^/.]+$/i,
  /_test\.go$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /(?:^|\/)tests\/.*\.rs$/i,
];

const DOC_OR_CONFIG_PATTERN =
  /(?:\.(?:md|mdx|txt|rst|json|ya?ml|toml|ini|conf|lock)|(?:^|\/)(?:README|LICENSE|CHANGELOG|AGENTS|CLAUDE|GLOSSARY)(?:\.[^/]+)?|\.gitignore|\.editorconfig)$/i;

const BUGFIX_INTENT_PATTERN =
  /\b(?:fix|bug|bugfix|hotfix|regress(?:ion)?|repair|patch|resolve|defect)\b/i;
const REFACTOR_INTENT_PATTERN =
  /\b(?:refactor|cleanup|clean up|restructure|extract|rename|characterization)\b/i;
const FEATURE_INTENT_PATTERN = /\b(?:feat|feature|add|implement|introduce|create|new)\b/i;

function normalizePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isIndependentTestFile(relPath: string): boolean {
  const norm = normalizePath(relPath);
  return INDEPENDENT_TEST_PATTERNS.some((re) => re.test(norm));
}

export function partitionChangedTestFiles(changedPaths: readonly string[]): ChangedTestPartition {
  const testFiles: string[] = [];
  const inlineSkippedFiles: string[] = [];
  const productionFiles: string[] = [];
  const seen = new Set<string>();

  for (const raw of changedPaths) {
    const norm = normalizePath(raw).trim();
    if (norm.length === 0 || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    if (isIndependentTestFile(norm)) {
      testFiles.push(norm);
    } else if (/\.rs$/i.test(norm)) {
      inlineSkippedFiles.push(norm);
    } else {
      productionFiles.push(norm);
    }
  }

  return { testFiles, inlineSkippedFiles, productionFiles };
}

export function classifyVerificationTask(input: {
  readonly title?: string | null;
  readonly summary?: string | null;
  readonly changedPaths: readonly string[];
  readonly hasCharacterizationBaseline?: boolean;
  readonly hasHoldoutSuite?: boolean;
}): VerificationTaskKind {
  const normalized = input.changedPaths.map(normalizePath).filter((p) => p.length > 0);
  if (normalized.length > 0 && normalized.every((p) => DOC_OR_CONFIG_PATTERN.test(p))) {
    return 'docs_or_config';
  }

  const text = `${input.title ?? ''} ${input.summary ?? ''}`;
  const { testFiles, productionFiles } = partitionChangedTestFiles(normalized);

  if (BUGFIX_INTENT_PATTERN.test(text)) {
    return 'bugfix';
  }
  if (
    input.hasCharacterizationBaseline === true ||
    (REFACTOR_INTENT_PATTERN.test(text) && testFiles.length === 0)
  ) {
    return 'refactor_untested';
  }
  if (FEATURE_INTENT_PATTERN.test(text) || testFiles.length > 0 || input.hasHoldoutSuite === true) {
    return 'feature';
  }
  if (productionFiles.length > 0) {
    return 'refactor_untested';
  }
  return 'docs_or_config';
}
