import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  MAX_EVENTS_PAGE_LIMIT,
  toPermissionRequestRecord,
  type WsServerFrame,
  WsServerFrameSchema,
  WsServerReplayTruncatedFrameSchema,
} from '@agent-delegate/contracts';
import { WebSocket, WebSocketServer } from 'ws';
import { SqliteStore } from '../sqlite/sqlite-store.js';
import {
  type BusSubscriberTransport,
  EventBus,
  EventBusClosedError,
  sanitizeEventPayload,
  type SubscriberDetachReason,
  WS_READY_STATE_CLOSED,
  WS_READY_STATE_OPEN,
} from './index.js';

function createTempStore(): { tmpDir: string; store: SqliteStore } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m3-bus-'));
  const store = new SqliteStore({ dbPath: path.join(tmpDir, 'state.sqlite') });
  return { tmpDir, store };
}

class MockTransport implements BusSubscriberTransport {
  readyState = WS_READY_STATE_OPEN;
  bufferedAmount = 0;
  readonly frames: WsServerFrame[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  terminateCalls = 0;
  onSend?: (data: string, cb?: (err?: Error) => void) => void;
  closeMarksClosed = true;

  send(data: string, cb?: (err?: Error) => void): void {
    if (this.onSend) {
      this.onSend(data, cb);
      return;
    }
    const parsed = WsServerFrameSchema.parse(JSON.parse(data));
    this.frames.push(parsed);
    cb?.();
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.closeMarksClosed) {
      this.readyState = WS_READY_STATE_CLOSED;
    }
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = WS_READY_STATE_CLOSED;
  }
}

