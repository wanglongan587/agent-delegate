import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ChannelQueueUpdatedPayloadSchema } from '@agent-delegate/contracts';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { ChannelQueueService, type QueuedChannelTurn } from './channel-queue-service.js';

describe('ChannelQueueService', () => {
  it('keeps a blocked routing request at the head until an authorized candidate returns', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    let blocked = true;
    const sent: string[] = [];
    const queue = new ChannelQueueService({
      eventBus,
      isChannelIdle: () => true,
      isStoreOpen: () => store.isOpen,
      onDispatch: async (item) => {
        if (blocked) throw new DaemonServiceError(409, 'ROUTING_UNAVAILABLE', '等待恢复');
        sent.push(item.content);
      },
    });
    try {
      for (const content of ['first', 'second'])
        queue.enqueue({ channelId: 'ch', workspaceId: 'ws', content });
      const original = queue.list('ch').map((i) => i.queueItemId);
      await queue.drainNextIfIdle('ch');
      assert.deepEqual(
        queue.list('ch').map((i) => i.queueItemId),
        original,
      );
      blocked = false;
      await queue.drainNextIfIdle('ch');
      await queue.drainNextIfIdle('ch');
      assert.deepEqual(sent, ['first', 'second']);
    } finally {
      queue.dispose();
      store.close();
    }
  });
  it('enqueues FIFO items, emits channel.queue_updated, and drains sequentially when idle', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });

    const publishedEvents: Array<{ type: string; payload: unknown }> = [];
    const unsubscribe = eventBus.addListener((env) => {
      publishedEvents.push({ type: env.event_type, payload: env.payload });
    });

    let idle = false;
    const dispatched: QueuedChannelTurn[] = [];
    let seq = 0;

    const queue = new ChannelQueueService({
      eventBus,
      isChannelIdle: () => idle,
      onDispatch: async (item) => {
        dispatched.push(item);
        // Simulate turn starting and holding the slot until explicitly marked idle again.
        idle = false;
      },
      isStoreOpen: () => store.isOpen,
      idGenerator: () => `q_${++seq}`,
    });

    try {
      const r1 = queue.enqueue({
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        content: 'First queued message',
        roleId: 'ag_spec',
        modelOverride: 'claude-sonnet-4-5',
        effortOverride: 'high',
      });
      assert.equal(r1.queueItemId, 'q_1');
      assert.equal(r1.position, 1);
      assert.equal(r1.queuedCount, 1);
      assert.deepEqual(r1.queuedRunIds, ['q_1']);

      const r2 = queue.enqueue({
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        content: 'Second queued message',
      });
      assert.equal(r2.position, 2);
      assert.equal(r2.queuedCount, 2);
      assert.deepEqual(r2.queuedRunIds, ['q_1', 'q_2']);

      assert.equal(queue.list('ch_1').length, 2);
      assert.deepEqual(queue.getState('ch_1'), {
        channelId: 'ch_1',
        queuedCount: 2,
        queuedRunIds: ['q_1', 'q_2'],
        steeringInFlight: false,
      });

      // Busy channel: drainNextIfIdle must not pop or dispatch.
      assert.equal(await queue.drainNextIfIdle('ch_1'), false);
      assert.equal(dispatched.length, 0);
      assert.equal(queue.list('ch_1').length, 2);

      // Channel becomes idle -> pops q_1 only (onDispatch marks channel busy again).
      idle = true;
      assert.equal(await queue.drainNextIfIdle('ch_1'), true);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]?.queueItemId, 'q_1');
      assert.equal(dispatched[0]?.content, 'First queued message');
      assert.equal(dispatched[0]?.roleId, 'ag_spec');
      assert.equal(dispatched[0]?.modelOverride, 'claude-sonnet-4-5');
      assert.equal(dispatched[0]?.effortOverride, 'high');
      assert.equal(queue.list('ch_1').length, 1);

      // Channel becomes idle again -> pops q_2.
      idle = true;
      assert.equal(await queue.drainNextIfIdle('ch_1'), true);
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1]?.queueItemId, 'q_2');
      assert.equal(queue.list('ch_1').length, 0);

      const queuePayloads = publishedEvents
        .filter((e) => e.type === 'channel.queue_updated')
        .map((e) => ChannelQueueUpdatedPayloadSchema.parse(e.payload));
      assert.deepEqual(
        queuePayloads.map((p) => p.queuedCount),
        [1, 2, 1, 0],
      );
    } finally {
      unsubscribe();
      queue.dispose();
      await eventBus.close();
      store.close();
    }
  });

  it('prevents drainNextIfIdle from stealing turn slot while steeringInFlight is active', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });

    let idle = false;
    const dispatched: string[] = [];

    const queue = new ChannelQueueService({
      eventBus,
      isChannelIdle: () => idle,
      onDispatch: (item) => {
        dispatched.push(item.content);
        idle = false;
      },
      isStoreOpen: () => store.isOpen,
    });

    try {
      queue.enqueue({ workspaceId: 'ws_1', channelId: 'ch_1', content: 'Queued later' });

      // Simulate abort_resume steering: beginSteer -> aborted turn makes channel transiently idle -> drainNextIfIdle must NOT run.
      queue.beginSteer('ch_1');
      assert.equal(queue.getState('ch_1').steeringInFlight, true);

      idle = true;
      assert.equal(await queue.drainNextIfIdle('ch_1'), false);
      assert.equal(dispatched.length, 0);
      assert.equal(queue.list('ch_1').length, 1);

      // New steered turn starts before endSteer: endSteer sees channel busy, so queue remains intact.
      idle = false;
      assert.equal(await queue.endSteer('ch_1'), false);
      assert.equal(queue.getState('ch_1').steeringInFlight, false);
      assert.equal(dispatched.length, 0);
      assert.equal(queue.list('ch_1').length, 1);

      // If endSteer runs while channel IS idle (e.g. steer resume failed/settled), it drains the queue.
      queue.beginSteer('ch_1');
      idle = true;
      assert.equal(await queue.endSteer('ch_1'), true);
      assert.deepEqual(dispatched, ['Queued later']);
    } finally {
      queue.dispose();
      await eventBus.close();
      store.close();
    }
  });

  it('serializes concurrent drains, advances on dispatch failure, and clears queue cleanly', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });

    let idle = true;
    const errors: string[] = [];
    const dispatched: string[] = [];

    const queue = new ChannelQueueService({
      eventBus,
      isChannelIdle: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return idle;
      },
      onDispatch: async (item) => {
        if (item.content === 'boom') {
          throw new Error('simulated dispatch failure');
        }
        dispatched.push(item.content);
        idle = false;
      },
      onDispatchError: (_item, err) => {
        errors.push(err instanceof Error ? err.message : String(err));
      },
      isStoreOpen: () => store.isOpen,
    });

    try {
      queue.enqueue({ workspaceId: 'ws_1', channelId: 'ch_1', content: 'boom' });
      queue.enqueue({ workspaceId: 'ws_1', channelId: 'ch_1', content: 'ok' });
      queue.enqueue({ workspaceId: 'ws_1', channelId: 'ch_1', content: 'third' });

      // Concurrent drain calls should not dispatch 'ok' twice or deadlock after 'boom' fails.
      await Promise.all([queue.drainNextIfIdle('ch_1'), queue.drainNextIfIdle('ch_1')]);

      assert.deepEqual(errors, ['simulated dispatch failure']);
      assert.deepEqual(dispatched, ['ok']);
      assert.deepEqual(
        queue.list('ch_1').map((i) => i.content),
        ['third'],
      );

      const cleared = queue.clear('ch_1', 'ws_1');
      assert.equal(cleared, 1);
      assert.equal(queue.list('ch_1').length, 0);
      assert.equal(queue.getState('ch_1').queuedCount, 0);
    } finally {
      queue.dispose();
      await eventBus.close();
      store.close();
    }
  });

  it('publishes an observable queue item failure event when dispatch throws', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });

    const published: Array<{ type: string; channelId: string | null; payload: unknown }> = [];
    const unsubscribe = eventBus.addListener((env) => {
      published.push({ type: env.event_type, channelId: env.channel_id, payload: env.payload });
    });
    const errors: string[] = [];

    const queue = new ChannelQueueService({
      eventBus,
      isChannelIdle: () => true,
      onDispatch: (item) => {
        throw new Error(`attachment missing for ${item.queueItemId}`);
      },
      onDispatchError: (_item, err) => {
        errors.push(err instanceof Error ? err.message : String(err));
      },
      isStoreOpen: () => store.isOpen,
      idGenerator: () => 'q_fail_1',
    });

    try {
      queue.enqueue({
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        content: 'image turn',
        attachmentIds: ['att_missing'],
      });

      assert.equal(await queue.drainNextIfIdle('ch_1'), true);

      const failures = published.filter((e) => e.type === 'channel.queue_item_failed');
      assert.equal(failures.length, 1);
      assert.deepEqual(failures[0], {
        type: 'channel.queue_item_failed',
        channelId: 'ch_1',
        payload: {
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          queueItemId: 'q_fail_1',
          reason: 'attachment missing for q_fail_1',
        },
      });
      assert.deepEqual(errors, ['attachment missing for q_fail_1']);
      assert.equal(queue.list('ch_1').length, 0);
    } finally {
      unsubscribe();
      queue.dispose();
      await eventBus.close();
      store.close();
    }
  });

  it('persists queued items across dispose/restart, defers drain until startDrainAfterListen, and respects pauseForShutdown', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-cqs-persist-'));
    const dbPath = path.join(tmp, 'state.sqlite');
    let seq = 0;

    try {
      // Session 1: enqueue Q1 and Q2 while channel is busy, then pauseForShutdown & dispose
      const store1 = new SqliteStore({ dbPath });
      const eventBus1 = new EventBus({
        eventsLog: store1.repos.eventsLog,
        isStoreOpen: () => store1.isOpen,
      });
      store1.repos.workspaces.create({ id: 'ws_1', name: 'WS', kind: 'virtual' });
      store1.repos.rosterAgents.create({
        id: 'ag_1',
        displayName: 'Planner',
        adapterId: 'pi',
        canDelegate: true,
      });
      store1.repos.channels.create({
        id: 'ch_1',
        workspaceId: 'ws_1',
        type: 'planner',
        title: 'Thread',
        plannerAgentId: 'ag_1',
      });

      const dispatched1: string[] = [];
      let idle1 = false;
      const queue1 = new ChannelQueueService({
        eventBus: eventBus1,
        channelQueueRepo: store1.repos.channelQueue,
        deferDrainUntilListen: true,
        isChannelIdle: () => idle1,
        onDispatch: (item) => {
          dispatched1.push(item.content);
          idle1 = false;
        },
        isStoreOpen: () => store1.isOpen,
        idGenerator: () => `q_${++seq}`,
      });

      try {
        queue1.startDrainAfterListen();
        const r1 = queue1.enqueue({ workspaceId: 'ws_1', channelId: 'ch_1', content: 'Q1-first' });
        const r2 = queue1.enqueue({ workspaceId: 'ws_1', channelId: 'ch_1', content: 'Q2-second' });
        assert.equal(r1.position, 1);
        assert.equal(r2.position, 2);

        // Simulate shutdown: pauseForShutdown prevents drain even if channel becomes idle during teardown
        queue1.pauseForShutdown();
        idle1 = true;
        assert.equal(await queue1.drainNextIfIdle('ch_1'), false);
        assert.deepEqual(dispatched1, []);
      } finally {
        queue1.dispose();
        await eventBus1.close();
        store1.close();
      }

      // Session 2: reopen DB, reconcileStartup (pre-listen), then startDrainAfterListen (post-listen)
      const store2 = new SqliteStore({ dbPath });
      const eventBus2 = new EventBus({
        eventsLog: store2.repos.eventsLog,
        isStoreOpen: () => store2.isOpen,
      });
      const dispatched2: string[] = [];
      let idle2 = true;

      const queue2 = new ChannelQueueService({
        eventBus: eventBus2,
        channelQueueRepo: store2.repos.channelQueue,
        deferDrainUntilListen: true,
        isChannelIdle: () => idle2,
        onDispatch: (item) => {
          dispatched2.push(item.content);
          idle2 = false;
        },
        isStoreOpen: () => store2.isOpen,
        idGenerator: () => `q_${++seq}`,
      });

      try {
        const rec = queue2.reconcileStartup({
          channelsRepo: store2.repos.channels,
          messagesRepo: store2.repos.messages,
          eventBus: eventBus2,
        });
        assert.equal(rec.restoredCount, 2);
        assert.deepEqual(
          queue2.list('ch_1').map((i) => i.content),
          ['Q1-first', 'Q2-second'],
        );

        // Before startDrainAfterListen(), drainNextIfIdle must not execute
        assert.equal(await queue2.drainNextIfIdle('ch_1'), false);
        assert.deepEqual(dispatched2, []);

        // After server listen: startDrainAfterListen emits queue_updated and drains Q1
        queue2.startDrainAfterListen();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(dispatched2, ['Q1-first']);
        assert.deepEqual(
          queue2.list('ch_1').map((i) => i.content),
          ['Q2-second'],
        );

        // Next idle drains Q2
        idle2 = true;
        assert.equal(await queue2.drainNextIfIdle('ch_1'), true);
        assert.deepEqual(dispatched2, ['Q1-first', 'Q2-second']);
        assert.equal(store2.repos.channelQueue.listAll().length, 0);
      } finally {
        queue2.dispose();
        await eventBus2.close();
        store2.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reconciles leftover dispatching rows idempotently without duplicating already-persisted turns', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });

    try {
      store.repos.workspaces.create({ id: 'ws_1', name: 'WS', kind: 'virtual' });
      store.repos.rosterAgents.create({
        id: 'ag_1',
        displayName: 'Planner',
        adapterId: 'pi',
        canDelegate: true,
      });
      store.repos.channels.create({
        id: 'ch_1',
        workspaceId: 'ws_1',
        type: 'planner',
        title: 'Thread',
        plannerAgentId: 'ag_1',
      });

      // Earlier identical message BEFORE queue dispatch must NOT fool afterMessageId matching
      const olderMsg = store.repos.messages.create({
        channelId: 'ch_1',
        senderType: 'user',
        senderAgentId: null,
        content: 'Interrupted pre-persist',
        createdAt: '2026-12-06T00:00:00.000Z',
      });
      store.repos.messages.create({
        channelId: 'ch_1',
        senderType: 'agent',
        senderAgentId: 'ag_1',
        content: 'Old reply',
        createdAt: '2026-12-06T00:00:01.000Z',
      });

      // Case A: dispatching row whose user + agent reply were already persisted
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_done',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        content: 'Already done',
        createdAt: '2026-12-06T00:00:02.000Z',
      });
      store.repos.channelQueue.markDispatching('q_done', {
        afterMessageId: olderMsg.id + 1,
        dispatchStartedAt: '2026-12-06T00:00:03.000Z',
      });
      const doneRequest = store.repos.messages.create({
        channelId: 'ch_1',
        senderType: 'user',
        senderAgentId: null,
        content: 'Already done',
        createdAt: '2026-12-06T00:00:04.000Z',
      });
      store.repos.channelQueue.recordDispatchedMessage('q_done', doneRequest.id);
      const doneReply = store.repos.messages.create({
        channelId: 'ch_1',
        senderType: 'agent',
        senderAgentId: 'ag_1',
        content: 'Reply for done',
        createdAt: '2026-12-06T00:00:05.000Z',
      });

      // Case B: dispatching row whose user message was persisted, but interrupted before agent reply
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_half',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        content: 'Halfway persisted',
        createdAt: '2026-12-06T00:00:06.000Z',
      });
      store.repos.channelQueue.markDispatching('q_half', {
        afterMessageId: doneReply.id,
        dispatchStartedAt: '2026-12-06T00:00:07.000Z',
      });
      const halfUserMsg = store.repos.messages.create({
        channelId: 'ch_1',
        senderType: 'user',
        senderAgentId: null,
        content: 'Halfway persisted',
        createdAt: '2026-12-06T00:00:08.000Z',
      });

      store.repos.channelQueue.recordDispatchedMessage('q_half', halfUserMsg.id);
      // Case C: dispatching row interrupted BEFORE user message was persisted (must requeue at head!)
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_pre',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        content: 'Interrupted pre-persist',
        createdAt: '2026-12-06T00:00:09.000Z',
      });
      store.repos.channelQueue.markDispatching('q_pre', {
        afterMessageId: halfUserMsg.id,
        dispatchStartedAt: '2026-12-06T00:00:10.000Z',
      });

      // Case D: normal queued row after Case C
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_queued',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        content: 'Still queued',
        createdAt: '2026-12-06T00:00:11.000Z',
      });

      const dispatched: string[] = [];
      let idle = true;
      const queue = new ChannelQueueService({
        eventBus,
        channelQueueRepo: store.repos.channelQueue,
        deferDrainUntilListen: true,
        getLatestMessageId: (chId) => {
          const msgs = store.repos.messages.listRecent(chId, 1);
          return msgs.length > 0 ? msgs[msgs.length - 1]!.id : null;
        },
        isChannelIdle: () => idle,
        onDispatch: (item) => {
          dispatched.push(item.content);
          idle = false;
        },
        isStoreOpen: () => store.isOpen,
      });

      try {
        const rec1 = queue.reconcileStartup({
          channelsRepo: store.repos.channels,
          messagesRepo: store.repos.messages,
          eventBus,
        });
        assert.deepEqual(rec1.consumedDispatchingIds, ['q_done', 'q_half']);
        assert.deepEqual(rec1.noticedInterruptedIds, ['q_half']);
        assert.deepEqual(rec1.requeuedDispatchingIds, ['q_pre']);
        assert.equal(rec1.restoredCount, 2);

        // Idempotent second reconcileStartup call performs zero duplicate notices/changes
        const rec2 = queue.reconcileStartup({
          channelsRepo: store.repos.channels,
          messagesRepo: store.repos.messages,
          eventBus,
        });
        assert.deepEqual(rec2.consumedDispatchingIds, []);
        assert.deepEqual(rec2.noticedInterruptedIds, []);
        assert.deepEqual(rec2.requeuedDispatchingIds, []);
        assert.equal(rec2.restoredCount, 2);

        // Verify explicit system notice was persisted once for q_half
        const sysNotices = store.repos.messages
          .listByChannel('ch_1')
          .filter((m) => m.senderType === 'system');
        assert.equal(sysNotices.length, 1);
        assert.match(sysNotices[0]!.content, /Halfway persisted/);

        // Restored FIFO order: q_pre (seq 3) before q_queued (seq 4)
        assert.deepEqual(
          queue.list('ch_1').map((i) => i.queueItemId),
          ['q_pre', 'q_queued'],
        );

        queue.startDrainAfterListen();
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(dispatched, ['Interrupted pre-persist']);
        idle = true;
        assert.equal(await queue.drainNextIfIdle('ch_1'), true);
        assert.deepEqual(dispatched, ['Interrupted pre-persist', 'Still queued']);
      } finally {
        queue.dispose();
      }
    } finally {
      await eventBus.close();
      store.close();
    }
  });
});
