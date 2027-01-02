import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  initializeStateRoot,
  resolveAgentMemoryPath,
  resolveWorkspaceMemoryPath,
} from '../../config/index.js';
import { assembleSystemPrompt } from './prompt-assembler.js';
import { SessionOverlay } from './session-overlay.js';
import { SandboxError } from './types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('adapters/git-overlay/prompt-assembler & SessionOverlay prompt budget', () => {
  it('omits complete memory entries instead of sending truncated preferences', () => {
    const tmp = makeTempDir('ad-atomic-memory-');
    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      const result = assembleSystemPrompt({
        statePaths: paths,
        systemPromptPath: path.join(tmp, 'prompt.md'),
        mountedSkills: [],
        personaPrompt: 'X'.repeat(6400),
        memoryBlocks: [
          { name: 'oversized', atomic: true, contentMd: '偏好'.repeat(300) },
          { name: 'short', atomic: true, contentMd: '中文回复' },
        ],
      });
      assert.doesNotMatch(result.systemPromptContent, /oversized|偏好/);
      assert.match(result.systemPromptContent, /中文回复/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('preserves sections under soft budget and appends On-Demand Reference Index for onDemandDocs and mountedSkills', async () => {
    const tmpBase = makeTempDir('ad-prompt-under-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
      const skillRoot = path.join(paths.librarySkillsDir, 'tdd');
      fs.mkdirSync(skillRoot, { recursive: true });
      fs.writeFileSync(
        path.join(skillRoot, 'SKILL.md'),
        '# TDD Skill\nAlways test first.\n',
        'utf8',
      );

      const wsMemPath = resolveWorkspaceMemoryPath(paths, 'ws_1');
      fs.mkdirSync(path.dirname(wsMemPath), { recursive: true });
      fs.writeFileSync(wsMemPath, 'Keep architecture layered.', 'utf8');

      const overlay = new SessionOverlay({
        statePaths: paths,
        daemonToken,
        allowedSkillRoots: [paths.librarySkillsDir],
      });

      const mounted = await overlay.mountOverlay({
        sessionId: 'sess_under_budget',
        adapterId: 'codex',
        workspaceId: 'ws_1',
        personaPrompt: 'Senior Engineer',
        skillPaths: [skillRoot],
        onDemandDocs: ['ARCHITECTURE.md', 'docs/README.md'],
      });

      assert.equal(mounted.budgetReport.overBudget, false);
      assert.equal(mounted.budgetReport.softBudgetBytes, 6144);
      assert.deepEqual(mounted.budgetReport.offloadedSections, []);
      assert.deepEqual(mounted.budgetReport.mountedSkillNames, ['tdd']);
      assert.equal(mounted.mountedSkillPaths.length, 1);
      assert.ok(mounted.mountedSkillPaths[0]!.endsWith(path.join('tdd', 'SKILL.md')));
      assert.deepEqual(mounted.budgetReport.onDemandDocPaths, [
        'ARCHITECTURE.md',
        'docs/README.md',
      ]);
      assert.ok(mounted.systemPromptContent.includes('Keep architecture layered.'));
      assert.ok(mounted.systemPromptContent.includes('## On-Demand Reference Index'));
      assert.ok(mounted.systemPromptContent.includes('[ARCHITECTURE.md] ARCHITECTURE.md'));
      assert.ok(mounted.systemPromptContent.includes('[docs/README.md] docs/README.md'));
      assert.ok(mounted.systemPromptContent.includes('[skill:tdd]'));
      assert.ok(mounted.systemPromptContent.includes(`[workspace-memory] ${wsMemPath}`));
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('caps oversized memory/memo/scenario prose when exceeding soft budget and preserves routing index', () => {
    const tmpBase = makeTempDir('ad-prompt-over-');
    try {
      const { paths } = initializeStateRoot(path.join(tmpBase, 'state'));
      const wsMemPath = resolveWorkspaceMemoryPath(paths, 'ws_big');
      const agentMemoPath = resolveAgentMemoryPath(paths, 'ag_big');
      fs.mkdirSync(path.dirname(wsMemPath), { recursive: true });
      fs.mkdirSync(path.dirname(agentMemoPath), { recursive: true });

      const hugeWorkspaceMemory = [
        'Core rule: never break contracts.',
        'Long background: ' + 'W'.repeat(5500),
      ].join('\n');
      const hugeAgentMemo = ['Core memo: stay concise.', 'Extra notes: ' + 'A'.repeat(2500)].join(
        '\n',
      );
      fs.writeFileSync(wsMemPath, hugeWorkspaceMemory, 'utf8');
      fs.writeFileSync(agentMemoPath, hugeAgentMemo, 'utf8');

      const outPromptPath = path.join(tmpBase, 'system-prompt.md');
      const result = assembleSystemPrompt({
        statePaths: paths,
        systemPromptPath: outPromptPath,
        personaPrompt: 'Review carefully.',
        workspaceId: 'ws_big',
        rosterAgentId: 'ag_big',
        memoryBlocks: [{ name: 'scenario', contentMd: 'S'.repeat(4500) }],
        mountedSkills: [],
        softBudgetBytes: 4096,
        onDemandDocs: ['GLOSSARY.md'],
      });

      assert.equal(result.budgetReport.softBudgetBytes, 4096);
      assert.equal(result.budgetReport.overBudget, true);
      assert.ok(result.budgetReport.rawSectionBytes > 12_000);
      assert.ok(result.budgetReport.offloadedSections.includes('workspaceMemory'));
      assert.ok(result.budgetReport.offloadedSections.includes('scenarioMemory'));
      assert.ok(result.systemPromptBytes < 4096);
      assert.ok(result.systemPromptContent.includes('Core rule: never break contracts.'));
      assert.ok(result.systemPromptContent.includes('[Truncated above prompt budget;'));
      assert.ok(result.systemPromptContent.includes('## On-Demand Reference Index'));
      assert.ok(result.systemPromptContent.includes(`[workspace-memory] ${wsMemPath}`));
      assert.ok(result.systemPromptContent.includes('[GLOSSARY.md] GLOSSARY.md'));
      assert.equal(fs.readFileSync(outPromptPath, 'utf8'), result.systemPromptContent);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('emits On-Demand Reference Index fallback guardrail when over budget with inline-only content and enforces 1 MiB memory file limit', () => {
    const tmpBase = makeTempDir('ad-prompt-inline-over-');
    try {
      const { paths } = initializeStateRoot(path.join(tmpBase, 'state'));
      const outPromptPath = path.join(tmpBase, 'system-prompt.md');

      const inlineOver = assembleSystemPrompt({
        statePaths: paths,
        systemPromptPath: outPromptPath,
        workspaceMemory: 'M'.repeat(7000),
        mountedSkills: [],
      });

      assert.equal(inlineOver.budgetReport.overBudget, true);
      assert.deepEqual(inlineOver.budgetReport.offloadedSections, ['workspaceMemory']);
      assert.ok(inlineOver.systemPromptContent.includes('## On-Demand Reference Index'));
      assert.ok(inlineOver.systemPromptContent.includes('[budget-guardrail]'));

      const oversizedFile = path.join(tmpBase, 'huge.md');
      fs.writeFileSync(oversizedFile, 'X'.repeat(1024 * 1024 + 10), 'utf8');
      assert.throws(
        () =>
          assembleSystemPrompt({
            statePaths: paths,
            systemPromptPath: outPromptPath,
            workspaceMemoryPath: oversizedFile,
            mountedSkills: [],
          }),
        (err: unknown) => err instanceof SandboxError && err.code === 'MEMORY_FILE_TOO_LARGE',
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
