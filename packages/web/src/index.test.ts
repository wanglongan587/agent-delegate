import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyWsServerFrame,
  buildWsAuthFrame,
  buildWsSubscribeFrame,
  createInitialCursorStreamState,
  parseWsServerFrame,
  WEB_PACKAGE_VERSION,
} from './index.js';

describe('@agent-delegate/web shared contract consumption', () => {
  it('builds validated WebSocket auth and subscribe client frames', () => {
    assert.equal(WEB_PACKAGE_VERSION, '0.1.0');
    assert.deepEqual(buildWsAuthFrame('tok_123'), {
      type: 'auth',
      token: 'tok_123',
    });
    assert.deepEqual(buildWsAuthFrame('tok_123', 42), {
      type: 'auth',
      token: 'tok_123',
      after_seq: 42,
    });
    assert.deepEqual(buildWsSubscribeFrame(0), {
      type: 'subscribe',
      after_seq: 0,
    });
    assert.throws(() => buildWsAuthFrame(''));
    assert.throws(() => buildWsAuthFrame('   '));
    assert.throws(() => buildWsAuthFrame('tok_123', 2 ** 53));
    assert.throws(() => buildWsSubscribeFrame(-1));
    assert.throws(() => buildWsSubscribeFrame(2 ** 53));
  });

  it('validates createInitialCursorStreamState safe-integer cursor bounds', () => {
    const zeroState = createInitialCursorStreamState(0);
    assert.equal(zeroState.authenticated, false);
    assert.equal(zeroState.latestSeqId, 0);
    assert.equal(zeroState.serverLatestSeqId, 0);
    assert.equal(zeroState.replayComplete, false);
    assert.equal(zeroState.replayTruncated, false);
    assert.deepEqual(zeroState.receivedEvents, []);

    const maxSafe = createInitialCursorStreamState(Number.MAX_SAFE_INTEGER);
    assert.equal(maxSafe.latestSeqId, Number.MAX_SAFE_INTEGER);
    assert.equal(maxSafe.serverLatestSeqId, Number.MAX_SAFE_INTEGER);

    for (const invalidSeq of [2 ** 53, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => createInitialCursorStreamState(invalidSeq),
        RangeError,
        `Expected RangeError for initialSeqId=${String(invalidSeq)}`,
      );
    }
  });

  it('preserves client cursor across authenticated -> replay -> duplicate -> replay_complete -> live lifecycle', () => {
    const makeEventFrame = (seqId: number, delta: string) =>
      parseWsServerFrame(
        JSON.stringify({
          type: 'event',
          event: {
            seq_id: seqId,
            event_type: 'agent.text_delta',
            workspace_id: null,
            channel_id: null,
            run_id: 'run_1',
            created_at: '2026-11-26T09:00:00.000Z',
            payload: { delta },
          },
        }),
      );

    let state = createInitialCursorStreamState(0);

    // 1. Server sends authenticated(latest_seq_id: 2) BEFORE replaying events 1 and 2
    state = applyWsServerFrame(
      state,
      parseWsServerFrame(JSON.stringify({ type: 'authenticated', latest_seq_id: 2 })),
    );
    assert.equal(state.authenticated, true);
    assert.equal(state.latestSeqId, 0);
    assert.equal(state.serverLatestSeqId, 2);
    assert.equal(state.replayComplete, false);
    assert.equal(state.receivedEvents.length, 0);

    // 2. Replayed events 1 and 2 must NOT be dropped
    const e1 = makeEventFrame(1, 'hello ');
    const e2 = makeEventFrame(2, 'world');
    state = applyWsServerFrame(state, e1);
    assert.equal(state.latestSeqId, 1);
    assert.equal(state.serverLatestSeqId, 2);
    assert.deepEqual(
      state.receivedEvents.map((e) => e.seq_id),
      [1],
    );

    state = applyWsServerFrame(state, e2);
    // Duplicate replay of seq_id 2 must be ignored
    state = applyWsServerFrame(state, e2);
    assert.equal(state.latestSeqId, 2);
    assert.equal(state.serverLatestSeqId, 2);
    assert.deepEqual(
      state.receivedEvents.map((e) => e.seq_id),
      [1, 2],
    );

    // 3. replay_complete transitions stream to live without duplicating
    state = applyWsServerFrame(
      state,
      parseWsServerFrame(JSON.stringify({ type: 'replay_complete', through_seq_id: 2 })),
    );
    assert.equal(state.replayComplete, true);
    assert.equal(state.latestSeqId, 2);
    assert.equal(state.serverLatestSeqId, 2);

    // 4. Live event 3 advances both cursors
    state = applyWsServerFrame(state, makeEventFrame(3, '!'));
    assert.equal(state.authenticated, true);
    assert.equal(state.replayComplete, true);
    assert.equal(state.replayTruncated, false);
    assert.equal(state.latestSeqId, 3);
    assert.equal(state.serverLatestSeqId, 3);
    assert.deepEqual(
      state.receivedEvents.map((e) => e.seq_id),
      [1, 2, 3],
    );
  });

  it('tracks replay_truncated without prematurely advancing client cursor before available replay events', () => {
    let state = createInitialCursorStreamState(0);
    state = applyWsServerFrame(
      state,
      parseWsServerFrame(JSON.stringify({ type: 'authenticated', latest_seq_id: 50 })),
    );
    state = applyWsServerFrame(
      state,
      parseWsServerFrame(
        JSON.stringify({
          type: 'replay_truncated',
          requested_after_seq: 0,
          earliest_seq_id: 10,
          latest_seq_id: 50,
        }),
      ),
    );
    assert.equal(state.replayTruncated, true);
    assert.equal(state.latestSeqId, 0);
    assert.equal(state.serverLatestSeqId, 50);

    // Event at earliest_seq_id (10) must still be accepted
    state = applyWsServerFrame(
      state,
      parseWsServerFrame(
        JSON.stringify({
          type: 'event',
          event: {
            seq_id: 10,
            event_type: 'agent.text_delta',
            workspace_id: null,
            channel_id: null,
            run_id: 'run_1',
            created_at: '2026-11-26T09:00:00.000Z',
            payload: { delta: 'recovered' },
          },
        }),
      ),
    );
    assert.equal(state.latestSeqId, 10);
    assert.deepEqual(
      state.receivedEvents.map((e) => e.seq_id),
      [10],
    );
  });
});

