import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent, MessageMetadata } from '@agent-delegate/contracts';
import {
  projectToolInputForEvent,
  MAX_TOOL_INPUT_EVENT_BYTES,
} from '../../domain/tools/tool-input-projector.js';
import {
  normalizeToolOutputForPreview,
  truncateToolOutputForPreview,
} from './tool-output-normalizer.js';
import {
  extractFallbackChangedFilesFromEvents,
  extractTurnTimeline,
  extractWorkTraceSteps,
  normalizeTurnTracePath,
  safeBuildTurnMessageMetadata,
  TOOL_ONLY_TURN_CONTENT,
} from './turn-timeline.js';

const BASE = {
  runId: 'run_tl_1',
  sessionId: 'sess_tl_1',
} as const;

const RAW_PTR = {
  filePath: '/tmp/stdout.jsonl',
  byteOffset: 0,
  byteLength: 10,
} as const;

describe('tool-categorizer projectToolInputForEvent', () => {
  it('passes small plain inputs through unchanged without inputTruncated', () => {
    const res = projectToolInputForEvent('Read', { file_path: 'src/app.ts', limit: 100 });
    assert.deepEqual(res.input, { file_path: 'src/app.ts', limit: 100 });
    assert.equal(res.inputTruncated, undefined);
  });

  it('projects >64 KiB Write input to <= 65_536 bytes with inputTruncated=true while preserving file_path', () => {
    const giantContent = '中文内容_🚀_'.repeat(300_000);
    const res = projectToolInputForEvent('Write', {
      file_path: 'packages/web/src/App.tsx',
      content: giantContent,
      extraMeta: 'ok',
    });
    assert.equal(res.inputTruncated, true);
    const serialized = JSON.stringify(res.input);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_TOOL_INPUT_EVENT_BYTES);
    assert.equal(serialized.includes('\uFFFD'), false);
    const obj = res.input as Record<string, unknown>;
    assert.equal(obj['file_path'], 'packages/web/src/App.tsx');
    assert.equal(obj['extraMeta'], 'ok');
    const contentField = obj['content'] as Record<string, unknown>;
    assert.equal(contentField['__truncated'], true);
    assert.equal(contentField['originalBytes'], Buffer.byteLength(giantContent, 'utf8'));
    assert.ok(typeof contentField['head'] === 'string');
    assert.ok(Buffer.byteLength(contentField['head'] as string, 'utf8') <= 2048);
  });

  it('sanitizes BigInt, NaN, and circular references safely without throwing', () => {
    const circular: Record<string, unknown> = { command: 'echo ok', big: 42n, badNum: Number.NaN };
    circular['self'] = circular;
    const res = projectToolInputForEvent('Bash', circular);
    const obj = res.input as Record<string, unknown>;
    assert.equal(obj['command'], 'echo ok');
    assert.equal(obj['big'], '42');
    assert.equal(obj['badNum'], 'NaN');
    assert.equal(obj['self'], '[Circular]');
  });
});

