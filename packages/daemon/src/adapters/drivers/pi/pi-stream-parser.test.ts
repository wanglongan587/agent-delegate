import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CanonicalAgentEventSchema } from '@agent-delegate/contracts';
import {
  PI_MISSING_SESSION_ID_MESSAGE,
  type PiParserEmitContext,
  PiStreamParser,
  usageFromPiMessage,
} from './pi-stream-parser.js';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';

const CTX: PiParserEmitContext = {
  runId: 'run_pi_parser',
  sessionId: 'sess_pi_parser',
  timestamp: '2026-01-01T00:00:00.000Z',
};

function frame(line: string, byteOffset = 0): StdoutLineFrame {
  return {
    filePath: '/state/logs/run_pi_parser/agent.jsonl',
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

const USAGE = {
  input: 100,
  output: 36,
  cacheRead: 10,
  cacheWrite: 0,
  totalTokens: 146,
  cost: { total: 0.0014 },
};

describe('PiStreamParser (pure mapping unit tests)', () => {
  it('session header records id (no event) and nativeSessionId sanitizes it', () => {
    const p = new PiStreamParser();
    const events = p.ingest(
      jsonFrame({
        type: 'session',
        version: 3,
        id: 'pi_sess_83ea6419b6f2',
        timestamp: 't',
        cwd: '/repo',
      }),
      CTX,
    );
    assert.deepEqual(events, []);
    assert.equal(p.snapshot().headerSessionId, 'pi_sess_83ea6419b6f2');
    assert.equal(p.nativeSessionId(), 'pi_sess_83ea6419b6f2');

    const bad = new PiStreamParser();
    bad.ingest(jsonFrame({ type: 'session', id: '-bad' }), CTX);
    assert.equal(bad.nativeSessionId(), null);
    assert.equal(PI_MISSING_SESSION_ID_MESSAGE, 'Pi session file did not yield a session id');
  });

  it('agent_start / turn_start / message_start / message_end emit nothing', () => {
    const p = new PiStreamParser();
    for (const v of [
      { type: 'agent_start' },
      { type: 'turn_start' },
      { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'message_end', message: { role: 'user', content: [] } },
      { type: 'message_start', message: { role: 'assistant', content: [] } },
    ]) {
      assert.deepEqual(p.ingest(jsonFrame(v), CTX), []);
    }
  });

  it('message_update thinking_delta / text_delta → events in order; text accumulates; empty delta ignored', () => {
    const p = new PiStreamParser();
    const e1 = p.ingest(
      jsonFrame({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: 'Analyzing request...',
        },
      }),
      CTX,
    );
    const e2 = p.ingest(
      jsonFrame({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 1,
          delta: 'Hello from fake-pi!',
        },
      }),
      CTX,
    );
    const e3 = p.ingest(
      jsonFrame({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: '' },
      }),
      CTX,
    );
    const e4 = p.ingest(
      jsonFrame({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_delta', delta: 'x' },
      }),
      CTX,
    );
    assert.deepEqual(types(e1), ['thinking_delta']);
    assert.deepEqual(types(e2), ['text_delta']);
    assert.deepEqual(e3, []);
    assert.deepEqual(e4, []);
    assert.equal(p.snapshot().text, 'Hello from fake-pi!');
    for (const ev of [...e1, ...e2]) {
      CanonicalAgentEventSchema.parse(ev);
    }
  });

  it('tool_execution_start/update/end → started / updated(outputDelta) / finished(output,isError) with categories', () => {
    const p = new PiStreamParser();
    const start = p.ingest(
      jsonFrame(
        {
          type: 'tool_execution_start',
          toolCallId: 'call_pi_1',
          toolName: 'read',
          args: { path: 'README.md' },
        },
        10,
      ),
      CTX,
    );
    assert.deepEqual(types(start), ['tool_call_started']);
    const s = start[0];
    assert.equal(s.type === 'tool_call_started' && s.category, 'read');
    assert.equal(s.type === 'tool_call_started' && s.rawPointer.byteOffset, 10);
    assert.deepEqual(s.type === 'tool_call_started' && s.input, { path: 'README.md' });
    CanonicalAgentEventSchema.parse(s);

    const upd = p.ingest(
      jsonFrame({
        type: 'tool_execution_update',
        toolCallId: 'call_pi_1',
        toolName: 'read',
        args: { path: 'README.md' },
        partialResult: { content: [{ type: 'text', text: 'Reading...' }] },
      }),
      CTX,
    );
    assert.deepEqual(types(upd), ['tool_call_updated']);
    assert.equal(upd[0].type === 'tool_call_updated' && upd[0].outputDelta, 'Reading...');
    assert.equal(upd[0].type === 'tool_call_updated' && upd[0].category, 'read');

    const end = p.ingest(
      jsonFrame(
        {
          type: 'tool_execution_end',
          toolCallId: 'call_pi_1',
          toolName: 'read',
          result: { content: [{ type: 'text', text: '# README' }] },
          isError: false,
        },
        20,
      ),
      CTX,
    );
    assert.deepEqual(types(end), ['tool_call_finished']);
    const f = end[0];
    assert.equal(f.type === 'tool_call_finished' && f.output, '# README');
    assert.equal(f.type === 'tool_call_finished' && f.isError, false);
    assert.equal(f.type === 'tool_call_finished' && f.rawPointer.byteOffset, 20);
    CanonicalAgentEventSchema.parse(f);

    // bash tool + isError + duplicate start dedupe
    const dup = p.ingest(
      jsonFrame({
        type: 'tool_execution_start',
        toolCallId: 'call_pi_1',
        toolName: 'read',
        args: {},
      }),
      CTX,
    );
    assert.deepEqual(dup, []);
    const bashEnd = p.ingest(
      jsonFrame({
        type: 'tool_execution_end',
        toolCallId: 'call_pi_bash',
        toolName: 'bash',
        result: 'ORPHAN_GRANDCHILD_PID=1',
        isError: true,
      }),
      CTX,
    );
    assert.equal(bashEnd[0].type === 'tool_call_finished' && bashEnd[0].category, 'bash');
    assert.equal(bashEnd[0].type === 'tool_call_finished' && bashEnd[0].isError, true);
    assert.equal(
      bashEnd[0].type === 'tool_call_finished' && bashEnd[0].output,
      'ORPHAN_GRANDCHILD_PID=1',
    );
  });

  it('turn_end records usage/stopReason; agent_end overrides stop reason; usage emitted exactly once via usage()', () => {
    const p = new PiStreamParser();
    const assistant = {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      usage: USAGE,
      stopReason: 'stop',
    };
    assert.deepEqual(
      p.ingest(jsonFrame({ type: 'turn_end', message: assistant, toolResults: [] }), CTX),
      [],
    );
    assert.deepEqual(
      p.ingest(jsonFrame({ type: 'agent_end', messages: [{ role: 'user' }, assistant] }), CTX),
      [],
    );
    assert.equal(p.snapshot().sawAgentEnd, true);
    assert.equal(p.stopReason(), 'stop');
    assert.equal(p.errorMessage(), null);
    assert.deepEqual(p.usage(), {
      inputTokens: 100,
      outputTokens: 36,
      cachedInputTokens: 10,
      costUsd: 0.0014,
    });
    // Repeated reads return the same single usage payload (driver pushes it once).
    assert.deepEqual(p.usage(), p.usage());
  });

  it('exit0-error shape: stopReason error + errorMessage with usage present', () => {
    const p = new PiStreamParser();
    const assistant = {
      role: 'assistant',
      content: [],
      usage: USAGE,
      stopReason: 'error',
      errorMessage: 'Simulated Pi exit-0 assistant error',
    };
    p.ingest(jsonFrame({ type: 'turn_end', message: assistant, toolResults: [] }), CTX);
    p.ingest(jsonFrame({ type: 'agent_end', messages: [{ role: 'user' }, assistant] }), CTX);
    assert.equal(p.stopReason(), 'error');
    assert.equal(p.errorMessage(), 'Simulated Pi exit-0 assistant error');
    assert.deepEqual(p.usage(), {
      inputTokens: 100,
      outputTokens: 36,
      cachedInputTokens: 10,
      costUsd: 0.0014,
    });
  });

  it('rate-limit shape: errorMessage is rate-limit text', () => {
    const p = new PiStreamParser();
    const assistant = {
      role: 'assistant',
      content: [],
      usage: USAGE,
      stopReason: 'error',
      errorMessage: '429 Too Many Requests: rate limit exceeded',
    };
    p.ingest(jsonFrame({ type: 'turn_end', message: assistant }), CTX);
    p.ingest(jsonFrame({ type: 'agent_end', messages: [assistant] }), CTX);
    assert.equal(p.errorMessage(), '429 Too Many Requests: rate limit exceeded');
  });

  it('turn_end without a message (crash before assistant close) leaves usage null and sawAgentEnd false', () => {
    const p = new PiStreamParser();
    p.ingest(
      jsonFrame({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Starting work before crash...' },
      }),
      CTX,
    );
    assert.equal(p.usage(), null);
    assert.equal(p.stopReason(), null);
    assert.equal(p.snapshot().sawAgentEnd, false);
  });

  it('malformed lines (junk, unterminated, blank, oversized) produce ZERO events and are counted', () => {
    const p = new PiStreamParser();
    assert.deepEqual(p.ingest(frame('not-valid-json stray diagnostic banner'), CTX), []);
    assert.deepEqual(p.ingest(frame('{"type":"broken","unterminated":'), CTX), []);
    assert.deepEqual(p.ingest(frame(''), CTX), []);
    p.noteOversizedLine();
    assert.equal(p.snapshot().malformedLines, 4);
  });

  it('giant (> 64 KiB) text_delta survives intact', () => {
    const p = new PiStreamParser();
    const giant = `中文🚀_GIANT_PAYLOAD_START_${'x'.repeat(96 * 1024)}_GIANT_PAYLOAD_END`;
    const f = jsonFrame({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: giant },
    });
    assert.ok(f.byteLength > 65536);
    const events = p.ingest(f, CTX);
    assert.deepEqual(types(events), ['text_delta']);
    assert.equal((events[0] as { delta: string }).delta, giant);
  });

  it('usageFromPiMessage: input/output required; cacheRead/cost optional; garbage → null', () => {
    assert.deepEqual(usageFromPiMessage({ usage: { input: 1, output: 2 } }), {
      inputTokens: 1,
      outputTokens: 2,
    });
    assert.equal(usageFromPiMessage({ usage: { input: -1, output: 2 } }), null);
    assert.equal(usageFromPiMessage({ usage: { output: 2 } }), null);
    assert.equal(usageFromPiMessage({}), null);
    assert.equal(usageFromPiMessage(null), null);
    assert.deepEqual(
      usageFromPiMessage({ usage: { input: 3, output: 4, cacheRead: 1, cost: { total: -2 } } }),
      { inputTokens: 3, outputTokens: 4, cachedInputTokens: 1 },
    );
  });

  it('unknown types are ignored silently', () => {
    const p = new PiStreamParser();
    assert.deepEqual(p.ingest(jsonFrame({ type: 'extension_event', data: 1 }), CTX), []);
    assert.deepEqual(p.ingest(jsonFrame({ type: 'tool_execution_start' }), CTX), []);
    assert.deepEqual(p.ingest(jsonFrame({ type: 'tool_execution_end', toolCallId: '' }), CTX), []);
    assert.equal(p.snapshot().malformedLines, 0);
  });
});
