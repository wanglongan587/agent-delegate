import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildOnDemandRoutingIndex,
  capInlineMarkdownProse,
  clampPromptSoftBudgetBytes,
  computeSkillReadHitRates,
  DEFAULT_OFFLOADED_INLINE_PREVIEW_BYTES,
  DEFAULT_PROMPT_SOFT_BUDGET_BYTES,
  evaluatePromptBudget,
  formatOnDemandRoutingIndexMarkdown,
  MAX_PROMPT_SOFT_BUDGET_BYTES,
  MIN_PROMPT_SOFT_BUDGET_BYTES,
} from './prompt-budget-policy.js';

describe('domain/workspaces/prompt-budget-policy', () => {
  it('clamps softBudgetBytes within [4096, 8192] with 6144 default', () => {
    assert.equal(MIN_PROMPT_SOFT_BUDGET_BYTES, 4096);
    assert.equal(DEFAULT_PROMPT_SOFT_BUDGET_BYTES, 6144);
    assert.equal(MAX_PROMPT_SOFT_BUDGET_BYTES, 8192);
    assert.equal(DEFAULT_OFFLOADED_INLINE_PREVIEW_BYTES, 512);

    assert.equal(clampPromptSoftBudgetBytes(undefined), 6144);
    assert.equal(clampPromptSoftBudgetBytes(Number.NaN), 6144);
    assert.equal(clampPromptSoftBudgetBytes(Number.POSITIVE_INFINITY), 6144);
    assert.equal(clampPromptSoftBudgetBytes(Number.NEGATIVE_INFINITY), 6144);
    assert.equal(clampPromptSoftBudgetBytes(-10), 4096);
    assert.equal(clampPromptSoftBudgetBytes(4095), 4096);
    assert.equal(clampPromptSoftBudgetBytes(4096), 4096);
    assert.equal(clampPromptSoftBudgetBytes(4097), 4097);
    assert.equal(clampPromptSoftBudgetBytes(5000.9), 5000);
    assert.equal(clampPromptSoftBudgetBytes(8191), 8191);
    assert.equal(clampPromptSoftBudgetBytes(8192), 8192);
    assert.equal(clampPromptSoftBudgetBytes(8193), 8192);
  });

  it('builds and formats deduplicated On-Demand Reference Index entries in deterministic order', () => {
    assert.deepEqual(buildOnDemandRoutingIndex({}), []);
    assert.deepEqual(buildOnDemandRoutingIndex({ onDemandDocs: ['README.md'] }), [
      { kind: 'repo_doc', label: 'README.md', path: 'README.md' },
    ]);
    assert.equal(formatOnDemandRoutingIndexMarkdown([]), '');
    assert.equal(formatOnDemandRoutingIndexMarkdown([], '   '), '');

    const fallbackMd = formatOnDemandRoutingIndexMarkdown([], '  trimmed note  ');
    assert.equal(fallbackMd, '## On-Demand Reference Index\n\n- [budget-guardrail] trimmed note');

    const entries = buildOnDemandRoutingIndex({
      workspaceMemoryPath: '  /state/memories/workspaces/ws_1.md  ',
      agentMemoPath: '/state/memories/agents/ag_1.md',
      onDemandDocs: ['', '  ', 'docs/README.md', 'docs/README.md', 'ARCHITECTURE.md'],
      mountedSkills: [
        { name: '', sandboxSkillMdPath: '/state/skills/ignored/SKILL.md' },
        { name: '  tdd  ', sandboxSkillMdPath: '  /state/skills/tdd/SKILL.md  ' },
        { name: 'tdd', sandboxSkillMdPath: '/state/skills/tdd/SKILL.md' },
        { name: 'lint', sandboxSkillMdPath: '   ' },
      ],
    });

    assert.deepEqual(entries, [
      {
        kind: 'workspace_memory',
        label: 'workspace-memory',
        path: '/state/memories/workspaces/ws_1.md',
      },
      {
        kind: 'agent_memo',
        label: 'agent-memo',
        path: '/state/memories/agents/ag_1.md',
      },
      {
        kind: 'repo_doc',
        label: 'docs/README.md',
        path: 'docs/README.md',
      },
      {
        kind: 'repo_doc',
        label: 'ARCHITECTURE.md',
        path: 'ARCHITECTURE.md',
      },
      {
        kind: 'skill',
        label: 'tdd',
        path: '/state/skills/tdd/SKILL.md',
      },
    ]);

    const formatted = formatOnDemandRoutingIndexMarkdown(
      entries,
      'must be ignored when entries exist',
    );
    assert.equal(
      formatted,
      [
        '## On-Demand Reference Index',
        '',
        '- [workspace-memory] /state/memories/workspaces/ws_1.md',
        '- [agent-memo] /state/memories/agents/ag_1.md',
        '- [docs/README.md] docs/README.md',
        '- [ARCHITECTURE.md] ARCHITECTURE.md',
        '- [skill:tdd] /state/skills/tdd/SKILL.md',
      ].join('\n'),
    );
  });

  it('caps oversized markdown prose on UTF-8 codepoint and line boundaries', () => {
    assert.equal(capInlineMarkdownProse('   \n  '), '');
    assert.equal(capInlineMarkdownProse('  short rule  ', 50), 'short rule');
    assert.equal(capInlineMarkdownProse('hello', 5), 'hello');

    const zeroMax = capInlineMarkdownProse('hello world', 0);
    assert.equal(
      zeroMax,
      '[Truncated above prompt budget; read full content via On-Demand Reference Index.]',
    );
    assert.equal(capInlineMarkdownProse('hello world', -5), zeroMax);
    assert.equal(capInlineMarkdownProse('  abcdef', 3), 'abc\n\n' + zeroMax);
    assert.equal(capInlineMarkdownProse('abc   \ndef', 4), 'abc\n\n' + zeroMax);

    // Exact half newline boundary: out='12\n45' (len 5), floor(5/2)=2, lastNewline=2 -> NOT > 2
    assert.equal(capInlineMarkdownProse('12\n4567', 5), '12\n45\n\n' + zeroMax);

    const multiLine = [
      '  Rule 1: Keep diffs minimal.',
      'Rule 2: Never skip tests.   ',
      'Rule 3: Extra background detail that runs past the preview budget limit.',
    ].join('\n');
    const cappedLine = capInlineMarkdownProse(multiLine, 65);
    assert.equal(
      cappedLine,
      'Rule 1: Keep diffs minimal.\nRule 2: Never skip tests.\n\n' + zeroMax,
    );

    // Multi-byte UTF-8 emojis (4 bytes each) keep exact 3 emojis within 12 bytes
    const emojis = '🚀'.repeat(10);
    assert.equal(capInlineMarkdownProse(emojis, 12), '🚀🚀🚀\n\n' + zeroMax);
    assert.equal(capInlineMarkdownProse(emojis, 2), zeroMax);
  });

  it('evaluates prompt budget boundaries and offloads largest prose sections first', () => {
    const exactBoundary = evaluatePromptBudget({
      sectionBytes: {
        role: 2048,
        workspaceMemory: 4096,
        ignoredNeg: -50,
        ignoredNaN: Number.NaN,
        ignoredZero: 0,
      },
      softBudgetBytes: 6144,
    });
    assert.equal(exactBoundary.rawSectionBytes, 6144);
    assert.equal(exactBoundary.systemPromptBytes, 6144);
    assert.equal(exactBoundary.softBudgetBytes, 6144);
    assert.equal(exactBoundary.overBudget, false);
    assert.equal(exactBoundary.excessBytes, 0);
    assert.deepEqual(exactBoundary.offloadedSections, []);

    // Exceeds by 1 byte -> offloads largest offloadable section (workspaceMemory)
    const oneByteOver = evaluatePromptBudget({
      sectionBytes: {
        role: 1000,
        agentMemo: 2000,
        workspaceMemory: 3145,
      },
      softBudgetBytes: 6144,
      workspaceMemoryPath: '/state/ws.md',
      agentMemoPath: '/state/ag.md',
      onDemandDocs: ['ARCHITECTURE.md', 'ARCHITECTURE.md', '  '],
      mountedSkills: [
        { name: 'tdd', sandboxSkillMdPath: '/state/skills/tdd/SKILL.md' },
        { name: 'tdd', sandboxSkillMdPath: '/state/skills/tdd/SKILL.md' },
        { name: '   ', sandboxSkillMdPath: '   ' },
      ],
    });
    assert.equal(oneByteOver.rawSectionBytes, 6145);
    assert.equal(oneByteOver.overBudget, true);
    assert.equal(oneByteOver.excessBytes, 1);
    assert.deepEqual(oneByteOver.offloadedSections, ['workspaceMemory']);
    assert.deepEqual(oneByteOver.mountedSkillNames, ['tdd']);
    assert.deepEqual(oneByteOver.mountedSkillPaths, ['/state/skills/tdd/SKILL.md']);
    assert.deepEqual(oneByteOver.onDemandDocPaths, ['ARCHITECTURE.md']);
    assert.equal(oneByteOver.routingIndexEntries.length, 4);

    // Largest section (agentMemo) wins over smaller earlier-priority sections
    const largestWins = evaluatePromptBudget({
      sectionBytes: {
        role: 2000,
        scenarioMemory: 1500,
        workspaceMemory: 1500,
        agentMemo: 3000,
      },
      softBudgetBytes: 6144,
    });
    assert.deepEqual(largestWins.offloadedSections, ['agentMemo']);

    // Equal-size tie break follows priority order: scenarioMemory -> workspaceMemory -> agentMemo
    const tieBreak = evaluatePromptBudget({
      sectionBytes: {
        role: 2000,
        agentMemo: 2000,
        workspaceMemory: 2000,
        scenarioMemory: 2000,
      },
      softBudgetBytes: 6144,
    });
    assert.deepEqual(tieBreak.offloadedSections, ['scenarioMemory', 'workspaceMemory']);

    // Exact projectedBytes === targetSectionBudget stops loop cleanly
    const exactStop = evaluatePromptBudget({
      sectionBytes: {
        role: 3504,
        scenarioMemory: 2000,
        workspaceMemory: 2000,
      },
      softBudgetBytes: 6144,
    });
    assert.deepEqual(exactStop.offloadedSections, ['scenarioMemory']);

    // Boundary 640 vs 641 for offloadable threshold (512 + 128 = 640)
    const boundaryThreshold = evaluatePromptBudget({
      sectionBytes: {
        role: 5600,
        workspaceMemory: 640,
        agentMemo: 641,
      },
      softBudgetBytes: 6144,
    });
    assert.deepEqual(boundaryThreshold.offloadedSections, ['agentMemo']);

    // Non-offloadable core sections exceeding budget still flag overBudget without crashing
    const nonOffloadableOnly = evaluatePromptBudget({
      sectionBytes: {
        role: 7000.8,
        sessionConstraints: 500,
      },
    });
    assert.equal(nonOffloadableOnly.rawSectionBytes, 7500);
    assert.equal(nonOffloadableOnly.overBudget, true);
    assert.equal(nonOffloadableOnly.excessBytes, 1356);
    assert.deepEqual(nonOffloadableOnly.offloadedSections, []);
  });

  it('computes skill Read hit rates across POSIX, Windows extended paths, sourceDir, and prefix boundaries', () => {
    assert.deepEqual(computeSkillReadHitRates([], ['/a/SKILL.md']), {
      mountCount: 0,
      hitSkillCount: 0,
      totalReadHits: 0,
      hitRate: 0,
      unusedSkillNames: [],
      skills: [],
    });

    const summary = computeSkillReadHitRates(
      [
        {
          name: '  tdd  ',
          sandboxSkillMdPath: 'C:\\State\\sessions\\s1\\skills\\tdd\\SKILL.md',
          sandboxSkillDir: 'C:\\State\\sessions\\s1\\skills\\tdd\\',
          skillMdPath: 'C:\\Library\\tdd\\SKILL.md',
          sourceDir: 'C:\\Library\\tdd',
        },
        {
          name: 'tdd',
          sandboxSkillMdPath: '/duplicate-ignored/SKILL.md',
        },
        {
          name: '',
          sandboxSkillMdPath: '/ignored/SKILL.md',
        },
        {
          name: 'source-dir-skill',
          sandboxSkillMdPath: '/sandbox/skills/source-dir-skill/SKILL.md',
          sandboxSkillDir: '/sandbox/custom-dir/',
          sourceDir: '/library/custom-source/',
        },
        {
          name: 'code-review',
          sandboxSkillMdPath: '/state/sessions/s1/skills/code-review/SKILL.md',
        },
        {
          name: 'standalone-root',
          sandboxSkillMdPath: 'SKILL.md',
        },
      ],
      [
        '',
        '   ',
        '  \\\\?\\c:\\state\\sessions\\s1\\skills\\tdd\\skill.md  ',
        '\\\\?\\c:\\state\\sessions\\s1\\skills\\tdd\\skill.md',
        'C:/State/sessions/s1/skills/tdd/scripts/helper.ts',
        'prefix/C:/State/sessions/s1/skills/tdd/SKILL.md',
        'C:/State/sessions/s1/skills/tdd-v2/SKILL.md',
        '/sandbox/custom-dir',
        '/library/custom-source/notes.md',
        '/state/sessions/s1/skills/Code-Review/SKILL.md',
        'SKILL.md',
        '/',
      ],
    );

    assert.equal(summary.mountCount, 4);
    assert.equal(summary.hitSkillCount, 3);
    assert.equal(summary.totalReadHits, 6);
    assert.equal(summary.hitRate, 3 / 4);
    assert.deepEqual(summary.unusedSkillNames, ['code-review']);
    assert.deepEqual(summary.skills, [
      {
        name: 'tdd',
        hitCount: 3,
        matchedPaths: [
          '\\\\?\\c:\\state\\sessions\\s1\\skills\\tdd\\skill.md',
          'C:/State/sessions/s1/skills/tdd/scripts/helper.ts',
        ],
        unused: false,
      },
      {
        name: 'source-dir-skill',
        hitCount: 2,
        matchedPaths: ['/sandbox/custom-dir', '/library/custom-source/notes.md'],
        unused: false,
      },
      {
        name: 'code-review',
        hitCount: 0,
        matchedPaths: [],
        unused: true,
      },
      {
        name: 'standalone-root',
        hitCount: 1,
        matchedPaths: ['SKILL.md'],
        unused: false,
      },
    ]);
  });
});