describe('tool-output-normalizer', () => {
  it('normalizes Codex { aggregatedOutput, exitCode } objects, arrays, and { content } blocks', () => {
    assert.equal(normalizeToolOutputForPreview('plain text'), 'plain text');
    assert.equal(normalizeToolOutputForPreview(null), '');
    assert.equal(
      normalizeToolOutputForPreview({ exitCode: 1, aggregatedOutput: 'command failed\nline2' }),
      'command failed\nline2\n[exit 1]',
    );
    assert.equal(normalizeToolOutputForPreview({ exitCode: 0, aggregatedOutput: '' }), '[exit 0]');
    assert.equal(
      normalizeToolOutputForPreview({
        content: [
          { type: 'text', text: 'hello' },
          { type: 'text', text: 'world' },
        ],
      }),
      'hello\nworld',
    );
  });

  it('redacts secrets BEFORE truncating and avoids U+FFFD on multi-byte UTF-8 boundaries', () => {
    const exactSecret = 'sk-exact-secret-value-123456';
    const hex64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const b64 = 'AbCdEfGhIjKlMnOpQrStUv12';
    // Exceed 4096 chars (default redactSecrets cap) while staying under 8192 bytes
    const line = `中文测试🚀_${'x'.repeat(180)}\n`;
    const body = `${line.repeat(25)}Authorization: Bearer my-bearer-secret-99\ntoken=${exactSecret}\nhex=${hex64}\npw=${b64}\n${line.repeat(10)}`;
    assert.ok(body.length > 4096);

    const preview8k = truncateToolOutputForPreview(body, {
      secrets: [exactSecret],
      maxBytes: 8192,
    });
    assert.equal(preview8k.truncated, false);
    assert.equal(preview8k.text.includes('my-bearer-secret-99'), false);
    assert.equal(preview8k.text.includes(exactSecret), false);
    assert.equal(preview8k.text.includes(hex64), false);
    assert.equal(preview8k.text.includes(b64), false);
    assert.ok(preview8k.text.includes('[REDACTED]'));
    assert.equal(preview8k.text.includes('\uFFFD'), false);

    // Force truncation on multi-byte UTF-8 text (12 KiB of 3-byte Chinese + 4-byte Emoji)
    const multiByte = `${'汉字测试😀'.repeat(100)}\n`.repeat(12);
    const trimmed = truncateToolOutputForPreview(multiByte, {
      secrets: [exactSecret],
      maxBytes: 8192,
    });
    assert.equal(trimmed.truncated, true);
    assert.ok(Buffer.byteLength(trimmed.text, 'utf8') <= 8192);
    assert.equal(trimmed.text.includes('\uFFFD'), false);
    assert.ok(trimmed.text.includes('… [已截断中间输出] …'));

    const listTrimmed = truncateToolOutputForPreview(multiByte, {
      secrets: [exactSecret],
      maxBytes: 1024,
    });
    assert.equal(listTrimmed.truncated, true);
    assert.ok(Buffer.byteLength(listTrimmed.text, 'utf8') <= 1024);
    assert.equal(listTrimmed.text.includes('\uFFFD'), false);
  });
});

