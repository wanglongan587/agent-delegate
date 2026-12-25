import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkDocs,
  computeCurrentAdrLocks,
  formatDocsReport,
} from './check-docs.mjs';

describe('tooling/checks/check-docs', () => {
  it('passes on a clean repo and allows ADR Status updates to Superseded by without body hash failure', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-ok-'));
    try {
      fs.mkdirSync(path.join(root, 'docs/adr'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/contracts/src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });

      fs.writeFileSync(
        path.join(root, 'AGENTS.md'),
        '# Navigation\n\nSee [`createPlan`](./packages/daemon/src/plan.ts) and [Docs](./docs/README.md#1-index).\n',
      );
      fs.writeFileSync(
        path.join(root, 'GLOSSARY.md'),
        '# Domain\n\n**执行计划（Execution Plan）**:\nDAG plan.\n_Avoid_: 批处理脚本\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/contracts/src/index.ts'),
        'export const ExecutionPlanName = "ExecutionPlan";\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/plan.ts'),
        'export function createPlan() { return true; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-initial.md'),
        '# Initial Decision\n\n- **Status**: Accepted\n- **Date**: 2026-03-01\n\nImmutable body text.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0002-next.md'),
        '# Next Decision\n\n- **Status**: Accepted\n- **Date**: 2026-06-01\n\nSuperseding body text.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        '# Docs\n\n## 1. Index\n- [0001](./adr/0001-initial.md)\n- [0002](./adr/0002-next.md)\n',
      );

      const initialLocks = computeCurrentAdrLocks(root);
      const res1 = checkDocs({ repoRoot: root, lockedAdrBodies: initialLocks });
      assert.equal(res1.ok, true, formatDocsReport(res1));

      // Updating 0001 Status -> Superseded by [ADR 0002] MUST remain valid under initialLocks!
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-initial.md'),
        '# Initial Decision\n\n- **Status**: Superseded by [ADR 0002](./0002-next.md)\n- **Date**: 2026-03-01\n\nImmutable body text.\n',
      );
      const res2 = checkDocs({ repoRoot: root, lockedAdrBodies: initialLocks });
      assert.equal(res2.ok, true, formatDocsReport(res2));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('catches dead links/anchors, unindexed docs, deleted code symbols, tampered ADR bodies, and GLOSSARY Avoid terms with fix guidance', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-fail-'));
    try {
      fs.mkdirSync(path.join(root, 'docs/adr'), { recursive: true });
      fs.mkdirSync(path.join(root, 'docs/design'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/contracts/src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });

      fs.writeFileSync(
        path.join(root, 'AGENTS.md'),
        [
          '# Map',
          '- Dead link: [Missing](./docs/no-such-file.md)',
          '- Dead anchor: [Bad Anchor](./docs/README.md#non-existent-heading)',
          '- Dead symbol: [`deletedFunction`](./packages/daemon/src/service.ts)',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'GLOSSARY.md'),
        '# Domain\n\n**执行计划（Execution Plan）**:\n_Avoid_: 批处理脚本\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/contracts/src/bad.ts'),
        '// 禁止使用 批处理脚本 作为领域模型\nexport const X = 1;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/service.ts'),
        'export function survivingFunction() { return 1; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-core.md'),
        '# Core\n\n- **Status**: Accepted\n- **Date**: 2026-03-01\n\nOriginal accepted body.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/design/orphan.md'),
        '# Orphan Design Spec\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        '# Docs\n\n- [0001](./adr/0001-core.md)\n',
      );

      const locks = computeCurrentAdrLocks(root);
      // Silently tamper with Accepted ADR body
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-core.md'),
        '# Core\n\n- **Status**: Accepted\n- **Date**: 2026-03-01\n\nSilently rewritten accepted body!\n',
      );

      const res = checkDocs({ repoRoot: root, lockedAdrBodies: locks });
      assert.equal(res.ok, false);
      const rules = new Set(res.violations.map((v) => v.rule));
      assert.equal(rules.has('dead-internal-link'), true);
      assert.equal(rules.has('dead-heading-anchor'), true);
      assert.equal(rules.has('dead-code-symbol-reference'), true);
      assert.equal(rules.has('unindexed-doc-file'), true);
      assert.equal(rules.has('adr-accepted-body-tampered'), true);
      assert.equal(rules.has('glossary-avoid-term-in-contracts'), true);

      const report = formatDocsReport(res);
      assert.match(report, /How to fix:/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('verifies the live repository passes checkDocs with zero violations', () => {
    const res = checkDocs();
    assert.equal(res.ok, true, formatDocsReport(res));
  });
});
