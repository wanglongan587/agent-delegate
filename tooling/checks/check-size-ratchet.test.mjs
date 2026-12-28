import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkSizeRatchet,
  countRustProductionLines,
  formatSizeRatchetReport,
} from './check-size-ratchet.mjs';

function makeLines(n, line = 'export const x = 1;') {
  return Array.from({ length: n }, (_, i) => `${line} // ${i}`).join('\n') + '\n';
}

function makeTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-size-ratchet-'));
  fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'packages/daemon/package.json'),
    JSON.stringify({ name: '@agent-delegate/daemon' }),
  );
  fs.mkdirSync(path.join(root, 'packages/desktop/src-tauri/src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'packages/desktop/package.json'),
    JSON.stringify({ name: '@agent-delegate/desktop' }),
  );
  const baselinePath = path.join(root, 'size-baseline.json');
  fs.writeFileSync(baselinePath, JSON.stringify({ modules: {} }));
  return { root, baselinePath };
}

describe('tooling/checks/check-size-ratchet', () => {
  it('strips #[cfg(test)] blocks and test modules from Rust .rs line counts', () => {
    const rustSrc = [
      'pub fn prod_a() -> i32 {',
      '    42',
      '}',
      '#[cfg(test)]',
      'mod external_tests;',
      '#[cfg(test)]',
      'mod tests {',
      '    use super::*;',
      '    #[test]',
      '    fn it_works() {',
      '        assert_eq!(prod_a(), 42);',
      '    }',
      '}',
      'pub fn prod_b() {}',
      '',
    ].join('\n');
    assert.equal(countRustProductionLines(rustSrc), 4);
  });

  it('passes when all production files across .ts/.tsx/.css/.rs are <= 800 lines and ignores *.test.* & dist/', () => {
    const { root, baselinePath } = makeTempRepo();
    try {
      fs.writeFileSync(path.join(root, 'packages/daemon/src/small.ts'), makeLines(320));
      fs.writeFileSync(path.join(root, 'packages/daemon/src/huge.test.ts'), makeLines(1500));
      fs.mkdirSync(path.join(root, 'packages/daemon/dist'), { recursive: true });
      fs.writeFileSync(path.join(root, 'packages/daemon/dist/bundle.js'), makeLines(3000));
      fs.writeFileSync(
        path.join(root, 'packages/desktop/src-tauri/src/lib.rs'),
        makeLines(790, 'pub fn ok() {}') +
          '#[cfg(test)]\nmod tests {\n' +
          makeLines(400, '// t') +
          '}\n',
      );

      const res = checkSizeRatchet({ repoRoot: root, baselinePath });
      assert.equal(res.ok, true, formatSizeRatchetReport(res));
      assert.equal(res.totalModules, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks new >800-line production files with explicit split guidance', () => {
    const { root, baselinePath } = makeTempRepo();
    try {
      fs.writeFileSync(path.join(root, 'packages/daemon/src/monolith.ts'), makeLines(805));
      const res = checkSizeRatchet({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      assert.equal(res.violations[0]?.rule, 'exceeds-hard-limit');
      assert.match(formatSizeRatchetReport(res), /How to fix:/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces ratchet growth block, downward tightening, stale removal, and >=30-char splitPlan metadata', () => {
    const { root, baselinePath } = makeTempRepo();
    try {
      fs.writeFileSync(path.join(root, 'packages/daemon/src/grew.ts'), makeLines(910));
      fs.writeFileSync(path.join(root, 'packages/daemon/src/shrank.ts'), makeLines(850));
      fs.writeFileSync(path.join(root, 'packages/daemon/src/resolved.ts'), makeLines(700));
      fs.writeFileSync(path.join(root, 'packages/daemon/src/badmeta.ts'), makeLines(900));

      fs.writeFileSync(
        baselinePath,
        JSON.stringify({
          modules: {
            'packages/daemon/src/grew.ts': {
              owner: '@agent-delegate/daemon',
              lines: 900,
              splitPlan: 'Split into domain reducer and adapter runner modules (<450 lines each).',
            },
            'packages/daemon/src/shrank.ts': {
              owner: '@agent-delegate/daemon',
              lines: 900,
              splitPlan: 'Split into domain reducer and adapter runner modules (<450 lines each).',
            },
            'packages/daemon/src/resolved.ts': {
              owner: '@agent-delegate/daemon',
              lines: 900,
              splitPlan: 'Split into domain reducer and adapter runner modules (<450 lines each).',
            },
            'packages/daemon/src/deleted.ts': {
              owner: '@agent-delegate/daemon',
              lines: 900,
              splitPlan: 'Split into domain reducer and adapter runner modules (<450 lines each).',
            },
            'packages/daemon/src/badmeta.ts': {
              owner: '@agent-delegate/daemon',
              lines: 900,
              splitPlan: 'too short',
            },
          },
        }),
      );

      const res = checkSizeRatchet({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const rules = new Set(res.violations.map((v) => v.rule));
      assert.ok(rules.has('ratchet-regression'));
      assert.ok(rules.has('ratchet-not-tightened'));
      assert.ok(rules.has('stale-resolved-module'));
      assert.ok(rules.has('stale-deleted-module'));
      assert.ok(rules.has('invalid-baseline-metadata'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
