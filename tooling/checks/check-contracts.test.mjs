import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkContracts, formatContractsReport } from './check-contracts.mjs';

function createSyntheticContractsWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-contracts-'));
  fs.mkdirSync(path.join(root, 'packages/contracts/dist'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/daemon/src/server'), { recursive: true });

  fs.writeFileSync(
    path.join(root, 'packages/contracts/package.json'),
    JSON.stringify({ name: '@agent-delegate/contracts', version: '0.1.0', type: 'module' }),
  );

  // Import zod/v4 from the workspace node_modules via file URL
  const zodIndexUrl = new URL(
    '../../packages/contracts/node_modules/zod/v4/index.js',
    import.meta.url,
  ).href;
  fs.writeFileSync(
    path.join(root, 'packages/contracts/dist/index.js'),
    [
      `import { z } from ${JSON.stringify(zodIndexUrl)};`,
      `export const PingResponseSchema = z.object({ ok: z.literal(true), ts: z.number().int() });`,
      `export const CreateItemRequestSchema = z.object({ title: z.string().min(1) });`,
      '',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(root, 'packages/daemon/src/server/items-routes.ts'),
    [
      'export function createItemsRoutes() {',
      '  return [',
      "    { method: 'GET', path: '/api/ping', auth: 'daemon_bearer', handler: () => {} },",
      "    { method: 'POST', path: '/api/items/:id', auth: 'daemon_bearer', handler: () => {} },",
      '  ];',
      '}',
      '',
    ].join('\n'),
  );

  return root;
}

describe('tooling/checks/check-contracts', () => {
  it('generates deterministic openapi.snapshot.json and passes when all routes have 2xx + 4xx contract tests', async () => {
    const root = createSyntheticContractsWorkspace();
    try {
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/server/items-routes.test.ts'),
        [
          "import { describe, it } from 'node:test';",
          'const MATRIX = [',
          "  { method: 'GET', route: '/api/ping' },",
          "  { method: 'POST', route: '/api/items/:id' },",
          '];',
          "describe('contracts', () => {",
          "  it('verifies 200 and 401 over fetch', async () => {",
          '    for (const row of MATRIX) {',
          '      const ok = await fetch(row.route);',
          '      if (ok.status !== 200 && ok.status !== 401) throw new Error();',
          '    }',
          '  });',
          '});',
          '',
        ].join('\n'),
      );

      const writeRes = await checkContracts({ repoRoot: root, writeSnapshot: true });
      assert.equal(writeRes.ok, true, formatContractsReport(writeRes));
      assert.equal(writeRes.schemaCount, 2);
      assert.equal(writeRes.routeCount, 2);

      // Re-running without --write verifies zero drift deterministically
      const verifyRes = await checkContracts({ repoRoot: root });
      assert.equal(verifyRes.ok, true, formatContractsReport(verifyRes));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('catches snapshot drift, missing 2xx/4xx route tests, and stale route contract entries with fix guidance', async () => {
    const root = createSyntheticContractsWorkspace();
    try {
      // Only cover GET /api/ping with 200 (missing 4xx on GET /api/ping, missing both 2xx & 4xx on POST /api/items/:id, plus a stale matrix row)
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/server/items-routes.test.ts'),
        [
          "import { it } from 'node:test';",
          "const STALE = [{ method: 'DELETE', route: '/api/obsolete' }];",
          "it('only tests GET /api/ping 200', async () => {",
          "  const res = await fetch('http://127.0.0.1/api/ping');",
          '  if (res.status !== 200) throw new Error(String(STALE.length));',
          '});',
          '',
        ].join('\n'),
      );

      await checkContracts({ repoRoot: root, writeSnapshot: true });
      // Tamper snapshot to trigger drift
      fs.appendFileSync(path.join(root, 'packages/contracts/openapi.snapshot.json'), ' \n');

      const res = await checkContracts({ repoRoot: root });
      assert.equal(res.ok, false);
      const rules = new Set(res.violations.map((v) => v.rule));
      assert.equal(rules.has('openapi-snapshot-drift'), true);
      assert.equal(rules.has('missing-route-4xx-contract'), true);
      assert.equal(rules.has('missing-route-2xx-contract'), true);
      assert.equal(rules.has('stale-route-contract-test'), true);

      const report = formatContractsReport(res);
      assert.match(report, /How to fix:/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
