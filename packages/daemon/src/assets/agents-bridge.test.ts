import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  AGENTS_BRIDGE_END,
  AGENTS_BRIDGE_START,
  MEMORY_MANAGED_END,
  MEMORY_MANAGED_START,
  fromCursorMdc,
  hasManagedMemoryBlock,
  injectAgentsMdBridge,
  insertAgentsMdBridgeText,
  inspectMemoryGuardrails,
  mergeManagedMemoryBlockText,
  toCursorMdc,
} from './agents-bridge.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('agents-bridge', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTempDir('ad-agents-bridge-');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('idempotently injects fenced @AGENTS.md bridge without duplicating', () => {
    const claudeMdPath = path.join(tmpDir, 'CLAUDE.md');
    fs.writeFileSync(claudeMdPath, '# Project Rules\nFollow strict TS.\n', 'utf8');

    const first = injectAgentsMdBridge('claude-code', claudeMdPath);
    assert.equal(first.changed, true);
    assert.ok(first.content.includes(AGENTS_BRIDGE_START));
    assert.ok(first.content.includes('@AGENTS.md'));
    assert.ok(first.content.includes(AGENTS_BRIDGE_END));
    assert.equal(fs.readFileSync(claudeMdPath, 'utf8'), first.content);

    // Second injection is a no-op
    const second = injectAgentsMdBridge('claude-code', claudeMdPath);
    assert.equal(second.changed, false);
    assert.equal(second.content, first.content);
    assert.equal(second.content.match(/@AGENTS\.md/g)?.length, 1);

    // External @AGENTS.md outside markers is never duplicated
    const manual = insertAgentsMdBridgeText('# Manual\n@AGENTS.md\nMore text\n');
    assert.equal(manual.changed, false);
    assert.equal(manual.content.match(/@AGENTS\.md/g)?.length, 1);
  });

  it('converts MemoryAssetBlock to Cursor .mdc and back cleanly', () => {
    const globalMdc = toCursorMdc({
      title: 'Global Engineering Standards',
      scope: 'global',
      contentMd: '# Standards\nUse pure JS.\n',
    });
    assert.match(globalMdc, /^---\ndescription: Global Engineering Standards\nalwaysApply: true\n---\n/);
    assert.ok(globalMdc.endsWith('# Standards\nUse pure JS.\n'));

    const workspaceMdc = toCursorMdc({
      title: 'Repo Rules: API',
      scope: 'workspace',
      contentMd: 'Use Zod schemas.\n',
    });
    assert.match(workspaceMdc, /alwaysApply: false/);

    // No double frontmatter if already present
    assert.equal(toCursorMdc({ title: 'X', scope: 'global', contentMd: globalMdc }), globalMdc);

    // Roundtrip back to canonical Markdown
    const stripped = fromCursorMdc(globalMdc);
    assert.equal(stripped, '# Standards\nUse pure JS.\n');
  });

  it('detects Codex >32 KiB, Claude >200 lines, and Cursor missing frontmatter guardrails', () => {
    const bigCodex = 'x'.repeat(32 * 1024 + 1);
    const codexWarnings = inspectMemoryGuardrails('codex', bigCodex);
    assert.equal(codexWarnings.length, 1);
    assert.equal(codexWarnings[0]!.code, 'CODEX_32KIB_LIMIT');
    assert.equal(codexWarnings[0]!.thresholdValue, 32768);
    assert.equal(codexWarnings[0]!.actualValue, 32769);
    assert.equal(inspectMemoryGuardrails('codex', 'x'.repeat(32 * 1024)).length, 0);

    const longClaude = Array.from({ length: 201 }, (_, i) => `Line ${i + 1}`).join('\n');
    const claudeWarnings = inspectMemoryGuardrails('claude-code', longClaude);
    assert.equal(claudeWarnings.length, 1);
    assert.equal(claudeWarnings[0]!.code, 'CLAUDE_200_LINES_LIMIT');
    assert.equal(claudeWarnings[0]!.thresholdValue, 200);
    assert.equal(claudeWarnings[0]!.actualValue, 201);
    assert.equal(
      inspectMemoryGuardrails(
        'claude-code',
        Array.from({ length: 200 }, (_, i) => `Line ${i + 1}`).join('\n'),
      ).length,
      0,
    );

    const cursorMissing = inspectMemoryGuardrails('cursor', '# No frontmatter\n');
    assert.equal(cursorMissing.length, 1);
    assert.equal(cursorMissing[0]!.code, 'CURSOR_MDC_FRONTMATTER');
    assert.equal(
      inspectMemoryGuardrails('cursor', '---\ndescription: ok\nalwaysApply: true\n---\n# Hi\n')
        .length,
      0,
    );
  });

  it('merges managed memory blocks into fenced markers while preserving external bytes byte-for-byte', () => {
    const userProse = 'QA USER CONTENT\r\nsecond line  \r\n';
    const first = mergeManagedMemoryBlockText(userProse, 'QA_DATA_SCOPE_WORKSPACE');
    assert.equal(first.changed, true);
    assert.equal(hasManagedMemoryBlock(first.content), true);
    assert.equal(first.content.startsWith(userProse), true);
    assert.ok(first.content.includes(MEMORY_MANAGED_START));
    assert.ok(first.content.includes(MEMORY_MANAGED_END));

    // Idempotent repeat merge
    const repeat = mergeManagedMemoryBlockText(first.content, 'QA_DATA_SCOPE_WORKSPACE');
    assert.equal(repeat.changed, false);
    assert.equal(repeat.content, first.content);

    // Updating managed block preserves both prefix and suffix prose byte-for-byte
    const withFooter = `${first.content}\r\nUser Footer  \r\n`;
    const updated = mergeManagedMemoryBlockText(withFooter, 'UPDATED_RULES');
    assert.equal(updated.changed, true);
    assert.equal(updated.content.startsWith(userProse), true);
    assert.equal(updated.content.endsWith('\r\n\r\nUser Footer  \r\n'), true);
    assert.ok(updated.content.includes('UPDATED_RULES'));
    assert.equal(updated.content.includes('QA_DATA_SCOPE_WORKSPACE'), false);

    // Stray END marker before a valid fenced block must still match the real fence pair
    const withStrayEnd =
      `Prose with stray ${MEMORY_MANAGED_END} before\n` +
      `${MEMORY_MANAGED_START}\nold\n${MEMORY_MANAGED_END}\n` +
      `Prose with stray ${MEMORY_MANAGED_END} after\n`;
    assert.equal(hasManagedMemoryBlock(withStrayEnd), true);
    const strayMerged = mergeManagedMemoryBlockText(withStrayEnd, 'new');
    assert.equal(strayMerged.changed, true);
    assert.equal(strayMerged.content.split(MEMORY_MANAGED_START).length - 1, 1);
    assert.ok(strayMerged.content.includes(`Prose with stray ${MEMORY_MANAGED_END} before\n`));
    assert.ok(strayMerged.content.includes(`\nProse with stray ${MEMORY_MANAGED_END} after\n`));
    assert.equal(mergeManagedMemoryBlockText(strayMerged.content, 'new').changed, false);

    // Stray END marker before a valid agents-bridge fence pair also matches idempotently
    const strayBridge =
      `Notes ${AGENTS_BRIDGE_END}\n${AGENTS_BRIDGE_START}\n@AGENTS.md\n${AGENTS_BRIDGE_END}\n`;
    assert.equal(insertAgentsMdBridgeText(strayBridge).changed, false);
  });
});
