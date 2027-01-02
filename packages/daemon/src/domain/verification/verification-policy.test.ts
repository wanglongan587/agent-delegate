import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { VerificationGateStatus, VerificationTaskKind } from '@agent-delegate/contracts';
import {
  type CharacterizationSnapshot,
  compareCharacterizationSnapshots,
} from './characterization-policy.js';
import { evaluateRedCheckOutcome } from './red-check-policy.js';
import {
  classifyVerificationTask,
  isIndependentTestFile,
  partitionChangedTestFiles,
} from './task-verification-policy.js';

type K = VerificationTaskKind;
type S = VerificationGateStatus;
type Snap = CharacterizationSnapshot;

describe('domain/verification policies', () => {
  it('partitions independent test files, inline Rust files, and production files', () => {
    const pos =
      './src/a.test.ts,pkg\\a.spec.mjs,cmd/a_test.go,py/test_c.py,test_r.py,crate/tests/it.rs,tests/it.rs,__tests__/h.js,src/__tests__/h.js';
    const neg =
      'a_test.go.bak,py/my_test_c.py,py/test_c.py.bak,tests/it.rs.bak,a.test.ts.bak,lib.rs';
    for (const p of pos.split(',')) assert.equal(isIndependentTestFile(p), true, p);
    for (const p of neg.split(',')) assert.equal(isIndependentTestFile(p), false, p);
    const part = partitionChangedTestFiles(
      './src/a.test.ts,src\\a.test.ts, ,crate/src/lib.rs,crate/src/lib.rs.bak,crate/tests/int.rs,src/app.ts'.split(
        ',',
      ),
    );
    assert.deepEqual(part, {
      testFiles: ['src/a.test.ts', 'crate/tests/int.rs'],
      inlineSkippedFiles: ['crate/src/lib.rs'],
      productionFiles: ['crate/src/lib.rs.bak', 'src/app.ts'],
    });
  });

  it('classifies tasks into docs_or_config, bugfix, refactor_untested, and feature', () => {
    const c = (
      t: string | null,
      cp: string,
      exp: K,
      cb?: boolean,
      hs?: boolean,
      summary: string | null = null,
    ) =>
      assert.equal(
        classifyVerificationTask({
          title: t,
          summary,
          changedPaths: cp ? cp.split(',') : [],
          ...(cb !== undefined ? { hasCharacterizationBaseline: cb } : {}),
          ...(hs !== undefined ? { hasHoldoutSuite: hs } : {}),
        }),
        exp,
      );
    c('fix typo', 'README.md,s.json,c.yml,c.yaml,.gitignore,LICENSE', 'docs_or_config');
    c('fix bug', ',README.md,src/app.ts', 'bugfix');
    c('Update', ',README.md', 'docs_or_config');
    c('Update notes.md.bak', 'src/notes.md.bak', 'refactor_untested');
    c('Fix regression', 'src/p.ts,src/p.test.ts', 'bugfix');
    c('Refactor legacy module', '', 'refactor_untested');
    c('Update', 'src/l.ts,src/l.test.ts', 'refactor_untested', true);
    c('Refactor', 'src/l.ts,src/l.test.ts', 'feature', false);
    c('Add auth', 'src/auth.ts', 'feature', undefined, undefined, 'Implement new');
    c('Untagged', 'src/x.ts', 'refactor_untested');
    c(null, '', 'feature', undefined, true);
    c(null, '', 'docs_or_config');
  });

  it('evaluates Popperian Red Check outcomes across all task kinds and failure modes', () => {
    const r = (
      k: K,
      ec: number | null,
      out: string,
      exp: S,
      re: RegExp,
      nm?: string[],
      tf = ['a.test.ts'],
      isf: string[] = [],
    ) => {
      const o = evaluateRedCheckOutcome({
        taskKind: k,
        exitCode: ec,
        outputTail: out,
        testFiles: tf,
        inlineSkippedFiles: isf,
        ...(nm !== undefined ? { newModulePaths: nm } : {}),
      });
      assert.equal(o.status, exp);
      assert.match(o.reason, re);
    };
    r('feature', 1, '', 'skipped', /inline #\[cfg\(test\)\]/, undefined, [], ['src/lib.rs']);
    r('feature', 1, 'ok', 'passed', /failed as expected/, undefined, ['tests/it.rs'], ['lib.rs']);
    r('feature', null, '', 'not_run', /No independent test files/, undefined, []);
    r('bugfix', 0, 'ok', 'failed', /Fake-green/);
    r('bugfix', null, 'killed', 'failed', /exit code/);
    r('feature', 1, 'SyntaxError: x', 'failed', /syntax or configuration/, ['n.ts']);
    r('feature', 1, 'ERR_INVALID_CONFIG', 'failed', /syntax or configuration/);
    r('bugfix', 1, "Cannot find module './b.js'", 'failed', /bugfix: missing module/);
    r('refactor_untested', 1, "Cannot find module './b.js'", 'failed', /unresolved/);
    r('feature', 1, "ERR_MODULE_NOT_FOUND: '../foo.js'", 'passed', /newly added/, [
      '.\\src\\foo.ts',
    ]);
    r('feature', 1, 'Cannot find module "ab"', 'passed', /newly added/, ['src/ab.ts']);
    r('feature', 1, 'Cannot find module "./bnew"', 'passed', /newly added/, ['src/bnew.mjs']);
    const imp = "Cannot find module 'other.mjs' imported from src/bnew.mjs";
    r('feature', 1, imp, 'failed', /unresolved/, ['src/bnew.mjs']);
    const spec = "Cannot find module './x'\n at src/bnew.spec.ts:1";
    r('feature', 1, spec, 'failed', /unresolved/, ['src/bnew.ts']);
    r('feature', 1, "Cannot find module './foobar.js'", 'failed', /unresolved/, ['src/foo.ts']);
    r('feature', 1, "Cannot find module 'SRC/A'", 'passed', /newly added/, [
      'src/x.ts',
      'src/a.ts',
    ]);
    r('feature', 1, 'Cannot find module "a"', 'failed', /unresolved/, ['src/a.ts']);
    r('feature', 1, "Cannot find module './typo.js'", 'failed', /unresolved/, ['src/f.ts']);
    r('feature', 1, 'TS2307: Cannot find module "./x"', 'failed', /unresolved/);
    r('feature', 1, 'TS2307: Cannot find module "./x"', 'failed', /unresolved/, []);
    r(
      'bugfix',
      1,
      "Could not find 'test/fake-green.test.js'",
      'failed',
      /test file could not be found/,
    );
    r(
      'feature',
      1,
      "Could not find 'test/fake-green.test.js'",
      'failed',
      /test file could not be found/,
      ['src/new.js'],
    );
    r('bugfix', 1, 'ENOENT: no such file or directory', 'failed', /test file could not be found/);
    r('feature', 1, 'no test files found', 'failed', /test file could not be found/);
    r('bugfix', 1, 'AssertionError: 1 != 2', 'passed', /failed as expected/);
  });

  it('compares characterization snapshots structurally and reports exact mismatches', () => {
    const s = (id: string, kind: Snap['kind'], body: unknown, statusCode?: number): Snap => ({
      id,
      kind,
      body,
      ...(statusCode !== undefined ? { statusCode } : {}),
    });
    const ok = compareCharacterizationSnapshots(
      [s('s1', 'json', { a: 1, arr: [true, { x: 'hi' }], n: null }), s('s2', 'http', 'ok')],
      [s('s1', 'json', { n: null, arr: [true, { x: 'hi' }], a: 1 }), s('s2', 'http', 'ok', 200)],
    );
    assert.deepEqual(ok, { matched: true, mismatches: [] });
    const bad = compareCharacterizationSnapshots(
      [
        s('m', 'text', 'hi'),
        s('km', 'json', {}),
        s('nv', 'json', null),
        s('av', 'json', [1]),
        s('hd', 'http', { z: [10, 20], a: 1, c: 3 }, 200),
      ],
      [
        s('km', 'text', '{}'),
        s('nv', 'json', { a: 1 }),
        s('av', 'json', { 0: 1 }),
        s('hd', 'http', { z: [10, 21], a: 2, extra: true }, 500),
      ],
    );
    assert.equal(bad.matched, false);
    assert.equal(
      bad.mismatches.join('\n'),
      'm: missing candidate snapshot\nkm: kind expected json got text\nnv.body: expected null got {"a":1}\nav.body: expected [1] got {"0":1}\nhd: statusCode expected 200 got 500\nhd.body.a: expected 1 got 2\nhd.body.c: missing key\nhd.body.extra: unexpected key\nhd.body.z[1]: expected 20 got 21',
    );
  });
});
