import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkUnusedExports, formatUnusedExportsReport } from './check-unused-exports.mjs';

function makeTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-unused-exports-'));
  fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'packages/daemon/package.json'),
    JSON.stringify({ name: '@agent-delegate/daemon' }),
  );
  const baselinePath = path.join(root, 'unused-exports-baseline.json');
  fs.writeFileSync(baselinePath, JSON.stringify({ unusedExports: [] }));
  return { root, baselinePath };
}

describe('tooling/checks/check-unused-exports', () => {
  it('passes when internal exports are imported or re-exported from package index.ts', () => {
    const { root, baselinePath } = makeTempWorkspace();
    try {
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/helper.ts'),
        'export function usedFn() { return 1; }\nexport type UsedType = { a: number };\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/public-sub.ts'),
        'export const PUBLIC_CONST = 42;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/consumer.ts'),
        "import { usedFn, type UsedType } from './helper.js';\nexport function run(): UsedType { return { a: usedFn() }; }\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/index.ts'),
        "export { run } from './consumer.js';\nexport * from './public-sub.js';\n",
      );

      const res = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(res.ok, true, formatUnusedExportsReport(res));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags dead cross-file exports with fix guidance and enforces ratchet on stale baseline entries', () => {
    const { root, baselinePath } = makeTempWorkspace();
    try {
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/orphan-export.ts'),
        'export function deadHelper() { return 0; }\nexport function usedHelper() { return 1; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/index.ts'),
        "import { usedHelper } from './orphan-export.js';\nexport const v = usedHelper();\n",
      );

      const failRes = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.violations.length, 1);
      assert.equal(failRes.violations[0]?.rule, 'unused-export');
      assert.equal(failRes.violations[0]?.symbol, 'deadHelper');
      assert.match(formatUnusedExportsReport(failRes), /How to fix:/);

      // Stale baseline entry must also fail
      fs.writeFileSync(
        baselinePath,
        JSON.stringify({
          unusedExports: [
            'packages/daemon/src/orphan-export.ts#deadHelper',
            'packages/daemon/src/orphan-export.ts#usedHelper',
          ],
        }),
      );
      const staleRes = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(staleRes.ok, false);
      assert.equal(staleRes.violations[0]?.rule, 'stale-unused-export-exemption');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
