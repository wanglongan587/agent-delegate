import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAllStaticGates } from './run-gates.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = path.resolve(THIS_DIR, '../..');

describe('tooling/checks/run-gates', () => {
  it('orchestrates all static fitness gates and aggregates results accurately', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-run-gates-'));
    try {
      fs.copyFileSync(path.join(REAL_ROOT, '.depcruise.cjs'), path.join(root, '.depcruise.cjs'));
      fs.writeFileSync(
        path.join(root, '.depcruise-baseline.json'),
        JSON.stringify({ violations: [] }),
      );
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
        JSON.stringify({ name: 'test-gates', private: true }),
      );
      fs.mkdirSync(path.join(root, 'packages/contracts/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/contracts/package.json'),
        JSON.stringify({ name: '@agent-delegate/contracts', dependencies: { zod: '^3.25.0' } }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/contracts/tsconfig.build.json'),
        JSON.stringify({ compilerOptions: { lib: ['ES2023'], types: [] } }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/contracts/src/index.ts'),
        'export const VERSION = 1;\n',
      );
      // Empty baselines in synthetic root
      const checksDir = path.join(root, 'tooling/checks');
      fs.mkdirSync(checksDir, { recursive: true });
      fs.writeFileSync(
        path.join(checksDir, 'hygiene-baseline.json'),
        JSON.stringify({
          docAndArtifactExemptions: [],
          legacyNamingExemptions: [],
          distPollutionExemptPackages: [],
          fixCssExemptions: [],
        }),
      );
      fs.writeFileSync(path.join(checksDir, 'size-baseline.json'), JSON.stringify({ modules: {} }));
      fs.writeFileSync(
        path.join(checksDir, 'quality-baseline.json'),
        JSON.stringify({
          eslintExemptions: {},
          stylelintExemptions: {},
          sourceTextTestExemptions: [],
        }),
      );
      fs.writeFileSync(
        path.join(checksDir, 'unused-exports-baseline.json'),
        JSON.stringify({ unusedExports: [] }),
      );
      fs.copyFileSync(
        path.join(THIS_DIR, 'check-zero-baselines.mjs'),
        path.join(checksDir, 'check-zero-baselines.mjs'),
      );

      // Initialize git index so check-repo-hygiene git ls-files works cleanly
      const { execFileSync } = await import('node:child_process');
      const gitEnv = { ...process.env };
      for (const key of [
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_INDEX_FILE',
        'GIT_COMMON_DIR',
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
        'GIT_PREFIX',
        'GIT_SUPER_PREFIX',
      ]) {
        delete gitEnv[key];
      }
      execFileSync('git', ['init', '-q'], { cwd: root, env: gitEnv });
      execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: root, env: gitEnv });
      fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
      fs.writeFileSync(path.join(root, '.agents/environment.json'), '{"pm":"pnpm"}\n');
      fs.writeFileSync(path.join(root, '.gitignore'), '.agents/teamwork/\n.nyc_output/\n');
      execFileSync('git', ['add', '.'], { cwd: root, env: gitEnv, stdio: 'pipe' });

      const sentinelIndex = path.join(root, 'parent-sentinel.index');
      const prevGitIndex = process.env.GIT_INDEX_FILE;
      process.env.GIT_INDEX_FILE = sentinelIndex;
      let res;
      try {
        res = await runAllStaticGates({ repoRoot: root, checksDir });
      } finally {
        if (prevGitIndex === undefined) {
          delete process.env.GIT_INDEX_FILE;
        } else {
          process.env.GIT_INDEX_FILE = prevGitIndex;
        }
      }
      assert.equal(
        fs.existsSync(sentinelIndex),
        false,
        'runAllStaticGates on a synthetic repo must not touch inherited GIT_INDEX_FILE',
      );
      // Note: default baseline paths point to REAL_ROOT baselines, so synthetic repo without legacy baselined files reports stale-exemption violations, proving every gate ran!
      assert.equal(res.steps.length, 7);
      assert.deepEqual(
        res.steps.map((s) => s.name),
        [
          'repo-hygiene',
          'size-ratchet',
          'depcruise',
          'feature-interfaces',
          'unused-exports',
          'code-quality',
          'zero-baselines',
        ],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
