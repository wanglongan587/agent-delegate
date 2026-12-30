import type { VerificationGateStatus, VerificationTaskKind } from '@agent-delegate/contracts';

interface EvaluateRedCheckInput {
  readonly taskKind: VerificationTaskKind;
  readonly exitCode: number | null;
  readonly outputTail: string;
  readonly testFiles: readonly string[];
  readonly inlineSkippedFiles: readonly string[];
  readonly newModulePaths?: readonly string[];
}

interface EvaluateRedCheckResult {
  readonly status: VerificationGateStatus;
  readonly reason: string;
}

const SYNTAX_COLLAPSE_PATTERN =
  /\b(?:SyntaxError|ParseError|IndentationError)\b|Unterminated string|Unexpected token|ERR_INVALID_CONFIG|error: could not parse|failed to parse|Unknown option/i;

const MISSING_MODULE_PATTERN =
  /Cannot find module|ERR_MODULE_NOT_FOUND|TS2307|error\[E0432\]|ModuleNotFoundError|ImportError|Cannot find package/i;

function referencesAnyNewModule(outputTail: string, newModulePaths: readonly string[]): boolean {
  const lowerOut = outputTail.toLowerCase();
  for (const modPath of newModulePaths) {
    const norm = modPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const noExt = norm.replace(/\.[^/.]+$/, '');
    const base = noExt.split('/').pop() ?? '';
    if (
      (noExt.length > 0 && lowerOut.includes(noExt.toLowerCase())) ||
      (base.length >= 2 && lowerOut.includes(base.toLowerCase()))
    ) {
      return true;
    }
  }
  return false;
}

export function evaluateRedCheckOutcome(input: EvaluateRedCheckInput): EvaluateRedCheckResult {
  if (input.testFiles.length === 0 && input.inlineSkippedFiles.length > 0) {
    return {
      status: 'skipped',
      reason:
        'Rust inline #[cfg(test)] cannot be cleanly split without AST; prefer independent tests/*.rs.',
    };
  }
  if (input.testFiles.length === 0) {
    return {
      status: 'not_run',
      reason: 'No independent test files changed.',
    };
  }
  if (input.exitCode === 0) {
    return {
      status: 'failed',
      reason: 'Fake-green Red Check: test passed (exitCode=0) against base production code.',
    };
  }
  if (input.exitCode === null) {
    return {
      status: 'failed',
      reason: 'Red Check command failed to complete with an exit code.',
    };
  }
  if (SYNTAX_COLLAPSE_PATTERN.test(input.outputTail)) {
    return {
      status: 'failed',
      reason: 'Red Check collapsed due to test syntax or configuration error.',
    };
  }
  if (MISSING_MODULE_PATTERN.test(input.outputTail)) {
    if (input.taskKind === 'bugfix') {
      return {
        status: 'failed',
        reason:
          'Red Check failed for bugfix: missing module/import error indicates broken test rather than assertion failure.',
      };
    }
    if (
      input.taskKind === 'feature' &&
      input.newModulePaths !== undefined &&
      input.newModulePaths.length > 0 &&
      referencesAnyNewModule(input.outputTail, input.newModulePaths)
    ) {
      return {
        status: 'passed',
        reason: 'Expected pre-implementation Red Check failure referencing newly added module.',
      };
    }
    return {
      status: 'failed',
      reason: 'Red Check failed due to unresolved module/import error.',
    };
  }

  return {
    status: 'passed',
    reason: 'Red Check failed as expected against base production code.',
  };
}
