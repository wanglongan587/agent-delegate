import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RawLogPointer } from '@agent-delegate/shared';
import {
  fromOpenCodeReply,
  mapServeEvent,
  parsePermissionRecord,
  toOpenCodeReply,
  type OpenCodeSseEvent,
} from './opencode-sse-mapper.js';
import { parseSseJson, type SseFrame } from './sse-parser.js';

const CTX = { runId: 'run_oc1', sessionId: 'sess_oc1', sessionIdFilter: 'ses_abc' };
const P: RawLogPointer = { filePath: '/logs/run_oc1/driver-events.jsonl', byteOffset: 0, byteLength: 50 };

function frame(event: OpenCodeSseEvent): SseFrame {
  return { data: JSON.stringify(event) };
}

/** Round-trips an event through the SSE wire form exactly like the serve client does. */
function viaSse(event: OpenCodeSseEvent): OpenCodeSseEvent {
  const parsed = parseSseJson<OpenCodeSseEvent>(frame(event));
  assert.ok(parsed !== null, 'SSE data payload must parse');
  return parsed;
}

describe('opencode-sse-mapper (pure)', () => {
  it('maps reasoning/text/step-finish/tool parts with the provided rawPointer and usage fields', () => {
    const reasoning = mapServeEvent({ type: 'message.part.updated', properties: { part: { type: 'reasoning', text: 'Analyzing...' }, delta: 'Analyzing...' } }, P, CTX);
    assert.equal(reasoning.kind === 'events' ? reasoning.events[0]!.type : null, 'thinking_delta');

    const text = mapServeEvent({ type: 'message.part.updated', properties: { part: { type: 'text', text: 'Hello' }, delta: 'Hello' } }, P, CTX);
    assert.equal(text.kind === 'events' ? text.events[0]!.type : null, 'text_delta');

    const started = mapServeEvent(
      viaSse({ type: 'message.part.updated', properties: { part: { id: 'prt_1', sessionID: 'ses_abc', type: 'tool', callID: 'call_read_1', tool: 'read', state: { status: 'running', input: { filePath: 'README.md' } } } } }),
      P,
      CTX,
    );
    assert.equal(started.kind, 'events');
    if (started.kind === 'events') {
      const ev = started.events[0]!;
      assert.equal(ev.type, 'tool_call_started');
      if (ev.type === 'tool_call_started') {
        assert.equal(ev.toolName, 'read');
        assert.equal(ev.category, 'read');
        assert.equal(ev.toolCallId, 'call_read_1');
        assert.deepEqual(ev.input, { filePath: 'README.md' });
        assert.deepEqual(ev.rawPointer, P);
      }
    }

    const finished = mapServeEvent(
      { type: 'message.part.updated', properties: { part: { type: 'tool', callID: 'call_read_1', tool: 'read', state: { status: 'completed', input: { filePath: 'README.md' }, output: '# README\nSimulated read output.' } } } },
      P,
      CTX,
    );
    if (finished.kind === 'events' && finished.events[0]!.type === 'tool_call_finished') {
      assert.equal(finished.events[0]!.isError, false);
      assert.equal(finished.events[0]!.output, '# README\nSimulated read output.');
    } else {
      assert.fail('expected tool_call_finished');
    }

    const usage = mapServeEvent(
      { type: 'message.part.updated', properties: { part: { type: 'step-finish', reason: 'stop', cost: 0.0018, tokens: { input: 105, output: 38, reasoning: 10, cache: { read: 12, write: 0 } } } } },
      P,
      CTX,
    );
    if (usage.kind === 'events' && usage.events[0]!.type === 'usage_updated') {
      const ev = usage.events[0]!;
      assert.deepEqual([ev.inputTokens, ev.outputTokens, ev.reasoningTokens, ev.cachedInputTokens, ev.costUsd], [105, 38, 10, 12, 0.0018]);
    } else {
      assert.fail('expected usage_updated');
    }
  });

  it('step-finish surfaces the part reason as stopReason on the events result (no-step-finish parts carry none)', () => {
    const withReason = mapServeEvent(
      { type: 'message.part.updated', properties: { part: { type: 'step-finish', reason: 'stop', cost: 0.0018, tokens: { input: 105, output: 38, reasoning: 10, cache: { read: 12, write: 0 } } } } },
      P,
      CTX,
    );
    assert.equal(withReason.kind, 'events');
    if (withReason.kind === 'events') {
      assert.equal(withReason.stopReason, 'stop');
      assert.equal(withReason.events[0]!.type, 'usage_updated');
    }
    const lengthReason = mapServeEvent(
      { type: 'message.part.updated', properties: { part: { type: 'step-finish', reason: 'length', tokens: { input: 1, output: 2 } } } },
      P,
      CTX,
    );
    assert.equal(lengthReason.kind === 'events' ? lengthReason.stopReason : null, 'length');
    // A step-finish without a reason must not fabricate one.
    const noReason = mapServeEvent(
      { type: 'message.part.updated', properties: { part: { type: 'step-finish', tokens: { input: 1, output: 2 } } } },
      P,
      CTX,
    );
    assert.equal(noReason.kind, 'events');
    if (noReason.kind === 'events') {
      assert.equal(noReason.stopReason, undefined);
    }
    // Non-step-finish parts never carry a stopReason.
    const text = mapServeEvent({ type: 'message.part.updated', properties: { part: { type: 'text', text: 'Hello' }, delta: 'Hello' } }, P, CTX);
    assert.equal(text.kind === 'events' ? text.stopReason : 'not-events', undefined);
  });

  it('maps terminal events: session.idle, session.error (RateLimitError 429 / UnknownError), MessageAbortedError -> aborted', () => {
    assert.deepEqual(mapServeEvent({ type: 'session.idle', properties: { sessionID: 'ses_abc' } }, P, CTX), { kind: 'terminal', terminal: { kind: 'idle' } });
    const rl = mapServeEvent({ type: 'session.error', properties: { sessionID: 'ses_abc', error: { name: 'RateLimitError', data: { message: '429 Too Many Requests', statusCode: 429 } } } }, P, CTX);
    assert.deepEqual(rl, { kind: 'terminal', terminal: { kind: 'error', errorName: 'RateLimitError', message: '429 Too Many Requests', statusCode: 429 } });
    const unknown = mapServeEvent({ type: 'session.error', properties: { sessionID: 'ses_abc', error: { name: 'UnknownError', data: { message: 'boom', statusCode: 500 } } } }, P, CTX);
    assert.deepEqual(unknown, { kind: 'terminal', terminal: { kind: 'error', errorName: 'UnknownError', message: 'boom', statusCode: 500 } });
    const aborted = mapServeEvent({ type: 'session.error', properties: { sessionID: 'ses_abc', error: { name: 'MessageAbortedError', data: { message: 'Turn aborted' } } } }, P, CTX);
    assert.deepEqual(aborted, { kind: 'terminal', terminal: { kind: 'aborted', errorName: 'MessageAbortedError', message: 'Turn aborted' } });
  });

  it('maps permission.asked into a record; ignores server.connected / session.status / permission.replied', () => {
    const perm = mapServeEvent(
      {
        type: 'permission.asked',
        properties: { id: 'perm_1', sessionID: 'ses_abc', permission: 'bash', patterns: ['git push origin main'], metadata: { command: 'git push origin main' }, tool: { messageID: 'msg_1', callID: 'call_perm_1' } },
      },
      P,
      CTX,
    );
    assert.equal(perm.kind, 'permission');
    if (perm.kind === 'permission') {
      assert.deepEqual(perm.record, { id: 'perm_1', sessionId: 'ses_abc', permission: 'bash', patterns: ['git push origin main'], command: 'git push origin main', toolCallId: 'call_perm_1', messageId: 'msg_1' });
    }
    assert.deepEqual(mapServeEvent({ type: 'server.connected', properties: {} }, P, CTX), { kind: 'ignored' });
    assert.deepEqual(mapServeEvent({ type: 'session.status', properties: { sessionID: 'ses_abc', status: { type: 'idle' } } }, P, CTX), { kind: 'ignored' });
    assert.deepEqual(mapServeEvent({ type: 'permission.replied', properties: { sessionID: 'ses_abc', requestID: 'perm_1', reply: 'once' } }, P, CTX), { kind: 'ignored' });
  });

  it('filters events for other sessions and until a session filter is set', () => {
    assert.deepEqual(mapServeEvent({ type: 'session.idle', properties: { sessionID: 'ses_OTHER' } }, P, CTX), { kind: 'ignored' });
    assert.deepEqual(mapServeEvent({ type: 'session.idle', properties: { sessionID: 'ses_abc' } }, P, { ...CTX, sessionIdFilter: null }), { kind: 'ignored' });
    // Events without any session id (server.connected) are accepted for the current session.
    assert.deepEqual(mapServeEvent({ type: 'server.connected', properties: {} }, P, CTX), { kind: 'ignored' });
  });

  it('ignores malformed events and unknown types', () => {
    assert.deepEqual(mapServeEvent({ type: '', properties: {} }, P, CTX), { kind: 'ignored' });
    assert.deepEqual(mapServeEvent({ type: 'message.part.updated', properties: { part: 'nope' } }, P, CTX), { kind: 'ignored' });
    assert.deepEqual(mapServeEvent({ type: 'message.part.updated', properties: { part: { type: 'tool', callID: '', tool: 'x' } } }, P, CTX), { kind: 'ignored' });
    assert.deepEqual(mapServeEvent({ type: 'something.new', properties: { sessionID: 'ses_abc' } }, P, CTX), { kind: 'ignored' });
    assert.equal(parsePermissionRecord({ id: 'x' }), null);
  });

  it('toOpenCodeReply / fromOpenCodeReply round-trip', () => {
    assert.equal(toOpenCodeReply('allow_once'), 'once');
    assert.equal(toOpenCodeReply('allow_session'), 'always');
    assert.equal(toOpenCodeReply('deny'), 'reject');
    assert.equal(fromOpenCodeReply('once'), 'allow_once');
    assert.equal(fromOpenCodeReply('always'), 'allow_session');
    assert.equal(fromOpenCodeReply('reject'), 'deny');
    assert.equal(fromOpenCodeReply('garbage'), 'deny');
  });
});
