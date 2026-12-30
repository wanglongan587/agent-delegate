import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkDocs,
  collectExportedSymbolsFromCode,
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
      fs.writeFileSync(path.join(root, 'docs/design/orphan.md'), '# Orphan Design Spec\n');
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
      assert.equal(
        byPathRule.has('docs/adr/0001-missing-symbols.md:adr-missing-live-symbols'),
        true,
      );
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
      assert.equal(byPathRule.has('docs/adr/0001-inline-bypass.md:adr-missing-live-symbols'), true);
      assert.equal(byPathRule.has('docs/adr/0002-empty-symbols.md:invalid-symbol-directive'), true);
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
          '<!-- @symbols: ../../packages/daemon/src/exports.ts#foo,baz,default -->',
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
        res.violations.some(
          (v) => v.path === 'docs/guide.md' || v.path === 'docs/adr/0001-valid.md',
        ),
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

  it('B3: strips Rust #[cfg(all(test,...))], #[test], stacked/nested/inner test attrs while preserving #[cfg(not(test))] and #[cfg(any(test, windows))]', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-b3-rust-'));
    try {
      fs.mkdirSync(path.join(root, 'docs/adr'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/desktop/src-tauri/src'), { recursive: true });

      const rsPath = path.join(root, 'packages/desktop/src-tauri/src/lib.rs');
      fs.writeFileSync(
        rsPath,
        [
          '#[cfg(all(test, windows))]',
          'pub fn Leak() {}',
          '',
          '#[test]',
          'pub fn Unit() {}',
          '',
          '#[tokio::test(flavor = "current_thread")]',
          'pub async fn AsyncUnit() {}',
          '',
          '#[allow(dead_code)]',
          '#[cfg(all(windows, any(test, all(test, unix))))]',
          'pub fn StackedLeak() {}',
          '',
          '#[cfg(test)]',
          'pub fn ArrLeak() -> [u8; 4] { pub fn NestedLeak() {} [0; 4] }',
          '',
          'pub mod inner_test_mod {',
          '  #![cfg(test)]',
          '  pub fn InnerLeak() {}',
          '}',
          '',
          'pub fn inner_cfg_fn() {',
          '  #![cfg(all(test, windows))]',
          '  let _ = 1;',
          '}',
          '',
          '#[::tokio::test]',
          'pub async fn LeadingColonAsyncUnit() {}',
          '',
          '#[::core::prelude::v1::test]',
          'pub fn LeadingColonCoreUnit() {}',
          '',
          '#[core::cfg(all(test, windows))]',
          'pub fn CoreCfgLeak() {}',
          '',
          '#[cfg(not(test))]',
          'pub const unsafe fn ProdConstUnsafe() -> usize { 1 }',
          '',
          '#[cfg(not(test))]',
          'pub extern "C" fn ProdExternC() {}',
          '',
          '#[cfg(not(test))]',
          'pub fn ProdNotTest() {}',
          '',
          '#[cfg(any(test, windows))]',
          'pub fn ProdAnyTestWindows() {}',
          '',
          '#[cfg(all(not(test), windows))]',
          'pub fn ProdAllNotTestWindows() {}',
          '',
          '#[cfg_attr(test, allow(dead_code))]',
          'pub fn ProdCfgAttr() {}',
          '',
          '// #[cfg(test)]',
          'pub fn ProdAfterCommentedCfg() {',
          '  let _ = "#[cfg(test)]";',
          '  let _ = r#"pub fn RawLiteralGhost() {}"#;',
          '}',
          '',
          'pub fn ProdAfterTestMod() {}',
          '',
        ].join('\n'),
      );

      const exported = collectExportedSymbolsFromCode(rsPath);
      for (const forbidden of [
        'Leak',
        'Unit',
        'AsyncUnit',
        'StackedLeak',
        'ArrLeak',
        'NestedLeak',
        'inner_test_mod',
        'InnerLeak',
        'inner_cfg_fn',
        'LeadingColonAsyncUnit',
        'LeadingColonCoreUnit',
        'CoreCfgLeak',
        'unsafe',
        'RawLiteralGhost',
      ]) {
        assert.equal(
          exported.has(forbidden),
          false,
          `Test-only Rust symbol "${forbidden}" must not leak`,
        );
      }
      for (const expected of [
        'ProdConstUnsafe',
        'ProdExternC',
        'ProdNotTest',
        'ProdAnyTestWindows',
        'ProdAllNotTestWindows',
        'ProdCfgAttr',
        'ProdAfterCommentedCfg',
        'ProdAfterTestMod',
      ]) {
        assert.equal(
          exported.has(expected),
          true,
          `Production Rust symbol "${expected}" must be recognized`,
        );
      }

      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-rust-leak.md'),
        [
          '# Rust Leak',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '<!-- @symbols: ../../packages/desktop/src-tauri/src/lib.rs#Leak,Unit -->',
          '',
          'Body.',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0002-rust-prod.md'),
        [
          '# Rust Prod',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '<!-- @symbols: ../../packages/desktop/src-tauri/src/lib.rs#ProdNotTest,ProdAnyTestWindows,ProdAfterTestMod -->',
          '',
          'Body.',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        '# Docs\n- [0001](./adr/0001-rust-leak.md)\n- [0002](./adr/0002-rust-prod.md)\n',
      );

      const res = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(res.ok, false);
      const leakViolations = res.violations.filter((v) => v.path === 'docs/adr/0001-rust-leak.md');
      assert.equal(
        leakViolations.some((v) => v.rule === 'adr-missing-live-symbols'),
        true,
        'Accepted ADR referencing only test-only Rust symbols must fail adr-missing-live-symbols',
      );
      assert.equal(leakViolations.filter((v) => v.rule === 'dead-code-symbol-reference').length, 2);
      assert.equal(
        res.violations.some((v) => v.path === 'docs/adr/0002-rust-prod.md'),
        false,
        `Valid production Rust symbols must pass: ${formatDocsReport(res)}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('B4 & M3 & Minor-1: excludes indented/multi-backtick/cross-line code examples, unifies ADR directive & body-hash parsing, and rejects Accepted_v2', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-b4-m3-'));
    try {
      fs.mkdirSync(path.join(root, 'docs/adr'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src'), { recursive: true });

      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/live.ts'),
        'export function liveFn() { return 1; }\nexport function secondFn() { return 2; }\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/guide.md'),
        [
          '# Guide',
          '',
          '## Section One',
          '',
          'Indented example:',
          '',
          '    <!-- @symbols: ../../packages/fake/src/nope.ts#Ghost -->',
          '',
          'Single-backtick span containing triple backticks: `prefix ``` <!-- @symbols: ../../packages/fake/src/nope.ts#Ghost2 -->`.',
          '',
          'Double-backtick cross-line span: ``prefix `inner` ```',
          '<!-- @symbols: ../../packages/fake/src/nope.ts#Ghost3 -->``.',
          '',
          '> ~~~html',
          '> <!-- @symbols: ../../packages/fake/src/nope.ts#Ghost4 -->',
          '> ~~~',
          '',
          '>     <!-- @symbols: ../../packages/fake/src/nope.ts#Ghost5 -->',
          '',
          'Escaped backtick \\` must not swallow normal links: [`liveFn`](../packages/daemon/src/live.ts) and [Section One](#section-one) and `ok`.',
          '',
        ].join('\n'),
      );
      // 0001: 4-space indented @symbols example only -> must report adr-missing-live-symbols
      fs.writeFileSync(
        path.join(root, 'docs/adr/0001-indented-example.md'),
        [
          '# Indented Example',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '',
          '    <!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->',
          '',
        ].join('\n'),
      );
      // 0002: single-backtick inline code containing ``` + @symbols -> must report adr-missing-live-symbols
      fs.writeFileSync(
        path.join(root, 'docs/adr/0002-backtick-trick.md'),
        [
          '# Backtick Trick',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '',
          'See `foo ``` <!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->` in prose.',
          '',
        ].join('\n'),
      );
      // 0003: valid standalone directive, locked body
      const validAdrPath = path.join(root, 'docs/adr/0003-locked-valid.md');
      fs.writeFileSync(
        validAdrPath,
        [
          '# Locked Valid',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->',
          '',
          'Immutable decision body.',
          '',
        ].join('\n'),
      );
      // 0004: illegal status Accepted_v2 must be rejected as adr-invalid-status
      fs.writeFileSync(
        path.join(root, 'docs/adr/0004-bad-status.md'),
        '# Bad Status\n\n- **Status**: Accepted_v2\n- **Date**: 2026-12-27\n\nBody.\n',
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        [
          '# Docs',
          '- [Guide](./guide.md)',
          '- [0001](./adr/0001-indented-example.md)',
          '- [0002](./adr/0002-backtick-trick.md)',
          '- [0003](./adr/0003-locked-valid.md)',
          '- [0004](./adr/0004-bad-status.md)',
          '',
        ].join('\n'),
      );

      const locks = computeCurrentAdrLocks(root);
      const res1 = checkDocs({ repoRoot: root, lockedAdrBodies: locks });
      assert.equal(res1.ok, false);
      assert.equal(
        res1.violations.some((v) => v.path === 'docs/guide.md'),
        false,
        `guide.md code examples and normal links should pass: ${formatDocsReport(res1)}`,
      );
      const byPathRule1 = new Set(res1.violations.map((v) => `${v.path}:${v.rule}`));
      assert.equal(
        byPathRule1.has('docs/adr/0001-indented-example.md:adr-missing-live-symbols'),
        true,
      );
      assert.equal(
        byPathRule1.has('docs/adr/0002-backtick-trick.md:adr-missing-live-symbols'),
        true,
      );
      assert.equal(
        res1.violations.some((v) => v.path === 'docs/adr/0003-locked-valid.md'),
        false,
      );
      assert.equal(byPathRule1.has('docs/adr/0004-bad-status.md:adr-invalid-status'), true);

      // Adding another valid standalone @symbols directive in header must NOT tamper locked body hash
      fs.writeFileSync(
        validAdrPath,
        [
          '# Locked Valid',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->',
          '<!-- @symbols: ../../packages/daemon/src/live.ts#secondFn -->',
          '',
          'Immutable decision body.',
          '',
        ].join('\n'),
      );
      const resValidMeta = checkDocs({ repoRoot: root, lockedAdrBodies: locks });
      assert.equal(
        resValidMeta.violations.some((v) => v.path === 'docs/adr/0003-locked-valid.md'),
        false,
        `Valid standalone header directive must not alter body hash: ${formatDocsReport(resValidMeta)}`,
      );

      // Multiline @symbols directive must fail BOTH directive validation AND body lock (no drift)
      fs.writeFileSync(
        validAdrPath,
        [
          '# Locked Valid',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '<!-- @symbols:',
          '../../packages/daemon/src/live.ts#liveFn -->',
          '',
          'Immutable decision body.',
          '',
        ].join('\n'),
      );
      const resMultiline = checkDocs({ repoRoot: root, lockedAdrBodies: locks });
      const multiRules = new Set(
        resMultiline.violations
          .filter((v) => v.path === 'docs/adr/0003-locked-valid.md')
          .map((v) => v.rule),
      );
      assert.equal(multiRules.has('invalid-symbol-directive'), true);
      assert.equal(multiRules.has('adr-missing-live-symbols'), true);
      assert.equal(multiRules.has('adr-accepted-body-tampered'), true);

      // Multiple directives on a single line must fail BOTH directive validation AND body lock
      fs.writeFileSync(
        validAdrPath,
        [
          '# Locked Valid',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn --> <!-- @symbols: ../../packages/daemon/src/live.ts#secondFn -->',
          '',
          'Immutable decision body.',
          '',
        ].join('\n'),
      );
      const resMultiOnLine = checkDocs({ repoRoot: root, lockedAdrBodies: locks });
      const lineRules = new Set(
        resMultiOnLine.violations
          .filter((v) => v.path === 'docs/adr/0003-locked-valid.md')
          .map((v) => v.rule),
      );
      assert.equal(lineRules.has('invalid-symbol-directive'), true);
      assert.equal(lineRules.has('adr-missing-live-symbols'), true);
      assert.equal(lineRules.has('adr-accepted-body-tampered'), true);

      // Trailing inline code on the same line as @symbols must fail BOTH directive validation AND body lock (no masking-to-space drift)
      fs.writeFileSync(
        validAdrPath,
        [
          '# Locked Valid',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn --> `trailing`',
          '',
          'Immutable decision body.',
          '',
        ].join('\n'),
      );
      const resTrailingCode = checkDocs({ repoRoot: root, lockedAdrBodies: locks });
      const trailingRules = new Set(
        resTrailingCode.violations
          .filter((v) => v.path === 'docs/adr/0003-locked-valid.md')
          .map((v) => v.rule),
      );
      assert.equal(trailingRules.has('invalid-symbol-directive'), true);
      assert.equal(trailingRules.has('adr-missing-live-symbols'), true);
      assert.equal(trailingRules.has('adr-accepted-body-tampered'), true);

      // Escaped backtick before a real directive must NOT swallow it, and fenced Status must NOT spoof missing header metadata
      fs.writeFileSync(
        path.join(root, 'docs/adr/0005-escaped-tick-and-fenced-meta.md'),
        [
          '# Fenced Meta',
          '',
          '- **Date**: 2026-12-27',
          '',
          '```markdown',
          '- **Status**: Proposed',
          '```',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'docs/adr/0006-escaped-tick-live.md'),
        [
          '# Escaped Tick Live',
          '',
          '- **Status**: Accepted',
          '- **Date**: 2026-12-27',
          '',
          'Use \\` literal backtick then `code`:',
          '<!-- @symbols: ../../packages/daemon/src/live.ts#liveFn -->',
          'and `tail`.',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'docs/README.md'),
        [
          '# Docs',
          '- [Guide](./guide.md)',
          '- [0001](./adr/0001-indented-example.md)',
          '- [0002](./adr/0002-backtick-trick.md)',
          '- [0003](./adr/0003-locked-valid.md)',
          '- [0004](./adr/0004-bad-status.md)',
          '- [0005](./adr/0005-escaped-tick-and-fenced-meta.md)',
          '- [0006](./adr/0006-escaped-tick-live.md)',
          '',
        ].join('\n'),
      );
      const resEdge = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(
        resEdge.violations.some(
          (v) =>
            v.path === 'docs/adr/0005-escaped-tick-and-fenced-meta.md' &&
            v.rule === 'adr-missing-metadata',
        ),
        true,
        'Fenced code block must not satisfy missing ADR Status header metadata',
      );
      assert.equal(
        resEdge.violations.some((v) => v.path === 'docs/adr/0006-escaped-tick-live.md'),
        false,
        `Escaped backtick must not swallow standalone @symbols directive: ${formatDocsReport(resEdge)}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('B5: enforces exact TS default export and export * re-export semantics including destructuring and cycles', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-b5-ts-'));
    try {
      const srcDir = path.join(root, 'packages/daemon/src');
      fs.mkdirSync(srcDir, { recursive: true });

      fs.writeFileSync(path.join(srcDir, 'a.ts'), 'export default function Local() {}\n');
      fs.writeFileSync(path.join(srcDir, 'anon.ts'), 'export default function () {}\n');
      fs.writeFileSync(path.join(srcDir, 'cls.ts'), 'export default class DefaultCls {}\n');
      fs.writeFileSync(
        path.join(srcDir, 'named.ts'),
        [
          'export function NamedFn() {}',
          'export const { objA, objB: renamedB } = { objA: 1, objB: 2 };',
          'export const [arrFirst, , arrThird] = [1, 2, 3];',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(path.join(srcDir, 'mod.ts'), "export * from './a.js';\n");
      fs.writeFileSync(
        path.join(srcDir, 'star-mixed.ts'),
        "export * from './a.js';\nexport * from './named.js';\n",
      );
      fs.writeFileSync(path.join(srcDir, 're-default.ts'), "export { default } from './a.js';\n");
      fs.writeFileSync(
        path.join(srcDir, 'alias-default.ts'),
        "export { default as Foo } from './a.js';\n",
      );
      fs.writeFileSync(
        path.join(srcDir, 'cyc-a.ts'),
        "export * from './cyc-b.js';\nexport const CycA = 1;\n",
      );
      fs.writeFileSync(
        path.join(srcDir, 'cyc-b.ts'),
        "export * from './cyc-a.js';\nexport const CycB = 2;\n",
      );

      assert.deepEqual([...collectExportedSymbolsFromCode(path.join(srcDir, 'a.ts'))].sort(), [
        'default',
      ]);
      assert.deepEqual([...collectExportedSymbolsFromCode(path.join(srcDir, 'anon.ts'))].sort(), [
        'default',
      ]);
      assert.deepEqual([...collectExportedSymbolsFromCode(path.join(srcDir, 'cls.ts'))].sort(), [
        'default',
      ]);
      assert.deepEqual([...collectExportedSymbolsFromCode(path.join(srcDir, 'mod.ts'))].sort(), []);
      assert.deepEqual(
        [...collectExportedSymbolsFromCode(path.join(srcDir, 'star-mixed.ts'))].sort(),
        ['NamedFn', 'arrFirst', 'arrThird', 'objA', 'renamedB'],
      );
      assert.deepEqual(
        [...collectExportedSymbolsFromCode(path.join(srcDir, 're-default.ts'))].sort(),
        ['default'],
      );
      assert.deepEqual(
        [...collectExportedSymbolsFromCode(path.join(srcDir, 'alias-default.ts'))].sort(),
        ['Foo'],
      );
      assert.deepEqual([...collectExportedSymbolsFromCode(path.join(srcDir, 'cyc-a.ts'))].sort(), [
        'CycA',
        'CycB',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces module README boundary card rules and ARCHITECTURE.md <-> .depcruise.cjs consistency', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-arch-'));
    try {
      fs.mkdirSync(path.join(root, 'packages/daemon/src/domain/plan'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/daemon/src/adapters/bus'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/web/src/client/shared'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/web/src/client/features/plan-dag'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(root, 'packages/test-kit/src'), { recursive: true });

      fs.writeFileSync(
        path.join(root, 'packages/daemon/src/domain/plan/mod.ts'),
        'export const planReady = true;\n',
      );
      fs.writeFileSync(
        path.join(root, 'packages/daemon/README.md'),
        [
          '# daemon',
          '<!-- @symbols: ./src/domain/plan/mod.ts#planReady -->',
          '## 职责',
          '- Core daemon.',
          '## 非职责',
          '- No UI.',
          '## 核心不变量',
          '- Pure domain.',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(root, 'packages/test-kit/README.md'),
        '# test-kit\n## 职责\n- Helpers.\n## 非职责\n- No prod.\n## 核心不变量\n- devOnly.\n',
      );
      fs.writeFileSync(
        path.join(root, 'ARCHITECTURE.md'),
        'Layers: `domain/`, `adapters/`, `bus/`, `shared/`, `features/`, `plan-dag`.\n',
      );
      fs.writeFileSync(
        path.join(root, '.depcruise.cjs'),
        `module.exports = { forbidden: [{ from: { path: 'domain|adapters|shared|features' }, to: { path: 'domain' } }] };\n`,
      );

      const okRes = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(okRes.ok, true, formatDocsReport(okRes));

      // Trigger oversized README, missing sections, missing @symbols, and ARCHITECTURE/.depcruise drift
      fs.writeFileSync(
        path.join(root, 'packages/daemon/README.md'),
        `${Array.from({ length: 62 }, (_, i) => `line ${i + 1}`).join('\n')}\n`,
      );
      fs.mkdirSync(path.join(root, 'packages/daemon/src/mystery'), { recursive: true });
      fs.mkdirSync(path.join(root, 'packages/web/src/client/features/unlisted-slice'), {
        recursive: true,
      });

      const failRes = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(failRes.ok, false);
      const rules = new Set(failRes.violations.map((v) => v.rule));
      assert.equal(rules.has('module-readme-line-budget'), true);
      assert.equal(rules.has('module-readme-missing-sections'), true);
      assert.equal(rules.has('module-readme-missing-live-symbols'), true);
      assert.equal(rules.has('architecture-depcruise-drift'), true);
      assert.match(formatDocsReport(failRes), /mystery/);
      assert.match(formatDocsReport(failRes), /unlisted-slice/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces LESSONS.md <= 100 line budget with actionable fix guidance', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-check-docs-lessons-'));
    try {
      fs.writeFileSync(
        path.join(root, 'LESSONS.md'),
        `${Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n')}\n`,
      );
      const okRes = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(okRes.ok, true, formatDocsReport(okRes));

      fs.writeFileSync(
        path.join(root, 'LESSONS.md'),
        `${Array.from({ length: 101 }, (_, i) => `line ${i + 1}`).join('\n')}\n`,
      );
      const failRes = checkDocs({ repoRoot: root, adrLockPath: null });
      assert.equal(failRes.ok, false);
      assert.equal(
        failRes.violations.some(
          (v) => v.path === 'LESSONS.md' && v.rule === 'lessons-md-line-budget',
        ),
        true,
      );
      assert.match(formatDocsReport(failRes), /How to fix:/);
      assert.match(formatDocsReport(failRes), /tooling\/checks\//);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('verifies the live repository passes checkDocs with zero violations', () => {
    const res = checkDocs();
    assert.equal(res.ok, true, formatDocsReport(res));
  });
});
