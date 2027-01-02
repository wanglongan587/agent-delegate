import type { VerificationGateStatus, VerificationTaskKind } from '@agent-delegate/contracts';

const SYNTAX_RE =
  /\b(?:SyntaxError|ParseError|IndentationError)\b|Unterminated string|Unexpected token|ERR_INVALID_CONFIG|error: could not parse|failed to parse|Unknown option/i;
const MISSING_TEST_FILE_RE =
  /Could not find ['"`][^'"`\r\n]+['"`]|ENOENT:\s*no such file or directory|No such file or directory|no test files?(?: were)? found|test file .* not found/i;
const MISSING_RE =
  /Cannot find module|ERR_MODULE_NOT_FOUND|TS2307|error\[E0432\]|ModuleNotFoundError|ImportError|Cannot find package/i;

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function referencesAnyNewModule(outputTail: string, newModulePaths: readonly string[]): boolean {
  const low = outputTail
    .replace(/\bimported\s+from\s+[^\r\n]+/gi, '')
    .replace(/[^\s'"`()]*\.(?:test|spec)\.[^/\s'"`)]+/gi, '')
    .toLowerCase();
  return newModulePaths.some((p) => {
    const noExt = p
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\.[^/.]+$/, '');
    const base = noExt.split('/').pop() ?? '';
    return (
      (noExt.length > 0 && low.includes(noExt.toLowerCase())) ||
      (base.length >= 2 &&
        new RegExp(`(?:^|[^a-z0-9_-])${escRe(base.toLowerCase())}(?:[^a-z0-9_-]|$)`).test(low))
    );
  });
}

const res = (status: VerificationGateStatus, reason: string) => ({ status, reason });

export function evaluateRedCheckOutcome(input: {
  taskKind: VerificationTaskKind;
  exitCode: number | null;
  outputTail: string;
  testFiles: readonly string[];
  inlineSkippedFiles: readonly string[];
  newModulePaths?: readonly string[];
}) {
  if (!input.testFiles.length && input.inlineSkippedFiles.length)
    return res(
      'skipped',
      'Rust inline #[cfg(test)] cannot be cleanly split without AST; prefer independent tests/*.rs.',
    );
  if (!input.testFiles.length) return res('not_run', 'No independent test files changed.');
  if (input.exitCode === 0)
    return res(
      'failed',
      'Fake-green Red Check: test passed (exitCode=0) against base production code.',
    );
  if (input.exitCode === null)
    return res('failed', 'Red Check command failed to complete with an exit code.');
  if (SYNTAX_RE.test(input.outputTail))
    return res('failed', 'Red Check collapsed due to test syntax or configuration error.');
  if (MISSING_TEST_FILE_RE.test(input.outputTail))
    return res(
      'failed',
      'Red Check collapsed because the target test file could not be found in the base snapshot.',
    );
  if (MISSING_RE.test(input.outputTail)) {
    if (input.taskKind === 'bugfix')
      return res(
        'failed',
        'Red Check failed for bugfix: missing module/import error indicates broken test rather than assertion failure.',
      );
    if (
      input.taskKind === 'feature' &&
      input.newModulePaths?.length &&
      referencesAnyNewModule(input.outputTail, input.newModulePaths)
    )
      return res(
        'passed',
        'Expected pre-implementation Red Check failure referencing newly added module.',
      );
    return res('failed', 'Red Check failed due to unresolved module/import error.');
  }
  return res('passed', 'Red Check failed as expected against base production code.');
}
