import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkRepoHygiene, formatHygieneReport } from './check-repo-hygiene.mjs';

function makeCleanSyntheticRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-hygiene-test-'));

  fs.writeFileSync(
    path.join(root, 'pnpm-workspace.yaml'),
    [
      'packages:',
      '  - "packages/*"',
      'onlyBuiltDependencies: []',
      'allowBuilds: {}',
      'dangerouslyAllowAllBuilds: false',
      'ignoredOptionalDependencies:',
      '  - bufferutil',
      '  - utf-8-validate',
      '',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'test-repo', private: true, devDependencies: { typescript: '~5.9.3' } }),
  );
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\n');
  fs.writeFileSync(path.join(root, 'GLOSSARY.md'), '# Glossary\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# Readme\n');

  const sharedDir = path.join(root, 'packages/contracts');
  fs.mkdirSync(path.join(sharedDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(sharedDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(sharedDir, 'package.json'),
    JSON.stringify({ name: '@agent-delegate/contracts', dependencies: { zod: '^3.25.0' } }),
  );
  fs.writeFileSync(
    path.join(sharedDir, 'tsconfig.build.json'),
    JSON.stringify({ compilerOptions: { lib: ['ES2023'], types: [] } }),
  );
  fs.writeFileSync(
    path.join(sharedDir, 'src/index.ts'),
    "import { z } from 'zod';\nexport const PingSchema = z.object({ ok: z.boolean() });\n",
  );
  fs.writeFileSync(path.join(sharedDir, 'dist/index.js'), 'export const PingSchema = {};\n');

  const baselinePath = path.join(root, 'tooling/checks/hygiene-baseline.json');
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(
    baselinePath,
    JSON.stringify({
      docAndArtifactExemptions: [],
      legacyNamingExemptions: [],
      distPollutionExemptPackages: [],
    }),
  );

  const trackedFiles = [
    'AGENTS.md',
    'GLOSSARY.md',
    'README.md',
    'package.json',
    'pnpm-workspace.yaml',
    'packages/contracts/package.json',
    'packages/contracts/tsconfig.build.json',
    'packages/contracts/src/index.ts',
    'tooling/checks/hygiene-baseline.json',
  ];

  return { root, baselinePath, trackedFiles };
}

describe('tooling/checks/check-repo-hygiene', () => {
  it('passes on a clean synthetic workspace and prints OK report', () => {
    const { root, baselinePath, trackedFiles } = makeCleanSyntheticRepo();
    try {
      fs.writeFileSync(path.join(root, '.git-blame-ignore-revs'), '# formatting commits\n');
      const res = checkRepoHygiene({
        repoRoot: root,
        baselinePath,
        trackedFiles: [...trackedFiles, '.git-blame-ignore-revs'],
        checkRuntime: false,
        checkGitIgnore: false,
      });
      assert.equal(res.ok, true, formatHygieneReport(res));
      assert.deepEqual(res.violations, []);
      assert.match(formatHygieneReport(res), /\[check-repo-hygiene\] OK/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects stray root files and directories with explicit fix guidance', () => {
    const { root, baselinePath, trackedFiles } = makeCleanSyntheticRepo();
    try {
      fs.writeFileSync(path.join(root, 'STRANGE-NOTES.txt'), 'temp');
      fs.mkdirSync(path.join(root, 'random-dump'));
      const res = checkRepoHygiene({
        repoRoot: root,
        baselinePath,
        trackedFiles: [...trackedFiles, 'STRANGE-NOTES.txt'],
        checkRuntime: false,
        checkGitIgnore: false,
      });
      assert.equal(res.ok, false);
      const rules = res.violations.map((v) => `${v.rule}:${v.path}`);
      assert.ok(rules.includes('root-allowlist:STRANGE-NOTES.txt'));
      assert.ok(rules.includes('root-allowlist:random-dump'));
      for (const v of res.violations) {
        assert.ok(v.fix && v.fix.length > 15, 'Every violation must provide actionable fix text');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects process reports, evidence screenshots, and >200KB tracked blobs', () => {
    const { root, baselinePath, trackedFiles } = makeCleanSyntheticRepo();
    try {
      fs.mkdirSync(path.join(root, 'docs/design/evidence'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs/AUDIT-REPORT.md'), '# Report');
      fs.writeFileSync(path.join(root, 'docs/design/evidence/shot.png'), 'png');
      fs.writeFileSync(path.join(root, 'docs/huge.json'), 'x'.repeat(210 * 1024));

      const res = checkRepoHygiene({
        repoRoot: root,
        baselinePath,
        trackedFiles: [
          ...trackedFiles,
          'docs/AUDIT-REPORT.md',
          'docs/design/evidence/shot.png',
          'docs/huge.json',
        ],
        checkRuntime: false,
        checkGitIgnore: false,
      });
      assert.equal(res.ok, false);
      const paths = res.violations.map((v) => v.path);
      assert.ok(paths.includes('docs/AUDIT-REPORT.md'));
      assert.ok(paths.includes('docs/design/evidence/shot.png'));
      assert.ok(paths.includes('docs/huge.json'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects milestone/batch filenames and fix-*.css patch stylesheets', () => {
    const { root, baselinePath, trackedFiles } = makeCleanSyntheticRepo();
    try {
      fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/web/src/styles'), { recursive: true });
      fs.writeFileSync(path.join(root, 'packages/daemon/src/m7-routes.ts'), 'export {};');
      fs.writeFileSync(path.join(root, 'packages/web/src/styles/fix-dialog.css'), '.x {}');

      const res = checkRepoHygiene({
        repoRoot: root,
        baselinePath,
        trackedFiles: [
          ...trackedFiles,
          'packages/daemon/src/m7-routes.ts',
          'packages/web/src/styles/fix-dialog.css',
        ],
        checkRuntime: false,
        checkGitIgnore: false,
      });
      assert.equal(res.ok, false);
      assert.ok(
        res.violations.some(
          (v) =>
            v.rule === 'forbidden-milestone-naming' &&
            v.path === 'packages/daemon/src/m7-routes.ts',
        ),
      );
      assert.ok(
        res.violations.some(
          (v) =>
            v.rule === 'forbidden-milestone-naming' &&
            v.path === 'packages/web/src/styles/fix-dialog.css',
        ),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects forbidden native dependencies, .node binaries, contract impurity, and dist test pollution', () => {
    const { root, baselinePath, trackedFiles } = makeCleanSyntheticRepo();
    try {
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name: 'test-repo', private: true, devDependencies: { knip: '^6.0.0' } }),
      );
      fs.mkdirSync(path.join(root, 'node_modules/fake-native'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules/fake-native/addon.node'), 'binary');
      fs.writeFileSync(
        path.join(root, 'packages/contracts/src/bad.ts'),
        "import fs from 'node:fs';\nexport enum BadEnum { A = 1 }\n// 工单\nexport const p = process.pid;\n",
      );
      fs.writeFileSync(path.join(root, 'packages/contracts/dist/index.test.js'), '// leaked test');

      const res = checkRepoHygiene({
        repoRoot: root,
        baselinePath,
        trackedFiles: [...trackedFiles, 'packages/contracts/src/bad.ts'],
        checkRuntime: false,
        checkGitIgnore: false,
      });
      assert.equal(res.ok, false);
      const ruleSet = new Set(res.violations.map((v) => v.rule));
      assert.ok(ruleSet.has('forbidden-package-dep'));
      assert.ok(ruleSet.has('zero-native-addons'));
      assert.ok(ruleSet.has('contract-isomorphic-purity'));
      assert.ok(ruleSet.has('dist-test-pollution'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces ratchet downwards by rejecting stale exemptions in hygiene-baseline.json', () => {
    const { root, baselinePath, trackedFiles } = makeCleanSyntheticRepo();
    try {
      fs.writeFileSync(
        baselinePath,
        JSON.stringify({
          docAndArtifactExemptions: ['DELETED-REPORT.md'],
          legacyNamingExemptions: ['packages/web/src/fix-b99.test.tsx'],
          distPollutionExemptPackages: [],
        }),
      );
      const res = checkRepoHygiene({
        repoRoot: root,
        baselinePath,
        trackedFiles,
        checkRuntime: false,
        checkGitIgnore: false,
      });
      assert.equal(res.ok, false);
      const stale = res.violations.filter((v) => v.rule === 'stale-hygiene-exemption');
      assert.equal(stale.length, 2);
      assert.match(formatHygieneReport(res), /How to fix:/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('verifies the live repository passes checkRepoHygiene with zero violations', () => {
    const res = checkRepoHygiene();
    assert.equal(res.ok, true, formatHygieneReport(res));
  });
});
