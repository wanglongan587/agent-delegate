import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  DiffRevertResponse,
  EventEnvelope,
  ExecutionPlan,
  Message,
  ScopedDiffResponse,
  Workspace,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/contracts';
import { RightWorkbench } from './RightWorkbench.js';
import { ApiClient } from '../shared/api/api-client.js';
import {
  DaemonWsClient,
  type ReplayTruncatedContext,
  type WebSocketLike,
} from '../shared/api/ws-client.js';
import {
  createAppStore,
  getSharedWsClient,
  makeScopedDiffKey,
  setSharedApiClient,
  useAppStore,
} from '../shared/state/app-store.js';
import { createChatStore, useChatStore } from '../features/thread-stream/model.js';
import { createPlanStore, usePlanStore } from '../features/plan-dag/model.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeEnvelope(
  seqId: number,
  eventType: string,
  payload: unknown,
  extra?: { workspaceId?: string | null; channelId?: string | null; runId?: string | null },
): EventEnvelope {
  return {
    seq_id: seqId,
    event_type: eventType,
    workspace_id: extra?.workspaceId ?? null,
    channel_id: extra?.channelId ?? null,
    run_id: extra?.runId ?? null,
    created_at: '2026-12-06T12:00:00.000Z',
    payload,
  };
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

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  addEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'sessionStorage',
    'localStorage',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'WebSocket',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    WebSocket: StubWebSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const descriptor = prev.get(key);
        if (descriptor !== undefined) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function resetStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
}

