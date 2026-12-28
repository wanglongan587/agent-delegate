import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseSseJson, SseFrameParser } from './sse-parser.js';

describe('opencode sse-parser (pure)', () => {
  it('parses single-line data frames separated by blank lines (LF and CRLF)', () => {
    const p = new SseFrameParser();
    const frames = p.push('data: {"type":"server.connected","properties":{}}\n\n');
    assert.deepEqual(frames, [{ data: '{"type":"server.connected","properties":{}}' }]);

    const crlf = p.push('data: {"a":1}\r\n\r\n');
    assert.deepEqual(crlf, [{ data: '{"a":1}' }]);
  });

  it('handles arbitrary chunk splits without losing bytes', () => {
    const p = new SseFrameParser();
    const full = 'data: {"type":"session.idle","properties":{"sessionID":"ses_1"}}\n\n';
    const out = [];
    for (let i = 0; i < full.length; i += 3) {
      out.push(...p.push(full.slice(i, i + 3)));
    }
    assert.equal(out.length, 1);
    assert.deepEqual(parseSseJson(out[0]!), {
      type: 'session.idle',
      properties: { sessionID: 'ses_1' },
    });
  });

  it('parses a giant (>64 KiB) frame split across many chunks intact', () => {
    const giant = 'y'.repeat(96 * 1024);
    const payload = JSON.stringify({
      type: 'message.part.updated',
      properties: { part: { type: 'text', text: giant }, delta: giant },
    });
    const stream = `data: ${payload}\n\n`;
    const p = new SseFrameParser();
    const out: ReturnType<SseFrameParser['push']> = [];
    const chunkSize = 7919; // prime, misaligned with UTF-8 and line boundaries
    for (let i = 0; i < stream.length; i += chunkSize) {
      out.push(...p.push(stream.slice(i, i + chunkSize)));
    }
    assert.equal(out.length, 1);
    const parsed = parseSseJson<{ properties: { part: { text: string }; delta: string } }>(out[0]!);
    assert.ok(parsed);
    assert.equal(parsed.properties.part.text.length, giant.length);
    assert.equal(parsed.properties.part.text, giant);
    assert.equal(parsed.properties.delta, giant);
  });

  it('supports event:, id:, multi-line data, comments (keepalive) and retry: fields', () => {
    const p = new SseFrameParser();
    const frames = p.push(': keepalive\n\n');
    assert.deepEqual(frames, []);
    const multi = p.push('event: custom\nid: 7\ndata: line1\ndata: line2\nretry: 5000\n\n');
    assert.deepEqual(multi, [{ data: 'line1\nline2', event: 'custom', id: '7' }]);
  });

  it('end() flushes a trailing frame without a final blank line and is safe to call twice', () => {
    const p = new SseFrameParser();
    assert.deepEqual(p.push('data: {"tail":true}'), []);
    assert.deepEqual(p.end(), [{ data: '{"tail":true}' }]);
    assert.deepEqual(p.end(), []);
    assert.equal(p.bufferedBytes, 0);
  });

  it('ignores frames without data and tolerates malformed lines; parseSseJson returns null for invalid payloads', () => {
    const p = new SseFrameParser();
    // Per the WHATWG dispatch rule an empty data buffer never dispatches, so
    // `event:` alone produces no frame (the event type buffer is just reset).
    assert.deepEqual(p.push('event: onlyevent\n\n'), []);
    // Per the SSE spec a colon-less line is a field named by the WHOLE line with
    // an empty value; `garbage line without colon` is an unknown field → ignored,
    // and a blank line with an empty buffer dispatches nothing.
    assert.deepEqual(p.push('garbage line without colon\n\n'), []);
    // A colon-less `data` line IS the data field with an empty value → dispatches.
    assert.deepEqual(p.push('data\n\n'), [{ data: '' }]);
    assert.equal(parseSseJson({ data: 'not json' }), null);
    assert.equal(parseSseJson({ data: '   ' }), null);
    assert.deepEqual(parseSseJson({ data: '[1]' }), [1]);
  });

  it('treats a colon-less line as a field with an empty value (SSE spec): data dispatches, event resets, id clears', () => {
    const p = new SseFrameParser();
    // `data` with no colon appends an empty data line; the frame still dispatches.
    assert.deepEqual(p.push('data\ndata: x\n\n'), [{ data: '\nx' }]);
    // `event` with no colon resets the event type to the empty string.
    assert.deepEqual(p.push('event: custom\nevent\ndata: y\n\n'), [{ data: 'y', event: '' }]);
    // `id` with no colon sets the id to the empty string.
    assert.deepEqual(p.push('id: 7\nid\ndata: z\n\n'), [{ data: 'z', id: '' }]);
    // An unknown colon-less field is ignored entirely (no frame on the blank line).
    assert.deepEqual(p.push('unknownfield\n\n'), []);
    // A lone colon-less `data` still dispatches one empty-data frame.
    assert.deepEqual(p.push('data\n\n'), [{ data: '' }]);
    assert.equal(p.bufferedBytes, 0);
  });

  it('drops an oversized incomplete buffer instead of growing unbounded', () => {
    const p = new SseFrameParser({ maxBufferBytes: 64 });
    assert.deepEqual(p.push('x'.repeat(100)), []);
    assert.equal(p.bufferedBytes, 0);
    assert.deepEqual(p.push('data: {"ok":1}\n\n'), [{ data: '{"ok":1}' }]);
  });
});
