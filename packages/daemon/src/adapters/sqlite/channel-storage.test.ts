import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SqliteStore } from './sqlite-store.js';

describe('W2-M4 Channels & Sessions Repository Helpers', () => {
  it('RoomAgentSessionsRepository.clearCliSession clears cliSessionId while preserving sandboxPath and optionally resetting lastSeenMsgId', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_m4_1', name: 'M4 DB WS' });
      const agent = store.repos.rosterAgents.create({
        id: 'ag_m4_1',
        displayName: 'Architect',
        adapterId: 'claude-code',
      });
      const room = store.repos.channels.create({
        id: 'ch_m4_1',
        workspaceId: ws.id,
        type: 'group',
        title: 'Design Room',
      });

      // Missing session returns null
      assert.equal(store.repos.roomAgentSessions.clearCliSession(room.id, agent.id), null);

      const initialTs = '2026-01-01T00:00:00.000Z';
      store.repos.roomAgentSessions.upsert({
        channelId: room.id,
        rosterAgentId: agent.id,
        cliSessionId: 'cli_sess_abc',
        sandboxPath: '/var/lib/ad/sandboxes/grp_1',
        lastSeenMsgId: 42,
        updatedAt: initialTs,
      });

      // Default: clears cliSessionId, preserves sandboxPath & lastSeenMsgId
      const clearedDefaultTs = '2026-01-02T00:00:00.000Z';
      const cleared = store.repos.roomAgentSessions.clearCliSession(room.id, agent.id, {
        updatedAt: clearedDefaultTs,
      });
      assert.ok(cleared !== null);
      assert.equal(cleared.cliSessionId, null);
      assert.equal(cleared.sandboxPath, '/var/lib/ad/sandboxes/grp_1');
      assert.equal(cleared.lastSeenMsgId, 42);
      assert.equal(cleared.updatedAt, clearedDefaultTs);

      // Re-populate cliSessionId, then clear with resetLastSeen: true
      store.repos.roomAgentSessions.upsert({
        channelId: room.id,
        rosterAgentId: agent.id,
        cliSessionId: 'cli_sess_def',
        sandboxPath: '/var/lib/ad/sandboxes/grp_1',
        lastSeenMsgId: 99,
        updatedAt: '2026-01-03T00:00:00.000Z',
      });
      const resetTs = '2026-01-04T00:00:00.000Z';
      const clearedReset = store.repos.roomAgentSessions.clearCliSession(room.id, agent.id, {
        resetLastSeen: true,
        updatedAt: resetTs,
      });
      assert.ok(clearedReset !== null);
      assert.equal(clearedReset.cliSessionId, null);
      assert.equal(clearedReset.sandboxPath, '/var/lib/ad/sandboxes/grp_1');
      assert.equal(clearedReset.lastSeenMsgId, 0);
      assert.equal(clearedReset.updatedAt, resetTs);

      // Re-reading via find() matches persisted state
      const persisted = store.repos.roomAgentSessions.find(room.id, agent.id);
      assert.deepEqual(persisted, clearedReset);

      // Invalid IDs / timestamps rejected
      assert.throws(() => store.repos.roomAgentSessions.clearCliSession('-bad', agent.id));
      assert.throws(() =>
        store.repos.roomAgentSessions.clearCliSession(room.id, agent.id, {
          updatedAt: 'not-an-iso-date',
        }),
      );
    } finally {
      store.close();
    }
  });

  it('MessagesRepository.listRecent returns trailing messages in ascending id order and clamps limit to 1..500', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_m4_2', name: 'M4 Msg WS' });
      const roomA = store.repos.channels.create({
        id: 'ch_m4_a',
        workspaceId: ws.id,
        type: 'group',
        title: 'Room A',
      });
      const roomB = store.repos.channels.create({
        id: 'ch_m4_b',
        workspaceId: ws.id,
        type: 'group',
        title: 'Room B',
      });

      assert.deepEqual(store.repos.messages.listRecent(roomA.id), []);

      // Insert 505 messages into Room A and 3 messages into Room B
      store.withTransaction(() => {
        for (let i = 1; i <= 505; i += 1) {
          store.repos.messages.create({
            channelId: roomA.id,
            senderType: 'user',
            content: `msg-${i}`,
          });
        }
        for (let i = 1; i <= 3; i += 1) {
          store.repos.messages.create({
            channelId: roomB.id,
            senderType: 'user',
            content: `other-${i}`,
          });
        }
      });

      // Default limit (50) returns last 50 in ascending id order
      const defaultRecent = store.repos.messages.listRecent(roomA.id);
      assert.equal(defaultRecent.length, 50);
      assert.equal(defaultRecent[0]?.content, 'msg-456');
      assert.equal(defaultRecent.at(-1)?.content, 'msg-505');
      for (let i = 1; i < defaultRecent.length; i += 1) {
        assert.ok(defaultRecent[i]!.id > defaultRecent[i - 1]!.id);
      }

      // Custom limit (3) returns last 3 in ascending order
      const lastThree = store.repos.messages.listRecent(roomA.id, 3);
      assert.deepEqual(
        lastThree.map((m) => m.content),
        ['msg-503', 'msg-504', 'msg-505'],
      );

      // Lower bound clamp (<= 0 -> 1)
      const clampedLowZero = store.repos.messages.listRecent(roomA.id, 0);
      assert.deepEqual(
        clampedLowZero.map((m) => m.content),
        ['msg-505'],
      );
      const clampedLowNeg = store.repos.messages.listRecent(roomA.id, -10);
      assert.deepEqual(
        clampedLowNeg.map((m) => m.content),
        ['msg-505'],
      );

      // Upper bound clamp (> 500 -> 500)
      const clampedHigh = store.repos.messages.listRecent(roomA.id, 999);
      assert.equal(clampedHigh.length, 500);
      assert.equal(clampedHigh[0]?.content, 'msg-6');
      assert.equal(clampedHigh.at(-1)?.content, 'msg-505');

      // Channel isolation
      const roomBRecent = store.repos.messages.listRecent(roomB.id, 10);
      assert.deepEqual(
        roomBRecent.map((m) => m.content),
        ['other-1', 'other-2', 'other-3'],
      );

      // Non-finite limit rejected
      assert.throws(() => store.repos.messages.listRecent(roomA.id, Number.NaN), RangeError);
      assert.throws(
        () => store.repos.messages.listRecent(roomA.id, Number.POSITIVE_INFINITY),
        RangeError,
      );
    } finally {
      store.close();
    }
  });

  it('MessagesRepository.listAfterId supports fields: "content_only" with toolOnlyTurn extraction without parsing metadata_json', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_co', name: 'ContentOnly WS' });
      const agent = store.repos.rosterAgents.create({
        id: 'ag_co',
        displayName: 'Coder',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_co',
        workspaceId: ws.id,
        type: 'planner',
        title: 'CO Channel',
      });

      const m1 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: '已完成 2 项工具操作。',
        metadata: {
          toolOnlyTurn: true,
          timeline: [
            {
              kind: 'tool_call',
              toolCallId: 'tc_1',
              toolName: 'Bash',
              category: 'bash',
              summary: 'echo hi',
              outputPreview: 'giant preview',
              isError: false,
            },
          ],
        },
      });
      const m2 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: 'Normal reply',
        metadata: {
          thinking: 'secret thought',
          timeline: [{ kind: 'text', text: 'Normal reply' }],
        },
      });

      const full = store.repos.messages.listAfterId(ch.id, 0, 500);
      assert.equal(full.length, 2);
      assert.equal(full[0]?.metadata.timeline?.length, 1);
      assert.equal(full[1]?.metadata.thinking, 'secret thought');

      const contentOnly = store.repos.messages.listAfterId(ch.id, 0, 500, {
        fields: 'content_only',
      });
      assert.equal(contentOnly.length, 2);
      assert.equal(contentOnly[0]?.id, m1.id);
      assert.equal(contentOnly[0]?.content, '已完成 2 项工具操作。');
      assert.deepEqual(contentOnly[0]?.metadata, { toolOnlyTurn: true });
      assert.equal(contentOnly[1]?.id, m2.id);
      assert.equal(contentOnly[1]?.content, 'Normal reply');
      assert.deepEqual(contentOnly[1]?.metadata, {});
    } finally {
      store.close();
    }
  });
});
