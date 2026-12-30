import type { VerificationTaskKind } from '@agent-delegate/contracts';

const TEST_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)__tests__\//i,
  /\.(?:test|spec)\.[^/.]+$/i,
  /_test\.go$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /(?:^|\/)tests\/.*\.rs$/i,
];
const DOC_RE =
  /(?:\.(?:md|mdx|txt|rst|json|ya?ml|toml|ini|conf|lock)|(?:^|\/)(?:README|LICENSE|CHANGELOG|AGENTS|CLAUDE|GLOSSARY)(?:\.[^/]+)?|\.gitignore|\.editorconfig)$/i;
const BUG_RE = /\b(?:fix|bug|bugfix|hotfix|regress(?:ion)?|repair|patch|resolve|defect)\b/i;
const REF_RE = /\b(?:refactor|cleanup|clean up|restructure|extract|rename|characterization)\b/i;
const FEAT_RE = /\b(?:feat|feature|add|implement|introduce|create|new)\b/i;
const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

export const isIndependentTestFile = (relPath: string): boolean =>
  TEST_PATTERNS.some((re) => re.test(norm(relPath)));

export function partitionChangedTestFiles(changedPaths: readonly string[]) {
  const testFiles: string[] = [];
  const inlineSkippedFiles: string[] = [];
  const productionFiles: string[] = [];
  const seen = new Set<string>();
  for (const raw of changedPaths) {
    const n = norm(raw).trim();
    if (!n || seen.has(n)) continue;
    seen.add(n);
    if (isIndependentTestFile(n)) testFiles.push(n);
    else if (/\.rs$/i.test(n)) inlineSkippedFiles.push(n);
    else productionFiles.push(n);
  }
  return { testFiles, inlineSkippedFiles, productionFiles };
}

export function classifyVerificationTask(input: {
  title?: string | null;
  summary?: string | null;
  changedPaths: readonly string[];
  hasCharacterizationBaseline?: boolean;
  hasHoldoutSuite?: boolean;
}): VerificationTaskKind {
  const paths = input.changedPaths.map(norm).filter(Boolean);
  if (paths.length > 0 && paths.every((p) => DOC_RE.test(p))) return 'docs_or_config';
  const text = `${input.title ?? ''} ${input.summary ?? ''}`;
  const { testFiles, productionFiles } = partitionChangedTestFiles(paths);
  if (BUG_RE.test(text)) return 'bugfix';
  if (input.hasCharacterizationBaseline === true || (REF_RE.test(text) && !testFiles.length)) {
    return 'refactor_untested';
  }
  if (FEAT_RE.test(text) || testFiles.length > 0 || input.hasHoldoutSuite === true) {
    return 'feature';
  }
  return productionFiles.length > 0 ? 'refactor_untested' : 'docs_or_config';
}
