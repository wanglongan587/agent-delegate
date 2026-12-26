import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { EventEnvelope, Message, Workspace } from '@agent-delegate/contracts';
import { ApiClient } from './client/shared/api/api-client.js';
import { DaemonWsClient, type WebSocketLike } from './client/shared/api/ws-client.js';
import { createAppStore, getSharedWsClient, setSharedApiClient, useAppStore } from './client/shared/state/app-store.js';
import { createChatStore, useChatStore } from './client/features/thread-stream/model.js';
import { usePlanStore } from './client/features/plan-dag/model.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

class MockWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  triggerOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  triggerServerFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

afterEach(() => {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
});

describe('M2 Challenger Web Regressions (AD-15)', () => {
  it('AD-15: coalesces concurrent handleReplayTruncated() calls, deduplicates messages across REST + WS catchup, and coalesces concurrent DaemonWsClient replay_truncated frames', async () => {
    let listMessagesCalls = 0;
    let releaseFirstFetch!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });

    const msg1: Message = {
      id: 1,
      channelId: 'ch_ad15_edge',
      senderType: 'user',
      senderAgentId: null,
      content: 'M1',
      metadata: {},
      createdAt: '2026-12-06T00:00:00.000Z',
    };
    const msg2: Message = {
      id: 2,
      channelId: 'ch_ad15_edge',
      senderType: 'agent',
      senderAgentId: 'ag_1',
      content: 'R1',
      metadata: {},
      createdAt: '2026-12-06T00:00:01.000Z',
    };
    const msg3: Message = {
      id: 3,
      channelId: 'ch_ad15_edge',
      senderType: 'agent',
      senderAgentId: 'ag_1',
      content: 'R2',
      metadata: {},
      createdAt: '2026-12-06T00:00:02.000Z',
    };

    const wsFixture: Workspace = {
      id: 'ws_ad15_edge',
      name: 'WS Edge',
      kind: 'virtual',
      repoPath: null,
      defaultBranch: null,
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
      worktreeInclude: [],
      memoryPath: '/mem',
      linkedRepoDocPaths: [],
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_ad15',
      fetchImpl: async (url) => {
        if (url.includes('/api/channels/ch_ad15_edge/messages')) {
          listMessagesCalls += 1;
          if (listMessagesCalls === 1) {
            await firstHold;
          }
          return makeJsonResponse(200, { messages: [msg1, msg2, msg3] });
        }
        if (url.endsWith('/api/channels/ch_ad15_edge')) {
          return makeJsonResponse(200, {
            channel: {
              id: 'ch_ad15_edge',
              workspaceId: 'ws_ad15_edge',
              type: 'group',
              title: 'Edge',
              pinned: false,
              activeScenarioId: null,
              isolationMode: 'local',
              rfcRule: 'debate',
              defaultRoleId: null,
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: null,
              activePlanId: null,
              createdAt: '2026-12-06T00:00:00.000Z',
              updatedAt: '2026-12-06T00:00:00.000Z',
            },
            members: [],
            sessions: [],
          });
        }
        if (url.includes('/channels')) {
          return makeJsonResponse(200, { channels: [] });
        }
        if (url.includes('/requirement-cards')) {
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.includes('/permissions')) {
          return makeJsonResponse(200, { requests: [] });
        }
        return makeJsonResponse(200, {});
      },
    });

    const chatStore = createChatStore({ getApiClient: () => api });
    const appStore = createAppStore({
      getApiClient: () => api,
      onReplayTruncated: (wsId) => chatStore.getState().resyncAfterReplayTruncated(wsId),
    });
    appStore.setState({ selectedWorkspaceId: 'ws_ad15_edge', workspaces: [wsFixture] });
    chatStore.setState({ selectedChannelId: 'ch_ad15_edge' });

    // Pre-seed msg1 & msg2, fire 3 concurrent resyncs -> coalesces to 2 passes (1 active + 1 queued)
    const preEnv: EventEnvelope = {
      seq_id: 10,
      event_type: 'message.created',
      workspace_id: 'ws_ad15_edge',
      channel_id: 'ch_ad15_edge',
      run_id: null,
      created_at: msg2.createdAt,
      payload: { message: msg2 },
    };
    chatStore.getState().handleDomainEvent(preEnv);

    const p1 = appStore.getState().handleReplayTruncated();
    const p2 = appStore.getState().handleReplayTruncated();
    const p3 = appStore.getState().handleReplayTruncated();
    await new Promise((r) => setTimeout(r, 20));
    releaseFirstFetch();
    await Promise.all([p1, p2, p3]);

    // Deliver duplicate message.created after REST resync -> must remain deduplicated by id
    chatStore.getState().handleDomainEvent(preEnv);
    const msgs = chatStore.getState().messagesByChannel['ch_ad15_edge'] ?? [];
    assert.equal(listMessagesCalls, 2);
    assert.deepEqual(
      msgs.map((m) => m.id),
      [1, 2, 3],
    );

    // Concurrent replay_truncated WS frames coalesce catchup HTTP fetches
    let fetchEventsCalls = 0;
    let releaseCatchup!: () => void;
    const catchupHold = new Promise<void>((resolve) => {
      releaseCatchup = resolve;
    });
    const sockets: MockWebSocket[] = [];
    const client = new DaemonWsClient({
      wsUrl: 'ws://127.0.0.1:4123/ws',
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchEvents: async () => {
        fetchEventsCalls += 1;
        await catchupHold;
        return {
          events: [
            {
              seq_id: 20,
              event_type: 'message.created',
              workspace_id: 'ws_ad15_edge',
              channel_id: 'ch_ad15_edge',
              run_id: null,
              created_at: msg3.createdAt,
              payload: { message: msg3 },
            },
          ],
          latestSeqId: 20,
        };
      },
      onEvent: (ev) => chatStore.getState().handleDomainEvent(ev),
    });
    client.connect('tok_ad15', 5);
    const sock = sockets[0]!;
    sock.triggerOpen();
    sock.triggerServerFrame({ type: 'authenticated', latest_seq_id: 20 });
    sock.triggerServerFrame({
      type: 'replay_truncated',
      requested_after_seq: 5,
      earliest_seq_id: 20,
      latest_seq_id: 20,
    });
    sock.triggerServerFrame({
      type: 'replay_truncated',
      requested_after_seq: 5,
      earliest_seq_id: 20,
      latest_seq_id: 20,
    });
    await new Promise((r) => setTimeout(r, 20));
    releaseCatchup();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(fetchEventsCalls, 1);
    assert.deepEqual(
      (chatStore.getState().messagesByChannel['ch_ad15_edge'] ?? []).map((m) => m.id),
      [1, 2, 3],
    );
    client.dispose();
  });
});
