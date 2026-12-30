import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import {
  extractInspectedFiles,
  extractThinkingText,
  isPolicyFailureCompletion,
  MAX_PERSISTED_THINKING_CHARS,
} from './turn-event-projection.js';

const BASE = {
  runId: 'run_1',
  sessionId: 'sess_1',
  timestamp: '2026-01-01T00:00:00.000Z',
} as const;

const PTR = { filePath: '/tmp/a.jsonl', byteOffset: 0, byteLength: 10 } as const;

describe('domain/runs/turn-event-projection', () => {
  it('extracts and deduplicates read/search tool paths relative to repoPath and outside repoPath', () => {
    const repo = path.resolve('/tmp/test-repo');
    const outside = path.resolve('/tmp/outside/secret.txt');
    const events: CanonicalAgentEvent[] = [
      { ...BASE, type: 'text_delta', delta: 'hi' },
      {
        ...BASE,
        type: 'text_delta',
        delta: 'ignored',
        category: 'read',
        input: { path: 'should_not_be_inspected.ts' },
      } as unknown as CanonicalAgentEvent,
      {
        ...BASE,
        type: 'tool_call_started',
        toolCallId: 'tc_write',
        toolName: 'write_file',
        category: 'edit',
        input: { path: 'ignored.ts' },
        rawPointer: PTR,
      },
      {
        ...BASE,
        type: 'tool_call_started',
        toolCallId: 'tc_empty',
        toolName: 'read_file',
        category: 'read',
        rawPointer: PTR,
      },
      {
        ...BASE,
        type: 'tool_call_started',
        toolCallId: 'tc_1',
        toolName: 'read_file',
        category: 'read',
        input: { path: path.join(repo, 'src', 'index.ts') },
        rawPointer: PTR,
      },
      {
        ...BASE,
        type: 'tool_call_updated',
        toolCallId: 'tc_2',
        category: 'search',
        input: { path: './src/utils/' },
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        toolCallId: 'tc_3',
        toolName: 'grep',
        category: 'search',
        isError: false,
        output: {
          paths: [
            'src/index.ts',
            repo,
            outside,
            '   ',
            '  src/trimmed.ts/  ',
            path.resolve(repo, '..'),
            '/',
          ],
        },
        rawPointer: PTR,
      },
      {
        ...BASE,
        type: 'tool_call_finished',
        toolCallId: 'tc_no_out',
        toolName: 'read_file',
        category: 'read',
        isError: false,
        rawPointer: PTR,
      },
    ];

    const inspected = extractInspectedFiles(events, repo);
    assert.deepEqual(inspected, [
      'src/index.ts',
      'src/utils',
      '.',
      outside.replace(/\\/g, '/'),
      'src/trimmed.ts',
      path.resolve(repo, '..').replace(/\\/g, '/'),
      '/',
    ]);

    const repoLess = extractInspectedFiles(
      [
        {
          ...BASE,
          type: 'tool_call_started',
          toolCallId: 'tc_4',
          toolName: 'read_file',
          category: 'read',
          input: { paths: ['./docs\\guide/', './', '/', 'a/', 'foo/./bar', '   '] },
          rawPointer: PTR,
        },
      ],
      null,
    );
    assert.deepEqual(repoLess, ['docs/guide', '/', 'a', 'foo/./bar']);
  });

  it('concatenates thinking_delta events, ignores empty whitespace, and truncates above MAX_PERSISTED_THINKING_CHARS', () => {
    assert.equal(extractThinkingText([]), undefined);
    assert.equal(
      extractThinkingText([
        { ...BASE, type: 'thinking_delta', delta: '' },
        { ...BASE, type: 'thinking_delta', delta: '   \n  ' },
      ]),
      undefined,
    );
    assert.equal(
      extractThinkingText([
        { ...BASE, type: 'text_delta', delta: 'not thinking' },
        { ...BASE, type: 'thinking_delta', delta: '  step 1 ' },
        { ...BASE, type: 'thinking_delta', delta: '' },
        { ...BASE, type: 'thinking_delta', delta: 'step 2  ' },
      ]),
      'step 1 step 2',
    );

    const exact = 'x'.repeat(MAX_PERSISTED_THINKING_CHARS);
    assert.equal(extractThinkingText([{ ...BASE, type: 'thinking_delta', delta: exact }]), exact);

    const huge = extractThinkingText([
      { ...BASE, type: 'thinking_delta', delta: 'a'.repeat(MAX_PERSISTED_THINKING_CHARS) },
      { ...BASE, type: 'thinking_delta', delta: 'b' },
      { ...BASE, type: 'thinking_delta', delta: 'ignored_after_break' },
    ]);
    assert.ok(huge !== undefined);
    assert.equal(huge.length, MAX_PERSISTED_THINKING_CHARS + 3);
    assert.equal(huge.endsWith('\n...[truncated]'), true);
    assert.equal(huge.includes('ignored_after_break'), false);
    assert.equal(huge.startsWith('a'.repeat(MAX_PERSISTED_THINKING_CHARS - 12)), true);
  });

  it('identifies policy failure completions by structured kind or fallback error regex', () => {
    assert.equal(
      isPolicyFailureCompletion({ policyFailureKind: 'out_of_scope_edits', error: null }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({ policyFailureKind: 'permission_denied', error: null }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({
        policyFailureKind: null,
        error: 'Blocked out-of-scope  edits in /etc',
      }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({
        policyFailureKind: null,
        error: 'Blocked out-of-scope paths',
      }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({
        policyFailureKind: null,
        error: 'ALLOW_PATHS VERIFICATION FAILED',
      }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({
        policyFailureKind: null,
        error: 'allow-paths verification failed',
      }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({
        policyFailureKind: null,
        error: 'git_metadata_protected: .git',
      }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({
        policyFailureKind: null,
        error: 'read_only_violation',
      }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({
        policyFailureKind: null,
        error: 'Tool permission denied by user',
      }),
      true,
    );
    assert.equal(
      isPolicyFailureCompletion({ policyFailureKind: null, error: 'Network socket closed' }),
      false,
    );
    assert.equal(isPolicyFailureCompletion({ policyFailureKind: null, error: null }), false);
    assert.equal(isPolicyFailureCompletion({ error: null }), false);
  });
});