describe('turn-timeline extractTurnTimeline & helpers', () => {
  it('interleaves text and tool_call items, merges updated.input, picks longer output, and rounds float durationMs', () => {
    const events: CanonicalAgentEvent[] = [
      {
        ...BASE,
        type: 'turn_started',
        timestamp: '2026-01-01T00:00:00.000Z',
        adapterId: 'claude-code',
      },
      {
        ...BASE,
        type: 'text_delta',
        timestamp: '2026-01-01T00:00:00.100Z',
        delta: 'Step 1: reading config.',
      },
      {
        ...BASE,
        type: 'tool_call_started',
        timestamp: '2026-01-01T00:00:00.200Z',
        toolCallId: 'tc_1',
        toolName: 'Bash',
        category: 'bash',
        input: {},
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_updated',
        timestamp: '2026-01-01T00:00:00.300Z',
        toolCallId: 'tc_1',
        toolName: 'Bash',
        category: 'bash',
        input: { command: 'pnpm test\nsecond-line' },
        outputDelta: 'short',
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        timestamp: '2026-01-01T00:00:00.400Z',
        toolCallId: 'tc_1',
        toolName: 'Bash',
        category: 'bash',
        output: { exitCode: 1, aggregatedOutput: 'full stdout line 1\nfull stdout line 2' },
        isError: true,
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'text_delta',
        timestamp: '2026-01-01T00:00:00.500Z',
        delta: 'Done checking.',
      },
      {
        ...BASE,
        type: 'turn_completed',
        timestamp: '2026-01-01T00:00:01.285Z',
        nativeSessionId: 'native_1',
        durationMs: 1284.6,
      },
    ];

    const result = extractTurnTimeline(events, { repoPath: '/repo' });
    assert.equal(result.durationMs, 1285);
    assert.equal(result.timeline.length, 3);
    assert.deepEqual(result.timeline[0], { kind: 'text', text: 'Step 1: reading config.' });
    assert.deepEqual(result.timeline[1], {
      kind: 'tool_call',
      toolCallId: 'tc_1',
      toolName: 'Bash',
      category: 'bash',
      summary: 'pnpm test',
      command: 'pnpm test\nsecond-line',
      outputPreview: 'full stdout line 1\nfull stdout line 2\n[exit 1]',
      isError: true,
    });
    assert.deepEqual(result.timeline[2], { kind: 'text', text: 'Done checking.' });
  });

  it('handles orphan tool calls, empty toolCallId fallback, 4-level summary fallback, and 64 KiB message output cap', () => {
    const events: CanonicalAgentEvent[] = [];
    // Orphan updated + finished with empty toolCallId (constructed via cast to simulate raw unvalidated event)
    events.push({
      ...BASE,
      type: 'tool_call_updated',
      timestamp: '2026-01-01T00:00:00.100Z',
      toolCallId: '',
      toolName: 'Read',
      category: 'read',
      input: { file_path: '/repo/src/index.ts' },
    } as unknown as CanonicalAgentEvent);
    events.push({
      ...BASE,
      type: 'tool_call_finished',
      timestamp: '2026-01-01T00:00:00.200Z',
      toolCallId: 'orphan_only',
      toolName: 'CustomTool',
      category: 'other',
      output: 'ok',
      isError: false,
      rawPointer: RAW_PTR,
    });

    // 10 tools each emitting 8100 bytes -> cumulative exceeds 65_536 bytes on 9th, dropping 10th to 1024 bytes
    const chunk8k = 'A'.repeat(8100);
    for (let i = 1; i <= 10; i += 1) {
      events.push({
        ...BASE,
        type: 'tool_call_started',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolCallId: `tc_big_${i}`,
        toolName: 'Bash',
        category: 'bash',
        input: { command: `cmd_${i}` },
        rawPointer: RAW_PTR,
      });
      events.push({
        ...BASE,
        type: 'tool_call_finished',
        timestamp: '2026-01-01T00:00:01.100Z',
        toolCallId: `tc_big_${i}`,
        toolName: 'Bash',
        category: 'bash',
        output: chunk8k,
        isError: false,
        rawPointer: RAW_PTR,
      });
    }

    const res = extractTurnTimeline(events, { repoPath: '/repo' });
    const toolItems = res.timeline.filter((i) => i.kind === 'tool_call');
    assert.equal(toolItems[0]!.toolCallId, 'tc_fallback_1');
    assert.equal(toolItems[0]!.summary, 'src/index.ts');
    assert.equal(toolItems[1]!.toolCallId, 'orphan_only');
    assert.equal(toolItems[1]!.summary, 'CustomTool');

    const lastTool = toolItems[toolItems.length - 1]!;
    assert.ok(lastTool.outputPreview !== undefined);
    assert.ok(Buffer.byteLength(lastTool.outputPreview!, 'utf8') <= 1024);
    assert.equal(lastTool.outputTruncated, true);
  });

  it('safeBuildTurnMessageMetadata warns and falls back cleanly to legacyBase (preserving toolOnlyTurn)', () => {
    let warned = '';
    const legacyBase: MessageMetadata = {
      runId: 'run_1',
      adapterId: 'claude-code',
      toolOnlyTurn: true,
    };
    const badPatch = {
      timeline: [
        {
          kind: 'tool_call',
          toolCallId: '',
          toolName: 'Bash',
          category: 'bash',
          summary: '',
          isError: false,
        },
      ],
      durationMs: -5,
    } as unknown as Partial<MessageMetadata>;

    const meta = safeBuildTurnMessageMetadata(legacyBase, badPatch, (summary) => {
      warned = summary;
    });
    assert.ok(warned.length > 0);
    assert.equal(meta.runId, 'run_1');
    assert.equal(meta.toolOnlyTurn, true);
    assert.equal(meta.timeline, undefined);
    assert.equal(TOOL_ONLY_TURN_CONTENT(0), '已完成 1 项工具操作。');
    assert.equal(TOOL_ONLY_TURN_CONTENT(3), '已完成 3 项工具操作。');
  });

  it('extractWorkTraceSteps & extractFallbackChangedFilesFromEvents merge tool_call_updated.input', () => {
    const events: CanonicalAgentEvent[] = [
      {
        ...BASE,
        type: 'tool_call_started',
        timestamp: '2026-01-01T00:00:00.000Z',
        toolCallId: 'tc_edit_1',
        toolName: 'Edit',
        category: 'edit',
        input: {},
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_updated',
        timestamp: '2026-01-01T00:00:00.100Z',
        toolCallId: 'tc_edit_1',
        toolName: 'Edit',
        category: 'edit',
        input: { file_path: '/repo/src/updated.ts' },
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        timestamp: '2026-01-01T00:00:00.200Z',
        toolCallId: 'tc_edit_1',
        toolName: 'Edit',
        category: 'edit',
        output: 'ok',
        isError: false,
        rawPointer: RAW_PTR,
      },
    ];

    assert.equal(normalizeTurnTracePath('/repo/src/a.ts', '/repo'), 'src/a.ts');
    const steps = extractWorkTraceSteps(events, '/repo');
    assert.deepEqual(steps, [{ kind: 'edit', text: 'Edit src/updated.ts' }]);

    const changed = extractFallbackChangedFilesFromEvents(events, '/repo', 'BE');
    assert.deepEqual(changed, [
      { path: 'src/updated.ts', status: 'modified', added: 0, removed: 0, roleCode: 'BE' },
    ]);
  });

  it('extracts Grep pattern+path, Glob pattern, WebSearch query with secret redaction without polluting targetPaths', () => {
    const secret = 'sk-live-grep-secret-999999';
    const events: CanonicalAgentEvent[] = [
      {
        ...BASE,
        type: 'tool_call_started',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolCallId: 'tc_grep_1',
        toolName: 'Grep',
        category: 'search',
        input: { pattern: 'normalizeLineEndings', path: '/repo/src/parser.ts' },
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        timestamp: '2026-01-01T00:00:01.100Z',
        toolCallId: 'tc_grep_1',
        toolName: 'Grep',
        category: 'search',
        output: 'src/parser.ts:12:normalizeLineEndings\nsrc/parser.ts:44:normalizeLineEndings',
        isError: false,
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_started',
        timestamp: '2026-01-01T00:00:02.000Z',
        toolCallId: 'tc_glob_1',
        toolName: 'Glob',
        category: 'search',
        input: { glob: '**/*.test.ts' },
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        timestamp: '2026-01-01T00:00:02.100Z',
        toolCallId: 'tc_glob_1',
        toolName: 'Glob',
        category: 'search',
        output: 'a.test.ts',
        isError: false,
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_started',
        timestamp: '2026-01-01T00:00:03.000Z',
        toolCallId: 'tc_web_1',
        toolName: 'WebSearch',
        category: 'search',
        input: { query: `token=${secret} auth docs` },
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        timestamp: '2026-01-01T00:00:03.100Z',
        toolCallId: 'tc_web_1',
        toolName: 'WebSearch',
        category: 'search',
        output: 'result 1',
        isError: false,
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_started',
        timestamp: '2026-01-01T00:00:04.000Z',
        toolCallId: 'tc_empty_1',
        toolName: 'Grep',
        category: 'search',
        input: {},
        rawPointer: RAW_PTR,
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        timestamp: '2026-01-01T00:00:04.100Z',
        toolCallId: 'tc_empty_1',
        toolName: 'Grep',
        category: 'search',
        output: 'no matches',
        isError: false,
        rawPointer: RAW_PTR,
      },
    ];

    const res = extractTurnTimeline(events, { repoPath: '/repo', secrets: [secret] });
    const tools = res.timeline.filter((item) => item.kind === 'tool_call');
    assert.equal(tools.length, 4);

    assert.equal(tools[0]!.summary, 'normalizeLineEndings · src/parser.ts');
    assert.deepEqual(tools[0]!.targetPaths, ['src/parser.ts']);

    assert.equal(tools[1]!.summary, '**/*.test.ts');
    assert.equal(tools[1]!.targetPaths, undefined);

    assert.equal(tools[2]!.summary.includes(secret), false);
    assert.ok(tools[2]!.summary.includes('[REDACTED]'));
    assert.equal(tools[2]!.targetPaths, undefined);

    assert.equal(tools[3]!.summary, 'Grep');
    assert.equal(tools[3]!.targetPaths, undefined);
  });
});
