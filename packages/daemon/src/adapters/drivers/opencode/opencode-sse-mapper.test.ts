import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RawLogPointer } from '@agent-delegate/contracts';
import {
  createOpenCodeSseMapperState,
  fromOpenCodeReply,
  mapServeEvent,
  parsePermissionRecord,
  toOpenCodeReply,
  type OpenCodeSseEvent,
} from './opencode-sse-mapper.js';
import { parseSseJson, type SseFrame } from './sse-parser.js';

const CTX = { runId: 'run_oc1', sessionId: 'sess_oc1', sessionIdFilter: 'ses_abc' };
const P: RawLogPointer = {
  filePath: '/logs/run_oc1/driver-events.jsonl',
  byteOffset: 0,
  byteLength: 50,
};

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
    const reasoning = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: { part: { type: 'reasoning', text: 'Analyzing...' }, delta: 'Analyzing...' },
      },
      P,
      CTX,
    );
    assert.equal(reasoning.kind === 'events' ? reasoning.events[0]!.type : null, 'thinking_delta');

    const text = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: { part: { type: 'text', text: 'Hello' }, delta: 'Hello' },
      },
      P,
      CTX,
    );
    assert.equal(text.kind === 'events' ? text.events[0]!.type : null, 'text_delta');

    const started = mapServeEvent(
      viaSse({
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'prt_1',
            sessionID: 'ses_abc',
            type: 'tool',
            callID: 'call_read_1',
            tool: 'read',
            state: { status: 'running', input: { filePath: 'README.md' } },
          },
        },
      }),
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
      {
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'tool',
            callID: 'call_read_1',
            tool: 'read',
            state: {
              status: 'completed',
              input: { filePath: 'README.md' },
              output: '# README\nSimulated read output.',
            },
          },
        },
      },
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
      {
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'step-finish',
            reason: 'stop',
            cost: 0.0018,
            tokens: { input: 105, output: 38, reasoning: 10, cache: { read: 12, write: 0 } },
          },
        },
      },
      P,
      CTX,
    );
    if (usage.kind === 'events' && usage.events[0]!.type === 'usage_updated') {
      const ev = usage.events[0]!;
      assert.deepEqual(
        [ev.inputTokens, ev.outputTokens, ev.reasoningTokens, ev.cachedInputTokens, ev.costUsd],
        [105, 38, 10, 12, 0.0018],
      );
    } else {
      assert.fail('expected usage_updated');
    }
  });

  it('step-finish surfaces the part reason as stopReason on the events result (no-step-finish parts carry none)', () => {
    const withReason = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: {
          part: {
            type: 'step-finish',
            reason: 'stop',
            cost: 0.0018,
            tokens: { input: 105, output: 38, reasoning: 10, cache: { read: 12, write: 0 } },
          },
        },
      },
      P,
      CTX,
    );
    assert.equal(withReason.kind, 'events');
    if (withReason.kind === 'events') {
      assert.equal(withReason.stopReason, 'stop');
      assert.equal(withReason.events[0]!.type, 'usage_updated');
    }
    const lengthReason = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: {
          part: { type: 'step-finish', reason: 'length', tokens: { input: 1, output: 2 } },
        },
      },
      P,
      CTX,
    );
    assert.equal(lengthReason.kind === 'events' ? lengthReason.stopReason : null, 'length');
    // A step-finish without a reason must not fabricate one.
    const noReason = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: { part: { type: 'step-finish', tokens: { input: 1, output: 2 } } },
      },
      P,
      CTX,
    );
    assert.equal(noReason.kind, 'events');
    if (noReason.kind === 'events') {
      assert.equal(noReason.stopReason, undefined);
    }
    // Non-step-finish parts never carry a stopReason.
    const text = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: { part: { type: 'text', text: 'Hello' }, delta: 'Hello' },
      },
      P,
      CTX,
    );
    assert.equal(text.kind === 'events' ? text.stopReason : 'not-events', undefined);
  });

  it('maps terminal events: session.idle, session.error (RateLimitError 429 / UnknownError), MessageAbortedError -> aborted', () => {
    assert.deepEqual(
      mapServeEvent({ type: 'session.idle', properties: { sessionID: 'ses_abc' } }, P, CTX),
      { kind: 'terminal', terminal: { kind: 'idle' } },
    );
    const rl = mapServeEvent(
      {
        type: 'session.error',
        properties: {
          sessionID: 'ses_abc',
          error: {
            name: 'RateLimitError',
            data: { message: '429 Too Many Requests', statusCode: 429 },
          },
        },
      },
      P,
      CTX,
    );
    assert.deepEqual(rl, {
      kind: 'terminal',
      terminal: {
        kind: 'error',
        errorName: 'RateLimitError',
        message: '429 Too Many Requests',
        statusCode: 429,
      },
    });
    const unknown = mapServeEvent(
      {
        type: 'session.error',
        properties: {
          sessionID: 'ses_abc',
          error: { name: 'UnknownError', data: { message: 'boom', statusCode: 500 } },
        },
      },
      P,
      CTX,
    );
    assert.deepEqual(unknown, {
      kind: 'terminal',
      terminal: { kind: 'error', errorName: 'UnknownError', message: 'boom', statusCode: 500 },
    });
    const aborted = mapServeEvent(
      {
        type: 'session.error',
        properties: {
          sessionID: 'ses_abc',
          error: { name: 'MessageAbortedError', data: { message: 'Turn aborted' } },
        },
      },
      P,
      CTX,
    );
    assert.deepEqual(aborted, {
      kind: 'terminal',
      terminal: { kind: 'aborted', errorName: 'MessageAbortedError', message: 'Turn aborted' },
    });
  });

  it('maps permission.asked into a record; ignores server.connected / session.status / permission.replied', () => {
    const perm = mapServeEvent(
      {
        type: 'permission.asked',
        properties: {
          id: 'perm_1',
          sessionID: 'ses_abc',
          permission: 'bash',
          patterns: ['git push origin main'],
          metadata: { command: 'git push origin main' },
          tool: { messageID: 'msg_1', callID: 'call_perm_1' },
        },
      },
      P,
      CTX,
    );
    assert.equal(perm.kind, 'permission');
    if (perm.kind === 'permission') {
      assert.deepEqual(perm.record, {
        id: 'perm_1',
        sessionId: 'ses_abc',
        permission: 'bash',
        patterns: ['git push origin main'],
        command: 'git push origin main',
        metadata: { command: 'git push origin main' },
        targetPaths: [],
        toolCallId: 'call_perm_1',
        messageId: 'msg_1',
      });
    }
    assert.deepEqual(mapServeEvent({ type: 'server.connected', properties: {} }, P, CTX), {
      kind: 'ignored',
    });
    assert.deepEqual(
      mapServeEvent(
        { type: 'session.status', properties: { sessionID: 'ses_abc', status: { type: 'idle' } } },
        P,
        CTX,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'permission.replied',
          properties: { sessionID: 'ses_abc', requestID: 'perm_1', reply: 'once' },
        },
        P,
        CTX,
      ),
      { kind: 'ignored' },
    );
  });

  it('filters events for other sessions and until a session filter is set', () => {
    assert.deepEqual(
      mapServeEvent({ type: 'session.idle', properties: { sessionID: 'ses_OTHER' } }, P, CTX),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapServeEvent({ type: 'session.idle', properties: { sessionID: 'ses_abc' } }, P, {
        ...CTX,
        sessionIdFilter: null,
      }),
      { kind: 'ignored' },
    );
    // Events without any session id (server.connected) are accepted for the current session.
    assert.deepEqual(mapServeEvent({ type: 'server.connected', properties: {} }, P, CTX), {
      kind: 'ignored',
    });
  });

  it('ignores malformed events and unknown types', () => {
    assert.deepEqual(mapServeEvent({ type: '', properties: {} }, P, CTX), { kind: 'ignored' });
    assert.deepEqual(
      mapServeEvent({ type: 'message.part.updated', properties: { part: 'nope' } }, P, CTX),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.updated',
          properties: { part: { type: 'tool', callID: '', tool: 'x' } },
        },
        P,
        CTX,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapServeEvent({ type: 'something.new', properties: { sessionID: 'ses_abc' } }, P, CTX),
      { kind: 'ignored' },
    );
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

  it('AUD-P0-05: extracts targetPaths from metadata.filepath and non-bash patterns without polluting command', () => {
    const rec = parsePermissionRecord({
      id: 'perm_edit_1',
      sessionID: 'ses_abc',
      permission: 'edit',
      patterns: ['src/app.ts'],
      metadata: { filepath: 'src/app.ts' },
      tool: { callID: 'call_edit_1', messageID: 'msg_2' },
    });
    assert.ok(rec !== null);
    assert.equal(rec.command, '');
    assert.deepEqual(rec.targetPaths, ['src/app.ts']);
    assert.deepEqual(rec.metadata, { filepath: 'src/app.ts' });
  });

  it('AUD-P1-13: maps message.part.delta incrementally and deduplicates repeated/final message.part.updated snapshots', () => {
    const state = createOpenCodeSseMapperState();
    const sCtx = { ...CTX, state };

    // Reasoning: updated("") -> delta("step 1") -> updated("step 1") -> single thinking_delta("step 1")
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.updated',
          properties: { part: { id: 'prt_r1', sessionID: 'ses_abc', type: 'reasoning', text: '' } },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );
    const rDelta = mapServeEvent(
      {
        type: 'message.part.delta',
        properties: { sessionID: 'ses_abc', partID: 'prt_r1', field: 'text', delta: 'step 1' },
      },
      P,
      sCtx,
    );
    assert.equal(rDelta.kind, 'events');
    if (rDelta.kind === 'events') {
      assert.equal(rDelta.events[0]!.type, 'thinking_delta');
      assert.equal((rDelta.events[0] as { delta: string }).delta, 'step 1');
    }
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.updated',
          properties: {
            part: { id: 'prt_r1', sessionID: 'ses_abc', type: 'reasoning', text: 'step 1' },
          },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );

    // Text: delta("Hello") -> delta(" world") -> updated("Hello world") -> only 2 deltas, 0 duplicates
    const t1 = mapServeEvent(
      {
        type: 'message.part.delta',
        properties: { sessionID: 'ses_abc', partID: 'prt_t1', field: 'text', delta: 'Hello' },
      },
      P,
      sCtx,
    );
    const t2 = mapServeEvent(
      {
        type: 'message.part.delta',
        properties: { sessionID: 'ses_abc', partID: 'prt_t1', field: 'text', delta: ' world' },
      },
      P,
      sCtx,
    );
    assert.equal(
      t1.kind === 'events' && t1.events[0]!.type === 'text_delta' ? t1.events[0]!.delta : '',
      'Hello',
    );
    assert.equal(
      t2.kind === 'events' && t2.events[0]!.type === 'text_delta' ? t2.events[0]!.delta : '',
      ' world',
    );
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.updated',
          properties: {
            part: { id: 'prt_t1', sessionID: 'ses_abc', type: 'text', text: 'Hello world' },
          },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );

    // Incremental snapshot-only updates without delta emit only unseen suffix
    const s1 = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: { part: { id: 'prt_t2', sessionID: 'ses_abc', type: 'text', text: 'abc' } },
      },
      P,
      sCtx,
    );
    const s2 = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: { part: { id: 'prt_t2', sessionID: 'ses_abc', type: 'text', text: 'abcdef' } },
      },
      P,
      sCtx,
    );
    const sDup = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: { part: { id: 'prt_t2', sessionID: 'ses_abc', type: 'text', text: 'abcdef' } },
      },
      P,
      sCtx,
    );
    assert.equal(
      s1.kind === 'events' && s1.events[0]!.type === 'text_delta' ? s1.events[0]!.delta : '',
      'abc',
    );
    assert.equal(
      s2.kind === 'events' && s2.events[0]!.type === 'text_delta' ? s2.events[0]!.delta : '',
      'def',
    );
    assert.deepEqual(sDup, { kind: 'ignored' });
  });

  it('AD-10: records message.updated roles and ignores user/system message parts & deltas while preserving assistant and unlabelled parts', () => {
    const state = createOpenCodeSseMapperState();
    const sCtx = { ...CTX, state };

    // 1. User message recorded via props.info -> both message.part.updated and message.part.delta ignored
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.updated',
          properties: { info: { id: 'msg_user_1', sessionID: 'ses_abc', role: 'user' } },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'prt_u1',
              sessionID: 'ses_abc',
              messageID: 'msg_user_1',
              type: 'text',
              text: '[Planner Wakeup] secret prompt',
            },
          },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.delta',
          properties: {
            sessionID: 'ses_abc',
            messageID: 'msg_user_1',
            partID: 'prt_u1',
            field: 'text',
            delta: 'echoed delta',
          },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );
    // Even if a subsequent message.part.delta omits messageID, partID -> messageID mapping still suppresses it.
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.delta',
          properties: {
            sessionID: 'ses_abc',
            partID: 'prt_u1',
            field: 'text',
            delta: 'more user echo',
          },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );

    // 2. System message recorded via flat props -> ignored
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.updated',
          properties: { id: 'msg_sys_1', sessionID: 'ses_abc', role: 'system' },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.part.updated',
          properties: {
            messageID: 'msg_sys_1',
            part: { id: 'prt_s1', sessionID: 'ses_abc', type: 'text', text: 'System instructions' },
          },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );

    // 3. Message from a DIFFERENT session is filtered out by sessionMatches even via info.sessionID
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.updated',
          properties: { info: { id: 'msg_other_sess', sessionID: 'ses_OTHER', role: 'user' } },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );
    assert.equal(state.messageRoles.has('msg_other_sess'), false);

    // 4. Assistant message -> mapped normally
    assert.deepEqual(
      mapServeEvent(
        {
          type: 'message.updated',
          properties: { info: { id: 'msg_asst_1', sessionID: 'ses_abc', role: 'assistant' } },
        },
        P,
        sCtx,
      ),
      { kind: 'ignored' },
    );
    const asstDelta = mapServeEvent(
      {
        type: 'message.part.delta',
        properties: {
          sessionID: 'ses_abc',
          messageID: 'msg_asst_1',
          partID: 'prt_a1',
          field: 'text',
          delta: 'QA-REPLY-T0',
        },
      },
      P,
      sCtx,
    );
    assert.equal(asstDelta.kind, 'events');
    if (asstDelta.kind === 'events') {
      assert.equal(asstDelta.events[0]!.type, 'text_delta');
      assert.equal((asstDelta.events[0] as { delta: string }).delta, 'QA-REPLY-T0');
    }

    // 5. Unknown messageID (no prior message.updated) -> still mapped for backward compatibility
    const unlabelled = mapServeEvent(
      {
        type: 'message.part.updated',
        properties: {
          part: {
            id: 'prt_unk',
            sessionID: 'ses_abc',
            messageID: 'msg_unknown',
            type: 'text',
            text: 'OK',
          },
        },
      },
      P,
      sCtx,
    );
    assert.equal(unlabelled.kind, 'events');
    assert.equal(state.emittedAnyPart, true);
  });
});
