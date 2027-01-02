import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import type { DriverTurnHandle } from '../../ports/agent-driver.js';
import type { EventBusPort } from '../../ports/runtime.js';
import { consumeRunEventStream } from './run-turn-executor.js';
import type { RunRecord } from './run-types.js';
import type { WorkspaceChangeNotifier } from './workspace-change-notifier.js';

describe('consumeRunEventStream delta coalescing', () => {
  it('coalesces rapid consecutive text_delta / thinking_delta events while preserving exact text and tool-call ordering', async () => {
    const published: CanonicalAgentEvent[] = [];
    const ts = '2027-01-02T00:00:00.000Z';

    async function* generateEvents(): AsyncGenerator<CanonicalAgentEvent> {
      yield {
        type: 'turn_started',
        adapterId: 'codex',
        runId: 'run_c1',
        sessionId: 'sess_1',
        timestamp: ts,
      };
      for (let i = 0; i < 60; i += 1) {
        yield {
          type: 'thinking_delta',
          runId: 'run_c1',
          sessionId: 'sess_1',
          timestamp: ts,
          delta: `t${i},`,
        };
      }
      for (let i = 0; i < 200; i += 1) {
        yield {
          type: 'text_delta',
          runId: 'run_c1',
          sessionId: 'sess_1',
          timestamp: ts,
          delta: 'ab',
        };
      }
      yield {
        type: 'tool_call_started',
        runId: 'run_c1',
        sessionId: 'sess_1',
        timestamp: ts,
        toolCallId: 'tc_1',
        toolName: 'Read',
        category: 'read',
        input: { path: 'AGENTS.md' },
        rawPointer: { filePath: 'agent.jsonl', byteOffset: 0, byteLength: 64 },
      };
      yield {
        type: 'text_delta',
        runId: 'run_c1',
        sessionId: 'sess_1',
        timestamp: ts,
        delta: 'tail-1',
      };
      yield {
        type: 'text_delta',
        runId: 'run_c1',
        sessionId: 'sess_1',
        timestamp: ts,
        delta: '-tail-2',
      };
      yield {
        type: 'turn_completed',
        nativeSessionId: 'native_1',
        runId: 'run_c1',
        sessionId: 'sess_1',
        timestamp: ts,
      };
    }

    const record = {
      id: 'run_c1',
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      status: 'starting',
      nativeSessionId: null,
      events: [] as CanonicalAgentEvent[],
      suppressBusEvents: false,
      toolInputsByCallId: new Map(),
      hasEditTools: false,
      hasUnflushedEditTools: false,
      permissionDenied: false,
      error: null,
    } as unknown as RunRecord;

    const handle = {
      events: generateEvents(),
    } as unknown as DriverTurnHandle;

    const eventBus = {
      publishCanonicalAgentEvent(ev: CanonicalAgentEvent) {
        published.push(ev);
      },
    } as unknown as EventBusPort;

    const workspaceChanges = {
      recordReferencedPaths() {},
      scheduleFilesChanged() {},
    } as unknown as WorkspaceChangeNotifier;

    await consumeRunEventStream(record, handle, new AbortController(), {
      isDisposed: () => false,
      eventBus,
      workspaceChanges,
      onRecordTurnStarted() {},
      onRecordUsageSnapshot() {},
      onTransition() {},
    });

    // 260 raw delta chunks must be coalesced into just a handful of published events
    const textEvents = published.filter((e) => e.type === 'text_delta');
    const thinkingEvents = published.filter((e) => e.type === 'thinking_delta');
    assert.ok(
      textEvents.length <= 4,
      `Expected <=4 coalesced text_delta, got ${textEvents.length}`,
    );
    assert.equal(thinkingEvents.length, 1);

    // Exact concatenated thinking & text must be 100% lossless
    const expectedThinking = Array.from({ length: 60 }, (_, i) => `t${i},`).join('');
    assert.equal(thinkingEvents[0]!.delta, expectedThinking);
    const fullText = textEvents.map((e) => e.delta).join('');
    assert.equal(fullText, `${'ab'.repeat(200)}tail-1-tail-2`);

    // Ordering relative to tool_call_started & turn_completed must be exact
    const types = published.map((e) => e.type);
    assert.equal(types[0], 'turn_started');
    assert.equal(types[1], 'thinking_delta');
    const toolIdx = types.indexOf('tool_call_started');
    assert.ok(toolIdx >= 3);
    assert.equal(types[toolIdx - 1], 'text_delta');
    assert.equal(types[toolIdx + 1], 'text_delta');
    assert.equal(types[types.length - 1], 'turn_completed');
  });

  it('preserves buffered text_delta in record.events when flushed synchronously during disposeAll', async () => {
    const published: CanonicalAgentEvent[] = [];
    const ts = '2027-01-02T00:00:00.000Z';
    const gate: { release: (() => void) | null } = { release: null };
    let disposed = false;

    async function* hangingEvents(): AsyncGenerator<CanonicalAgentEvent> {
      yield {
        type: 'text_delta',
        runId: 'run_c2',
        sessionId: 'sess_2',
        timestamp: ts,
        delta: 'partial-before-dispose',
      };
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
    }

    const record = {
      id: 'run_c2',
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      status: 'running',
      nativeSessionId: null,
      events: [] as CanonicalAgentEvent[],
      suppressBusEvents: false,
      toolInputsByCallId: new Map(),
      hasEditTools: false,
      hasUnflushedEditTools: false,
      permissionDenied: false,
      error: null,
    } as unknown as RunRecord;

    const consumePromise = consumeRunEventStream(
      record,
      { events: hangingEvents() } as unknown as DriverTurnHandle,
      new AbortController(),
      {
        isDisposed: () => disposed,
        eventBus: {
          publishCanonicalAgentEvent(ev: CanonicalAgentEvent) {
            published.push(ev);
          },
        } as unknown as EventBusPort,
        workspaceChanges: {
          recordReferencedPaths() {},
          scheduleFilesChanged() {},
        } as unknown as WorkspaceChangeNotifier,
        onRecordTurnStarted() {},
        onRecordUsageSnapshot() {},
        onTransition() {},
      },
    );

    await new Promise((r) => setTimeout(r, 10));
    disposed = true;
    record.flushPendingEvents?.();
    assert.equal(published.length, 0);
    assert.equal(record.events.length, 1);
    assert.equal(record.events[0]?.type, 'text_delta');
    if (record.events[0]?.type === 'text_delta') {
      assert.equal(record.events[0].delta, 'partial-before-dispose');
    }

    gate.release?.();
    await consumePromise;
    assert.equal(record.flushPendingEvents, undefined);
  });

  it('swallows eventBus.publishCanonicalAgentEvent errors when the 40ms coalesce timer fires during teardown', async () => {
    const ts = '2027-01-02T00:00:00.000Z';
    const gate: { release: (() => void) | null } = { release: null };
    let timerFiredResolve: (() => void) | null = null;
    const timerFired = new Promise<void>((resolve) => {
      timerFiredResolve = resolve;
    });
    let publishAttempts = 0;

    async function* slowEvents(): AsyncGenerator<CanonicalAgentEvent> {
      yield {
        type: 'text_delta',
        runId: 'run_c3',
        sessionId: 'sess_3',
        timestamp: ts,
        delta: 'delta-before-bus-close',
      };
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
    }

    const record = {
      id: 'run_c3',
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      status: 'running',
      nativeSessionId: null,
      events: [] as CanonicalAgentEvent[],
      suppressBusEvents: false,
      toolInputsByCallId: new Map(),
      hasEditTools: false,
      hasUnflushedEditTools: false,
      permissionDenied: false,
      error: null,
    } as unknown as RunRecord;

    const consumePromise = consumeRunEventStream(
      record,
      { events: slowEvents() } as unknown as DriverTurnHandle,
      new AbortController(),
      {
        isDisposed: () => false,
        eventBus: {
          publishCanonicalAgentEvent() {
            publishAttempts += 1;
            timerFiredResolve?.();
            throw new Error('Event bus closed during teardown');
          },
        } as unknown as EventBusPort,
        workspaceChanges: {
          recordReferencedPaths() {},
          scheduleFilesChanged() {},
        } as unknown as WorkspaceChangeNotifier,
        onRecordTurnStarted() {},
        onRecordUsageSnapshot() {},
        onTransition() {},
      },
    );

    let failsafeId: ReturnType<typeof setTimeout> | null = null;
    const failsafe = new Promise<never>((_, reject) => {
      failsafeId = setTimeout(() => reject(new Error('40ms coalesce timer did not fire')), 2000);
    });
    try {
      await Promise.race([timerFired, failsafe]);
    } finally {
      if (failsafeId !== null) clearTimeout(failsafeId);
    }
    // Allow timer callback completion after the thrown publish error is caught.
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(publishAttempts, 1);
    assert.equal(record.events.length, 1);
    assert.equal(record.events[0]?.type, 'text_delta');
    if (record.events[0]?.type === 'text_delta') {
      assert.equal(record.events[0].delta, 'delta-before-bus-close');
    }

    gate.release?.();
    await consumePromise;

    assert.equal(publishAttempts, 1);
    assert.equal(record.events.length, 1);
    assert.equal(record.error, null);
    assert.equal(record.flushPendingEvents, undefined);
  });
});
