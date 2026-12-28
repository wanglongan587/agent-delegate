import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDepcruise, formatDepcruiseReport } from './check-depcruise.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REAL_CONFIG_PATH = path.resolve(THIS_DIR, '../../.depcruise.cjs');

function makeTempDepRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-depcruise-test-'));
  fs.copyFileSync(REAL_CONFIG_PATH, path.join(root, '.depcruise.cjs'));
  fs.mkdirSync(path.join(root, 'packages/daemon/src/domain'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages/daemon/src/transport'), { recursive: true });
  const baselinePath = path.join(root, '.depcruise-baseline.json');
  fs.writeFileSync(baselinePath, JSON.stringify({ violations: [] }));
  return { root, baselinePath };
}

describe('tooling/checks/check-depcruise', () => {
  it('passes on a clean acyclic hexagonal dependency graph', async () => {
    const { root, baselinePath } = makeTempDepRepo();
    try {
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/domain/plan.ts'),
        'export interface Plan { id: string }\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/transport/routes.ts'),
        "import type { Plan } from '../domain/plan.js';\nexport const p: Plan = { id: '1' };\n",
      );

      const res = await checkDepcruise({ repoRoot: root, baselinePath });
      assert.equal(res.ok, true, formatDepcruiseReport(res));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks circular dependencies, domain -> transport reverse imports, and stale baseline entries with fix guidance', async () => {
    const { root, baselinePath } = makeTempDepRepo();
    try {
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/domain/a.ts'),
        "import { b } from '../transport/b.js';\nexport const a = () => b();\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/transport/b.ts'),
        "import { a } from '../domain/a.js';\nexport const b = () => a();\n",
      );

      const failRes = await checkDepcruise({ repoRoot: root, baselinePath });
      assert.equal(failRes.ok, false);
      const rules = new Set(failRes.violations.map((v) => v.rule));
      assert.ok(rules.has('no-circular'));
      assert.ok(rules.has('daemon-domain-pure-zero-io'));
      assert.match(formatDepcruiseReport(failRes), /How to fix:/);

      // Stale baseline entry must also fail
      fs.writeFileSync(
        baselinePath,
        JSON.stringify({
          violations: [...failRes.detectedFingerprints, 'no-circular::stale/a.ts::stale/b.ts'],
        }),
      );
      const staleRes = await checkDepcruise({ repoRoot: root, baselinePath });
      assert.equal(staleRes.ok, false);
      assert.equal(staleRes.violations[0]?.rule, 'stale-depcruise-exemption');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks contracts Node built-ins, domain Node I/O, composition -> cli, and cli -> transport imports', async () => {
    const { root, baselinePath } = makeTempDepRepo();
    try {
      fs.mkdirSync(path.join(root, 'packages/contracts/src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src/composition'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src/cli'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/contracts/src/bad.ts'),
        "import fs from 'node:fs';\nexport const x = fs.existsSync;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/domain/io.ts'),
        "import cp from 'node:child_process';\nexport const y = cp.spawn;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/composition/comp.ts'),
        "import { cliFn } from '../cli/entry.js';\nexport const z = cliFn;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/cli/entry.ts'),
        "import { t } from '../transport/http.js';\nexport const cliFn = () => t;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/transport/http.ts'),
        'export const t = 1;\n',
      );

      const res = await checkDepcruise({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const rules = new Set(res.violations.map((v) => v.rule));
      assert.ok(rules.has('contracts-no-node-builtins'), `rules=${[...rules].join(',')}`);
      assert.ok(rules.has('daemon-domain-no-node-io'), `rules=${[...rules].join(',')}`);
      assert.ok(rules.has('daemon-composition-no-cli'), `rules=${[...rules].join(',')}`);
      assert.ok(rules.has('daemon-cli-direction'), `rules=${[...rules].join(',')}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks Node I/O in ports/ and application/ as well as subprocess config helpers in application/', async () => {
    const { root, baselinePath } = makeTempDepRepo();
    try {
      fs.mkdirSync(path.join(root, 'packages/daemon/src/ports'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src/application'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src/config'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/ports/http-port.ts'),
        "import type { IncomingMessage } from 'node:http';\nexport type Req = IncomingMessage;\n",
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/config/probe-runner.ts'),
        'export const runProbe = () => 0;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/application/bad-io.ts'),
        "import fs from 'node:fs';\nimport { runProbe } from '../config/probe-runner.js';\nexport const bad = () => [fs.existsSync('x'), runProbe()];\n",
      );

      const res = await checkDepcruise({ repoRoot: root, baselinePath });
      assert.equal(res.ok, false);
      const rules = new Set(res.violations.map((v) => v.rule));
      assert.ok(rules.has('daemon-ports-no-node-io'), `rules=${[...rules].join(',')}`);
      assert.ok(rules.has('daemon-application-no-node-io'), `rules=${[...rules].join(',')}`);
      assert.ok(rules.has('daemon-application-no-process-config'), `rules=${[...rules].join(',')}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
