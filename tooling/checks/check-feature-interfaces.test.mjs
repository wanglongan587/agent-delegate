import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkFeatureInterfaces,
  formatFeatureInterfacesReport,
} from './check-feature-interfaces.mjs';

function makeFeatureFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-feat-iface-'));
  const clientDir = path.join(root, 'packages/web/src/client');
  fs.mkdirSync(path.join(clientDir, 'shared/ui'), { recursive: true });
  fs.mkdirSync(path.join(clientDir, 'features/composer'), { recursive: true });
  fs.mkdirSync(path.join(clientDir, 'features/thread-stream'), { recursive: true });
  fs.mkdirSync(path.join(clientDir, 'app'), { recursive: true });

  fs.writeFileSync(
    path.join(clientDir, 'shared/ui/Button.tsx'),
    'export function Button() { return null; }\n',
  );
  fs.writeFileSync(
    path.join(clientDir, 'features/composer/internal.ts'),
    'export const SECRET_TOKEN = 1;\nexport function PublicComposer() { return null; }\n',
  );
  fs.writeFileSync(
    path.join(clientDir, 'features/composer/index.ts'),
    "export { PublicComposer, SECRET_TOKEN } from './internal.js';\n",
  );
  fs.writeFileSync(
    path.join(clientDir, 'features/composer/interface.json'),
    JSON.stringify({
      owner: '@agent-delegate/web',
      modules: {
        './index.ts': {
          exports: ['PublicComposer'],
          purpose: 'Public message composer widget mounted inside thread stream.',
        },
      },
    }),
  );

  return { root, clientDir };
}

describe('tooling/checks/check-feature-interfaces', () => {
  it('allows named cross-feature imports declared in interface.json and intra-feature private imports', () => {
    const { root, clientDir } = makeFeatureFixture();
    try {
      fs.writeFileSync(
        path.join(clientDir, 'features/thread-stream/StreamView.tsx'),
        "import { PublicComposer } from '../composer/index.js';\nexport const v = PublicComposer;\n",
      );
      fs.writeFileSync(
        path.join(clientDir, 'features/thread-stream/StreamView.test.tsx'),
        "import { SECRET_TOKEN } from '../composer/internal.js';\nexport const t = SECRET_TOKEN;\n",
      );
      const res = checkFeatureInterfaces({ repoRoot: root });
      assert.equal(res.ok, true, formatFeatureInterfacesReport(res));
      assert.equal(res.featureCount, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks undeclared symbol imports, deep private file imports, namespace wildcard imports, and shared -> feature reverse imports', () => {
    const { root, clientDir } = makeFeatureFixture();
    try {
      fs.writeFileSync(
        path.join(clientDir, 'features/thread-stream/Bad1.tsx'),
        "import { SECRET_TOKEN } from '../composer/index.js';\nexport const a = SECRET_TOKEN;\n",
      );
      fs.writeFileSync(
        path.join(clientDir, 'features/thread-stream/Bad2.tsx'),
        "import { PublicComposer } from '../composer/internal.js';\nexport const b = PublicComposer;\n",
      );
      fs.writeFileSync(
        path.join(clientDir, 'features/thread-stream/Bad3.tsx'),
        "import * as ComposerNS from '../composer/index.js';\nexport const c = ComposerNS;\n",
      );
      fs.writeFileSync(
        path.join(clientDir, 'shared/ui/BadShared.tsx'),
        "import { PublicComposer } from '../../features/composer/index.js';\nexport const d = PublicComposer;\n",
      );

      const res = checkFeatureInterfaces({ repoRoot: root });
      assert.equal(res.ok, false);
      const rules = new Set(res.violations.map((v) => v.rule));
      assert.ok(rules.has('private-feature-symbol'));
      assert.ok(rules.has('private-feature-module'));
      assert.ok(rules.has('wildcard-feature-import'));
      assert.ok(rules.has('shared-reverse-dependency'));
      assert.match(formatFeatureInterfacesReport(res), /How to fix:/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
