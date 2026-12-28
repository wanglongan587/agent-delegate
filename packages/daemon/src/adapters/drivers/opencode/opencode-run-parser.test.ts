import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RawLogPointer } from '@agent-delegate/contracts';
import {
  createOpenCodeRunState,
  parseOpenCodeRunLine,
  parseOpenCodeJsonLine,
} from './opencode-run-parser.js';
import { buildOpenCodeRunLines } from '@agent-delegate/test-kit';

const CTX = { runId: 'run_oc_run', sessionId: 'sess_oc_run' };
const F: RawLogPointer = {
  filePath: '/logs/run_oc_run/agent.jsonl',
  byteOffset: 5,
  byteLength: 20,
};

describe('opencode-run-parser (pure)', () => {
  it('parses happy-chat (step_start -> text -> step_finish) with session id, usage and stopReason', () => {
    let state = createOpenCodeRunState();
    const events = [];
    for (const l of buildOpenCodeRunLines('happy-chat')) {
      const parsed = parseOpenCodeRunLine(l, state, F, CTX);
      state = parsed.state;
      if (parsed.kind === 'events') {
        events.push(...parsed.events);
      }
    }
    assert.equal(state.nativeSessionId, 'ses_run1');
    assert.equal(state.text, 'Hello from fake-opencode! Echo: hi');
    assert.deepEqual(state.usage, {
      inputTokens: 95,
      outputTokens: 34,
      cachedInputTokens: 10,
      reasoningTokens: 8,
      costUsd: 0.0015,
    });
    assert.equal(state.stopReason, 'stop');
    assert.equal(state.terminal, 'completed');
    assert.deepEqual(
      events.map((e) => e.type),
      ['text_delta', 'usage_updated'],
    );
  });

  it('tool_use emits tool_call_started + tool_call_finished with the same frame pointer', () => {
    let state = createOpenCodeRunState();
    const events = [];
    for (const l of buildOpenCodeRunLines('happy-tools')) {
      const parsed = parseOpenCodeRunLine(
        l,
        state,
        { ...F, byteOffset: 100, byteLength: 200 },
        CTX,
      );
      state = parsed.state;
      if (parsed.kind === 'events') {
        events.push(...parsed.events);
      }
    }
    const started = events.find((e) => e.type === 'tool_call_started');
    const finished = events.find((e) => e.type === 'tool_call_finished');
    assert.ok(
      started &&
        started.type === 'tool_call_started' &&
        started.toolName === 'read' &&
        started.category === 'read',
    );
    assert.deepEqual(started.rawPointer, {
      filePath: F.filePath,
      byteOffset: 100,
      byteLength: 200,
    });
    assert.ok(finished && finished.type === 'tool_call_finished' && finished.isError === false);
    assert.equal(finished.output, '# README\nSimulated read output.');
  });

  it('opencode-no-step-finish: text then exit -> terminal stays null and stopReason is undefined (driver reports completed)', () => {
    let state = createOpenCodeRunState();
    for (const l of buildOpenCodeRunLines('opencode-no-step-finish')) {
      state = parseOpenCodeRunLine(l, state, F, CTX).state;
    }
    assert.equal(state.terminal, null);
    assert.equal(state.stopReason, undefined);
    assert.equal(state.text, 'Partial output without step_finish.');
  });

  it('exit0-error: error line sets terminal=failed with name/message and no status code', () => {
    let state = createOpenCodeRunState();
    for (const l of buildOpenCodeRunLines('exit0-error')) {
      state = parseOpenCodeRunLine(l, state, F, CTX).state;
    }
    assert.equal(state.terminal, 'failed');
    assert.equal(state.errorName, 'UnknownError');
    assert.equal(state.errorMessage, 'Simulated OpenCode exit-0 logical error');
    assert.equal(state.statusCode, null);
  });

  it('rate-limit: error line carries statusCode 429', () => {
    let state = createOpenCodeRunState();
    for (const l of buildOpenCodeRunLines('rate-limit')) {
      state = parseOpenCodeRunLine(l, state, F, CTX).state;
    }
    assert.equal(state.terminal, 'failed');
    assert.equal(state.errorName, 'RateLimitError');
    assert.equal(state.statusCode, 429);
  });

  it('malformed-jsonl: stray/broken/empty lines ignored; 96 KiB text intact', () => {
    const giant = 'z'.repeat(96 * 1024);
    let state = createOpenCodeRunState();
    for (const l of buildOpenCodeRunLines('malformed-jsonl', giant)) {
      state = parseOpenCodeRunLine(l, state, F, CTX).state;
    }
    assert.equal(state.text, giant);
    assert.equal(state.terminal, 'completed');
  });

  it('ignores non-object JSON and unknown line types; parseOpenCodeJsonLine is tolerant', () => {
    assert.deepEqual(parseOpenCodeJsonLine(''), { ok: false });
    assert.deepEqual(parseOpenCodeJsonLine('{bad'), { ok: false });
    assert.deepEqual(parseOpenCodeJsonLine('42'), { ok: true, value: 42 });
    let state = createOpenCodeRunState();
    assert.equal(parseOpenCodeRunLine('42', state, F, CTX).kind, 'ignored');
    state = parseOpenCodeRunLine(
      JSON.stringify({ type: 'mystery', part: {} }),
      state,
      F,
      CTX,
    ).state;
    assert.equal(state.terminal, null);
  });

  it('AD-17: tool_use with status=error surfaces part.state.error as output when part.state.output is absent', () => {
    const state = createOpenCodeRunState();
    const line = JSON.stringify({
      type: 'tool_use',
      sessionID: 'ses_run1',
      part: {
        type: 'tool',
        callID: 'call_perm_err',
        tool: 'write',
        state: {
          status: 'error',
          input: { filePath: 'ordinary-QA.txt', content: 'hi' },
          error: 'The user rejected permission to use this specific tool call.',
        },
      },
    });
    const parsed = parseOpenCodeRunLine(line, state, F, CTX);
    assert.equal(parsed.kind, 'events');
    if (parsed.kind === 'events') {
      const finished = parsed.events.find((e) => e.type === 'tool_call_finished');
      assert.ok(finished && finished.type === 'tool_call_finished');
      assert.equal(finished.isError, true);
      assert.equal(finished.output, 'The user rejected permission to use this specific tool call.');
    }

    const emptyOutputParsed = parseOpenCodeRunLine(
      JSON.stringify({
        type: 'tool_use',
        sessionID: 'ses_run1',
        part: {
          type: 'tool',
          callID: 'call_perm_empty_out',
          tool: 'write',
          state: {
            status: 'error',
            input: { filePath: 'ordinary-QA.txt', content: 'hi' },
            output: '',
            error:
              'PermissionRejectedError: The user rejected permission to use this specific tool call.',
          },
        },
      }),
      state,
      F,
      CTX,
    );
    assert.equal(emptyOutputParsed.kind, 'events');
    if (emptyOutputParsed.kind === 'events') {
      const finished = emptyOutputParsed.events.find((e) => e.type === 'tool_call_finished');
      assert.ok(finished && finished.type === 'tool_call_finished');
      assert.equal(finished.isError, true);
      assert.equal(
        finished.output,
        'PermissionRejectedError: The user rejected permission to use this specific tool call.',
      );
    }
  });
});
