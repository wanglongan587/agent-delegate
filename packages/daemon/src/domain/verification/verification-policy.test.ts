import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compareCharacterizationSnapshots } from './characterization-policy.js';
import { evaluateRedCheckOutcome } from './red-check-policy.js';
import {
  classifyVerificationTask,
  isIndependentTestFile,
  partitionChangedTestFiles,
} from './task-verification-policy.js';

describe('domain/verification policies', () => {
  it('partitions independent test files, inline Rust files, and production files', () => {
    assert.equal(isIndependentTestFile('./src/foo.test.ts'), true);
    assert.equal(isIndependentTestFile('pkg\\a.spec.mjs'), true);
    assert.equal(isIndependentTestFile('cmd/app_test.go'), true);
    assert.equal(isIndependentTestFile('app_test.go.bak'), false);
    assert.equal(isIndependentTestFile('py/test_core.py'), true);
    assert.equal(isIndependentTestFile('test_root.py'), true);
    assert.equal(isIndependentTestFile('py/my_test_core.py'), false);
    assert.equal(isIndependentTestFile('py/test_core.py.bak'), false);
    assert.equal(isIndependentTestFile('crate/tests/it.rs'), true);
    assert.equal(isIndependentTestFile('tests/it.rs'), true);
    assert.equal(isIndependentTestFile('tests/it.rs.bak'), false);
    assert.equal(isIndependentTestFile('__tests__/helper.js'), true);
    assert.equal(isIndependentTestFile('src/__tests__/helper.js'), true);
    assert.equal(isIndependentTestFile('src/foo.test.ts.bak'), false);
    assert.equal(isIndependentTestFile('crate/src/lib.rs'), false);

    const part = partitionChangedTestFiles([
      './src/a.test.ts',
      'src\\a.test.ts',
      '  ',
      'crate/src/lib.rs',
      'crate/src/lib.rs.bak',
      'crate/tests/int.rs',
      'src/app.ts',
    ]);
    assert.deepEqual(part.testFiles, ['src/a.test.ts', 'crate/tests/int.rs']);
    assert.deepEqual(part.inlineSkippedFiles, ['crate/src/lib.rs']);
    assert.deepEqual(part.productionFiles, ['crate/src/lib.rs.bak', 'src/app.ts']);
  });

  it('classifies tasks into docs_or_config, bugfix, refactor_untested, and feature', () => {
    assert.equal(
      classifyVerificationTask({
        title: 'fix typo',
        changedPaths: [
          'README.md',
          'docs/spec.json',
          'config.yml',
          'config.yaml',
          '.gitignore',
          'LICENSE',
        ],
      }),
      'docs_or_config',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'fix bug',
        changedPaths: ['', 'README.md', 'src/app.ts'],
      }),
      'bugfix',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Update',
        changedPaths: ['', 'README.md'],
      }),
      'docs_or_config',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Update notes.md.bak',
        changedPaths: ['src/notes.md.bak'],
      }),
      'refactor_untested',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Fix regression in parser',
        changedPaths: ['src/parser.ts', 'src/parser.test.ts'],
      }),
      'bugfix',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Refactor legacy module',
        changedPaths: [],
      }),
      'refactor_untested',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Update module',
        changedPaths: ['src/legacy.ts', 'src/legacy.test.ts'],
        hasCharacterizationBaseline: true,
      }),
      'refactor_untested',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Refactor with tests',
        changedPaths: ['src/legacy.ts', 'src/legacy.test.ts'],
        hasCharacterizationBaseline: false,
      }),
      'feature',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Add auth gate',
        summary: 'Implement new check',
        changedPaths: ['src/auth.ts'],
      }),
      'feature',
    );
    assert.equal(
      classifyVerificationTask({
        title: 'Untagged code change',
        changedPaths: ['src/x.ts'],
      }),
      'refactor_untested',
    );
    assert.equal(
      classifyVerificationTask({
        title: null,
        summary: null,
        changedPaths: [],
        hasHoldoutSuite: true,
      }),
      'feature',
    );
    assert.equal(
      classifyVerificationTask({
        title: null,
        summary: null,
        changedPaths: [],
      }),
      'docs_or_config',
    );
  });

  it('evaluates Popperian Red Check outcomes across bugfix, feature, syntax collapse, and Rust inline', () => {
    const rustSkipped = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: '',
      testFiles: [],
      inlineSkippedFiles: ['src/lib.rs'],
    });
    assert.equal(rustSkipped.status, 'skipped');
    assert.match(rustSkipped.reason, /inline #\[cfg\(test\)\]/);

    const rustWithIndependent = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: 'assertion failed',
      testFiles: ['tests/it.rs'],
      inlineSkippedFiles: ['src/lib.rs'],
    });
    assert.equal(rustWithIndependent.status, 'passed');

    const notRun = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: null,
      outputTail: '',
      testFiles: [],
      inlineSkippedFiles: [],
    });
    assert.equal(notRun.status, 'not_run');
    assert.match(notRun.reason, /No independent test files/);

    const fakeGreen = evaluateRedCheckOutcome({
      taskKind: 'bugfix',
      exitCode: 0,
      outputTail: 'ok',
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
    });
    assert.equal(fakeGreen.status, 'failed');
    assert.match(fakeGreen.reason, /Fake-green/);

    const nullExit = evaluateRedCheckOutcome({
      taskKind: 'bugfix',
      exitCode: null,
      outputTail: 'killed',
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
    });
    assert.equal(nullExit.status, 'failed');
    assert.match(nullExit.reason, /exit code/);

    for (const badOut of ['SyntaxError: Unexpected token', 'ERR_INVALID_CONFIG', 'ParseError']) {
      const syntaxFail = evaluateRedCheckOutcome({
        taskKind: 'feature',
        exitCode: 1,
        outputTail: badOut,
        testFiles: ['src/a.test.ts'],
        inlineSkippedFiles: [],
        newModulePaths: ['src/new-mod.ts'],
      });
      assert.equal(syntaxFail.status, 'failed');
      assert.match(syntaxFail.reason, /syntax or configuration/);
    }

    const bugfixMissingMod = evaluateRedCheckOutcome({
      taskKind: 'bugfix',
      exitCode: 1,
      outputTail: "Error: Cannot find module './broken-import.js'",
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
    });
    assert.equal(bugfixMissingMod.status, 'failed');
    assert.match(bugfixMissingMod.reason, /bugfix: missing module/);

    const refactorMissingMod = evaluateRedCheckOutcome({
      taskKind: 'refactor_untested',
      exitCode: 1,
      outputTail: "Error: Cannot find module './broken-import.js'",
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
    });
    assert.equal(refactorMissingMod.status, 'failed');
    assert.match(refactorMissingMod.reason, /unresolved module\/import/);

    const featureMissingNewMod = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: "ERR_MODULE_NOT_FOUND: Cannot find module '../new-feature.js'",
      testFiles: ['src/new-feature.test.ts'],
      inlineSkippedFiles: [],
      newModulePaths: ['.\\src\\new-feature.ts'],
    });
    assert.equal(featureMissingNewMod.status, 'passed');
    assert.match(featureMissingNewMod.reason, /newly added module/);

    const twoCharMod = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: 'Cannot find module "ab"',
      testFiles: ['src/ab.test.ts'],
      inlineSkippedFiles: [],
      newModulePaths: ['src/ab.ts'],
    });
    assert.equal(twoCharMod.status, 'passed');

    const oneCharMod = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: 'Cannot find module "a"',
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
      newModulePaths: ['src/a.ts'],
    });
    assert.equal(oneCharMod.status, 'failed');

    const featureMissingUnrelatedMod = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: "Cannot find module './typo-dep.js'",
      testFiles: ['src/new-feature.test.ts'],
      inlineSkippedFiles: [],
      newModulePaths: ['src/new-feature.ts'],
    });
    assert.equal(featureMissingUnrelatedMod.status, 'failed');
    assert.match(featureMissingUnrelatedMod.reason, /unresolved module\/import/);

    const featureUndefinedNewMods = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: 'TS2307: Cannot find module "./x"',
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
    });
    assert.equal(featureUndefinedNewMods.status, 'failed');

    const featureMissingNoNewMods = evaluateRedCheckOutcome({
      taskKind: 'feature',
      exitCode: 1,
      outputTail: 'TS2307: Cannot find module "./x"',
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
      newModulePaths: [],
    });
    assert.equal(featureMissingNoNewMods.status, 'failed');

    const validAssertionRed = evaluateRedCheckOutcome({
      taskKind: 'bugfix',
      exitCode: 1,
      outputTail: 'AssertionError: expected 1 to equal 2',
      testFiles: ['src/a.test.ts'],
      inlineSkippedFiles: [],
    });
    assert.equal(validAssertionRed.status, 'passed');
    assert.match(validAssertionRed.reason, /failed as expected/);
  });

  it('compares characterization snapshots structurally and reports exact mismatches', () => {
    const ok = compareCharacterizationSnapshots(
      [
        { id: 's1', kind: 'json', body: { a: 1, arr: [true, { x: 'hi' }], n: null } },
        { id: 's2', kind: 'http', body: 'ok' },
      ],
      [
        { id: 's1', kind: 'json', body: { n: null, arr: [true, { x: 'hi' }], a: 1 } },
        { id: 's2', kind: 'http', statusCode: 200, body: 'ok' },
      ],
    );
    assert.equal(ok.matched, true);
    assert.deepEqual(ok.mismatches, []);

    const bad = compareCharacterizationSnapshots(
      [
        { id: 'missing', kind: 'text', body: 'hello' },
        { id: 'kindMismatch', kind: 'json', body: {} },
        { id: 'nullVsObj', kind: 'json', body: null },
        { id: 'arrVsObj', kind: 'json', body: [1] },
        { id: 'httpDiff', kind: 'http', statusCode: 200, body: { z: [10, 20], a: 1, c: 3 } },
      ],
      [
        { id: 'kindMismatch', kind: 'text', body: '{}' },
        { id: 'nullVsObj', kind: 'json', body: { a: 1 } },
        { id: 'arrVsObj', kind: 'json', body: { 0: 1 } },
        {
          id: 'httpDiff',
          kind: 'http',
          statusCode: 500,
          body: { z: [10, 21], a: 2, extra: true },
        },
      ],
    );
    assert.equal(bad.matched, false);
    assert.deepEqual(bad.mismatches, [
      'missing: missing candidate snapshot',
      'kindMismatch: kind expected json got text',
      'nullVsObj.body: expected null got {"a":1}',
      'arrVsObj.body: expected [1] got {"0":1}',
      'httpDiff: statusCode expected 200 got 500',
      'httpDiff.body.a: expected 1 got 2',
      'httpDiff.body.c: missing key',
      'httpDiff.body.extra: unexpected key',
      'httpDiff.body.z[1]: expected 20 got 21',
    ]);
  });
});
