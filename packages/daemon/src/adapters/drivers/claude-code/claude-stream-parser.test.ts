import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CanonicalAgentEventSchema } from '@agent-delegate/contracts';
import {
  claudeFailureMessage,
  ClaudeStreamParser,
  type ClaudeParserEmitContext,
  type ClaudeResultFrame,
  usageFromClaudeResult,
} from './claude-stream-parser.js';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';

const CTX: ClaudeParserEmitContext = {
  runId: 'run_parser',
  sessionId: 'sess_parser',
  timestamp: '2026-01-01T00:00:00.000Z',
};

function frame(line: string, byteOffset = 0): StdoutLineFrame {
  return {
    filePath: '/state/logs/run_parser/agent.jsonl',
    byteOffset,
    byteLength: Buffer.byteLength(line, 'utf8'),
    line,
    terminatedBy: 'lf',
  };
}

function jsonFrame(value: unknown, byteOffset = 0): StdoutLineFrame {
  return frame(JSON.stringify(value), byteOffset);
}

function types(events: readonly { type: string }[]): string[] {
  return events.map((e) => e.type);
}

describe('ClaudeStreamParser (pure mapping unit tests)', () => {
  it('records session_id from system/init and emits nothing', () => {
    const p = new ClaudeStreamParser();
    const events = p.ingest(
      jsonFrame({
        type: 'system',
        subtype: 'init',
        session_id: 'claude_sess_abc',
        tools: ['Read'],
      }),
      CTX,
    );
    assert.deepEqual(events, []);
    assert.equal(p.snapshot().initSessionId, 'claude_sess_abc');
    assert.equal(p.nativeSessionId(), 'claude_sess_abc');
  });

  it('thinking_delta → thinking_delta; text_delta → text_delta in order and accumulates text', () => {
    const p = new ClaudeStreamParser();
    const e1 = p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Inspecting request...' },
        },
      }),
      CTX,
    );
    const e2 = p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'Hello from fake-' },
        },
      }),
      CTX,
    );
    const e3 = p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'claude!' },
        },
      }),
      CTX,
    );
    assert.deepEqual(types(e1), ['thinking_delta']);
    assert.deepEqual(types(e2), ['text_delta']);
    assert.deepEqual(types(e3), ['text_delta']);
    assert.equal((e1[0] as { delta: string }).delta, 'Inspecting request...');
    assert.equal((e2[0] as { delta: string }).delta, 'Hello from fake-');
    assert.equal(p.snapshot().text, 'Hello from fake-claude!');
    for (const ev of [...e1, ...e2, ...e3]) {
      CanonicalAgentEventSchema.parse(ev);
    }
  });

  it('assistant text block is NOT re-emitted when text was already streamed', () => {
    const p = new ClaudeStreamParser();
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'streamed' },
        },
      }),
      CTX,
    );
    const events = p.ingest(
      jsonFrame({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'streamed' }],
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      }),
      CTX,
    );
    assert.deepEqual(events, []);
    assert.equal(p.snapshot().text, 'streamed');
  });

  it('assistant text block IS emitted once when no text_delta was streamed for that message', () => {
    const p = new ClaudeStreamParser();
    const events = p.ingest(
      jsonFrame({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'unstreamed' }] },
      }),
      CTX,
    );
    assert.deepEqual(types(events), ['text_delta']);
    assert.equal((events[0] as { delta: string }).delta, 'unstreamed');
    // A second assistant message without deltas emits again (per-message tracker).
    const again = p.ingest(
      jsonFrame({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
      }),
      CTX,
    );
    assert.deepEqual(types(again), ['text_delta']);
    assert.equal(p.snapshot().text, 'unstreamedsecond');
  });

  it('assistant tool_use → tool_call_started with category/input/rawPointer; content_block_start dedupes', () => {
    const p = new ClaudeStreamParser();
    const start = p.ingest(
      jsonFrame(
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 2,
            content_block: {
              type: 'tool_use',
              id: 'toolu_read_01',
              name: 'Read',
              input: { file_path: 'README.md' },
            },
          },
        },
        100,
      ),
      CTX,
    );
    assert.deepEqual(types(start), ['tool_call_started']);
    const started = start[0];
    assert.equal(started.type === 'tool_call_started' && started.toolCallId, 'toolu_read_01');
    assert.equal(started.type === 'tool_call_started' && started.category, 'read');
    assert.equal(started.type === 'tool_call_started' && started.rawPointer.byteOffset, 100);
    CanonicalAgentEventSchema.parse(started);

    const dup = p.ingest(
      jsonFrame({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_read_01',
              name: 'Read',
              input: { file_path: 'README.md' },
            },
          ],
        },
      }),
      CTX,
    );
    assert.deepEqual(dup, [], 'duplicate tool_use must not re-emit tool_call_started');

    // Bash tool → category bash; a tool_use without prior content_block_start emits from the assistant frame.
    const bash = p.ingest(
      jsonFrame({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_perm_001',
              name: 'Bash',
              input: { command: 'git push origin main' },
            },
          ],
        },
      }),
      CTX,
    );
    assert.deepEqual(types(bash), ['tool_call_started']);
    assert.equal(bash[0].type === 'tool_call_started' && bash[0].category, 'bash');
  });

  it('user tool_result → tool_call_finished with normalized output, isError and category carried from start', () => {
    const p = new ClaudeStreamParser();
    p.ingest(
      jsonFrame({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_read_01',
              name: 'Read',
              input: { file_path: 'README.md' },
            },
          ],
        },
      }),
      CTX,
    );
    const ok = p.ingest(
      jsonFrame(
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_read_01',
                content: '# README\nSimulated read output.',
                is_error: false,
              },
            ],
          },
        },
        200,
      ),
      CTX,
    );
    assert.deepEqual(types(ok), ['tool_call_finished']);
    const fin = ok[0];
    assert.equal(fin.type === 'tool_call_finished' && fin.isError, false);
    assert.equal(fin.type === 'tool_call_finished' && fin.category, 'read');
    assert.equal(
      fin.type === 'tool_call_finished' && fin.output,
      '# README\nSimulated read output.',
    );
    assert.equal(fin.type === 'tool_call_finished' && fin.rawPointer.byteOffset, 200);
    CanonicalAgentEventSchema.parse(fin);

    // Array content blocks + is_error true + unknown tool id → category 'other'.
    const err = p.ingest(
      jsonFrame({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_unknown_9',
              content: [{ type: 'text', text: 'Permission denied: nope' }],
              is_error: true,
            },
          ],
        },
      }),
      CTX,
    );
    assert.equal(err[0].type === 'tool_call_finished' && err[0].isError, true);
    assert.equal(err[0].type === 'tool_call_finished' && err[0].output, 'Permission denied: nope');
    assert.equal(err[0].type === 'tool_call_finished' && err[0].category, 'other');
  });

  it('result frame is recorded (not emitted) and nativeSessionId prefers result.session_id', () => {
    const p = new ClaudeStreamParser();
    p.ingest(jsonFrame({ type: 'system', subtype: 'init', session_id: 'claude_sess_init' }), CTX);
    const events = p.ingest(
      jsonFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 25,
        num_turns: 1,
        result: 'Hello from fake-claude! Echo: hi',
        session_id: 'claude_sess_result',
        total_cost_usd: 0.0021,
        usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 20 },
      }),
      CTX,
    );
    assert.deepEqual(events, []);
    const snap = p.snapshot();
    assert.ok(snap.result);
    assert.equal(snap.result.subtype, 'success');
    assert.equal(snap.result.isError, false);
    assert.equal(snap.result.durationMs, 25);
    assert.equal(snap.result.totalCostUsd, 0.0021);
    assert.equal(p.nativeSessionId(), 'claude_sess_result');
    assert.deepEqual(usageFromClaudeResult(snap.result), {
      inputTokens: 120,
      outputTokens: 45,
      cachedInputTokens: 20,
      costUsd: 0.0021,
    });
  });

  it('error result: errors[] drive the failure message; isRateLimitMessage-compatible text preserved', () => {
    const p = new ClaudeStreamParser();
    p.ingest(
      jsonFrame({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        duration_ms: 7,
        num_turns: 1,
        result: '429 Too Many Requests: rate_limit_error - usage limit exceeded, retry after 60s',
        errors: ['429 Too Many Requests: rate_limit_error - usage limit exceeded, retry after 60s'],
        session_id: 'claude_sess_rl',
        usage: { input_tokens: 20, output_tokens: 0 },
      }),
      CTX,
    );
    const snap = p.snapshot();
    assert.ok(snap.result);
    assert.equal(snap.result.isError, true);
    assert.equal(
      claudeFailureMessage(snap.result, ''),
      '429 Too Many Requests: rate_limit_error - usage limit exceeded, retry after 60s',
    );
    assert.deepEqual(usageFromClaudeResult(snap.result), { inputTokens: 20, outputTokens: 0 });

    const noErrors: ClaudeResultFrame = {
      subtype: 'error_during_execution',
      isError: true,
      durationMs: undefined,
      result: '',
      errors: [],
      session_id: null,
      totalCostUsd: undefined,
      usage: null,
    };
    assert.equal(claudeFailureMessage(noErrors, 'stderr tail here'), 'stderr tail here');
    assert.equal(claudeFailureMessage(noErrors, ''), 'Claude Code reported an execution error.');
  });

  it('malformed lines (junk, unterminated JSON, blank, oversized) produce ZERO events and are counted', () => {
    const p = new ClaudeStreamParser();
    assert.deepEqual(p.ingest(frame('not-valid-json stray diagnostic banner'), CTX), []);
    assert.deepEqual(p.ingest(frame('{"type":"broken","unterminated":'), CTX), []);
    assert.deepEqual(p.ingest(frame(''), CTX), []);
    p.noteOversizedLine();
    assert.equal(p.snapshot().malformedLines, 4);
    assert.equal(p.snapshot().text, '');
  });

  it('giant (> 64 KiB) text_delta survives intact as a single event', () => {
    const p = new ClaudeStreamParser();
    const giant = `中文🚀_GIANT_PAYLOAD_START_${'x'.repeat(96 * 1024)}_GIANT_PAYLOAD_END`;
    const f = jsonFrame({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: giant } },
    });
    assert.ok(f.byteLength > 65536);
    const events = p.ingest(f, CTX);
    assert.deepEqual(types(events), ['text_delta']);
    assert.equal((events[0] as { delta: string }).delta, giant);
    assert.equal(p.snapshot().text, giant);
  });

  it('rejects unsafe session ids: nativeSessionId returns null for "-"-prefixed / traversal ids', () => {
    const p = new ClaudeStreamParser();
    p.ingest(jsonFrame({ type: 'system', subtype: 'init', session_id: '-abc' }), CTX);
    assert.equal(p.nativeSessionId(), null);
    const q = new ClaudeStreamParser();
    q.ingest(jsonFrame({ type: 'system', subtype: 'init', session_id: '../etc' }), CTX);
    assert.equal(q.nativeSessionId(), null);
    // Falls back to init when the result id is unsafe.
    const r = new ClaudeStreamParser();
    r.ingest(jsonFrame({ type: 'system', subtype: 'init', session_id: 'claude_sess_ok' }), CTX);
    r.ingest(
      jsonFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        session_id: 'a b',
      }),
      CTX,
    );
    assert.equal(r.nativeSessionId(), 'claude_sess_ok');
  });

  it('unknown frame types and non-array content are ignored silently', () => {
    const p = new ClaudeStreamParser();
    assert.deepEqual(p.ingest(jsonFrame({ type: 'something_new', payload: 1 }), CTX), []);
    assert.deepEqual(
      p.ingest(jsonFrame({ type: 'assistant', message: { content: 'not-array' } }), CTX),
      [],
    );
    assert.deepEqual(
      p.ingest(
        jsonFrame({
          type: 'user',
          message: { content: [{ type: 'text', text: 'plain user text' }] },
        }),
        CTX,
      ),
      [],
    );
    assert.deepEqual(
      p.ingest(
        jsonFrame({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'input_json_delta', partial_json: '{}' },
          },
        }),
        CTX,
      ),
      [],
    );
    assert.equal(p.snapshot().malformedLines, 0);
  });

  it('AD-16 consumeSteerResult clears intermediate result, preserves session id & text, and allows Turn 2 result', () => {
    const p = new ClaudeStreamParser();
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'QA-A-START' },
        },
      }),
      CTX,
    );
    p.ingest(
      jsonFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 12,
        num_turns: 1,
        result: 'QA-A-START',
        session_id: 'claude_sess_steer_1',
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      CTX,
    );
    assert.ok(p.snapshot().result !== null);

    const consumed = p.consumeSteerResult();
    assert.ok(consumed !== null);
    assert.equal(consumed.result, 'QA-A-START');
    assert.equal(p.snapshot().result, null);
    assert.equal(p.snapshot().initSessionId, 'claude_sess_steer_1');
    assert.equal(p.nativeSessionId(), 'claude_sess_steer_1');
    assert.equal(p.consumedSteerResultCount(), 1);
    assert.equal(p.snapshot().sawTextDeltaForMessage, false);

    // Turn 2 assistant fallback + result still emits and completes cleanly
    const t2Events = p.ingest(
      jsonFrame({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'QA-B-FINAL' }] },
      }),
      CTX,
    );
    assert.deepEqual(types(t2Events), ['text_delta']);
    p.ingest(
      jsonFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 20,
        num_turns: 2,
        result: 'QA-B-FINAL',
        session_id: 'claude_sess_steer_1',
        usage: { input_tokens: 15, output_tokens: 8 },
      }),
      CTX,
    );
    assert.equal(p.snapshot().text, 'QA-A-STARTQA-B-FINAL');
    assert.equal(p.snapshot().result?.result, 'QA-B-FINAL');

    // restoreSteerResult restores when an optimistic steer fails before Turn 2 arrives
    const p2 = new ClaudeStreamParser();
    p2.ingest(
      jsonFrame({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Turn1',
        session_id: 'claude_sess_r',
      }),
      CTX,
    );
    const c2 = p2.consumeSteerResult()!;
    assert.equal(p2.snapshot().result, null);
    p2.restoreSteerResult(c2);
    assert.equal(p2.snapshot().result?.result, 'Turn1');
  });

  it('accumulates input_json_delta chunks, emits tool_call_updated on content_block_stop idempotently, and clears on message_start / consumeSteerResult', () => {
    const p = new ClaudeStreamParser();

    // 1. content_block_start with empty input {} -> input_json_delta chunks -> content_block_stop -> tool_call_updated
    const started = p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu_delta_1', name: 'Read', input: {} },
        },
      }),
      CTX,
    );
    assert.deepEqual(types(started), ['tool_call_started']);

    assert.deepEqual(
      p.ingest(
        jsonFrame({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"file_path":' },
          },
        }),
        CTX,
      ),
      [],
    );
    assert.deepEqual(
      p.ingest(
        jsonFrame({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '"src/a.ts"}' },
          },
        }),
        CTX,
      ),
      [],
    );

    const stopped = p.ingest(
      jsonFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }),
      CTX,
    );
    assert.deepEqual(types(stopped), ['tool_call_updated']);
    const upd = stopped[0] as {
      type: 'tool_call_updated';
      toolCallId: string;
      input?: unknown;
      inputTruncated?: boolean;
    };
    assert.equal(upd.toolCallId, 'tu_delta_1');
    assert.deepEqual(upd.input, { file_path: 'src/a.ts' });
    assert.equal(upd.inputTruncated, undefined);

    // Second stop on same index is idempotent []
    assert.deepEqual(
      p.ingest(
        jsonFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }),
        CTX,
      ),
      [],
    );

    // Subsequent assistant frame for already-emitted id must NOT duplicate tool_call_updated
    assert.deepEqual(
      p.ingest(
        jsonFrame({
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'tu_delta_1',
                name: 'Read',
                input: { file_path: 'src/a.ts' },
              },
            ],
          },
        }),
        CTX,
      ),
      [],
    );

    // 2. message_start clears stale activeToolBlocksByIndex from interrupted message
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu_stale', name: 'Bash', input: {} },
        },
      }),
      CTX,
    );
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"command":"rm -rf /' },
        },
      }),
      CTX,
    );
    assert.deepEqual(
      p.ingest(
        jsonFrame({ type: 'stream_event', event: { type: 'message_start', message: {} } }),
        CTX,
      ),
      [],
    );
    // Stop on index 0 after message_start emits nothing
    assert.deepEqual(
      p.ingest(
        jsonFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }),
        CTX,
      ),
      [],
    );

    // 3. consumeSteerResult clears activeToolBlocksByIndex while preserving startedToolCalls
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'tu_steer_blk', name: 'Bash', input: {} },
        },
      }),
      CTX,
    );
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"command":"echo' },
        },
      }),
      CTX,
    );
    p.ingest(jsonFrame({ type: 'result', subtype: 'success', is_error: false, result: '' }), CTX);
    p.consumeSteerResult();
    assert.deepEqual(
      p.ingest(
        jsonFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }),
        CTX,
      ),
      [],
    );
    assert.equal(p.snapshot().startedToolCalls.has('tu_steer_blk'), true);

    // 4. emitToolCallStarted with non-empty input prevents assistant duplicate; empty start allows assistant fallback
    const startedNonEmpty = p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 2,
          content_block: {
            type: 'tool_use',
            id: 'tu_full_start',
            name: 'Read',
            input: { file_path: 'x.ts' },
          },
        },
      }),
      CTX,
    );
    assert.deepEqual(types(startedNonEmpty), ['tool_call_started']);
    assert.deepEqual(
      p.ingest(
        jsonFrame({
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'tu_full_start', name: 'Read', input: { file_path: 'x.ts' } },
            ],
          },
        }),
        CTX,
      ),
      [],
    );

    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 3,
          content_block: { type: 'tool_use', id: 'tu_asst_fallback', name: 'Read', input: {} },
        },
      }),
      CTX,
    );
    const asstFallback = p.ingest(
      jsonFrame({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu_asst_fallback',
              name: 'Read',
              input: { file_path: 'from_asst.ts' },
            },
          ],
        },
      }),
      CTX,
    );
    assert.deepEqual(types(asstFallback), ['tool_call_updated']);
    assert.deepEqual((asstFallback[0] as { input?: unknown }).input, { file_path: 'from_asst.ts' });
  });

  it('projects 3 MB Write input_json_delta payload to <= 65_536 bytes with inputTruncated: true and preserves file_path', () => {
    const p = new ClaudeStreamParser();
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu_write_3mb', name: 'Write', input: {} },
        },
      }),
      CTX,
    );
    const bigContent = 'A'.repeat(3 * 1024 * 1024);
    const payload = JSON.stringify({ file_path: 'src/big-file.ts', content: bigContent });
    const mid = Math.floor(payload.length / 2);
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: payload.slice(0, mid) },
        },
      }),
      CTX,
    );
    p.ingest(
      jsonFrame({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: payload.slice(mid) },
        },
      }),
      CTX,
    );
    const out = p.ingest(
      jsonFrame({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }),
      CTX,
    );
    assert.deepEqual(types(out), ['tool_call_updated']);
    const upd = out[0] as { input?: Record<string, unknown>; inputTruncated?: boolean };
    assert.equal(upd.inputTruncated, true);
    assert.equal(upd.input?.['file_path'], 'src/big-file.ts');
    assert.ok(Buffer.byteLength(JSON.stringify(upd.input), 'utf8') <= 65_536);
  });
});