const sampleGitWs: Workspace = {
  id: 'ws_m2_remed',
  name: 'Remediation Repo',
  kind: 'git',
  repoPath: '/repo/remediation',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_m2_remed.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const sampleChannel: Channel = {
  id: 'ch_m2_remed',
  workspaceId: 'ws_m2_remed',
  type: 'planner',
  title: 'QA C04 Thread',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: null,
  activePlanId: null,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const samplePlan: ExecutionPlan = {
  id: 'plan_m2_remed',
  workspaceId: 'ws_m2_remed',
  plannerChannelId: 'ch_m2_remed',
  requirementCardId: null,
  plannerAgentId: 'ag_orch',
  title: 'Plan Snapshot',
  summary: 'Plan summary',
  status: 'running',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: null,
  integrationWorktreePath: null,
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-06T00:00:01.000Z',
  mergedAt: null,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:02.000Z',
};

afterEach(() => {
  resetStores();
});

describe('M2 Web Remediation: AD-15 (replay_truncated & seq gap REST resync), AD-14 (expectedSha + 409 REVERT_CONFLICT), AD-05 (invalid-200 error state)', () => {
  it('AD-15: DaemonWsClient fires onReplayTruncated on replay_truncated frame and on HTTP catchup sequence gaps (non-contiguous seq or empty with latestSeqId > previousAfter)', async () => {
    const sockets: MockWebSocket[] = [];
    const truncatedEvents: ReplayTruncatedContext[] = [];
    const deliveredSeqs: number[] = [];

    // 1) WS replay_truncated + multi-page HTTP catchup where page 2 also jumps over a pruned gap
    let pageCall = 0;
    const client = new DaemonWsClient({
      wsUrl: 'ws://127.0.0.1:4123/ws',
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchEvents: async (afterSeq) => {
        pageCall += 1;
        if (pageCall === 1 && afterSeq === 78) {
          // Page 1 starts at 80 (> 78 + 1) and fills catchupPageSize=2 -> advances cursor to 81
          return {
            events: [
              makeEnvelope(80, 'message.created', { message: { id: 4 } }),
              makeEnvelope(81, 'agent.turn_completed', {}),
            ],
            latestSeqId: 90,
          };
        }
        // Page 2 starts at 85 (> 81 + 1) -> secondary sequence_gap detected!
        return {
          events: [makeEnvelope(85, 'message.created', { message: { id: 5 } })],
          latestSeqId: 85,
        };
      },
      onEvent: (ev) => deliveredSeqs.push(ev.seq_id),
      onReplayTruncated: (ctx) => truncatedEvents.push(ctx),
      catchupPageSize: 2,
    });

    client.connect('tok_c04', 78);
    const ws1 = sockets[0]!;
    ws1.triggerOpen();
    ws1.triggerServerFrame({ type: 'authenticated', latest_seq_id: 90 });
    ws1.triggerServerFrame({
      type: 'replay_truncated',
      requested_after_seq: 78,
      earliest_seq_id: 80,
      latest_seq_id: 90,
    });

    await flushMicrotasks(8);
    assert.equal(truncatedEvents.length, 2);
    assert.deepEqual(truncatedEvents[0], {
      reason: 'replay_truncated',
      previousAfter: 78,
      earliestSeqId: 80,
      latestSeqId: 90,
    });
    assert.deepEqual(truncatedEvents[1], {
      reason: 'sequence_gap',
      previousAfter: 81,
      earliestSeqId: 85,
      latestSeqId: 85,
    });
    assert.deepEqual(deliveredSeqs, [80, 81, 85]);
    client.dispose();

    // 2) HTTP catchup returning empty events while latestSeqId > previousAfter fires onReplayTruncated
    const emptyGapContexts: ReplayTruncatedContext[] = [];
    const emptyGapClient = new DaemonWsClient({
      wsUrl: 'ws://127.0.0.1:4123/ws',
      webSocketFactory: () => new MockWebSocket(),
      fetchEvents: async () => ({ events: [], latestSeqId: 25 }),
      onEvent: () => undefined,
      onReplayTruncated: (ctx) => emptyGapContexts.push(ctx),
      catchupPageSize: 10,
    });
    emptyGapClient.connect('tok_c04_empty', 10);
    await (
      emptyGapClient as unknown as {
        runTruncatedCatchup: (gen: number, notifiedAfterSeq?: number | null) => Promise<void>;
      }
    ).runTruncatedCatchup(1, null);
    assert.equal(emptyGapContexts.length, 1);
    assert.deepEqual(emptyGapContexts[0], {
      reason: 'sequence_gap',
      previousAfter: 10,
      latestSeqId: 25,
    });
    emptyGapClient.dispose();
  });

  it('AD-15: replay_truncated reloads authoritative /messages, /channels, /plans, /worktrees, and active /diff without losing or duplicating messages', async () => {
    const requestedUrls: string[] = [];

    const seedMsg: Message = {
      id: 1,
      channelId: 'ch_m2_remed',
      senderType: 'user',
      senderAgentId: null,
      content: 'QA-C04-SEED',
      metadata: {},
      createdAt: '2026-12-06T00:00:01.000Z',
    };
    const ackSeedMsg: Message = {
      id: 2,
      channelId: 'ch_m2_remed',
      senderType: 'agent',
      senderAgentId: 'ag_pi',
      content: 'ACK QA-C04-SEED',
      metadata: {},
      createdAt: '2026-12-06T00:00:02.000Z',
    };
    const lostPrunedMsg: Message = {
      id: 3,
      channelId: 'ch_m2_remed',
      senderType: 'user',
      senderAgentId: null,
      content: 'QA-C04-LOST',
      metadata: {},
      createdAt: '2026-12-06T00:00:03.000Z',
    };
    const ackLostMsg: Message = {
      id: 4,
      channelId: 'ch_m2_remed',
      senderType: 'agent',
      senderAgentId: 'ag_pi',
      content: 'ACK QA-C04-LOST',
      metadata: {},
      createdAt: '2026-12-06T00:00:04.000Z',
    };

    const updatedChannel: Channel = {
      ...sampleChannel,
      title: 'QA C04 Thread (Synced)',
    };
    const updatedPlan: ExecutionPlan = {
      ...samplePlan,
      status: 'ready_to_merge',
    };
    const updatedDiff: ScopedDiffResponse = {
      workspaceId: 'ws_m2_remed',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: 'Working Tree',
      totalAdditions: 2,
      totalDeletions: 1,
      files: [],
      generatedAt: '2026-12-06T00:00:05.000Z',
      availableRoleCodes: [],
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_resync',
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.includes('/api/channels/ch_m2_remed/messages')) {
          return makeJsonResponse(200, {
            messages: [seedMsg, ackSeedMsg, lostPrunedMsg, ackLostMsg],
          });
        }
        if (url.endsWith('/api/channels/ch_m2_remed')) {
          return makeJsonResponse(200, {
            channel: updatedChannel,
            members: [],
            sessions: [],
          });
        }
        if (url.includes('/api/workspaces/ws_m2_remed/channels')) {
          return makeJsonResponse(200, { channels: [updatedChannel] });
        }
        if (url.includes('/api/workspaces/ws_m2_remed/requirement-cards')) {
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.includes('/api/workspaces/ws_m2_remed/plans')) {
          return makeJsonResponse(200, { plans: [updatedPlan] });
        }
        if (url.endsWith('/api/workspaces/ws_m2_remed/worktrees')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_m2_remed',
            maxSlots: 15,
            activeCount: 1,
            worktreeInclude: [],
            snapshots: [],
          } satisfies WorkspaceWorktreesResponse);
        }
        if (url.includes('/api/workspaces/ws_m2_remed/diff')) {
          return makeJsonResponse(200, updatedDiff);
        }
        if (url.includes('/api/permissions')) {
          return makeJsonResponse(200, { requests: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    // Pre-populate stores with a missing middle message (id=3 QA-C04-LOST) while id=4 arrived via WS
    useAppStore.setState({
      workspaces: [sampleGitWs],
      selectedWorkspaceId: 'ws_m2_remed',
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_m2_remed: [sampleChannel] },
      selectedChannelId: 'ch_m2_remed',
      messagesByChannel: {
        ch_m2_remed: [seedMsg, ackSeedMsg, ackLostMsg],
      },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_m2_remed: [samplePlan] },
      selectedPlanId: 'plan_m2_remed',
    });

    // Trigger the exact singleton WsClient onReplayTruncated hook
    const wsClient = getSharedWsClient();
    const onReplayTruncatedHook = (
      wsClient as unknown as { onReplayTruncated?: (ctx: ReplayTruncatedContext) => void }
    ).onReplayTruncated;
    assert.equal(typeof onReplayTruncatedHook, 'function');

    onReplayTruncatedHook!({
      reason: 'replay_truncated',
      previousAfter: 78,
      earliestSeqId: 80,
      latestSeqId: 88,
    });
    await flushMicrotasks(8);

    // Authoritative snapshots were reloaded
    assert.ok(requestedUrls.some((u) => u.includes('/api/channels/ch_m2_remed/messages')));
    assert.ok(requestedUrls.some((u) => u.includes('/api/workspaces/ws_m2_remed/channels')));
    assert.ok(requestedUrls.some((u) => u.includes('/api/workspaces/ws_m2_remed/plans')));
    assert.ok(requestedUrls.some((u) => u.endsWith('/api/workspaces/ws_m2_remed/worktrees')));
    assert.ok(requestedUrls.some((u) => u.includes('/api/workspaces/ws_m2_remed/diff')));

    // Missing message QA-C04-LOST is restored in order with ZERO duplicates
    const msgs = useChatStore.getState().messagesByChannel['ch_m2_remed'] ?? [];
    assert.deepEqual(
      msgs.map((m) => [m.id, m.content]),
      [
        [1, 'QA-C04-SEED'],
        [2, 'ACK QA-C04-SEED'],
        [3, 'QA-C04-LOST'],
        [4, 'ACK QA-C04-LOST'],
      ],
    );
    assert.equal(
      useChatStore.getState().channelsByWorkspace['ws_m2_remed']?.[0]?.title,
      'QA C04 Thread (Synced)',
    );
    assert.equal(
      usePlanStore.getState().plansByWorkspace['ws_m2_remed']?.[0]?.status,
      'ready_to_merge',
    );
    assert.equal(
      useAppStore.getState().scopedDiffsByKey[
        makeScopedDiffKey('ws_m2_remed', 'working_tree', 'ch_m2_remed')
      ]?.totalAdditions,
      2,
    );

    // Idempotent second resync + concurrent WS message.created must not duplicate existing messages
    useChatStore
      .getState()
      .handleDomainEvent(makeEnvelope(88, 'message.created', { message: ackLostMsg }));
    await useAppStore.getState().handleReplayTruncated();
    const msgsAfterSecond = useChatStore.getState().messagesByChannel['ch_m2_remed'] ?? [];
    assert.deepEqual(
      msgsAfterSecond.map((m) => m.id),
      [1, 2, 3, 4],
    );

    // Also verify createAppStore + createChatStore + createPlanStore wiring via AppStoreDeps.onReplayTruncated
    const isolatedCalls: string[] = [];
    const isolatedChat = createChatStore({ getApiClient: () => api });
    const isolatedPlan = createPlanStore({ getApiClient: () => api });
    isolatedChat.setState({
      channelsByWorkspace: { ws_m2_remed: [sampleChannel] },
      selectedChannelId: 'ch_m2_remed',
      messagesByChannel: { ch_m2_remed: [seedMsg] },
    });
    const isolatedApp = createAppStore({
      getApiClient: () => api,
      onReplayTruncated: async (wsId) => {
        isolatedCalls.push(wsId ?? 'none');
        await Promise.all([
          isolatedChat.getState().resyncAfterReplayTruncated(wsId),
          isolatedPlan.getState().resyncAfterReplayTruncated(wsId),
        ]);
      },
    });
    isolatedApp.setState({
      workspaces: [sampleGitWs],
      selectedWorkspaceId: 'ws_m2_remed',
    });
    await isolatedApp.getState().handleReplayTruncated();
    assert.deepEqual(isolatedCalls, ['ws_m2_remed']);
    assert.deepEqual(
      (isolatedChat.getState().messagesByChannel['ch_m2_remed'] ?? []).map((m) => m.id),
      [1, 2, 3, 4],
    );
    assert.equal(
      isolatedPlan.getState().plansByWorkspace['ws_m2_remed']?.[0]?.status,
      'ready_to_merge',
    );
  });

  it('AD-14: RightWorkbench sends expectedSha on file/hunk Revert, blocks UI flip on 409 REVERT_CONFLICT, shows conflict error, and refreshes diff', async () => {
    const revertRequests: Array<Record<string, unknown>> = [];
    let diffFetchCount = 0;
    let conflictOnRevert = true;

    const initialDiff: ScopedDiffResponse & {
      files: Array<ScopedDiffResponse['files'][number] & { diskSha256?: string | null }>;
    } = {
      workspaceId: 'ws_m2_remed',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: 'Working Tree',
      totalAdditions: 1,
      totalDeletions: 1,
      files: [
        {
          filePath: 'a.txt',
          status: 'modified',
          oldPath: null,
          additions: 1,
          deletions: 1,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          fileDecision: null,
          diskSha256: 'sha1_initial_baseline',
          hunks: [
            {
              hunkKey: 'hk_a_1',
              oldStart: 1,
              oldLines: 3,
              newStart: 1,
              newLines: 3,
              header: '@@ -1,3 +1,3 @@',
              decision: null,
              lines: [
                { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'line 1' },
                { kind: 'remove', oldLineNo: 2, newLineNo: null, content: 'line 2' },
                { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'AGENT-EDIT' },
              ],
            },
          ],
        },
      ],
      generatedAt: '2026-12-06T00:00:00.000Z',
      targetPath: '/repo/remediation',
      availableRoleCodes: [],
      canApply: true,
      truncated: false,
    };

    const refreshedDiskDiff: ScopedDiffResponse & {
      files: Array<ScopedDiffResponse['files'][number] & { diskSha256?: string | null }>;
    } = {
      ...initialDiff,
      files: [
        {
          ...initialDiff.files[0]!,
          diskSha256: 'sha2_external_disk',
          hunks: [
            {
              ...initialDiff.files[0]!.hunks[0]!,
              lines: [
                { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'line 1' },
                { kind: 'remove', oldLineNo: 2, newLineNo: null, content: 'line 2' },
                { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'EXTERNAL-UI-MARKER' },
              ],
            },
          ],
        },
      ],
      generatedAt: '2026-12-06T00:00:06.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_f04',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/workspaces/ws_m2_remed/diff/revert')) {
          const parsedBody =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : {};
          revertRequests.push(parsedBody);
          if (conflictOnRevert) {
            return makeJsonResponse(409, {
              code: 'REVERT_CONFLICT',
              message:
                'Target file "a.txt" changed on disk (expected sha1_initial_baseline, actual sha2_external_disk).',
            });
          }
          const revertedDiff: ScopedDiffResponse = {
            ...refreshedDiskDiff,
            files: [
              {
                ...refreshedDiskDiff.files[0]!,
                hunks: [
                  {
                    ...refreshedDiskDiff.files[0]!.hunks[0]!,
                    decision: 'reverted',
                  },
                ],
              },
            ],
          };
          const res: DiffRevertResponse = {
            workspaceId: 'ws_m2_remed',
            mark: {
              id: 'mk_1',
              workspaceId: 'ws_m2_remed',
              diffScope: 'working_tree',
              filePath: 'a.txt',
              hunkKey: String(parsedBody['hunkKey'] ?? '__file__'),
              decision: 'reverted',
              undoPayloadJson: null,
              updatedAt: '2026-12-06T00:00:07.000Z',
            },
            revertedPaths: ['a.txt'],
            diff: revertedDiff,
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_m2_remed/diff')) {
          diffFetchCount += 1;
          return makeJsonResponse(200, diffFetchCount === 1 ? initialDiff : refreshedDiskDiff);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleGitWs],
      selectedWorkspaceId: 'ws_m2_remed',
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      assert.equal(diffFetchCount, 1);
      assert.match(dom.container.textContent ?? '', /AGENT-EDIT/);

      // Whole-file 还原 with stale diskSha256 -> 409 REVERT_CONFLICT
      const fileHead = dom.container.querySelector('.diff-file-head')!;
      const wholeFileRevertBtn = Array.from(fileHead.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '还原',
      )!;
      assert.ok(wholeFileRevertBtn);
      await dom.click(wholeFileRevertBtn);
      const confirmRevert1 = globalThis.document.querySelector(
        'button[data-act="confirm-revert"]',
      )!;
      await dom.click(confirmRevert1);

      // 1) Request carried expectedSha
      assert.equal(revertRequests.length, 1);
      assert.equal(revertRequests[0]?.['filePath'], 'a.txt');
      assert.equal(revertRequests[0]?.['hunkKey'], '__file__');
      assert.equal(revertRequests[0]?.['expectedSha'], 'sha1_initial_baseline');

      // 2) Never shows "已还原" toast or flipped reverted state
      const notifications = useAppStore.getState().notifications;
      assert.equal(
        notifications.some((n) => n.title.includes('已还原')),
        false,
      );
      assert.ok(notifications.some((n) => n.level === 'error' && n.title.includes('冲突')));
      assert.equal(dom.container.querySelector('.diff-file-block.is-reverted'), null);
      assert.equal((dom.container.textContent ?? '').includes('已还原'), false);

      // 3) Clear conflict alert banner rendered AND fresh diff reloaded with updated disk marker
      const alert = dom.container.querySelector('[role="alert"]');
      assert.ok(alert);
      assert.match(alert.textContent ?? '', /冲突/);
      assert.equal(diffFetchCount, 2);
      assert.match(dom.container.textContent ?? '', /EXTERNAL-UI-MARKER/);

      // 4) Subsequent file-level 还原 uses the refreshed diskSha256 ('sha2_external_disk')
      conflictOnRevert = false;
      const refreshedRevertBtn = Array.from(
        dom.container.querySelector('.diff-file-head')!.querySelectorAll('button'),
      ).find((b) => b.textContent?.trim() === '还原')!;
      assert.ok(refreshedRevertBtn);
      await dom.click(refreshedRevertBtn);
      const confirmRevert2 = globalThis.document.querySelector(
        'button[data-act="confirm-revert"]',
      )!;
      await dom.click(confirmRevert2);

      assert.equal(revertRequests.length, 2);
      assert.equal(revertRequests[1]?.['hunkKey'], '__file__');
      assert.equal(revertRequests[1]?.['expectedSha'], 'sha2_external_disk');
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-05: RightWorkbench rejects malformed HTTP 200 diff payload ({"files": null}) with explicit diffError + retry instead of +0/-0 empty state', async () => {
    let returnMalformed = true;
    let diffCalls = 0;

    const validDiff: ScopedDiffResponse = {
      workspaceId: 'ws_m2_remed',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: 'Working Tree',
      totalAdditions: 2,
      totalDeletions: 1,
      files: [
        {
          filePath: 'b.txt',
          status: 'modified',
          oldPath: null,
          additions: 2,
          deletions: 1,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          fileDecision: null,
          hunks: [
            {
              hunkKey: 'hk_b_1',
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 3,
              header: '@@ -1,2 +1,3 @@',
              decision: null,
              lines: [
                { kind: 'remove', oldLineNo: 1, newLineNo: null, content: 'old' },
                { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'new 1' },
                { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'new 2' },
              ],
            },
          ],
        },
      ],
      generatedAt: '2026-12-06T00:00:10.000Z',
      targetPath: '/repo/remediation',
      availableRoleCodes: [],
      canApply: true,
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_f02',
      fetchImpl: async (url) => {
        if (url.includes('/api/workspaces/ws_m2_remed/diff')) {
          diffCalls += 1;
          if (returnMalformed) {
            return makeJsonResponse(200, { files: null });
          }
          return makeJsonResponse(200, validDiff);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleGitWs],
      selectedWorkspaceId: 'ws_m2_remed',
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      assert.equal(diffCalls, 1);

      const faultText = dom.container.textContent ?? '';
      // Must NOT coerce malformed 200 payload to +0/-0 empty state
      assert.equal(faultText.includes('+0'), false);
      assert.equal(faultText.includes('-0'), false);
      assert.equal(faultText.includes('当前作用域暂无变更'), false);
      assert.equal(
        useAppStore.getState().scopedDiffsByKey[makeScopedDiffKey('ws_m2_remed', 'working_tree')],
        undefined,
      );

      // Must surface explicit role="alert" error banner and Retry button
      const alert = dom.container.querySelector('[role="alert"]');
      assert.ok(alert);
      const retryBtn = Array.from(alert.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('重试'),
      );
      assert.ok(retryBtn);

      // Clicking Retry once backend recovers loads the valid diff and clears the error banner
      returnMalformed = false;
      await dom.click(retryBtn);
      assert.equal(diffCalls, 2);
      assert.equal(dom.container.querySelector('[role="alert"]'), null);
      const recoveredText = dom.container.textContent ?? '';
      assert.match(recoveredText, /\+2/);
      assert.match(recoveredText, /-1/);
      assert.match(recoveredText, /b\.txt/);
    } finally {
      await dom.cleanup();
    }
  });
});