describe('F11 EventBus, Payload Sanitizer & Replay State Machine Suite', () => {
  it('sanitizeEventPayload strips undefined keys iteratively, protects __proto__, handles deep/DAG graphs, and rejects all non-JSON types', () => {
    const frozenInput = Object.freeze({
      keep: 'ok',
      omit: undefined,
      nested: Object.freeze({
        arr: Object.freeze([Object.freeze({ a: 1, b: undefined }), null, false, '', 0, -0]),
        gone: undefined,
      }),
    });
    const cleaned = sanitizeEventPayload(frozenInput) as Record<string, unknown>;
    assert.deepEqual(cleaned, {
      keep: 'ok',
      nested: {
        arr: [{ a: 1 }, null, false, '', 0, -0],
      },
    });
    // Caller frozen object untouched.
    assert.equal('omit' in frozenInput, true);
    assert.equal('omit' in cleaned, false);

    // Null-prototype object converted cleanly.
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      x: 42,
      y: undefined,
    });
    const cleanedNullProto = sanitizeEventPayload(nullProto) as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(cleanedNullProto), Object.prototype);
    assert.deepEqual(cleanedNullProto, { x: 42 });

    // Own __proto__ key preserved safely without polluting Object.prototype.
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<
      string,
      unknown
    >;
    const cleanedProto = sanitizeEventPayload(protoPayload) as Record<string, unknown>;
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.getPrototypeOf(cleanedProto), Object.prototype);
    assert.deepEqual(Object.getOwnPropertyDescriptor(cleanedProto, '__proto__')?.value, {
      polluted: true,
    });

    // Shared non-circular diamond DAG accepted in O(V+E).
    let dagNode: Record<string, unknown> = { leaf: true, drop: undefined };
    for (let i = 0; i < 40; i += 1) {
      dagNode = { left: dagNode, right: dagNode };
    }
    const cleanedDag = sanitizeEventPayload(dagNode) as { left: unknown; right: unknown };
    assert.equal(cleanedDag.left, cleanedDag.right);

    // Deep chain (2,500 levels) succeeds without call stack overflow.
    let deep: Record<string, unknown> = { end: 'yes', drop: undefined };
    for (let i = 0; i < 2500; i += 1) {
      deep = { child: deep };
    }
    assert.ok(sanitizeEventPayload(deep));

    // Reject all non-JSON / invalid constructs with TypeError.
    const cyclicObj: Record<string, unknown> = {};
    cyclicObj['self'] = cyclicObj;
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);

    const sparseArr = new Array(2);
    sparseArr[0] = 'a';
    const sparseWithExtra = new Array(2) as unknown[] & { extra?: string };
    sparseWithExtra[0] = 'a';
    sparseWithExtra.extra = 'b';
    const arrWithExtra = ['a'] as unknown[] & { extra?: string };
    arrWithExtra.extra = 'b';
    class SubArray extends Array {}
    const subArr = new SubArray();
    subArr.push(1);

    const symObj: Record<PropertyKey, unknown> = { a: 1, [Symbol('k')]: 2 };
    const nonEnumToJson = { a: 1 };
    Object.defineProperty(nonEnumToJson, 'toJSON', { value: () => ({}), enumerable: false });
    const throwingGetter = {
      get boom(): string {
        throw new Error('getter exploded');
      },
    };
    const revocable = Proxy.revocable({ ok: 1 }, {});
    revocable.revoke();

    class CustomClass {
      x = 1;
    }

    const invalidCases: Array<[unknown, string]> = [
      [undefined, 'top-level undefined'],
      [[1, undefined], 'array element undefined'],
      [Number.NaN, 'NaN'],
      [Number.POSITIVE_INFINITY, '+Infinity'],
      [Number.NEGATIVE_INFINITY, '-Infinity'],
      [BigInt(10), 'BigInt'],
      [Symbol('s'), 'Symbol'],
      [() => {}, 'function'],
      [cyclicObj, 'cyclic object'],
      [cyclicArr, 'cyclic array'],
      [sparseArr, 'sparse array'],
      [sparseWithExtra, 'sparse array with extra prop'],
      [arrWithExtra, 'array with extra prop'],
      [subArr, 'Array subclass'],
      [new Date(), 'Date'],
      [new Map(), 'Map'],
      [new Set(), 'Set'],
      [/abc/, 'RegExp'],
      [new Error('e'), 'Error'],
      [Buffer.from('hi'), 'Buffer'],
      [new Uint8Array([1]), 'Uint8Array'],
      [new CustomClass(), 'CustomClass'],
      [symObj, 'own Symbol key'],
      [{ toJSON: () => 1 }, 'enumerable own toJSON'],
      [{ toJSON: undefined }, 'undefined own toJSON'],
      [nonEnumToJson, 'non-enumerable own toJSON'],
      [throwingGetter, 'throwing getter'],
      [revocable.proxy, 'revoked Proxy'],
    ];

    for (const [badVal, label] of invalidCases) {
      assert.throws(
        () => sanitizeEventPayload(badVal),
        TypeError,
        `Expected TypeError for ${label}`,
      );
    }
  });

  it('persists monotonic events, publishes all 11 CanonicalAgentEvent variants, and enforces REST bounds', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });

      const ts = new Date().toISOString();
      const rawPointer = { filePath: '/tmp/agent.jsonl', byteOffset: 0, byteLength: 42 };
      const canonicalEvents: CanonicalAgentEvent[] = [
        {
          type: 'turn_started',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          adapterId: 'claude-code',
          nativeSessionId: undefined,
        },
        { type: 'text_delta', runId: 'run_1', sessionId: 'sess_1', timestamp: ts, delta: 'hello' },
        {
          type: 'thinking_delta',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          delta: 'hmm',
        },
        {
          type: 'tool_call_started',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          toolCallId: 'tc_1',
          toolName: 'bash',
          category: 'bash',
          input: { cmd: 'ls', opt: undefined },
          rawPointer,
        },
        {
          type: 'tool_call_updated',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          toolCallId: 'tc_1',
          category: 'bash',
          outputDelta: 'file.ts',
          toolName: undefined,
        },
        {
          type: 'tool_call_finished',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          toolCallId: 'tc_1',
          toolName: 'bash',
          category: 'bash',
          output: { ok: true, extra: undefined },
          isError: false,
          rawPointer,
        },
        {
          type: 'permission_requested',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          requestId: 'perm_1',
          toolName: 'bash',
          category: 'bash',
          description: 'Run ls',
          command: undefined,
        },
        {
          type: 'permission_resolved',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          requestId: 'perm_1',
          decision: 'allow_once',
          reason: undefined,
        },
        {
          type: 'usage_updated',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          inputTokens: 10,
          outputTokens: 20,
          costUsd: undefined,
        },
        {
          type: 'turn_completed',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          nativeSessionId: 'ns_1',
          stopReason: undefined,
        },
        {
          type: 'turn_failed',
          runId: 'run_1',
          sessionId: 'sess_1',
          timestamp: ts,
          reason: 'error',
          message: 'boom',
          exitCode: 1,
          nativeSessionId: undefined,
        },
      ];

      let expectedSeq = 1;
      for (const ev of canonicalEvents) {
        const published = bus.publishCanonicalAgentEvent(ev, { workspace_id: 'ws_1' });
        assert.equal(published.seq_id, expectedSeq++);
        assert.equal(published.event_type, `agent.${ev.type}`);
        assert.equal(published.run_id, 'run_1');
      }

      // Permission record with undefined command also publishes cleanly.
      const permRecord = toPermissionRequestRecord({
        id: 'perm_2',
        runId: 'run_1',
        sessionId: 'sess_1',
        processRunId: null,
        workspaceId: 'ws_1',
        channelId: null,
        subtaskId: null,
        agentId: null,
        adapterId: 'codex',
        toolName: 'edit',
        category: 'edit',
        description: 'Edit file',
        targetPaths: ['src/a.ts'],
        command: null,
        rawInput: undefined,
        status: 'pending',
        decision: null,
        resolutionReason: null,
        createdAt: ts,
        resolvedAt: null,
      });
      const permPublished = bus.publish({
        event_type: 'permission.requested',
        run_id: 'run_1',
        payload: permRecord,
      });
      assert.equal(permPublished.seq_id, 12);

      // Invalid payload rejected BEFORE touching SQLite.
      assert.throws(() => bus.publish({ event_type: 'bad.event', payload: Number.NaN }), TypeError);
      assert.equal(bus.getLatestSeqId(), 12);

      // listEventsAfter enforces MAX_EVENTS_PAGE_LIMIT.
      assert.throws(() => bus.listEventsAfter(0, { limit: MAX_EVENTS_PAGE_LIMIT + 1 }), RangeError);
      const page = bus.listEventsAfter(5, { limit: 4 });
      assert.deepEqual(
        page.events.map((e) => e.seq_id),
        [6, 7, 8, 9],
      );
      assert.equal(page.latestSeqId, 12);

      // Deleting tail does NOT regress getLatestSeqId().
      store.repos.eventsLog.deleteFromSeq(11);
      assert.equal(bus.getLatestSeqId(), 12);

      await bus.close();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles connection modes: live-only (no afterSeq), empty log afterSeq=0, and future/MAX_SAFE_INTEGER afterSeq', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });

      // 1. Empty log with afterSeq=0 -> authenticated(0), replay_complete(0), NO replay_truncated.
      const emptyTransport = new MockTransport();
      const emptySession = bus.attachSubscriber(emptyTransport, { afterSeq: 0 });
      await emptySession.whenReplayIdle();
      assert.deepEqual(emptyTransport.frames, [
        { type: 'authenticated', latest_seq_id: 0 },
        { type: 'replay_complete', through_seq_id: 0 },
      ]);
      assert.equal(emptySession.mode, 'LIVE');

      // Publish 5 events.
      for (let i = 1; i <= 5; i += 1) {
        bus.publish({ event_type: 'test.msg', payload: { n: i } });
      }
      assert.deepEqual(
        emptyTransport.frames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        [1, 2, 3, 4, 5],
      );

      // 2. Live-only (afterSeq omitted) -> authenticated(5) only, NO history, NO replay_complete, receives 6.
      const liveTransport = new MockTransport();
      const liveSession = bus.attachSubscriber(liveTransport);
      assert.equal(liveSession.mode, 'LIVE');
      assert.deepEqual(liveTransport.frames, [{ type: 'authenticated', latest_seq_id: 5 }]);

      // 3. Future cursor (999) and MAX_SAFE_INTEGER -> no overflow, no truncation, replay_complete(5), receives live 6!
      const futureTransport = new MockTransport();
      const futureSession = bus.attachSubscriber(futureTransport, { afterSeq: 999 });
      await futureSession.whenReplayIdle();
      assert.deepEqual(futureTransport.frames, [
        { type: 'authenticated', latest_seq_id: 5 },
        { type: 'replay_complete', through_seq_id: 5 },
      ]);

      const maxTransport = new MockTransport();
      const maxSession = bus.attachSubscriber(maxTransport, { afterSeq: Number.MAX_SAFE_INTEGER });
      await maxSession.whenReplayIdle();
      assert.deepEqual(maxTransport.frames, [
        { type: 'authenticated', latest_seq_id: 5 },
        { type: 'replay_complete', through_seq_id: 5 },
      ]);

      bus.publish({ event_type: 'test.msg', payload: { n: 6 } });
      assert.equal(liveTransport.frames.at(-1)?.type, 'event');
      assert.equal(futureTransport.frames.at(-1)?.type, 'event');
      assert.equal(maxTransport.frames.at(-1)?.type, 'event');
      if (futureTransport.frames.at(-1)?.type === 'event') {
        assert.equal(
          (futureTransport.frames.at(-1) as { type: 'event'; event: { seq_id: number } }).event
            .seq_id,
          6,
        );
      }

      // Live-only subscriber later sends `{ type: 'subscribe', after_seq: 3 }` -> replays 4..6 + replay_complete(6).
      liveSession.handleClientFrame({ type: 'subscribe', after_seq: 3 });
      await liveSession.whenReplayIdle();
      const liveEventSeqs = liveTransport.frames
        .filter((f) => f.type === 'event')
        .map((f) => f.event.seq_id);
      assert.deepEqual(liveEventSeqs, [6, 4, 5, 6]);
      assert.deepEqual(liveTransport.frames.at(-1), { type: 'replay_complete', through_seq_id: 6 });

      await bus.close();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('replays multi-page history with concurrent live publishes and exact page boundary with ZERO gaps and ZERO duplicates', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      let yieldCount = 0;
      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
        replayPageSize: 50,
        yieldPage: async () => {
          yieldCount += 1;
          // Inject live burst between every replay page (including exact page-boundary 400).
          for (let k = 0; k < 5; k += 1) {
            bus.publish({ event_type: 'live.burst', payload: { yieldCount, k } });
          }
          await new Promise((r) => setImmediate(r));
        },
      });

      // Pre-populate exact multiple of pageSize (400 events -> 8 full pages + 9th empty/live page).
      for (let i = 1; i <= 400; i += 1) {
        bus.publish({ event_type: 'hist.item', payload: { i } });
      }

      const transport = new MockTransport();
      let reentrantTriggered = false;
      transport.onSend = (data, cb) => {
        const parsed = WsServerFrameSchema.parse(JSON.parse(data));
        transport.frames.push(parsed);
        // Trigger a synchronous re-entrant publish during the replay drain boundary!
        if (!reentrantTriggered && parsed.type === 'event' && parsed.event.seq_id === 405) {
          reentrantTriggered = true;
          bus.publish({ event_type: 'live.reentrant', payload: { duringDrain: true } });
        }
        cb?.();
      };

      const session = bus.attachSubscriber(transport, { afterSeq: 0 });
      await session.whenReplayIdle();

      // Publish 10 more live events after replay completes.
      for (let i = 0; i < 10; i += 1) {
        bus.publish({ event_type: 'live.after', payload: { i } });
      }

      const finalLatest = bus.getLatestSeqId();
      assert.ok(finalLatest > 440);

      assert.equal(transport.frames[0]?.type, 'authenticated');
      const replayCompleteIndices = transport.frames
        .map((f, idx) => (f.type === 'replay_complete' ? idx : -1))
        .filter((idx) => idx >= 0);
      assert.equal(replayCompleteIndices.length, 1);

      const deliveredSeqs = transport.frames
        .filter((f): f is Extract<WsServerFrame, { type: 'event' }> => f.type === 'event')
        .map((f) => f.event.seq_id);

      assert.equal(deliveredSeqs.length, finalLatest);
      for (let i = 0; i < deliveredSeqs.length; i += 1) {
        assert.equal(deliveredSeqs[i], i + 1, `Gap or duplicate at index ${i}`);
      }

      await bus.close();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('satisfies the complete replay_truncated truth table including single-row and full-table prune', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      for (let i = 1; i <= 25; i += 1) {
        bus.publish({ event_type: 'item', payload: { i } });
      }

      // Prune 1..9 -> surviving [10..25].
      store.repos.eventsLog.pruneBeforeSeq(10);

      // after_seq = 0 -> truncated(0, 10, 25), events 10..25, replay_complete(25).
      const t0 = new MockTransport();
      await bus.attachSubscriber(t0, { afterSeq: 0 }).whenReplayIdle();
      assert.equal(t0.frames[1]?.type, 'replay_truncated');
      assert.deepEqual(WsServerReplayTruncatedFrameSchema.parse(t0.frames[1]), {
        type: 'replay_truncated',
        requested_after_seq: 0,
        earliest_seq_id: 10,
        latest_seq_id: 25,
      });
      assert.deepEqual(
        t0.frames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        Array.from({ length: 16 }, (_, idx) => 10 + idx),
      );
      assert.deepEqual(t0.frames.at(-1), { type: 'replay_complete', through_seq_id: 25 });

      // after_seq = 8 -> missed 9 -> truncated(8, 10, 25).
      const t8 = new MockTransport();
      await bus.attachSubscriber(t8, { afterSeq: 8 }).whenReplayIdle();
      assert.deepEqual(t8.frames[1], {
        type: 'replay_truncated',
        requested_after_seq: 8,
        earliest_seq_id: 10,
        latest_seq_id: 25,
      });

      // after_seq = 9 -> wants >= 10 -> ZERO gap -> NO replay_truncated!
      const t9 = new MockTransport();
      await bus.attachSubscriber(t9, { afterSeq: 9 }).whenReplayIdle();
      assert.equal(
        t9.frames.some((f) => f.type === 'replay_truncated'),
        false,
      );
      assert.deepEqual(
        t9.frames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        Array.from({ length: 16 }, (_, idx) => 10 + idx),
      );

      // after_seq = 10 -> NO replay_truncated, replays 11..25.
      const t10 = new MockTransport();
      await bus.attachSubscriber(t10, { afterSeq: 10 }).whenReplayIdle();
      assert.equal(
        t10.frames.some((f) => f.type === 'replay_truncated'),
        false,
      );
      assert.deepEqual(
        t10.frames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        Array.from({ length: 15 }, (_, idx) => 11 + idx),
      );

      // Prune to single row [25].
      store.repos.eventsLog.pruneBeforeSeq(25);
      const tSingle = new MockTransport();
      await bus.attachSubscriber(tSingle, { afterSeq: 0 }).whenReplayIdle();
      assert.deepEqual(tSingle.frames[1], {
        type: 'replay_truncated',
        requested_after_seq: 0,
        earliest_seq_id: 25,
        latest_seq_id: 25,
      });
      assert.deepEqual(
        tSingle.frames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        [25],
      );

      // Full-table prune (1..25 all deleted, highWaterSeqId = 25).
      store.repos.eventsLog.pruneBeforeSeq(26);
      for (const reqAfter of [0, 12, 24]) {
        const tFull = new MockTransport();
        await bus.attachSubscriber(tFull, { afterSeq: reqAfter }).whenReplayIdle();
        assert.deepEqual(WsServerReplayTruncatedFrameSchema.parse(tFull.frames[1]), {
          type: 'replay_truncated',
          requested_after_seq: reqAfter,
          earliest_seq_id: 25,
          latest_seq_id: 25,
        });
        assert.deepEqual(tFull.frames[2], { type: 'replay_complete', through_seq_id: 25 });
      }

      // Full-table prune with after_seq = 25 -> NO truncation, live event 26 delivered.
      const tCaughtUp = new MockTransport();
      await bus.attachSubscriber(tCaughtUp, { afterSeq: 25 }).whenReplayIdle();
      assert.equal(
        tCaughtUp.frames.some((f) => f.type === 'replay_truncated'),
        false,
      );
      assert.deepEqual(tCaughtUp.frames[1], { type: 'replay_complete', through_seq_id: 25 });
      bus.publish({ event_type: 'after.prune', payload: { seq: 26 } });
      assert.equal(tCaughtUp.frames.at(-1)?.type, 'event');
      if (tCaughtUp.frames.at(-1)?.type === 'event') {
        assert.equal(
          (tCaughtUp.frames.at(-1) as { type: 'event'; event: { seq_id: number } }).event.seq_id,
          26,
        );
      }

      await bus.close();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cancels superseded replay epoch on mid-replay subscribe, answers ping/pong, and rejects invalid post-auth frames cleanly', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      let releaseFirstYield!: () => void;
      const firstYieldGate = new Promise<void>((resolve) => {
        releaseFirstYield = resolve;
      });
      let yieldCalls = 0;

      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
        replayPageSize: 50,
        yieldPage: async () => {
          yieldCalls += 1;
          if (yieldCalls === 1) {
            await firstYieldGate;
          } else {
            await new Promise((r) => setImmediate(r));
          }
        },
      });

      for (let i = 1; i <= 200; i += 1) {
        bus.publish({ event_type: 'seq', payload: { i } });
      }

      const transport = new MockTransport();
      const session = bus.attachSubscriber(transport, { afterSeq: 0 });

      // Page 1 (1..50) emitted, now paused at firstYieldGate!
      assert.equal(session.mode, 'REPLAYING');

      // Ping works mid-replay without disrupting replay state!
      session.handleRawMessage(JSON.stringify({ type: 'ping' }));
      assert.deepEqual(transport.frames.at(-1), { type: 'pong' });

      // Resubscribe mid-replay to after_seq=180 -> cancels epoch 1 immediately!
      session.handleRawMessage(JSON.stringify({ type: 'subscribe', after_seq: 180 }));
      releaseFirstYield();
      await session.whenReplayIdle();

      const seqs = transport.frames
        .filter((f): f is Extract<WsServerFrame, { type: 'event' }> => f.type === 'event')
        .map((f) => f.event.seq_id);
      assert.deepEqual(seqs, [
        ...Array.from({ length: 50 }, (_, i) => i + 1),
        ...Array.from({ length: 20 }, (_, i) => 181 + i),
      ]);
      const completes = transport.frames.filter((f) => f.type === 'replay_complete');
      assert.equal(completes.length, 1);
      assert.deepEqual(completes[0], { type: 'replay_complete', through_seq_id: 200 });

      // Malformed / binary / post-auth auth frame emit error frames without leaking secret or breaking LIVE stream.
      session.handleRawMessage(Buffer.from([1, 2, 3]), true);
      assert.equal(transport.frames.at(-1)?.type, 'error');
      session.handleRawMessage('{broken');
      assert.equal(transport.frames.at(-1)?.type, 'error');
      session.handleRawMessage(JSON.stringify({ type: 'subscribe', after_seq: -1 }));
      assert.equal(transport.frames.at(-1)?.type, 'error');
      session.handleRawMessage(JSON.stringify({ type: 'auth', token: 'top-secret-leaked-check' }));
      const authErr = transport.frames.at(-1);
      assert.equal(authErr?.type, 'error');
      if (authErr?.type === 'error') {
        assert.equal(authErr.code, 'ALREADY_AUTHENTICATED');
        assert.equal(authErr.message.includes('top-secret-leaked-check'), false);
      }

      // Live stream still healthy after errors.
      bus.publish({ event_type: 'seq', payload: { i: 201 } });
      assert.equal(transport.frames.at(-1)?.type, 'event');

      await bus.close();
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('evicts slow consumers on bufferedAmount and pendingLiveQueue overflow without disrupting healthy subscribers + real ws test', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      let releaseReplay!: () => void;
      const replayGate = new Promise<void>((r) => {
        releaseReplay = r;
      });
      let gateArmed = false;

      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
        replayPageSize: 2,
        maxBufferedBytes: 128,
        maxPendingQueueSize: 3,
        slowConsumerCloseCode: 1013,
        closeGraceMs: 20,
        yieldPage: async () => {
          if (gateArmed) {
            await replayGate;
          } else {
            await new Promise((r) => setImmediate(r));
          }
        },
      });

      const healthy = new MockTransport();
      const slowBuf = new MockTransport();
      slowBuf.closeMarksClosed = false; // Simulate wedged peer requiring terminate watchdog!
      const throwingSub = new MockTransport();
      throwingSub.onSend = () => {
        throw new Error('socket broken');
      };

      const reasons: Record<string, SubscriberDetachReason[]> = {
        slowBuf: [],
        slowQueue: [],
        throwing: [],
      };

      bus.attachSubscriber(healthy);
      bus.attachSubscriber(slowBuf, { onDetach: (r) => reasons['slowBuf']!.push(r) });
      // Throwing on authenticated send detaches immediately without crashing attachSubscriber.
      bus.attachSubscriber(throwingSub, { onDetach: (r) => reasons['throwing']!.push(r) });
      assert.deepEqual(reasons['throwing'], ['send_error']);

      const asyncCallbackSub = new MockTransport();
      const asyncReasons: SubscriberDetachReason[] = [];
      let failNextSend = false;
      asyncCallbackSub.onSend = (data, cb) => {
        if (failNextSend) {
          queueMicrotask(() => cb?.(new Error('EPIPE')));
          return;
        }
        asyncCallbackSub.frames.push(WsServerFrameSchema.parse(JSON.parse(data)));
        // Node.js socket.write invokes callback with `null` on success!
        queueMicrotask(() => (cb as ((err?: Error | null) => void) | undefined)?.(null));
      };
      const asyncSession = bus.attachSubscriber(asyncCallbackSub, {
        onDetach: (r) => asyncReasons.push(r),
      });
      await new Promise((r) => setImmediate(r));
      assert.equal(asyncSession.closed, false, 'cb(null) must NOT detach subscriber');
      assert.deepEqual(asyncReasons, []);

      // Simulate slowBuf backing up past maxBufferedBytes -> evicted on next publish.
      slowBuf.bufferedAmount = 256;
      bus.publish({ event_type: 'ev', payload: { n: 1 } });
      await new Promise((r) => setImmediate(r));
      assert.equal(asyncSession.closed, false);
      assert.deepEqual(reasons['slowBuf'], ['slow_consumer_buffer']);
      assert.equal(slowBuf.closeCalls[0]?.code, 1013);
      // Wait briefly for terminate watchdog.
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(slowBuf.terminateCalls, 1);

      // Now trigger async Error callback on asyncCallbackSub -> closes with 1011 & detaches cleanly without affecting healthy!
      failNextSend = true;
      bus.publish({ event_type: 'ev', payload: { n: 2 } });
      await new Promise((r) => setImmediate(r));
      assert.equal(asyncSession.closed, true);
      assert.deepEqual(asyncReasons, ['send_error']);
      assert.equal(asyncCallbackSub.closeCalls[0]?.code, 1011);

      // Seed 2nd event already published above so replay hits yieldPage gate, then overflow pendingLiveQueue.
      gateArmed = true;
      const slowQueue = new MockTransport();
      const slowQueueSession = bus.attachSubscriber(slowQueue, {
        afterSeq: 0,
        onDetach: (r) => reasons['slowQueue']!.push(r),
      });
      // Queue cap is 3: publishing 4 events overflows slowQueue while healthy receives all 4!
      for (let n = 3; n <= 6; n += 1) {
        bus.publish({ event_type: 'ev', payload: { n } });
      }
      releaseReplay();
      await slowQueueSession.whenReplayIdle();
      assert.deepEqual(reasons['slowQueue'], ['slow_consumer_queue']);
      assert.equal(slowQueue.closeCalls[0]?.code, 1013);

      assert.deepEqual(
        healthy.frames.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
        [1, 2, 3, 4, 5, 6],
      );
      assert.equal(bus.subscriberCount, 1);

      // Real loopback ws integration test with default buffer sizing!
      const realWsBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const server = http.createServer();
      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
      server.on('upgrade', (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          const session = realWsBus.attachSubscriber(ws, { afterSeq: 0 });
          ws.on('message', (data, isBinary) => session.handleRawMessage(data, isBinary));
          ws.on('close', () => session.detach('client_closed'));
        });
      });

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const port = (server.address() as AddressInfo).port;
      try {
        const wsClient = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        const received: WsServerFrame[] = [];
        await new Promise<void>((resolve, reject) => {
          let done = false;
          wsClient.on('error', (err) => {
            if (!done) {
              done = true;
              reject(err);
            }
          });
          wsClient.on('close', (code, reason) => {
            if (!done) {
              done = true;
              reject(new Error(`Unexpected ws close (${code}: ${reason.toString('utf8')})`));
            }
          });
          wsClient.on('message', (raw) => {
            const frame = WsServerFrameSchema.parse(JSON.parse(raw.toString('utf8')));
            received.push(frame);
            if (frame.type === 'replay_complete') {
              wsClient.send(JSON.stringify({ type: 'ping' }));
            } else if (frame.type === 'pong') {
              realWsBus.publish({ event_type: 'live.realws', payload: { ok: true } });
            } else if (frame.type === 'event' && frame.event.event_type === 'live.realws') {
              done = true;
              resolve();
            }
          });
        });
        assert.equal(received[0]?.type, 'authenticated');
        assert.deepEqual(
          received.filter((f) => f.type === 'event').map((f) => f.event.seq_id),
          [1, 2, 3, 4, 5, 6, 7],
        );
        wsClient.close(1000);
        await new Promise<void>((r) => wsClient.once('close', () => r()));
      } finally {
        await realWsBus.close();
        await bus.close();
        await new Promise<void>((r) => wss.close(() => r()));
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles mid-replay store.close() and concurrent idempotent bus.close() with zero unhandled rejections', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      let pausedOnce = false;

      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
        replayPageSize: 2,
        yieldPage: async () => {
          if (!pausedOnce) {
            pausedOnce = true;
            await gate;
          }
        },
      });

      for (let i = 1; i <= 5; i += 1) {
        bus.publish({ event_type: 'pre', payload: { i } });
      }

      const detachReasons: SubscriberDetachReason[] = [];
      const transport = new MockTransport();
      const session = bus.attachSubscriber(transport, {
        afterSeq: 0,
        onDetach: (r) => detachReasons.push(r),
      });
      assert.equal(session.mode, 'REPLAYING');

      // Close SQLite mid-replay, then release yield gate -> clean store_closed detach, 0 rejections.
      store.close();
      releaseGate();
      await session.whenReplayIdle();
      assert.deepEqual(detachReasons, ['store_closed']);
      assert.equal(bus.subscriberCount, 0);

      // Idempotent close + post-close rejections/no-ops.
      await Promise.all([bus.close(), bus.close()]);
      assert.equal(bus.isClosed, true);
      assert.throws(
        () => bus.publish({ event_type: 'after.close', payload: {} }),
        EventBusClosedError,
      );

      const postCloseTransport = new MockTransport();
      const postCloseSession = bus.attachSubscriber(postCloseTransport, { afterSeq: 0 });
      assert.equal(postCloseSession.closed, true);
      assert.equal(bus.subscriberCount, 0);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('delivers events published synchronously during replay_complete without gaps, prevents LIVE lastDeliveredSeqId regression, and clears closed terminate timers on bus.close()', async () => {
    const { tmpDir, store } = createTempStore();
    try {
      const bus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
        closeGraceMs: 30_000,
      });

      // Seed event 1 before attaching.
      bus.publish({ event_type: 'seed', payload: { n: 1 } });

      // 1. Defect 6a: synchronous re-entrant publish inside transport.send(replay_complete)
      //    AND cascading re-entrant publish while draining the post-replay_complete queue!
      const transport = new MockTransport();
      let triggeredOnReplayComplete = false;
      let triggeredOnDrainedEv2 = false;
      transport.onSend = (data, cb) => {
        const parsed = WsServerFrameSchema.parse(JSON.parse(data));
        transport.frames.push(parsed);
        if (!triggeredOnReplayComplete && parsed.type === 'replay_complete') {
          triggeredOnReplayComplete = true;
          bus.publish({ event_type: 'reentrant.on_replay_complete', payload: { n: 2 } });
        } else if (!triggeredOnDrainedEv2 && parsed.type === 'event' && parsed.event.seq_id === 2) {
          triggeredOnDrainedEv2 = true;
          bus.publish({ event_type: 'reentrant.during_post_complete_drain', payload: { n: 3 } });
        }
        cb?.();
      };

      const session = bus.attachSubscriber(transport, { afterSeq: 0 });
      await session.whenReplayIdle();
      assert.equal(session.mode, 'LIVE');

      // Publish live event 4 after replay settles.
      bus.publish({ event_type: 'live.after', payload: { n: 4 } });

      const seqs = transport.frames
        .filter((f): f is Extract<WsServerFrame, { type: 'event' }> => f.type === 'event')
        .map((f) => f.event.seq_id);
      assert.deepEqual(
        seqs,
        [1, 2, 3, 4],
        'Zero gaps or duplicates across replay_complete re-entrancy',
      );
      assert.equal(session.lastDeliveredSeqId, 4);

      // 2. Defect 6b: synchronous re-entrant publish(ev_6) inside LIVE transport.send(ev_5)
      //    MUST NOT regress session.lastDeliveredSeqId from 6 back to 5!
      let triggeredLiveReentrant = false;
      transport.onSend = (data, cb) => {
        const parsed = WsServerFrameSchema.parse(JSON.parse(data));
        transport.frames.push(parsed);
        if (!triggeredLiveReentrant && parsed.type === 'event' && parsed.event.seq_id === 5) {
          triggeredLiveReentrant = true;
          bus.publish({ event_type: 'live.reentrant', payload: { n: 6 } });
        }
        cb?.();
      };
      bus.publish({ event_type: 'live.outer', payload: { n: 5 } });
      assert.equal(session.lastDeliveredSeqId, 6);
      assert.deepEqual(
        transport.frames
          .filter((f): f is Extract<WsServerFrame, { type: 'event' }> => f.type === 'event')
          .map((f) => f.event.seq_id),
        [1, 2, 3, 4, 5, 6],
      );

      // 3. Live-only attachSubscriber with synchronous re-entrant publish during authenticated
      //    delivers the event in exact order and enters LIVE cleanly; subsequent re-entrant
      //    resubscribe inside LIVE send does not get clobbered by the outer publish().
      const liveReentTransport = new MockTransport();
      let firedAuthReentrant = false;
      liveReentTransport.onSend = (data, cb) => {
        const parsed = WsServerFrameSchema.parse(JSON.parse(data));
        liveReentTransport.frames.push(parsed);
        if (!firedAuthReentrant && parsed.type === 'authenticated') {
          firedAuthReentrant = true;
          bus.publish({ event_type: 'live.during_auth', payload: { n: 7 } });
        }
        cb?.();
      };
      const liveReentSession = bus.attachSubscriber(liveReentTransport);
      assert.equal(liveReentSession.mode, 'LIVE');
      assert.equal(liveReentSession.lastDeliveredSeqId, 7);
      assert.equal(liveReentTransport.frames[0]?.type, 'authenticated');
      assert.deepEqual(
        liveReentTransport.frames
          .filter((f): f is Extract<WsServerFrame, { type: 'event' }> => f.type === 'event')
          .map((f) => f.event.seq_id),
        [7],
      );

      // Now trigger re-entrant resubscribe(5) during LIVE transport.send(ev_8).
      let firedLiveResub = false;
      liveReentTransport.onSend = (data, cb) => {
        const parsed = WsServerFrameSchema.parse(JSON.parse(data));
        liveReentTransport.frames.push(parsed);
        if (!firedLiveResub && parsed.type === 'event' && parsed.event.seq_id === 8) {
          firedLiveResub = true;
          liveReentSession.resubscribe(5);
        }
        cb?.();
      };
      bus.publish({ event_type: 'live.trigger_resub', payload: { n: 8 } });
      await liveReentSession.whenReplayIdle();
      assert.equal(liveReentSession.mode, 'LIVE');
      assert.equal(liveReentSession.lastDeliveredSeqId, 8);
      assert.deepEqual(
        liveReentTransport.frames
          .filter((f): f is Extract<WsServerFrame, { type: 'event' }> => f.type === 'event')
          .map((f) => f.event.seq_id),
        [7, 8, 6, 7, 8],
      );

      // 4. Polish #10: bus.close() clears tracked pendingTerminateTimers for transports already CLOSED.
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const live30sTimers = new Set<ReturnType<typeof setTimeout>>();
      globalThis.setTimeout = ((
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        const h = origSetTimeout(
          (...cbArgs: unknown[]) => {
            live30sTimers.delete(h);
            fn(...cbArgs);
          },
          delay,
          ...args,
        );
        if (delay === 30_000) {
          live30sTimers.add(h);
        }
        return h;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        if (id !== undefined) {
          live30sTimers.delete(id);
        }
        return origClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const delayedCloseTransport = new MockTransport();
        delayedCloseTransport.closeMarksClosed = false;
        delayedCloseTransport.bufferedAmount = 999_999_999; // Exceeds default 1 MiB
        bus.attachSubscriber(delayedCloseTransport);
        // Trigger slow_consumer_buffer eviction -> arms 30_000ms terminate timer!
        bus.publish({ event_type: 'evict.me', payload: { n: 8 } });
        assert.equal(live30sTimers.size, 1);

        // Simulate transport completing its close handshake asynchronously BEFORE bus.close()!
        delayedCloseTransport.readyState = WS_READY_STATE_CLOSED;
        await bus.close();
        assert.equal(
          live30sTimers.size,
          0,
          'bus.close() must clear terminate timers for transports already in CLOSED state',
        );
      } finally {
        for (const h of live30sTimers) {
          origClearTimeout(h);
        }
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
      }
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
