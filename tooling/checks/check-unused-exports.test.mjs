import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkUnusedExports,
  extractBarePackageName,
  formatUnusedExportsReport,
} from './check-unused-exports.mjs';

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

  it('blocks dead export* barrels, dead TSX components, and feature interface exports with 0 cross-feature prod consumers', () => {
    const { root, baselinePath } = makeTempWorkspace();
    try {
      // Dead export* barrel imported only by a test
      fs.mkdirSync(path.join(root, 'packages/daemon/src/sub'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/sub/real.ts'),
        'export const realFn = () => 1;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/sub/index.ts'),
        "export * from './real.js';\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/sub/real.test.ts'),
        "import { realFn } from './index.js';\nconsole.log(realFn);\n",
      );

      // Web feature barrel & dead TSX component
      const featDir = path.join(root, 'packages/web/src/client/features/demo');
      fs.mkdirSync(featDir, { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/web/package.json'),
        JSON.stringify({ name: '@agent-delegate/web' }),
      );
      fs.writeFileSync(
        path.join(featDir, 'DeadPanel.tsx'),
        'export function DeadPanel() { return null; }\n',
      );
      fs.writeFileSync(
        path.join(featDir, 'DemoView.tsx'),
        'export function DemoView() { return null; }\n',
      );
      fs.writeFileSync(
        path.join(featDir, 'index.ts'),
        "export { DeadPanel } from './DeadPanel.js';\nexport { DemoView } from './DemoView.js';\n",
      );
      fs.writeFileSync(
        path.join(featDir, 'interface.json'),
        JSON.stringify({
          owner: '@agent-delegate/web',
          modules: {
            './index.ts': {
              exports: ['DeadPanel', 'DemoView'],
              purpose: 'Demo feature public view used by app shell.',
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(featDir, 'demo.test.tsx'),
        "import { DeadPanel, DemoView } from './index.js';\nconsole.log(DeadPanel, DemoView);\n",
      );
      fs.mkdirSync(path.join(root, 'packages/web/src/client/app'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/web/src/client/app/App.tsx'),
        "import { DemoView } from '../features/demo/index.js';\nexport const App = () => DemoView;\n",
      );

      const res = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const rules = res.violations.map((v) => `${v.rule}:${v.path}#${v.symbol}`);
      assert.ok(
        rules.some((r) => r.startsWith('dead-reexport-barrel:packages/daemon/src/sub/index.ts#')),
        `Expected dead-reexport-barrel, got ${rules.join(', ')}`,
      );
      assert.ok(
        rules.some((r) => r.includes('unused-tsx-component-export') && r.includes('DeadPanel')),
        `Expected unused-tsx-component-export DeadPanel, got ${rules.join(', ')}`,
      );
      assert.ok(
        rules.some((r) => r.includes('unused-feature-export') && r.includes('DeadPanel')),
        `Expected unused-feature-export DeadPanel, got ${rules.join(', ')}`,
      );
      assert.ok(
        !rules.some((r) => r.includes('DemoView')),
        `DemoView IS consumed by app/App.tsx and must pass, got ${rules.join(', ')}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('extracts scoped and unscoped npm package names while ignoring relative, node:, and subpath specifiers', () => {
    assert.equal(extractBarePackageName('zod'), 'zod');
    assert.equal(extractBarePackageName('zod/v4'), 'zod');
    assert.equal(
      extractBarePackageName('@modelcontextprotocol/sdk/server/mcp.js'),
      '@modelcontextprotocol/sdk',
    );
    assert.equal(extractBarePackageName('./local.js'), null);
    assert.equal(extractBarePackageName('../up.js'), null);
    assert.equal(extractBarePackageName('node:fs'), null);
    assert.equal(extractBarePackageName('#internal'), null);
  });

  it('flags unused and test-only production dependencies while accepting direct, subpath, dynamic, and react-jsx usage', () => {
    const { root, baselinePath } = makeTempWorkspace();
    try {
      fs.writeFileSync(
        path.join(root, 'packages/daemon/package.json'),
        JSON.stringify({
          name: '@agent-delegate/daemon',
          dependencies: {
            '@modelcontextprotocol/sdk': '^1.0.0',
            'dynamic-lib': '^1.0.0',
            'test-only-dep': '^1.0.0',
            'zombie-dep': '^1.0.0',
            zod: '^3.25.0',
          },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/index.ts'),
        [
          "import { z } from 'zod';",
          "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';",
          "export async function load() { return [z, McpServer, await import('dynamic-lib')]; }",
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/index.test.ts'),
        "import 'test-only-dep';\n",
      );

      // Web package using react-jsx without explicit `import React`
      fs.mkdirSync(path.join(root, 'packages/web/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/web/package.json'),
        JSON.stringify({
          name: '@agent-delegate/web',
          dependencies: { react: '^19.0.0' },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/tsconfig.client.json'),
        JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/src/index.tsx'),
        'export function App() { return <div />; }\n',
      );

      const res = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const unusedDeps = res.violations
        .filter((v) => v.rule === 'unused-prod-dependency')
        .map((v) => `${v.path}:${v.symbol}`)
        .sort();
      assert.deepEqual(unusedDeps, [
        'packages/daemon/package.json:test-only-dep',
        'packages/daemon/package.json:zombie-dep',
      ]);
      assert.match(formatUnusedExportsReport(res), /How to fix:/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('excludes package-root configs, __tests__/ helpers, and test-only tsconfigs while recognizing require.resolve and template-literal imports', () => {
    const { root, baselinePath } = makeTempWorkspace();
    try {
      fs.mkdirSync(path.join(root, 'packages/daemon/src/__tests__'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/daemon/package.json'),
        JSON.stringify({
          name: '@agent-delegate/daemon',
          dependencies: {
            'config-only-dep': '^1.0.0',
            'require-resolve-dep': '^1.0.0',
            'template-import-dep': '^1.0.0',
            'test-dir-dep': '^1.0.0',
          },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/eslint.config.mjs'),
        "import cfg from 'config-only-dep'; export default cfg;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/__tests__/helper.ts'),
        "import 'test-dir-dep';\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/index.ts'),
        [
          "export const resolved = require.resolve('require-resolve-dep');",
          'export const load = () => import(`template-import-dep`);',
          '',
        ].join('\n'),
      );

      // Web package with react-jsx ONLY in tsconfig.test.json (and commented out in tsconfig.json) must NOT mask unused react
      fs.mkdirSync(path.join(root, 'packages/web/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/web/package.json'),
        JSON.stringify({
          name: '@agent-delegate/web',
          dependencies: { react: '^19.0.0' },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/tsconfig.json'),
        '{\n  "compilerOptions": {\n    // "jsx": "react-jsx"\n    "jsx": "preserve"\n  }\n}\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/tsconfig.test.json'),
        JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/web/src/index.tsx'),
        'export function App() { return <div />; }\n',
      );

      const res = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const unusedDeps = res.violations
        .filter((v) => v.rule === 'unused-prod-dependency')
        .map((v) => `${v.path}:${v.symbol}`)
        .sort();
      assert.deepEqual(unusedDeps, [
        'packages/daemon/package.json:config-only-dep',
        'packages/daemon/package.json:test-dir-dep',
        'packages/web/package.json:react',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves inherited tsconfig extends for automatic JSX runtime, excludes tsconfig.spec.json, and recognizes import=require & nested bin/*.js', () => {
    const { root, baselinePath } = makeTempWorkspace();
    try {
      // Base tsconfig defines react-jsx; packages/ui inherits it via extends
      fs.writeFileSync(
        path.join(root, 'tsconfig.jsx-base.json'),
        JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      );
      fs.mkdirSync(path.join(root, 'packages/ui/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/ui/package.json'),
        JSON.stringify({ name: '@agent-delegate/ui', dependencies: { react: '^19.0.0' } }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/ui/tsconfig.json'),
        JSON.stringify({ extends: '../../tsconfig.jsx-base.json' }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/ui/src/index.tsx'),
        'export function App() { return <div />; }\n',
      );

      // packages/spec-only has react-jsx ONLY in tsconfig.spec.json -> must still flag unused react
      fs.mkdirSync(path.join(root, 'packages/spec-only/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/spec-only/package.json'),
        JSON.stringify({ name: '@agent-delegate/spec-only', dependencies: { react: '^19.0.0' } }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/spec-only/tsconfig.spec.json'),
        JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/spec-only/src/index.tsx'),
        'export function SpecApp() { return <div />; }\n',
      );

      // packages/daemon uses TS `import x = require(...)` and nested `bin/sub/cli.js`
      fs.mkdirSync(path.join(root, 'packages/daemon/bin/sub'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/daemon/package.json'),
        JSON.stringify({
          name: '@agent-delegate/daemon',
          dependencies: { 'cjs-dep': '^1.0.0', 'nested-bin-dep': '^1.0.0' },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/index.ts'),
        "import cjs = require('cjs-dep');\nexport const value = cjs;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/bin/sub/cli.js'),
        "import 'nested-bin-dep';\n",
      );

      const res = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const unusedDeps = res.violations
        .filter((v) => v.rule === 'unused-prod-dependency')
        .map((v) => `${v.path}:${v.symbol}`)
        .sort();
      assert.deepEqual(unusedDeps, ['packages/spec-only/package.json:react']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('M4: supports createRequire aliases, ignores shadowed require, intersects tsconfig file coverage with prod TSX, scans .cts, and preserves test-kit & import.meta.resolve', () => {
    const { root, baselinePath } = makeTempWorkspace();
    try {
      // 1. Daemon package: createRequire aliases, shadowed require/alias, import.meta.resolve, .cts import=require
      fs.writeFileSync(
        path.join(root, 'packages/daemon/package.json'),
        JSON.stringify({
          name: '@agent-delegate/daemon',
          dependencies: {
            'used-create-req-resolve': '^1.0.0',
            'used-create-req-call': '^1.0.0',
            'used-ns-create-req': '^1.0.0',
            'used-ns-destruct-req': '^1.0.0',
            'used-prop-alias-req': '^1.0.0',
            'used-nonnull-req': '^1.0.0',
            'used-switch-req': '^1.0.0',
            'used-var-after-if-req': '^1.0.0',
            'used-despite-type-import': '^1.0.0',
            'used-inline-create-req': '^1.0.0',
            'used-meta-resolve': '^1.0.0',
            'used-cts-dep': '^1.0.0',
            'shadowed-param-dep': '^1.0.0',
            'shadowed-destruct-dep': '^1.0.0',
            'shadowed-block-dep': '^1.0.0',
            'shadowed-var-dep': '^1.0.0',
            'shadowed-switch-dep': '^1.0.0',
            'shadowed-alias-dep': '^1.0.0',
          },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/index.ts'),
        [
          "import { createRequire } from 'node:module';",
          "import * as mod from 'node:module';",
          "import type { IncomingMessage as require } from 'node:http';",
          'const req = createRequire(import.meta.url);',
          'const nsReq = mod.createRequire(import.meta.url);',
          'const { createRequire: crFromNs } = mod;',
          'const reqFromNs = crFromNs(import.meta.url);',
          'const crProp = mod.createRequire;',
          'const reqFromProp = crProp(import.meta.url);',
          'const reqNonNull = createRequire(import.meta.url)!;',
          "export const p1 = req.resolve('used-create-req-resolve');",
          "export const p2 = req('used-create-req-call');",
          "export const p3 = nsReq.resolve('used-ns-create-req');",
          "export const p3a = reqFromNs.resolve('used-ns-destruct-req');",
          "export const p3c = reqFromProp.resolve('used-prop-alias-req');",
          "export const p3d = reqNonNull.resolve('used-nonnull-req');",
          "export const p3b = createRequire(import.meta.url)('used-inline-create-req');",
          "export const p4 = import.meta.resolve('used-meta-resolve');",
          "export const p5 = require('used-despite-type-import');",
          "export function f(require: (s: string) => unknown) { return require('shadowed-param-dep'); }",
          "export function g({ require }: { require: { resolve: (s: string) => string } }) { return require.resolve('shadowed-destruct-dep'); }",
          "export function h() { const require = (s: string) => s; return require('shadowed-block-dep'); }",
          "export function v(cond: boolean) { if (cond) { var require = (s: string) => s; } return require('shadowed-var-dep'); }",
          "export function sw(x: number) { switch (x) { case 1: const require = (s: string) => s; return require('shadowed-switch-dep'); case 2: const r = createRequire(import.meta.url); return r.resolve('used-switch-req'); } }",
          "export function varAfterIf(cond: boolean) { const m = require('node:module'); if (cond) { var r = m.createRequire(import.meta.url); } return r!.resolve('used-var-after-if-req'); }",
          "export function shadowAlias(req: (s: string) => unknown) { return req('shadowed-alias-dep'); }",
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/cjs-bridge.cts'),
        "import dep = require('used-cts-dep');\nexport const bridged = dep;\n",
      );

      // 2. App package: tsconfig.tests.json and tsconfig.harness.json ONLY include *.test.tsx,
      //    while src/App.tsx is a prod TSX file not covered by any react-jsx config -> must flag jsxImportSource
      fs.mkdirSync(path.join(root, 'packages/app/src'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/app/package.json'),
        JSON.stringify({
          name: '@agent-delegate/app',
          dependencies: {
            'test-jsx-runtime': '^1.0.0',
            'harness-jsx-runtime': '^1.0.0',
          },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/app/tsconfig.tests.json'),
        JSON.stringify({
          compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'test-jsx-runtime' },
          include: ['src/**/*.test.tsx'],
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/app/tsconfig.harness.json'),
        JSON.stringify({
          compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'harness-jsx-runtime' },
          include: ['src/**/*.test.tsx'],
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/app/src/index.tsx'),
        'export function ProdApp() { return null; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/app/src/index.test.tsx'),
        'export function TestApp() { return <div />; }\n',
      );

      // 3. test-kit package: normal harness implementation counts as prod usage, while *.test.ts is excluded
      fs.mkdirSync(path.join(root, 'packages/test-kit/src/fixtures'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/test-kit/package.json'),
        JSON.stringify({
          name: '@agent-delegate/test-kit',
          dependencies: {
            'kit-real-dep': '^1.0.0',
            'kit-test-only-dep': '^1.0.0',
          },
        }),
      );
      fs.writeFileSync(
        path.join(root, 'packages/test-kit/src/fixtures/test-harness.ts'),
        "import 'kit-real-dep';\nexport const ready = true;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/test-kit/src/fixtures/test-harness.test.ts'),
        "import 'kit-test-only-dep';\n",
      );

      const res = checkUnusedExports({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const unusedDeps = res.violations
        .filter((v) => v.rule === 'unused-prod-dependency')
        .map((v) => `${v.path}:${v.symbol}`)
        .sort();
      assert.deepEqual(unusedDeps, [
        'packages/app/package.json:harness-jsx-runtime',
        'packages/app/package.json:test-jsx-runtime',
        'packages/daemon/package.json:shadowed-alias-dep',
        'packages/daemon/package.json:shadowed-block-dep',
        'packages/daemon/package.json:shadowed-destruct-dep',
        'packages/daemon/package.json:shadowed-param-dep',
        'packages/daemon/package.json:shadowed-switch-dep',
        'packages/daemon/package.json:shadowed-var-dep',
        'packages/test-kit/package.json:kit-test-only-dep',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('verifies the live repository passes checkUnusedExports with zero unused production dependencies', () => {
    const res = checkUnusedExports();
    assert.equal(res.ok, true, formatUnusedExportsReport(res));
    assert.ok(res.checkedProdDeps > 0);
  });
});
