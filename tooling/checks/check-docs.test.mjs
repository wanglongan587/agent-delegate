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
        '# Initial Decision\n\n- **Status**: Accepted\n- **Date**: 2026-03-01\n<!-- @symbols: ../../packages/daemon/src/plan.ts#createPlan -->\n\nImmutable body text.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0002-next.md'),
        '# Next Decision\n\n- **Status**: Accepted\n- **Date**: 2026-06-01\n<!-- @symbols: ../../packages/daemon/src/plan.ts#createPlan -->\n\nSuperseding body text.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        '# Docs\n\n## 1. Index\n- [0001](./adr/0001-initial.md)\n- [0002](./adr/0002-next.md)\n',
      );

      const initialLocks = computeCurrentAdrLocks(root);
      const res1 = checkDocs({ repoRoot: root, lockedAdrBodies: initialLocks });
      assert.equal(res1.ok, true, formatDocsReport(res1));

      // Updating 0001 Status -> Superseded by [ADR 0002] (even without @symbols) MUST remain valid under initialLocks!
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

  it('enforces live production @symbols assertions on Accepted ADRs and rejects test/deleted targets', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-adr-syms-'));
    try {
      fs.mkdirSync(path.join(root, 'docs/adr'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });

      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/live.ts'),
        'export function liveFn() { return 1; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/live.test.ts'),
        'export function testOnlyHelper() { return 1; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-missing-symbols.md'),
        '# Missing Symbols\n\n- **Status**: Accepted\n- **Date**: 2026-06-01\n\nNo symbols directive here.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0002-test-symbol.md'),
        '# Test Symbol\n\n- **Status**: Accepted\n- **Date**: 2026-06-01\n<!-- @symbols: ../../packages/daemon/src/live.test.ts#testOnlyHelper -->\n\nPoints to a test file.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0003-dead-symbol.md'),
        '# Dead Symbol\n\n- **Status**: Accepted\n- **Date**: 2026-06-01\n<!-- @symbols: ../../packages/daemon/src/live.ts#deletedFn -->\n\nPoints to a deleted export.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0004-fenced-only.md'),
        '# Fenced Example Only\n\n- **Status**: Accepted\n- **Date**: 2026-06-01\n\n```md\n<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->\n```\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        [
          '# Docs',
          '- [0001](./adr/0001-missing-symbols.md)',
          '- [0002](./adr/0002-test-symbol.md)',
          '- [0003](./adr/0003-dead-symbol.md)',
          '- [0004](./adr/0004-fenced-only.md)',
          '',
        ].join('\n'),
      );

      const locks = computeCurrentAdrLocks(root);
      const res = checkDocs({ repoRoot: root, lockedAdrBodies: locks });
      assert.equal(res.ok, false);

      const byPathRule = new Set(res.violations.map((v) => `${v.path}:${v.rule}`));
      assert.equal(byPathRule.has('docs/adr/0001-missing-symbols.md:adr-missing-live-symbols'), true);
      assert.equal(
        byPathRule.has('docs/adr/0002-test-symbol.md:non-production-symbol-reference'),
        true,
      );
      assert.equal(byPathRule.has('docs/adr/0002-test-symbol.md:adr-missing-live-symbols'), true);
      assert.equal(byPathRule.has('docs/adr/0003-dead-symbol.md:dead-code-symbol-reference'), true);
      assert.equal(byPathRule.has('docs/adr/0003-dead-symbol.md:adr-missing-live-symbols'), true);
      assert.equal(byPathRule.has('docs/adr/0004-fenced-only.md:adr-missing-live-symbols'), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores inline-code @symbols examples, rejects malformed/empty directives & test-dir targets, and accepts bin/*.js entrypoints', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-edge-'));
    try {
      fs.mkdirSync(path.join(root, 'docs/adr'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src/__tests__'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/bin'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/desktop/src-tauri/tests'), { recursive: true });

      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/live.ts'),
        'export const liveFn = () => 1;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/__tests__/helper.ts'),
        'export const helperFn = () => 1;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/desktop/src-tauri/tests/integration.rs'),
        'pub fn rs_test_helper() {}\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/bin/cli.js'),
        'export function cliEntry() {}\n',
      );

      // Guide with inline-code @symbols example must NOT trigger false-positive violations
      fs.writeFileSync(
        path.join(root, 'docs/guide.md'),
        '# Guide\n\nUse `<!-- @symbols: ../../packages/fake/src/example.ts#FakeSym -->` in headers.\n',
      );
      // 0001: Accepted ADR with ONLY inline-code @symbols must NOT bypass adr-missing-live-symbols
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-inline-bypass.md'),
        '# Inline Only\n\n- **Status**: Accepted\n- **Date**: 2026-12-26\n\nMentioned `<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->` in prose.\n',
      );
      // 0002: Accepted ADR with empty/malformed @symbols directive alongside a real one
      fs.writeFileSync(
        path.join(root, 'docs/adr/0002-empty-symbols.md'),
        '# Empty Symbols\n\n- **Status**: Accepted\n- **Date**: 2026-12-26\n<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->\n<!-- @symbols: ../../packages/daemon/src/live.ts# ,   -->\n\nBody.\n',
      );
      // 0003: Accepted ADR pointing into __tests__/ and Rust tests/ directories
      fs.writeFileSync(
        path.join(root, 'docs/adr/0003-test-dirs.md'),
        '# Test Dirs\n\n- **Status**: Accepted\n- **Date**: 2026-12-26\n<!-- @symbols: ../../packages/daemon/src/__tests__/helper.ts#helperFn -->\n<!-- @symbols: ../../packages/desktop/src-tauri/tests/integration.rs#rs_test_helper -->\n\nBody.\n',
      );
      // 0004: Accepted ADR pointing to a live packages/*/bin/*.js production entrypoint (must pass)
      fs.writeFileSync(
        path.join(root, 'docs/adr/0004-bin-entry.md'),
        '# Bin Entry\n\n- **Status**: Accepted\n- **Date**: 2026-12-26\n<!-- @symbols: ../../packages/daemon/bin/cli.js#cliEntry -->\n\nBody.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        [
          '# Docs',
          '- [Guide](./guide.md)',
          '- [0001](./adr/0001-inline-bypass.md)',
          '- [0002](./adr/0002-empty-symbols.md)',
          '- [0003](./adr/0003-test-dirs.md)',
          '- [0004](./adr/0004-bin-entry.md)',
          '',
        ].join('\n'),
      );

      const res = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(res.ok, false);
      const byPathRule = new Set(res.violations.map((v) => `${v.path}:${v.rule}`));
      assert.equal(
        res.violations.some((v) => v.path === 'docs/guide.md'),
        false,
        `guide.md inline-code example must not fail: ${formatDocsReport(res)}`,
      );
      assert.equal(
        byPathRule.has('docs/adr/0001-inline-bypass.md:adr-missing-live-symbols'),
        true,
      );
      assert.equal(
        byPathRule.has('docs/adr/0002-empty-symbols.md:invalid-symbol-directive'),
        true,
      );
      assert.equal(
        byPathRule.has('docs/adr/0003-test-dirs.md:non-production-symbol-reference'),
        true,
      );
      assert.equal(byPathRule.has('docs/adr/0003-test-dirs.md:adr-missing-live-symbols'), true);
      assert.equal(
        res.violations.some((v) => v.path === 'docs/adr/0004-bin-entry.md'),
        false,
        `bin/*.js production entrypoint should pass: ${formatDocsReport(res)}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles Rust comments/mid-file #[cfg(test)], TS destructured/default exports, multiline inline code spans, and strict @symbols syntax', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-hardening-'));
    try {
      fs.mkdirSync(path.join(root, 'docs/adr'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/desktop/src-tauri/src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/bin/sub'), { recursive: true });

      fs.writeFileSync(
        path.join(root, 'packages/desktop/src-tauri/src/lib.rs'),
        [
          '// pub fn ghost_line_comment() {}',
          '/* pub fn ghost_block_comment() {} */',
          '#[cfg(test)]',
          'mod helper_tests {',
          '  pub fn test_only_rs() {}',
          '}',
          'pub fn real_after_cfg_test() {}',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/exports.ts'),
        'export const { foo, bar: baz } = { foo: 1, bar: 2 };\nexport default function mainFn() {}\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/bin/sub/cli.js'),
        'export function nestedBin() {}\n',
      );
      // Multiline inline code span in guide must NOT produce false violations
      fs.writeFileSync(
        path.join(root, 'docs/guide.md'),
        '# Guide\n\nUse `<!-- @symbols:\n../../packages/fake/src/no.ts#Ghost -->` in docs.\n',
      );
      // 0001: valid Rust prod fn after #[cfg(test)], destructured TS exports, default export, nested bin/*.js
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-valid.md'),
        [
          '# Valid',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-26',
          '<!-- @symbols: ../../packages/desktop/src-tauri/src/lib.rs#real_after_cfg_test -->',
          '<!-- @symbols: ../../packages/daemon/src/exports.ts#foo,baz,mainFn,default -->',
          '<!-- @symbols: ../../packages/daemon/bin/sub/cli.js#nestedBin -->',
          '',
          'Body.',
          '',
        ].join('\n'),
      );
      // 0002: commented-out Rust symbols and #[cfg(test)] Rust symbols must fail
      fs.writeFileSync(
        path.join(root, 'docs/adr/0002-rust-ghosts.md'),
        [
          '# Rust Ghosts',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-26',
          '<!-- @symbols: ../../packages/desktop/src-tauri/src/lib.rs#ghost_line_comment,ghost_block_comment,test_only_rs -->',
          '',
          'Body.',
          '',
        ].join('\n'),
      );
      // 0003: trailing comma & space before # must be rejected as malformed consistently
      fs.writeFileSync(
        path.join(root, 'docs/adr/0003-malformed.md'),
        [
          '# Malformed',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-26',
          '<!-- @symbols: ../../packages/daemon/src/exports.ts#foo, -->',
          '<!-- @symbols: ../../packages/daemon/src/exports.ts # baz -->',
          '',
          'Body.',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        '# Docs\n- [Guide](./guide.md)\n- [0001](./adr/0001-valid.md)\n- [0002](./adr/0002-rust-ghosts.md)\n- [0003](./adr/0003-malformed.md)\n',
      );

      const res = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(res.ok, false);
      assert.equal(
        res.violations.some((v) => v.path === 'docs/guide.md' || v.path === 'docs/adr/0001-valid.md'),
        false,
        `guide.md and 0001-valid.md should pass: ${formatDocsReport(res)}`,
      );
      const rustGhostDead = res.violations.filter(
        (v) => v.path === 'docs/adr/0002-rust-ghosts.md' && v.rule === 'dead-code-symbol-reference',
      );
      assert.equal(rustGhostDead.length, 3);
      const malformed = res.violations.filter(
        (v) => v.path === 'docs/adr/0003-malformed.md' && v.rule === 'invalid-symbol-directive',
      );
      assert.equal(malformed.length, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('verifies the live repository passes checkDocs with zero violations', () => {
    const res = checkDocs();
    assert.equal(res.ok, true, formatDocsReport(res));
  });
});
