import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import type {
  AgentMemo,
  Channel,
  ChannelMember,
  DiffDecisionResponse,
  DiffRevertResponse,
  DiffUndoResponse,
  DriversModelsResponse,
  EventEnvelope,
  ExecutionPlan,
  ForkNativeSessionResponse,
  GetNativeSessionTranscriptResponse,
  HandoffNativeSessionResponse,
  ListNativeSessionsResponse,
  Message,
  NativeSessionScanRootsConfig,
  NativeSessionSummary,
  PlanDetailResponse,
  ReindexNativeSessionsResponse,
  RequirementCard,
  RestoreWorktreeSnapshotResponse,
  RosterAgent,
  ScenarioProfile,
  ScopedDiffResponse,
  SilentGitInitResponse,
  Skill,
  Subtask,
  SubtaskRun,
  Workspace,
  WorkspaceApplyResponse,
  WorkspaceMemory,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/shared';
import { ApiClient, ApiClientError } from './client/lib/api-client.js';
import {
  getTauriDaemonConnection,
  isTauriDesktop,
  listenDaemonReconnected,
  openExternalEditor,
  pickLocalFolder,
} from './client/lib/desktop-bridge.js';
import { getVocab } from './client/lib/vocab.js';
import {
  bootstrapTokenFromLocation,
  clearStoredToken,
  extractTokenFromHash,
  getStoredToken,
  SESSION_STORAGE_TOKEN_KEY,
  setStoredToken,
  type HistoryLike,
  type LocationLike,
  type StorageLike,
} from './client/lib/auth.js';
import {
  DaemonWsClient,
  type WebSocketLike,
  type WsConnectionStatus,
} from './client/lib/ws-client.js';
import {
  createAppStore,
  makeScopedDiffKey,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { createChatStore } from './client/stores/chat-store.js';
import {
  createNativeSessionStore,
  makeBriefingKey,
  makeTranscriptKey,
  useNativeSessionStore,
} from './client/stores/native-session-store.js';
import { createPlanStore } from './client/stores/plan-store.js';
import { App } from './client/App.js';

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeMockResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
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
    created_at: '2026-11-30T00:00:00.000Z',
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
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  triggerOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  triggerServerFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  triggerClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

describe('auth token bootstrap and storage', () => {
  it('extracts #token from URL hash, persists to sessionStorage, and scrubs address bar', () => {
    const storage = createMemoryStorage();
    const loc: LocationLike = {
      pathname: '/workspaces/ws_1',
      search: '?tab=dag',
      hash: '#foo=1&token=tok_secret_123&bar=2',
    };
    const replaceCalls: Array<{ url: string | URL | null | undefined }> = [];
    const hist: HistoryLike = {
      replaceState: (_data, _unused, url) => {
        replaceCalls.push({ url });
      },
    };

    assert.equal(extractTokenFromHash('#token=abc'), 'abc');
    assert.equal(extractTokenFromHash('#   '), null);
    assert.equal(extractTokenFromHash(''), null);

    const token = bootstrapTokenFromLocation(storage, loc, hist);
    assert.equal(token, 'tok_secret_123');
    assert.equal(storage.getItem(SESSION_STORAGE_TOKEN_KEY), 'tok_secret_123');
    assert.equal(replaceCalls.length, 1);
    assert.equal(replaceCalls[0]?.url, '/workspaces/ws_1?tab=dag#foo=1&bar=2');

    // Subsequent boot without hash reads from sessionStorage
    const fallback = bootstrapTokenFromLocation(
      storage,
      { pathname: '/', search: '', hash: '' },
      hist,
    );
    assert.equal(fallback, 'tok_secret_123');

    clearStoredToken(storage);
    assert.equal(getStoredToken(storage), null);
    assert.throws(() => setStoredToken('   ', storage));
  });
});

describe('ApiClient REST contracts and error handling', () => {
  it('attaches Bearer token, serializes queries/bodies across M1-M6 endpoints, and surfaces 409/401', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    let unauthorizedCount = 0;

    const client = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_api',
      onUnauthorized: () => {
        unauthorizedCount += 1;
      },
      fetchImpl: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          auth: headers.get('Authorization'),
          body: typeof init?.body === 'string' ? init.body : undefined,
        });

        if (url.endsWith('/api/plans/plan_dirty/approve')) {
          return makeMockResponse(409, {
            code: 'DIRTY_WORKING_TREE',
            message: 'Working tree has uncommitted changes.',
            details: { modified: ['README.md'] },
          });
        }
        if (url.endsWith('/api/unauthorized')) {
          return makeMockResponse(401, { code: 'UNAUTHORIZED', message: 'Bad token' });
        }
        return makeMockResponse(200, { ok: true });
      },
    });

    await client.getHealth();
    await client.getRuntimeStatus({ refreshQuota: true });
    await client.getEvents({ after_seq: 10, limit: 500 });
    await client.scanDoctor({ includeQuota: true });
    await client.listWorkspaces();
    await client.syncWorkspaceMemory('ws_1', { direction: 'from_repo', repoDocPath: 'SPEC.md' });
    await client.initPresets({ forceRefreshAdapters: true });
    await client.listChannels('ws_1', { type: 'group' });
    await client.postDirectorInstruction('ch_1', { content: 'Focus on tests', triggerTurnLoop: true });
    await client.getSubtaskLogs('st_1', { tailLines: 100 });
    await client.resolvePermission('perm_1', { decision: 'allow_once' });

    assert.equal(calls[0]?.auth, 'Bearer tok_api');
    assert.equal(calls[1]?.url, 'http://127.0.0.1:4123/api/runtime/status?refreshQuota=1');
    assert.equal(calls[2]?.url, 'http://127.0.0.1:4123/api/events?after_seq=10&limit=500');
    assert.equal(calls[9]?.url, 'http://127.0.0.1:4123/api/subtasks/st_1/logs?tailLines=100');

    await assert.rejects(
      () => client.approvePlan('plan_dirty'),
      (err: unknown) =>
        err instanceof ApiClientError &&
        err.status === 409 &&
        err.code === 'DIRTY_WORKING_TREE' &&
        typeof err.details === 'object',
    );

    // Trigger 401 handler via raw request path
    const unauthClient = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'bad',
      onUnauthorized: () => {
        unauthorizedCount += 1;
      },
      fetchImpl: async () => makeMockResponse(401, { code: 'UNAUTHORIZED', message: 'Invalid token' }),
    });
    await assert.rejects(
      () => unauthClient.getHealth(),
      (err: unknown) => err instanceof ApiClientError && err.status === 401,
    );
    assert.equal(unauthorizedCount, 1);
  });
});

describe('DaemonWsClient first-frame auth, replay, truncated catchup, and backoff', () => {
  it('handles CONNECTING -> REPLAYING -> LIVE, deduplicates seq_id, catches up replay_truncated, and reconnects', async () => {
    const sockets: MockWebSocket[] = [];
    const statuses: Array<{ status: WsConnectionStatus; seq: number }> = [];
    const deliveredEvents: EventEnvelope[] = [];
    const scheduledTimers: Array<{ delay: number; fn: () => void; cancelled: boolean }> = [];
    let fetchCount = 0;

    const client = new DaemonWsClient({
      wsUrl: 'ws://127.0.0.1:4123/ws',
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchEvents: async (afterSeq) => {
        fetchCount += 1;
        if (afterSeq === 1) {
          return {
            events: [
              makeEnvelope(2, 'message.created', { message: { id: 2 } }),
              makeEnvelope(3, 'message.created', { message: { id: 3 } }),
            ],
            latestSeqId: 4,
          };
        }
        return {
          events: [makeEnvelope(4, 'message.created', { message: { id: 4 } })],
          latestSeqId: 4,
        };
      },
      onEvent: (ev) => deliveredEvents.push(ev),
      onStatusChange: (status, seq) => statuses.push({ status, seq }),
      baseBackoffMs: 100,
      maxBackoffMs: 400,
      catchupPageSize: 2,
      timerScheduler: {
        setTimeout: (fn, delay) => {
          const entry = { delay, fn, cancelled: false };
          scheduledTimers.push(entry);
          return entry;
        },
        clearTimeout: (handle) => {
          const found = scheduledTimers.find((item) => item === handle);
          if (found) {
            found.cancelled = true;
          }
        },
      },
    });

    client.connect('tok_ws', 0);
    assert.equal(client.getStatus(), 'CONNECTING');
    assert.equal(sockets.length, 1);
    const ws1 = sockets[0];
    assert.ok(ws1);

    ws1.triggerOpen();
    assert.deepEqual(JSON.parse(ws1.sent[0] ?? ''), {
      type: 'auth',
      token: 'tok_ws',
      after_seq: 0,
    });

    ws1.triggerServerFrame({ type: 'authenticated', latest_seq_id: 1 });
    assert.equal(client.getStatus(), 'REPLAYING');

    const ev1 = makeEnvelope(1, 'workspace.created', { workspace: { id: 'ws_1' } });
    ws1.triggerServerFrame({ type: 'event', event: ev1 });
    // Duplicate seq_id=1 must be dropped
    ws1.triggerServerFrame({ type: 'event', event: ev1 });
    assert.equal(deliveredEvents.length, 1);

    ws1.triggerServerFrame({ type: 'replay_complete', through_seq_id: 1 });
    assert.equal(client.getStatus(), 'LIVE');

    // Simulate truncated replay triggering paginated REST catchup (pages: [2,3] then [4])
    ws1.triggerServerFrame({
      type: 'replay_truncated',
      requested_after_seq: 1,
      earliest_seq_id: 4,
      latest_seq_id: 4,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCount, 2);
    assert.deepEqual(
      deliveredEvents.map((e) => e.seq_id),
      [1, 2, 3, 4],
    );
    assert.deepEqual(JSON.parse(ws1.sent[1] ?? ''), {
      type: 'subscribe',
      after_seq: 4,
    });

    // Simulate unexpected drop -> exponential backoff reconnect preserving after_seq=4
    ws1.triggerClose(1006, 'Network drop');
    assert.equal(client.getStatus(), 'DISCONNECTED');
    assert.equal(scheduledTimers.length, 1);
    assert.equal(scheduledTimers[0]?.delay, 100);
    scheduledTimers[0]?.fn();
    assert.equal(sockets.length, 2);
    const ws2 = sockets[1];
    assert.ok(ws2);
    ws2.triggerOpen();
    assert.deepEqual(JSON.parse(ws2.sent[0] ?? ''), {
      type: 'auth',
      token: 'tok_ws',
      after_seq: 4,
    });

    // 1008 policy close transitions to AUTH_ERROR without scheduling reconnect
    let unauthTriggered = false;
    const authClient = new DaemonWsClient({
      wsUrl: 'ws://127.0.0.1:4123/ws',
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchEvents: async () => ({ events: [], latestSeqId: 0 }),
      onEvent: () => undefined,
      onUnauthorized: () => {
        unauthTriggered = true;
      },
    });
    authClient.connect('bad_tok', 0);
    const ws3 = sockets[2];
    assert.ok(ws3);
    ws3.triggerClose(1008, 'Invalid token');
    assert.equal(authClient.getStatus(), 'AUTH_ERROR');
    assert.equal(unauthTriggered, true);

    client.dispose();
    assert.equal(client.getStatus(), 'DISCONNECTED');
  });

  it('isolates catchupPromise across rapid reconnects and breaks cleanly on zero cursor progress', async () => {
    const sockets: MockWebSocket[] = [];
    const delivered: number[] = [];
    const gen1FetchHolder: {
      resolve: ((value: { events: EventEnvelope[]; latestSeqId: number }) => void) | null;
    } = { resolve: null };
    let fetchCalls = 0;

    const client = new DaemonWsClient({
      wsUrl: 'ws://127.0.0.1:4123/ws',
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchEvents: async (afterSeq) => {
        fetchCalls += 1;
        if (fetchCalls === 1 && afterSeq === 0) {
          return new Promise((resolve) => {
            gen1FetchHolder.resolve = resolve;
          });
        }
        return {
          events: [makeEnvelope(5, 'message.created', { message: { id: 5 } })],
          latestSeqId: 5,
        };
      },
      onEvent: (ev) => delivered.push(ev.seq_id),
      catchupPageSize: 2,
    });

    client.connect('tok_ws', 0);
    const ws1 = sockets[0];
    assert.ok(ws1);
    ws1.triggerOpen();
    ws1.triggerServerFrame({ type: 'authenticated', latest_seq_id: 0 });
    ws1.triggerServerFrame({
      type: 'replay_truncated',
      requested_after_seq: 0,
      earliest_seq_id: 5,
      latest_seq_id: 5,
    });
    assert.equal(fetchCalls, 1);

    // Rapid reconnect while gen 1 catchup fetch is still in-flight
    client.connect('tok_ws', 4);
    const ws2 = sockets[1];
    assert.ok(ws2);
    ws2.triggerOpen();
    ws2.triggerServerFrame({ type: 'authenticated', latest_seq_id: 4 });
    ws2.triggerServerFrame({
      type: 'replay_truncated',
      requested_after_seq: 4,
      earliest_seq_id: 5,
      latest_seq_id: 5,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCalls, 2);
    assert.deepEqual(delivered, [5]);
    assert.deepEqual(JSON.parse(ws2.sent[1] ?? ''), {
      type: 'subscribe',
      after_seq: 5,
    });

    // Late resolution from gen 1 must not deliver stale events or break gen 2
    assert.ok(gen1FetchHolder.resolve);
    gen1FetchHolder.resolve({
      events: [makeEnvelope(2, 'message.created', { message: { id: 2 } })],
      latestSeqId: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(delivered, [5]);
    assert.equal(client.getLatestSeqId(), 5);
    client.dispose();

    // Malformed server returning stale events (zero cursor progress) must break cleanly after 1 page
    const staleSockets: MockWebSocket[] = [];
    let staleFetchCalls = 0;
    const staleClient = new DaemonWsClient({
      wsUrl: 'ws://127.0.0.1:4123/ws',
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        staleSockets.push(ws);
        return ws;
      },
      fetchEvents: async () => {
        staleFetchCalls += 1;
        return {
          events: [
            makeEnvelope(1, 'message.created', { message: { id: 1 } }),
            makeEnvelope(2, 'message.created', { message: { id: 2 } }),
          ],
          latestSeqId: 99,
        };
      },
      onEvent: () => undefined,
      catchupPageSize: 2,
    });

    staleClient.connect('tok_ws', 2);
    const staleWs = staleSockets[0];
    assert.ok(staleWs);
    staleWs.triggerOpen();
    staleWs.triggerServerFrame({ type: 'authenticated', latest_seq_id: 2 });
    staleWs.triggerServerFrame({
      type: 'replay_truncated',
      requested_after_seq: 2,
      earliest_seq_id: 99,
      latest_seq_id: 99,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(staleFetchCalls, 1);
    assert.deepEqual(JSON.parse(staleWs.sent[1] ?? ''), {
      type: 'subscribe',
      after_seq: 2,
    });
    staleClient.dispose();
  });
});

describe('Zustand stores (app-store, chat-store, plan-store)', () => {
  it('appStore loads initial data, resolves permissions, and prevents usage double-counting across agent.* & subtask_run.output', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/health')) {
          return makeMockResponse(200, {
            ok: true,
            pid: 123,
            version: '0.1.0',
            uptimeMs: 100,
            sqliteWal: true,
            supervisorBackend: 'process_group',
            latestSeqId: 10,
          });
        }
        if (url.endsWith('/api/runtime/status')) {
          return makeMockResponse(200, {
            activeRuns: 1,
            globalMaxParallel: 4,
            perAdapterActive: { 'claude-code': 1, codex: 0, opencode: 0, pi: 0 },
            codexQuota: null,
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, turns: 1 },
            latestSeqId: 10,
            activePlanRuns: 0,
          });
        }
        if (url.endsWith('/api/doctor')) {
          return makeMockResponse(200, {
            ok: true,
            scannedAt: '2026-11-30T00:00:00.000Z',
            host: { platform: 'linux', arch: 'x64', release: '6.6', nodeVersion: 'v22.22.1', isWsl: true },
            supervisorBackend: 'process_group',
            sqliteWal: true,
            stateDir: '/tmp/state',
            git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
            adapters: [],
          });
        }
        if (url.endsWith('/api/workspaces')) {
          return makeMockResponse(200, {
            workspaces: [
              {
                id: 'ws_1',
                name: 'Main Repo',
                repoPath: '/repo',
                defaultBranch: 'main',
                defaultTrustMode: 'sandbox_smart',
                worktreeInitHook: null,
                memoryPath: '/mem.md',
                linkedRepoDocPaths: [],
                createdAt: '2026-11-30T00:00:00.000Z',
                updatedAt: '2026-11-30T00:00:00.000Z',
              },
            ],
          });
        }
        if (url.endsWith('/api/roster-agents')) {
          return makeMockResponse(200, { agents: [] });
        }
        if (url.endsWith('/api/skills')) {
          return makeMockResponse(200, { skills: [] });
        }
        if (url.endsWith('/api/room-templates')) {
          return makeMockResponse(200, { templates: [] });
        }
        if (url.endsWith('/api/scenarios')) {
          return makeMockResponse(200, { scenarios: [] });
        }
        if (url.includes('/api/permissions?status=pending')) {
          return makeMockResponse(200, {
            requests: [
              {
                requestId: 'perm_1',
                runId: 'run_1',
                sessionId: 'sess_1',
                toolName: 'bash',
                category: 'bash',
                description: 'Run test suite',
                status: 'pending',
                decision: null,
                createdAt: '2026-11-30T00:00:00.000Z',
                resolvedAt: null,
              },
            ],
          });
        }
        if (url.endsWith('/api/permissions/perm_1/resolve') && init?.method === 'POST') {
          return makeMockResponse(200, {
            requestId: 'perm_1',
            decision: 'allow_once',
            status: 'approved',
          });
        }
        return makeMockResponse(200, {});
      },
    });

    const appStore = createAppStore({ getApiClient: () => api });
    await appStore.getState().loadInitialData();

    assert.equal(appStore.getState().selectedWorkspaceId, 'ws_1');
    assert.equal(appStore.getState().pendingPermissions.length, 1);

    await appStore.getState().resolvePermission('perm_1', 'allow_once');
    assert.equal(appStore.getState().pendingPermissions.length, 0);

    // Events <= baseline seq (10) must NOT double-count
    appStore.getState().handleDomainEvent(
      makeEnvelope(10, 'agent.usage_updated', {
        type: 'usage_updated',
        runId: 'run_old',
        sessionId: 's_old',
        timestamp: '2026-11-30T00:00:00.000Z',
        inputTokens: 999,
        outputTokens: 999,
      }),
    );
    assert.equal(appStore.getState().runtimeStatus?.usage.totalTokens, 150);

    // Same runId arriving via both agent.usage_updated and subtask_run.output must count monotonically once
    appStore.getState().handleDomainEvent(
      makeEnvelope(11, 'agent.turn_started', {
        type: 'turn_started',
        runId: 'run_new',
        sessionId: 's_new',
        timestamp: '2026-11-30T00:00:01.000Z',
        adapterId: 'codex',
      }),
    );
    appStore.getState().handleDomainEvent(
      makeEnvelope(12, 'subtask_run.output', {
        planId: 'plan_1',
        subtaskId: 'st_1',
        runId: 'run_new',
        event: {
          type: 'turn_started',
          runId: 'run_new',
          sessionId: 's_new',
          timestamp: '2026-11-30T00:00:01.000Z',
          adapterId: 'codex',
        },
      }),
    );
    appStore.getState().handleDomainEvent(
      makeEnvelope(13, 'agent.usage_updated', {
        type: 'usage_updated',
        runId: 'run_new',
        sessionId: 's_new',
        timestamp: '2026-11-30T00:00:02.000Z',
        inputTokens: 40,
        outputTokens: 20,
      }),
    );
    appStore.getState().handleDomainEvent(
      makeEnvelope(14, 'subtask_run.output', {
        planId: 'plan_1',
        subtaskId: 'st_1',
        runId: 'run_new',
        event: {
          type: 'usage_updated',
          runId: 'run_new',
          sessionId: 's_new',
          timestamp: '2026-11-30T00:00:02.000Z',
          inputTokens: 40,
          outputTokens: 20,
        },
      }),
    );

    assert.equal(appStore.getState().runtimeStatus?.usage.turns, 2);
    assert.equal(appStore.getState().runtimeStatus?.usage.inputTokens, 140);
    assert.equal(appStore.getState().runtimeStatus?.usage.outputTokens, 70);
    assert.equal(appStore.getState().runtimeStatus?.usage.totalTokens, 210);
  });

  it('appStore loadInitialData surfaces workspaces without waiting for a slow doctor scan, and doctor failure is non-fatal', async () => {
    const doctorGateControl: { release?: () => void } = {};
    const doctorGate = new Promise<void>((resolve) => {
      doctorGateControl.release = resolve;
    });
    const doctorBody = {
      ok: true,
      scannedAt: '2026-11-30T00:00:00.000Z',
      host: { platform: 'linux', arch: 'x64', release: '6.6', nodeVersion: 'v22.22.1', isWsl: true },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: '/tmp/state',
      git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
      adapters: [],
    };
    const makeApi = (doctorImpl: () => Promise<Response>): ApiClient =>
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_1',
        fetchImpl: async (url) => {
          if (url.endsWith('/api/doctor')) {
            return doctorImpl();
          }
          if (url.endsWith('/api/health')) {
            return makeMockResponse(200, {
              ok: true,
              pid: 123,
              version: '0.1.0',
              uptimeMs: 100,
              sqliteWal: true,
              supervisorBackend: 'process_group',
              latestSeqId: 10,
            });
          }
          if (url.endsWith('/api/runtime/status')) {
            return makeMockResponse(200, {
              activeRuns: 0,
              globalMaxParallel: 4,
              perAdapterActive: {},
              codexQuota: null,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
              latestSeqId: 10,
              activePlanRuns: 0,
            });
          }
          if (url.endsWith('/api/workspaces')) {
            return makeMockResponse(200, {
              workspaces: [
                {
                  id: 'ws_1',
                  name: 'Main Repo',
                  repoPath: '/repo',
                  defaultBranch: 'main',
                  defaultTrustMode: 'sandbox_smart',
                  worktreeInitHook: null,
                  memoryPath: '/mem.md',
                  linkedRepoDocPaths: [],
                  createdAt: '2026-11-30T00:00:00.000Z',
                  updatedAt: '2026-11-30T00:00:00.000Z',
                },
              ],
            });
          }
          if (url.endsWith('/api/roster-agents')) {
            return makeMockResponse(200, { agents: [] });
          }
          if (url.endsWith('/api/skills')) {
            return makeMockResponse(200, { skills: [] });
          }
          if (url.endsWith('/api/room-templates')) {
            return makeMockResponse(200, { templates: [] });
          }
          if (url.endsWith('/api/scenarios')) {
            return makeMockResponse(200, { scenarios: [] });
          }
          if (url.includes('/api/permissions?status=pending')) {
            return makeMockResponse(200, { requests: [] });
          }
          return makeMockResponse(200, {});
        },
      });

    // 场景 1：doctor 扫描挂起（冷启动可达数秒）时，工作空间列表必须立即就绪，不能被阻塞。
    const slowApi = makeApi(async () => {
      await doctorGate;
      return makeMockResponse(200, doctorBody);
    });
    const appStore = createAppStore({ getApiClient: () => slowApi });
    assert.equal(appStore.getState().initialDataLoaded, false);
    await appStore.getState().loadInitialData();
    assert.equal(appStore.getState().workspaces.length, 1);
    assert.equal(appStore.getState().selectedWorkspaceId, 'ws_1');
    assert.equal(appStore.getState().initialDataLoaded, true);
    assert.equal(appStore.getState().loading, false);
    assert.equal(appStore.getState().doctorReport, null);

    // doctor 报告迟到后异步补入，不影响已就绪的首屏。
    doctorGateControl.release?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(appStore.getState().doctorReport);
    assert.equal(appStore.getState().workspaces.length, 1);

    // 场景 2：doctor 失败不得拖垮整体初始化，只推送一条警告。
    const failingApi = makeApi(async () => {
      throw new Error('doctor scan exploded');
    });
    const failingStore = createAppStore({ getApiClient: () => failingApi });
    await failingStore.getState().loadInitialData();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(failingStore.getState().workspaces.length, 1);
    assert.equal(failingStore.getState().initialDataLoaded, true);
    assert.equal(failingStore.getState().error, null);
    assert.equal(failingStore.getState().doctorReport, null);
    assert.ok(
      failingStore
        .getState()
        .notifications.some((n) => n.level === 'warning' && n.title === '引擎体检读取失败'),
    );
  });

  it('appStore preserves runUsageWatermarks across refreshRuntimeStatus and loadInitialData for in-flight runs', async () => {
    let snapshotStep = 0;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url) => {
        if (url.endsWith('/api/health')) {
          return makeMockResponse(200, {
            ok: true,
            pid: 123,
            version: '0.1.0',
            uptimeMs: 100,
            sqliteWal: true,
            supervisorBackend: 'process_group',
            latestSeqId: snapshotStep === 0 ? 10 : 18,
          });
        }
        if (url.includes('/api/runtime/status')) {
          if (snapshotStep === 0) {
            return makeMockResponse(200, {
              activeRuns: 1,
              globalMaxParallel: 4,
              perAdapterActive: { 'claude-code': 0, codex: 1, opencode: 0, pi: 0 },
              codexQuota: null,
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, turns: 1 },
              latestSeqId: 10,
              activePlanRuns: 0,
            });
          }
          if (snapshotStep === 1) {
            return makeMockResponse(200, {
              activeRuns: 1,
              globalMaxParallel: 4,
              perAdapterActive: { 'claude-code': 0, codex: 1, opencode: 0, pi: 0 },
              codexQuota: null,
              usage: { inputTokens: 150, outputTokens: 60, totalTokens: 210, turns: 2 },
              latestSeqId: 15,
              activePlanRuns: 0,
            });
          }
          return makeMockResponse(200, {
            activeRuns: 1,
            globalMaxParallel: 4,
            perAdapterActive: { 'claude-code': 0, codex: 1, opencode: 0, pi: 0 },
            codexQuota: null,
            usage: { inputTokens: 220, outputTokens: 95, totalTokens: 315, turns: 2 },
            latestSeqId: 18,
            activePlanRuns: 0,
          });
        }
        if (url.endsWith('/api/doctor')) {
          return makeMockResponse(200, {
            ok: true,
            scannedAt: '2026-11-30T00:00:00.000Z',
            host: { platform: 'linux', arch: 'x64', release: '6.6', nodeVersion: 'v22.22.1', isWsl: true },
            supervisorBackend: 'process_group',
            sqliteWal: true,
            stateDir: '/tmp/state',
            git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
            adapters: [],
          });
        }
        if (url.endsWith('/api/workspaces')) {
          return makeMockResponse(200, { workspaces: [] });
        }
        if (url.endsWith('/api/roster-agents')) {
          return makeMockResponse(200, { agents: [] });
        }
        if (url.endsWith('/api/skills')) {
          return makeMockResponse(200, { skills: [] });
        }
        if (url.endsWith('/api/room-templates')) {
          return makeMockResponse(200, { templates: [] });
        }
        if (url.endsWith('/api/scenarios')) {
          return makeMockResponse(200, { scenarios: [] });
        }
        if (url.includes('/api/permissions?status=pending')) {
          return makeMockResponse(200, { requests: [] });
        }
        return makeMockResponse(200, {});
      },
    });

    const appStore = createAppStore({ getApiClient: () => api });
    await appStore.getState().loadInitialData();

    appStore.getState().handleDomainEvent(
      makeEnvelope(11, 'agent.turn_started', {
        type: 'turn_started',
        runId: 'run_inflight',
        sessionId: 's_inflight',
        timestamp: '2026-11-30T00:00:01.000Z',
        adapterId: 'codex',
      }),
    );
    appStore.getState().handleDomainEvent(
      makeEnvelope(12, 'agent.usage_updated', {
        type: 'usage_updated',
        runId: 'run_inflight',
        sessionId: 's_inflight',
        timestamp: '2026-11-30T00:00:02.000Z',
        inputTokens: 50,
        outputTokens: 10,
      }),
    );
    assert.equal(appStore.getState().runtimeStatus?.usage.totalTokens, 210);

    // Refresh runtime status at seq=15 (which already includes the 50/10 baseline from run_inflight)
    snapshotStep = 1;
    await appStore.getState().refreshRuntimeStatus();

    // Subsequent cumulative update for run_inflight must only add delta (+70/+35) and not recount turn
    appStore.getState().handleDomainEvent(
      makeEnvelope(16, 'agent.usage_updated', {
        type: 'usage_updated',
        runId: 'run_inflight',
        sessionId: 's_inflight',
        timestamp: '2026-11-30T00:00:03.000Z',
        inputTokens: 120,
        outputTokens: 45,
      }),
    );
    appStore.getState().handleDomainEvent(
      makeEnvelope(17, 'subtask_run.output', {
        planId: 'plan_1',
        subtaskId: 'st_1',
        runId: 'run_inflight',
        event: {
          type: 'turn_started',
          runId: 'run_inflight',
          sessionId: 's_inflight',
          timestamp: '2026-11-30T00:00:03.000Z',
          adapterId: 'codex',
        },
      }),
    );
    assert.equal(appStore.getState().runtimeStatus?.usage.inputTokens, 220);
    assert.equal(appStore.getState().runtimeStatus?.usage.outputTokens, 95);
    assert.equal(appStore.getState().runtimeStatus?.usage.totalTokens, 315);
    assert.equal(appStore.getState().runtimeStatus?.usage.turns, 2);

    // Reload initial data at seq=18 -> watermarks must still be preserved for run_inflight
    snapshotStep = 2;
    await appStore.getState().loadInitialData();
    appStore.getState().handleDomainEvent(
      makeEnvelope(19, 'agent.usage_updated', {
        type: 'usage_updated',
        runId: 'run_inflight',
        sessionId: 's_inflight',
        timestamp: '2026-11-30T00:00:04.000Z',
        inputTokens: 150,
        outputTokens: 55,
      }),
    );
    assert.equal(appStore.getState().runtimeStatus?.usage.inputTokens, 250);
    assert.equal(appStore.getState().runtimeStatus?.usage.outputTokens, 105);
    assert.equal(appStore.getState().runtimeStatus?.usage.totalTokens, 355);
  });

  it('chatStore manages group rooms, auto-creates planner on handoff when 0 exist, and buffers agent.* streams', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/workspaces/ws_1/channels') && init?.method === 'POST') {
          return makeMockResponse(201, {
            channel: {
              id: 'ch_planner_auto',
              workspaceId: 'ws_1',
              type: 'planner',
              title: 'Planner',
              plannerAgentId: 'agent_claude',
              activePlanId: null,
              createdAt: '2026-11-30T00:00:00.000Z',
              updatedAt: '2026-11-30T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/channels/ch_group/extract-requirement')) {
          return makeMockResponse(201, {
            card: {
              id: 'card_1',
              workspaceId: 'ws_1',
              sourceGroupRoomId: 'ch_group',
              targetPlannerChannelId: null,
              sourceMessageIds: [1],
              title: 'Auth Refactor',
              backgroundGoal: 'Clean auth flow',
              agreedDecisions: ['Use Bearer'],
              excludedScope: [],
              relatedCodePaths: ['src/auth.ts'],
              status: 'confirmed',
              createdAt: '2026-11-30T00:00:00.000Z',
              updatedAt: '2026-11-30T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/requirement-cards/card_1/handoff')) {
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
            targetPlannerChannelId?: string;
          };
          assert.equal(parsedBody.targetPlannerChannelId, 'ch_planner_auto');
          return makeMockResponse(200, {
            card: {
              id: 'card_1',
              workspaceId: 'ws_1',
              sourceGroupRoomId: 'ch_group',
              targetPlannerChannelId: 'ch_planner_auto',
              sourceMessageIds: [1],
              title: 'Auth Refactor',
              backgroundGoal: 'Clean auth flow',
              agreedDecisions: ['Use Bearer'],
              excludedScope: [],
              relatedCodePaths: ['src/auth.ts'],
              status: 'handed_off',
              createdAt: '2026-11-30T00:00:00.000Z',
              updatedAt: '2026-11-30T00:00:01.000Z',
            },
            plannerChannel: {
              id: 'ch_planner_auto',
              workspaceId: 'ws_1',
              type: 'planner',
              title: 'Planner',
              plannerAgentId: 'agent_claude',
              activePlanId: null,
              createdAt: '2026-11-30T00:00:00.000Z',
              updatedAt: '2026-11-30T00:00:01.000Z',
            },
            handoffMessage: {
              id: 10,
              channelId: 'ch_planner_auto',
              senderType: 'system',
              senderAgentId: null,
              content: 'Handoff card_1',
              metadata: { requirementCardId: 'card_1' },
              createdAt: '2026-11-30T00:00:01.000Z',
            },
          });
        }
        return makeMockResponse(200, {});
      },
    });

    const chatStore = createChatStore({ getApiClient: () => api });
    const card = await chatStore.getState().extractRequirementCard('ch_group');
    assert.equal(card.id, 'card_1');

    const handoff = await chatStore.getState().handoffRequirementCard('card_1');
    assert.equal(handoff.card.status, 'handed_off');
    assert.equal(handoff.plannerChannel.id, 'ch_planner_auto');

    // Live stream delta + inspectedFiles + pause/resume events
    chatStore.getState().handleDomainEvent(
      makeEnvelope(
        20,
        'agent.tool_call_started',
        {
          type: 'tool_call_started',
          runId: 'run_stream_1',
          sessionId: 'sess_1',
          timestamp: '2026-11-30T00:00:02.000Z',
          toolCallId: 'tc_1',
          toolName: 'read_file',
          category: 'read',
          input: { path: 'packages/web/src/index.ts' },
          rawPointer: { logPath: '/tmp/run.log' },
        },
        { channelId: 'ch_group', runId: 'run_stream_1' },
      ),
    );
    chatStore.getState().handleDomainEvent(
      makeEnvelope(
        21,
        'agent.text_delta',
        {
          type: 'text_delta',
          runId: 'run_stream_1',
          sessionId: 'sess_1',
          timestamp: '2026-11-30T00:00:03.000Z',
          delta: 'Streaming response',
        },
        { channelId: 'ch_group', runId: 'run_stream_1' },
      ),
    );

    const stream = chatStore.getState().liveStreamsByRunId['run_stream_1'];
    assert.equal(stream?.text, 'Streaming response');
    assert.deepEqual(stream?.inspectedFiles, ['packages/web/src/index.ts']);
  });

  it('planStore intercepts 409 DIRTY_WORKING_TREE, retries with dirty_snapshot, and skips getPlanDiff after merge', async () => {
    const basePlan: ExecutionPlan = {
      id: 'plan_1',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_p1',
      requirementCardId: null,
      plannerAgentId: 'agent_1',
      title: 'Build SPA',
      summary: 'Deliver 3-col workbench',
      status: 'awaiting_approval',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: null,
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: null,
      mergedAt: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const planDetail: PlanDetailResponse = {
      plan: basePlan,
      subtasks: [],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };

    let diffFetchCount = 0;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/plans/plan_1') && (init?.method ?? 'GET') === 'GET') {
          return makeMockResponse(200, planDetail);
        }
        if (url.endsWith('/api/plans/plan_1/approve')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { baselineMode?: string };
          if (!body.baselineMode) {
            return makeMockResponse(409, {
              code: 'DIRTY_WORKING_TREE',
              message: 'Working tree is dirty',
            });
          }
          return makeMockResponse(200, {
            plan: {
              ...basePlan,
              status: 'running',
              baselineMode: 'dirty_snapshot',
              dirtySnapshotCommit: 'abc1234',
            },
            integrationWorktree: {
              planId: 'plan_1',
              workspaceId: 'ws_1',
              repoPath: '/repo',
              targetBranch: 'main',
              baseRef: 'HEAD',
              baselineMode: 'dirty_snapshot',
              dirtySnapshotCommit: 'abc1234',
              branchName: 'integration/plan_1',
              worktreePath: '/wt/int',
              status: 'active',
              createdAt: '2026-11-30T00:00:01.000Z',
              cleanedAt: null,
            },
            dispatchedSubtaskIds: [],
          });
        }
        if (url.endsWith('/api/plans/plan_1/merge')) {
          return makeMockResponse(200, {
            plan: {
              ...basePlan,
              status: 'merged',
              baselineMode: 'dirty_snapshot',
              dirtySnapshotCommit: 'abc1234',
            },
            mergedCommit: 'def5678',
            targetBranch: 'main',
            cleanedWorktreePaths: ['/wt/int'],
          });
        }
        if (url.includes('/api/plans/plan_1/diff')) {
          diffFetchCount += 1;
          return makeMockResponse(200, {
            planId: 'plan_1',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'integration/plan_1',
            dirtySnapshotCommit: 'abc1234',
            files: [],
            unifiedDiff: '',
            truncated: false,
          });
        }
        return makeMockResponse(200, {});
      },
    });

    const planStore = createPlanStore({ getApiClient: () => api });
    await planStore.getState().selectPlan('plan_1');

    const firstOutcome = await planStore.getState().approvePlan('plan_1');
    assert.equal(firstOutcome.ok, false);
    assert.equal(firstOutcome.dirtyWorkingTree, true);
    assert.equal(planStore.getState().dirtyTreeConflictPlanId, 'plan_1');

    const secondOutcome = await planStore
      .getState()
      .approvePlan('plan_1', { baselineMode: 'dirty_snapshot' });
    assert.equal(secondOutcome.ok, true);
    assert.equal(planStore.getState().dirtyTreeConflictPlanId, null);

    // Pre-merge diff succeeds
    const preMergeDiff = await planStore.getState().loadPlanDiff('plan_1');
    assert.ok(preMergeDiff !== null);
    assert.equal(diffFetchCount, 1);

    // Merge and verify post-merge loadPlanDiff short-circuits safely
    await planStore.getState().mergePlan('plan_1', { cleanupWorktrees: true });
    const postMergeDiff = await planStore.getState().loadPlanDiff('plan_1');
    assert.equal(postMergeDiff, null);
    assert.equal(diffFetchCount, 1);
  });

  it('appStore supports workspace, roster, memo, skill CRUD/scan/import, presets, and M3/run WS reducers', async () => {
    const ws1: Workspace = {
      id: 'ws_1',
      name: 'Alpha',
      kind: 'git',
      repoPath: '/repo/alpha',
      defaultBranch: 'main',
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
      worktreeInclude: [],
      memoryPath: '/mem/ws_1.md',
      linkedRepoDocPaths: [],
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const mem1: WorkspaceMemory = {
      workspaceId: 'ws_1',
      filePath: '/mem/ws_1.md',
      contentMarkdown: '# Alpha Rules',
      syncedRepoDocPath: 'SPEC.md',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const agent1: RosterAgent = {
      id: 'ag_1',
      displayName: 'Architect',
      avatar: null,
      monogram: null,
      domain: 'engineering',
      canDelegate: false,
      specialtySummary: 'System design',
      adapterId: 'claude-code',
      model: null,
      reasoningEffort: null,
      personaPrompt: 'Design carefully',
      skillIds: [],
      mcpRefs: [],
      defaultTrustMode: 'sandbox_smart',
      memoPath: '/mem/ag_1.md',
      isBuiltinPreset: false,
      enabled: true,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const memo1: AgentMemo = {
      rosterAgentId: 'ag_1',
      filePath: '/mem/ag_1.md',
      contentMarkdown: 'Prefers concise diffs',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const skill1: Skill = {
      id: 'sk_1',
      name: 'tdd',
      description: 'Test first',
      skillMdPath: '/skills/tdd/SKILL.md',
      source: 'user',
      originPath: null,
      hasTemplates: false,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/health')) {
          return makeMockResponse(200, {
            ok: true,
            pid: 1,
            version: '0.1.0',
            uptimeMs: 5,
            sqliteWal: true,
            supervisorBackend: 'process_group',
            latestSeqId: 1,
          });
        }
        if (url.endsWith('/api/workspaces') && method === 'POST') {
          return makeMockResponse(201, { workspace: ws1 });
        }
        if (url.endsWith('/api/workspaces/ws_1') && method === 'PATCH') {
          return makeMockResponse(200, { workspace: { ...ws1, name: 'Alpha v2' } });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory') && method === 'PUT') {
          return makeMockResponse(200, { memory: mem1 });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory/sync') && method === 'POST') {
          return makeMockResponse(200, {
            memory: { ...mem1, contentMarkdown: '# Synced' },
            workspace: ws1,
            direction: 'from_repo',
            repoDocPath: 'SPEC.md',
          });
        }
        if (url.endsWith('/api/workspaces/ws_1') && method === 'DELETE') {
          return makeMockResponse(200, { id: 'ws_1', deleted: true });
        }
        if (url.endsWith('/api/roster-agents') && method === 'POST') {
          return makeMockResponse(201, { agent: agent1 });
        }
        if (url.endsWith('/api/roster-agents/ag_1') && method === 'PATCH') {
          return makeMockResponse(200, { agent: { ...agent1, enabled: false } });
        }
        if (url.endsWith('/api/roster-agents/ag_1/memo') && method === 'PUT') {
          return makeMockResponse(200, { memo: memo1 });
        }
        if (url.endsWith('/api/roster-agents/ag_1') && method === 'DELETE') {
          return makeMockResponse(200, { id: 'ag_1', deleted: true });
        }
        if (url.endsWith('/api/skills') && method === 'POST') {
          return makeMockResponse(201, { skill: { ...skill1, contentMarkdown: '# TDD', templateFiles: [] } });
        }
        if (url.endsWith('/api/skills/scan') && method === 'POST') {
          return makeMockResponse(200, {
            rootsScanned: ['/skills'],
            candidates: [
              {
                name: 'local-skill',
                safeNameCandidate: 'local-skill',
                description: 'Found locally',
                skillMdPath: '/skills/local/SKILL.md',
                sourceDir: '/skills/local',
                rootLabel: 'user',
                hasTemplates: false,
                alreadyImported: false,
                conflictingSkillId: null,
                valid: true,
                validationError: null,
              },
            ],
          });
        }
        if (url.endsWith('/api/skills/import') && method === 'POST') {
          return makeMockResponse(200, { imported: [{ ...skill1, id: 'sk_imp', name: 'local-skill', source: 'imported' }] });
        }
        if (url.endsWith('/api/skills/sk_1') && method === 'DELETE') {
          return makeMockResponse(200, { id: 'sk_1', deleted: true });
        }
        if (url.endsWith('/api/presets/init') && method === 'POST') {
          return makeMockResponse(200, {
            initialized: true,
            createdSkillIds: [],
            createdAgentIds: [agent1.id],
            updatedAgentIds: [],
            skippedAgentIds: [],
            skills: [skill1],
            agents: [agent1],
            roomTemplates: [],
          });
        }
        return makeMockResponse(200, {});
      },
    });

    let authedToken: string | null = null;
    let loggedOut = false;
    const appStore = createAppStore({
      getApiClient: () => api,
      onAuthenticated: (tok) => {
        authedToken = tok;
      },
      onLoggedOut: () => {
        loggedOut = true;
      },
    });

    const emptyTokenOk = await appStore.getState().loginWithToken('   ');
    assert.equal(emptyTokenOk, false);
    assert.equal(appStore.getState().authError, '守护进程令牌不能为空。');

    const ok = await appStore.getState().loginWithToken('tok_1');
    assert.equal(ok, true);
    assert.equal(authedToken, 'tok_1');

    await appStore.getState().createWorkspace({ name: 'Alpha', repoPath: '/repo/alpha' });
    await appStore.getState().updateWorkspace('ws_1', { name: 'Alpha v2' });
    assert.equal(appStore.getState().workspaces[0]?.name, 'Alpha v2');
    await appStore.getState().saveWorkspaceMemory('ws_1', { contentMarkdown: '# Alpha Rules' });
    const synced = await appStore.getState().syncWorkspaceMemory('ws_1', { direction: 'from_repo' });
    assert.equal(synced.contentMarkdown, '# Synced');

    await appStore.getState().createRosterAgent({ displayName: 'Architect', adapterId: 'claude-code' });
    await appStore.getState().updateRosterAgent('ag_1', { enabled: false });
    assert.equal(appStore.getState().rosterAgents[0]?.enabled, false);
    await appStore.getState().saveAgentMemo('ag_1', { contentMarkdown: 'Prefers concise diffs' });
    assert.equal(appStore.getState().agentMemos['ag_1']?.contentMarkdown, 'Prefers concise diffs');

    await appStore.getState().createSkill({ name: 'tdd', contentMarkdown: '# TDD' });
    await appStore.getState().scanLocalSkills();
    assert.equal(appStore.getState().scannedSkills.length, 1);
    await appStore.getState().importLocalSkills({ items: [{ sourcePath: '/skills/local' }] });
    assert.equal(appStore.getState().skills.length, 2);
    await appStore.getState().deleteSkill('sk_1');
    assert.equal(appStore.getState().skills.length, 1);

    await appStore.getState().initPresets();
    assert.equal(appStore.getState().rosterAgents.length, 1);

    // M3 & Agent WS event reducers
    appStore.getState().handleDomainEvent(makeEnvelope(2, 'workspace.deleted', { workspaceId: 'ws_1' }));
    assert.equal(appStore.getState().workspaces.length, 0);
    appStore.getState().handleDomainEvent(makeEnvelope(3, 'roster_agent.deleted', { rosterAgentId: 'ag_1' }));
    assert.equal(appStore.getState().rosterAgents.length, 0);
    appStore.getState().handleDomainEvent(
      makeEnvelope(4, 'group.turn_state', {
        channelId: 'ch_1',
        state: 'started',
        rosterAgentId: 'ag_live',
        runId: 'run_live',
        adapterId: 'codex',
        autoTurnsRemaining: 4,
      }),
    );
    assert.equal(appStore.getState().activeRunsByAgentId['ag_live']?.state, 'running');

    appStore.getState().logout('manual');
    assert.equal(loggedOut, true);
    assert.equal(appStore.getState().authStatus, 'invalid_token');
  });

  it('chatStore and planStore reduce M4/M5 WS events cleanly (channels, pauses, subtasks, worktree conflicts)', async () => {
    const channel: Channel = {
      id: 'ch_1',
      workspaceId: 'ws_1',
      type: 'group',
      title: 'Design Arena',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      roomMode: 'debate',
      scenarioPrompt: 'Debate API shape',
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const member: ChannelMember = {
      channelId: 'ch_1',
      rosterAgentId: 'ag_1',
      roleInRoom: 'Reviewer',
      stanceRole: null,
      addedAt: '2026-11-30T00:00:00.000Z',
    };
    const msg: Message = {
      id: 1,
      channelId: 'ch_1',
      senderType: 'user',
      senderAgentId: null,
      content: 'Start',
      metadata: {},
      createdAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async () => makeMockResponse(200, {}),
    });

    const chatStore = createChatStore({ getApiClient: () => api });
    chatStore.getState().handleDomainEvent(makeEnvelope(1, 'channel.created', { channel }));
    chatStore.getState().handleDomainEvent(makeEnvelope(2, 'channel.member_added', { member }));
    chatStore.getState().handleDomainEvent(makeEnvelope(3, 'message.created', { message: msg }));
    chatStore.getState().handleDomainEvent(
      makeEnvelope(4, 'group.paused_for_user', {
        channelId: 'ch_1',
        reason: 'Max auto turns reached',
        autoTurnsRemaining: 0,
      }),
    );

    const pausedRoom = chatStore.getState().channelsByWorkspace['ws_1']?.[0];
    assert.equal(pausedRoom?.type === 'group' && pausedRoom.isPausedForUser, true);
    assert.equal(chatStore.getState().channelMembers['ch_1']?.length, 1);
    assert.equal(chatStore.getState().messagesByChannel['ch_1']?.length, 1);

    chatStore.getState().handleDomainEvent(
      makeEnvelope(5, 'group.resumed', { channelId: 'ch_1', autoTurnsRemaining: 5 }),
    );
    const resumedRoom = chatStore.getState().channelsByWorkspace['ws_1']?.[0];
    assert.equal(resumedRoom?.type === 'group' && resumedRoom.isPausedForUser, false);

    // Plan & Subtask WS events
    const plan: ExecutionPlan = {
      id: 'plan_w',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_p',
      requirementCardId: null,
      plannerAgentId: 'ag_1',
      title: 'Plan W',
      summary: 'Summary',
      status: 'running',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_w',
      integrationWorktreePath: '/wt/plan_w',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: '2026-11-30T00:00:00.000Z',
      mergedAt: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const subtask: Subtask = {
      id: 'st_1',
      planId: 'plan_w',
      title: 'Implement client',
      prompt: 'Write client',
      dependsOn: [],
      assigneeRosterId: 'ag_1',
      ephemeralSpec: null,
      allowPaths: ['packages/web/**'],
      verifyCommand: null,
      optional: false,
      status: 'running',
      baseCommit: 'abc',
      subtaskBranch: 'subtask/plan_w/st_1',
      subtaskWorktreePath: '/wt/st_1',
      cliSessionId: null,
      sandboxPath: null,
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const run: SubtaskRun = {
      id: 'srun_1',
      subtaskId: 'st_1',
      processRunId: 'pr_1',
      attemptNumber: 1,
      adapterId: 'codex',
      cliSessionId: null,
      status: 'running',
      summary: null,
      verifyExitCode: null,
      verifyOutputTail: null,
      outOfScopePaths: [],
      reviewerFeedback: null,
      failureReason: null,
      errorMessage: null,
      startedAt: '2026-11-30T00:00:00.000Z',
      finishedAt: null,
    };

    const planStore = createPlanStore({ getApiClient: () => api });
    planStore.getState().handleDomainEvent(makeEnvelope(10, 'plan.created', { plan, subtasks: [subtask] }));
    planStore.getState().handleDomainEvent(makeEnvelope(11, 'subtask_run.started', { planId: 'plan_w', subtaskId: 'st_1', run }));
    planStore.getState().handleDomainEvent(
      makeEnvelope(12, 'subtask.status_changed', {
        planId: 'plan_w',
        subtask: { ...subtask, status: 'merge_conflict' },
        previousStatus: 'running',
      }),
    );
    planStore.getState().handleDomainEvent(
      makeEnvelope(13, 'worktree.merge_conflict', {
        planId: 'plan_w',
        subtaskId: 'st_1',
        integrationBranch: 'integration/plan_w',
        subtaskBranch: 'subtask/plan_w/st_1',
        conflictFiles: ['src/App.tsx'],
      }),
    );

    assert.equal(planStore.getState().planDetailsById['plan_w']?.subtasks[0]?.status, 'merge_conflict');
    assert.equal(planStore.getState().planDetailsById['plan_w']?.runs.length, 1);
    assert.deepEqual(
      planStore.getState().mergeConflictsByPlanId['plan_w']?.[0]?.conflictFiles,
      ['src/App.tsx'],
    );
  });

  it('appStore auto-dismisses success/info notifications after timeout while keeping warning/error persistent (AUD-P1-08)', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async () => makeMockResponse(200, {}),
    });
    const appStore = createAppStore({
      getApiClient: () => api,
      notificationAutoDismissMs: 25,
    });

    appStore.getState().pushNotification('success', 'Saved', 'All good');
    appStore.getState().pushNotification('info', 'Heads up', 'Fyi');
    appStore.getState().pushNotification('warning', 'Warn', 'Keep me');
    appStore.getState().pushNotification('error', 'Err', 'Keep me too');
    appStore.getState().pushNotification('info', 'Manual', 'Dismiss early');

    const manualId = appStore.getState().notifications.find((n) => n.title === 'Manual')?.id;
    assert.ok(manualId);
    appStore.getState().dismissNotification(manualId);
    assert.equal(appStore.getState().notifications.some((n) => n.id === manualId), false);

    await new Promise((resolve) => setTimeout(resolve, 60));

    const remainingTitles = appStore.getState().notifications.map((n) => n.title);
    assert.deepEqual(remainingTitles, ['Warn', 'Err']);

    // Verify eviction + reset clean up timers with zero lingering effects
    for (let i = 0; i < 25; i += 1) {
      appStore.getState().pushNotification('success', `Bulk ${i}`, 'Msg');
    }
    assert.equal(appStore.getState().notifications.length, 20);
    appStore.getState().reset();
    assert.equal(appStore.getState().notifications.length, 0);
  });

  it('chatStore creates a new planner channel when autoCreatePlannerChannel is true even if planners exist (AUD-P1-15)', async () => {
    let createPayload: Record<string, unknown> | undefined;
    let handoffPayload: Record<string, unknown> | undefined;
    const existingPlanner: Channel = {
      id: 'ch_planner_existing',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner 1',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_1',
      activePlanId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const newPlanner: Channel = {
      id: 'ch_planner_2',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner 2',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_fallback',
      activePlanId: null,
      createdAt: '2026-11-30T00:01:00.000Z',
      updatedAt: '2026-11-30T00:01:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        if (url.endsWith('/api/workspaces/ws_1/channels') && init?.method === 'POST') {
          createPayload = body;
          return makeMockResponse(201, { channel: newPlanner });
        }
        if (url.endsWith('/api/requirement-cards/card_auto/handoff')) {
          handoffPayload = body;
          return makeMockResponse(200, {
            card: {
              id: 'card_auto',
              workspaceId: 'ws_1',
              sourceGroupRoomId: 'ch_group',
              targetPlannerChannelId: 'ch_planner_2',
              sourceMessageIds: [1],
              title: 'Auto Card',
              backgroundGoal: 'Test auto-create',
              agreedDecisions: [],
              excludedScope: [],
              relatedCodePaths: [],
              status: 'handed_off',
              createdAt: '2026-11-30T00:00:00.000Z',
              updatedAt: '2026-11-30T00:01:00.000Z',
            },
            plannerChannel: newPlanner,
            handoffMessage: {
              id: 11,
              channelId: 'ch_planner_2',
              senderType: 'system',
              senderAgentId: null,
              content: 'Handoff',
              metadata: { requirementCardId: 'card_auto' },
              createdAt: '2026-11-30T00:01:00.000Z',
            },
          });
        }
        return makeMockResponse(200, {});
      },
    });

    const chatStore = createChatStore({ getApiClient: () => api });
    chatStore.setState({
      channelsByWorkspace: { ws_1: [existingPlanner] },
      requirementCardsByWorkspace: {
        ws_1: [
          {
            id: 'card_auto',
            workspaceId: 'ws_1',
            sourceGroupRoomId: 'ch_group',
            targetPlannerChannelId: null,
            sourceMessageIds: [1],
            title: 'Auto Card',
            backgroundGoal: 'Test auto-create',
            agreedDecisions: [],
            excludedScope: [],
            relatedCodePaths: [],
            status: 'confirmed',
            createdAt: '2026-11-30T00:00:00.000Z',
            updatedAt: '2026-11-30T00:00:00.000Z',
          },
        ],
      },
    });

    const res = await chatStore.getState().handoffRequirementCard('card_auto', {
      autoCreatePlannerChannel: true,
      fallbackPlannerAgentId: 'ag_fallback',
      startPlannerTurn: true,
    });
    assert.equal(createPayload?.['type'], 'planner');
    assert.equal(createPayload?.['title'], '规划频道 2');
    assert.equal(createPayload?.['plannerAgentId'], 'ag_fallback');
    assert.equal(handoffPayload?.['targetPlannerChannelId'], 'ch_planner_2');
    assert.equal(res.plannerChannel.id, 'ch_planner_2');
  });

  it('planStore handles createPlanPr({ cleanupWorktrees: true }), 409 WORKTREE_CLEANED, and loadPlanDetail without mutating selectedPlanId (AUD-P2-02, AUD-P2-08)', async () => {
    const readyPlan: ExecutionPlan = {
      id: 'plan_pr',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_p1',
      requirementCardId: null,
      plannerAgentId: 'ag_1',
      title: 'PR Cleanup Plan',
      summary: 'Cleanup after PR',
      status: 'ready_to_merge',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_pr',
      integrationWorktreePath: '/wt/plan_pr',
      deliverySummary: 'Ready',
      verificationNotes: 'Tests pass',
      approvedAt: '2026-11-30T00:00:01.000Z',
      mergedAt: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:02.000Z',
    };
    const otherPlan: ExecutionPlan = {
      ...readyPlan,
      id: 'plan_other',
      title: 'Background Plan',
      integrationBranch: 'integration/plan_other',
      integrationWorktreePath: '/wt/plan_other',
    };
    let diffCalls = 0;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url) => {
        if (url.endsWith('/api/plans/plan_pr/create-pr')) {
          return makeMockResponse(200, {
            plan: {
              ...readyPlan,
              integrationBranch: null,
              integrationWorktreePath: null,
            },
            headBranch: 'integration/plan_pr',
            baseBranch: 'main',
            remote: 'origin',
            prUrl: 'https://github.com/org/repo/pull/77',
            prNumber: 77,
            commandRan: 'gh pr create',
          });
        }
        if (url.endsWith('/api/plans/plan_other')) {
          return makeMockResponse(200, {
            plan: otherPlan,
            subtasks: [],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/api/plans/plan_other/diff')) {
          diffCalls += 1;
          return makeMockResponse(409, {
            code: 'WORKTREE_CLEANED',
            message: 'Worktree already cleaned',
          });
        }
        return makeMockResponse(200, {});
      },
    });

    const planStore = createPlanStore({ getApiClient: () => api });
    planStore.setState({
      plansByWorkspace: { ws_1: [readyPlan, otherPlan] },
      selectedPlanId: 'plan_pr',
      planDetailsById: {
        plan_pr: {
          plan: readyPlan,
          subtasks: [],
          runs: [],
          integrationWorktree: {
            planId: 'plan_pr',
            workspaceId: 'ws_1',
            repoPath: '/repo',
            targetBranch: 'main',
            baseRef: 'HEAD',
            baselineMode: 'clean_head',
            dirtySnapshotCommit: null,
            branchName: 'integration/plan_pr',
            worktreePath: '/wt/plan_pr',
            status: 'active',
            createdAt: '2026-11-30T00:00:01.000Z',
            cleanedAt: null,
          },
          subtaskWorktrees: [],
        },
      },
    });

    await planStore.getState().createPlanPr('plan_pr', { cleanupWorktrees: true });
    assert.equal(planStore.getState().planDetailsById['plan_pr']?.integrationWorktree?.status, 'cleaned');
    assert.equal(planStore.getState().planDetailsById['plan_pr']?.plan.integrationWorktreePath, null);
    assert.equal(await planStore.getState().loadPlanDiff('plan_pr'), null);

    // loadPlanDetail must populate planDetailsById['plan_other'] without changing selectedPlanId
    await planStore.getState().loadPlanDetail('plan_other');
    assert.equal(planStore.getState().selectedPlanId, 'plan_pr');
    assert.equal(planStore.getState().planDetailsById['plan_other']?.plan.id, 'plan_other');

    // 409 WORKTREE_CLEANED marks cleaned and returns null, preventing further diff calls
    assert.equal(await planStore.getState().loadPlanDiff('plan_other'), null);
    assert.equal(diffCalls, 1);
    assert.equal(await planStore.getState().loadPlanDiff('plan_other'), null);
    assert.equal(diffCalls, 1);
  });
});

describe('Starter App SSR & happy-dom DOM smoke check', () => {
  it('renders starter App shell with React 19 SSR and mounts/unmounts cleanly in happy-dom', async () => {
    const html = renderToStaticMarkup(createElement(App));
    assert.match(html, /Agent Delegate/);
    assert.match(html, /app-shell/);

    const win = new Window({ url: 'http://127.0.0.1:4123/' });
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
    try {
      const container = globalThis.document.createElement('div');
      globalThis.document.body.appendChild(container);
      const root = createRoot(container);
      root.render(createElement(App));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.match(container.innerHTML, /Agent Delegate/);
      root.unmount();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      if (prevWin) {
        Object.defineProperty(globalThis, 'window', prevWin);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
      if (prevDoc) {
        Object.defineProperty(globalThis, 'document', prevDoc);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
      await win.close();
    }
  });
});

describe('v4 Studio contracts (desktop-bridge, vocab, Tauri auth bypass, 3-state theme, scenarios, importWorkspace, toggleChannelPin)', () => {
  it('vocab.ts maps git, folder (office), and virtual workspace vocabulary accurately', () => {
    const gitWs: Workspace = {
      id: 'ws_git',
      name: 'Repo',
      kind: 'git',
      repoPath: '/repo',
      defaultBranch: 'develop',
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
      worktreeInclude: [],
      memoryPath: '/mem/ws_git.md',
      linkedRepoDocPaths: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const folderWs: Workspace = {
      ...gitWs,
      id: 'ws_folder',
      name: 'Q4 PRD',
      kind: 'folder',
      repoPath: '/docs/q4',
      defaultBranch: null,
    };
    const virtualWs: Workspace = {
      ...gitWs,
      id: 'ws_virtual',
      name: 'Scratch',
      kind: 'virtual',
      repoPath: null,
      defaultBranch: null,
    };

    const gitVocab = getVocab(gitWs);
    assert.equal(gitVocab.isOffice, false);
    assert.equal(gitVocab.isVirtual, false);
    assert.equal(gitVocab.threadsHeading, '开发对话');
    assert.equal(gitVocab.paneTitle, '代码 Diff 审阅');
    assert.equal(gitVocab.splitTabLabel, '审阅');
    assert.equal(gitVocab.applyCta, 'Apply to main');
    assert.equal(gitVocab.envMeta, 'develop');

    const officeVocab = getVocab(folderWs);
    assert.equal(officeVocab.isOffice, true);
    assert.equal(officeVocab.isVirtual, false);
    assert.equal(officeVocab.threadsHeading, '协同对话');
    assert.equal(officeVocab.paneTitle, '文档修订对比');
    assert.equal(officeVocab.splitTabLabel, '修订');
    assert.equal(officeVocab.scopeLastTurn, '本轮修订');
    assert.equal(officeVocab.scopeRolePrefix, '协作者: ');
    assert.equal(officeVocab.scopeAllPlan, '全部修订');
    assert.equal(officeVocab.scopeWorkingTree, '当前草稿');
    assert.equal(officeVocab.viewUnified, '行内修订');
    assert.equal(officeVocab.viewSplit, '双栏对照');
    assert.equal(officeVocab.keepLabel, '保留');
    assert.equal(officeVocab.revertLabel, '还原');
    assert.equal(officeVocab.applyCta, '确认全部修订');
    assert.equal(officeVocab.envMeta, '本地文档目录 · 原地读写');

    const virtualVocab = getVocab(virtualWs);
    assert.equal(virtualVocab.isOffice, false);
    assert.equal(virtualVocab.isVirtual, true);
    assert.equal(virtualVocab.envMeta, '自由空间 · 无本地目录');

    assert.equal(getVocab(null).envMeta, '未选择工作空间');
  });

  it('desktop-bridge.ts falls back cleanly in browser mode and bridges Tauri IPC & daemon:reconnected', async () => {
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const winBrowser = new Window({ url: 'http://127.0.0.1:4123/' });
    Object.defineProperty(globalThis, 'window', { value: winBrowser, configurable: true });
    try {
      assert.equal(isTauriDesktop(), false);
      assert.equal(await getTauriDaemonConnection(), null);
      assert.equal(await pickLocalFolder(), null);
      await assert.rejects(() => openExternalEditor('code', '/repo'), /桌面客户端模式/);
      const unlistenNoop = await listenDaemonReconnected(() => undefined);
      unlistenNoop();
    } finally {
      if (prevWin) {
        Object.defineProperty(globalThis, 'window', prevWin);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
      await winBrowser.close();
    }

    const invoked: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const callbacks = new Map<number, (payload: unknown) => void>();
    let nextCbId = 1;
    const winTauri = new Window({ url: 'http://tauri.localhost/' });
    (winTauri as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        invoked.push({ cmd, args });
        if (cmd === 'get_daemon_connection') {
          return {
            baseUrl: 'http://127.0.0.1:43123',
            wsUrl: 'ws://127.0.0.1:43123/ws',
            token: 'tauri_tok_abc',
          };
        }
        if (cmd === 'pick_local_folder') {
          return 'D:\\Documents\\Q4-PRD';
        }
        if (cmd === 'plugin:event|listen') {
          return 77;
        }
        return null;
      },
      transformCallback: (cb: (payload: unknown) => void) => {
        const id = nextCbId++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
    };
    Object.defineProperty(globalThis, 'window', { value: winTauri, configurable: true });
    try {
      assert.equal(isTauriDesktop(), true);
      const conn = await getTauriDaemonConnection();
      assert.deepEqual(conn, {
        baseUrl: 'http://127.0.0.1:43123',
        wsUrl: 'ws://127.0.0.1:43123/ws',
        token: 'tauri_tok_abc',
      });
      assert.equal(await pickLocalFolder(), 'D:\\Documents\\Q4-PRD');
      await openExternalEditor('cursor', 'D:\\project\\repo');
      assert.ok(
        invoked.some(
          (i) =>
            i.cmd === 'open_external_editor' &&
            i.args?.['editor'] === 'cursor' &&
            i.args?.['targetPath'] === 'D:\\project\\repo',
        ),
      );

      let reconnectEvents = 0;
      const unlisten = await listenDaemonReconnected(() => {
        reconnectEvents += 1;
      });
      assert.equal(callbacks.size, 1);
      callbacks.get(1)?.({});
      assert.equal(reconnectEvents, 1);
      unlisten();
      assert.equal(callbacks.size, 0);
      assert.ok(
        invoked.some((i) => i.cmd === 'plugin:event|unlisten' && i.args?.['eventId'] === 77),
      );
    } finally {
      if (prevWin) {
        Object.defineProperty(globalThis, 'window', prevWin);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
      await winTauri.close();
    }
  });

  it('appStore bypasses TokenGate via Tauri get_daemon_connection, handles daemon:reconnected, and falls back to #token= in browser', async () => {
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const prevHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

    // 1. Tauri Desktop silent TokenGate bypass + daemon:reconnected
    let currentConn = {
      baseUrl: 'http://127.0.0.1:44001',
      wsUrl: 'ws://127.0.0.1:44001/ws',
      token: 'tok_tauri_1',
    };
    const callbacks = new Map<number, (payload: unknown) => void>();
    let cbSeq = 1;

    const winTauri = new Window({ url: 'http://tauri.localhost/' });
    (winTauri as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string) => {
        if (cmd === 'get_daemon_connection') {
          return currentConn;
        }
        if (cmd === 'plugin:event|listen') {
          return 99;
        }
        return null;
      },
      transformCallback: (cb: (payload: unknown) => void) => {
        const id = cbSeq++;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
    };
    Object.defineProperty(globalThis, 'window', { value: winTauri, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: winTauri.location, configurable: true });
    Object.defineProperty(globalThis, 'history', { value: winTauri.history, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: winTauri.sessionStorage,
      configurable: true,
    });

    try {
      const api = new ApiClient({
        getToken: () => appStore.getState().token,
        fetchImpl: async (url) => {
          if (url.endsWith('/api/health')) {
            return makeMockResponse(200, {
              ok: true,
              pid: 100,
              version: '0.1.0',
              uptimeMs: 10,
              sqliteWal: true,
              supervisorBackend: 'process_group',
              latestSeqId: 5,
            });
          }
          if (url.endsWith('/api/runtime/status')) {
            return makeMockResponse(200, {
              activeRuns: 0,
              globalMaxParallel: 4,
              perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
              codexQuota: null,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
              latestSeqId: 5,
              activePlanRuns: 0,
            });
          }
          if (url.endsWith('/api/doctor')) {
            return makeMockResponse(200, {
              ok: true,
              scannedAt: '2026-12-01T00:00:00.000Z',
              host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.22.0', isWsl: false },
              supervisorBackend: 'process_group',
              sqliteWal: true,
              stateDir: 'C:\\state',
              git: { installed: true, executablePath: 'git', version: '2.43.0' },
              adapters: [],
            });
          }
          if (url.endsWith('/api/workspaces')) {
            return makeMockResponse(200, { workspaces: [] });
          }
          if (url.endsWith('/api/roster-agents')) {
            return makeMockResponse(200, { agents: [] });
          }
          if (url.endsWith('/api/skills')) {
            return makeMockResponse(200, { skills: [] });
          }
          if (url.endsWith('/api/room-templates')) {
            return makeMockResponse(200, { templates: [] });
          }
          if (url.endsWith('/api/scenarios')) {
            return makeMockResponse(200, { scenarios: [] });
          }
          if (url.includes('/api/permissions')) {
            return makeMockResponse(200, { requests: [] });
          }
          return makeMockResponse(200, {});
        },
      });
      const wsClient = new DaemonWsClient({
        fetchEvents: async () => ({ events: [], latestSeqId: 0 }),
        onEvent: () => undefined,
        webSocketFactory: () => new MockWebSocket(),
      });
      const authedTokens: string[] = [];
      const appStore = createAppStore({
        getApiClient: () => api,
        getWsClient: () => wsClient,
        onAuthenticated: (tok) => authedTokens.push(tok),
      });

      const bootToken = await appStore.getState().bootstrapAuth();
      assert.equal(bootToken, 'tok_tauri_1');
      assert.equal(appStore.getState().authStatus, 'authenticated');
      assert.equal(api.getBaseUrl(), 'http://127.0.0.1:44001');
      assert.equal(wsClient.getWsUrl(), 'ws://127.0.0.1:44001/ws');

      // Simulate tray "重启后台引擎" emitting daemon:reconnected with new port/token
      currentConn = {
        baseUrl: 'http://127.0.0.1:44002',
        wsUrl: 'ws://127.0.0.1:44002/ws',
        token: 'tok_tauri_2',
      };
      callbacks.get(1)?.({});
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(api.getBaseUrl(), 'http://127.0.0.1:44002');
      assert.equal(wsClient.getWsUrl(), 'ws://127.0.0.1:44002/ws');
      assert.deepEqual(authedTokens, ['tok_tauri_1', 'tok_tauri_2']);
      wsClient.dispose();
    } finally {
      await winTauri.close();
    }

    // 2. Browser #token= fallback when __TAURI_INTERNALS__ is absent
    const winBrowser = new Window({ url: 'http://127.0.0.1:4123/#token=tok_browser_hash' });
    Object.defineProperty(globalThis, 'window', { value: winBrowser, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: winBrowser.location, configurable: true });
    Object.defineProperty(globalThis, 'history', { value: winBrowser.history, configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: winBrowser.sessionStorage,
      configurable: true,
    });
    try {
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => browserStore.getState().token,
        fetchImpl: async (url) => {
          if (url.endsWith('/api/health')) {
            return makeMockResponse(200, {
              ok: true,
              pid: 101,
              version: '0.1.0',
              uptimeMs: 10,
              sqliteWal: true,
              supervisorBackend: 'process_group',
              latestSeqId: 1,
            });
          }
          return makeMockResponse(200, {});
        },
      });
      const browserStore = createAppStore({ getApiClient: () => api });
      const tok = await browserStore.getState().bootstrapAuth();
      assert.equal(tok, 'tok_browser_hash');
      assert.equal(browserStore.getState().authStatus, 'authenticated');
      assert.equal(winBrowser.location.hash, '');
    } finally {
      await winBrowser.close();
      if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
      else Reflect.deleteProperty(globalThis, 'window');
      if (prevLoc) Object.defineProperty(globalThis, 'location', prevLoc);
      else Reflect.deleteProperty(globalThis, 'location');
      if (prevHist) Object.defineProperty(globalThis, 'history', prevHist);
      else Reflect.deleteProperty(globalThis, 'history');
      if (prevStorage) Object.defineProperty(globalThis, 'sessionStorage', prevStorage);
      else Reflect.deleteProperty(globalThis, 'sessionStorage');
    }
  });

  it('appStore handles 3-state theme cycling, two-tier Settings with composerDraft preservation, importWorkspace, toggleChannelPin, and scenarios', async () => {
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

    const win = new Window({ url: 'http://127.0.0.1:4123/' });
    const meta = win.document.createElement('meta');
    meta.setAttribute('name', 'color-scheme');
    meta.setAttribute('content', 'light dark');
    win.document.head.appendChild(meta);

    Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
    Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: win.localStorage, configurable: true });

    try {
      const scenario1: ScenarioProfile = {
        id: 'scenario_code_audit_fix',
        name: '代码审计与修复',
        description: 'Audit and fix',
        workspaceId: null,
        preferredDomain: 'engineering',
        defaultRoleId: 'preset_main_planner',
        modelOverride: null,
        effortOverride: null,
        isolationMode: 'worktree',
        autoApprovePlans: false,
        roleSkillGrants: [],
        memoryBlockIds: [],
        mcpMounts: [],
        isBuiltin: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
      const officeWs: Workspace = {
        id: 'ws_office_1',
        name: 'Q4-PRD',
        kind: 'folder',
        repoPath: '/docs/Q4-PRD',
        defaultBranch: null,
        defaultTrustMode: 'sandbox_smart',
        worktreeInitHook: null,
        worktreeInclude: [],
        memoryPath: '/mem/ws_office_1.md',
        linkedRepoDocPaths: ['CLAUDE.md'],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
      const pinnedUpdates: Channel[] = [];

      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_1',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/scenarios')) {
            return makeMockResponse(200, { scenarios: [scenario1] });
          }
          if (url.endsWith('/api/workspaces') && init?.method === 'POST') {
            return makeMockResponse(201, { workspace: officeWs });
          }
          if (url.endsWith('/api/channels/ch_1') && init?.method === 'PATCH') {
            const body = JSON.parse(String(init.body)) as { pinned?: boolean };
            const updated: Channel = {
              id: 'ch_1',
              workspaceId: 'ws_office_1',
              type: 'planner',
              title: 'Doc Review',
              pinned: Boolean(body.pinned),
              activeScenarioId: null,
              isolationMode: 'local',
              rfcRule: 'debate',
              defaultRoleId: null,
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: null,
              activePlanId: null,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:01.000Z',
            };
            return makeMockResponse(200, { channel: updated });
          }
          return makeMockResponse(200, {});
        },
      });

      const appStore = createAppStore({
        getApiClient: () => api,
        onChannelUpdated: (ch) => pinnedUpdates.push(ch),
      });

      // 3-state theme cycling: system -> light -> dark -> system
      assert.equal(appStore.getState().themePreference, 'system');
      appStore.getState().cycleThemePreference();
      assert.equal(appStore.getState().themePreference, 'light');
      assert.equal(win.localStorage.getItem('color-scheme'), 'light');
      assert.equal(meta.getAttribute('content'), 'light');
      assert.equal(win.document.documentElement.getAttribute('data-theme'), 'light');

      appStore.getState().cycleThemePreference();
      assert.equal(appStore.getState().themePreference, 'dark');
      assert.equal(win.localStorage.getItem('color-scheme'), 'dark');
      assert.equal(meta.getAttribute('content'), 'dark');
      assert.equal(win.document.documentElement.getAttribute('data-theme'), 'dark');

      appStore.getState().cycleThemePreference();
      assert.equal(appStore.getState().themePreference, 'system');
      assert.equal(win.localStorage.getItem('color-scheme'), null);
      assert.equal(meta.getAttribute('content'), 'light dark');

      // Settings transition preserves composerDraft
      appStore.getState().setComposerDraft('Keep my draft across Settings!');
      appStore.getState().openSettings('roster');
      assert.equal(appStore.getState().activeView, 'settings');
      assert.equal(appStore.getState().settingsSection, 'roster');
      assert.equal(appStore.getState().composerDraft, 'Keep my draft across Settings!');
      appStore.getState().exitSettings();
      assert.equal(appStore.getState().activeView, 'workspaces');
      assert.equal(appStore.getState().composerDraft, 'Keep my draft across Settings!');

      // DiffPaneWidth clamping (340..680)
      appStore.getState().setDiffPaneWidth(200);
      assert.equal(appStore.getState().diffPaneWidth, 340);
      appStore.getState().setDiffPaneWidth(900);
      assert.equal(appStore.getState().diffPaneWidth, 680);

      // Scenarios, importWorkspace, toggleChannelPin
      const scenarios = await appStore.getState().loadScenarios();
      assert.equal(scenarios.length, 1);
      assert.equal(appStore.getState().scenarios[0]?.id, 'scenario_code_audit_fix');

      const imported = await appStore.getState().importWorkspace({ path: '/docs/Q4-PRD' });
      assert.equal(imported.kind, 'folder');
      assert.equal(appStore.getState().selectedWorkspaceId, 'ws_office_1');

      const pinnedCh = await appStore.getState().toggleChannelPin('ch_1', true);
      assert.equal(pinnedCh.pinned, true);
      assert.equal(pinnedUpdates.length, 1);
      assert.equal(pinnedUpdates[0]?.pinned, true);
    } finally {
      await win.close();
      if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
      else Reflect.deleteProperty(globalThis, 'window');
      if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
      else Reflect.deleteProperty(globalThis, 'document');
      if (prevLs) Object.defineProperty(globalThis, 'localStorage', prevLs);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('M2 appStore & chatStore: loadDriversModels, composerAnchors, focusedDiffFilePath, steer/queue/abort, and RFC synthesis/handoff', async () => {
    const requested: Array<{ method: string; url: string; body?: unknown }> = [];
    const modelsPayload: DriversModelsResponse = {
      probedAt: '2026-12-05T00:00:00.000Z',
      cached: false,
      engines: [
        {
          adapterId: 'claude-code',
          displayName: 'Claude Code',
          executable: true,
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '1.0.50',
          authStatus: 'authenticated',
          credentialSource: '~/.claude/.credentials.json',
          models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
          defaultModel: 'claude-sonnet-4-5',
          modelVariants: {},
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-05T00:00:00.000Z',
          error: null,
        },
      ],
      readonlyIntegrations: [
        {
          source: 'cursor',
          displayName: 'Cursor IDE',
          executable: false,
          detected: true,
          version: '0.49.0',
          binaryAvailable: true,
          executablePath: '/usr/bin/cursor',
          configPath: '~/.cursor/mcp.json',
          configExists: true,
          dbPath: null,
          dbExists: false,
          probedAt: '2026-12-05T00:00:00.000Z',
          error: null,
        },
      ],
    };
    const rfcCard: RequirementCard = {
      id: 'card_rfc_1',
      workspaceId: 'ws_1',
      sourceGroupRoomId: 'ch_rfc',
      targetPlannerChannelId: null,
      sourceMessageIds: [1, 2],
      title: 'Lock M2 Auth Spec',
      backgroundGoal: 'Harden session token lifecycle',
      agreedDecisions: ['Use Bearer headers'],
      excludedScope: ['OAuth UI'],
      relatedCodePaths: ['packages/web/src/client/lib/auth.ts'],
      status: 'confirmed',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const handedPlanner: Channel = {
      id: 'ch_from_rfc',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Exec: Lock M2 Auth Spec',
      pinned: false,
      activeScenarioId: 'sc_audit',
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: 'ag_planner',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_planner',
      activePlanId: null,
      createdAt: '2026-12-05T00:00:01.000Z',
      updatedAt: '2026-12-05T00:00:01.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        requested.push({ method, url, body });

        if (url.includes('/api/drivers/models')) {
          return makeMockResponse(200, modelsPayload);
        }
        if (url.endsWith('/api/channels/ch_1/steer')) {
          return makeMockResponse(200, {
            channelId: 'ch_1',
            runId: 'run_active_1',
            adapterId: 'claude-code',
            mode: 'native',
            newRunId: null,
          });
        }
        if (url.endsWith('/api/channels/ch_1/queue')) {
          return makeMockResponse(201, {
            channelId: 'ch_1',
            queueItemId: 'q_1',
            position: 1,
            queuedCount: 1,
            queuedRunIds: ['q_1'],
          });
        }
        if (url.endsWith('/api/channels/ch_1/abort')) {
          return makeMockResponse(200, {
            channelId: 'ch_1',
            abortedRunIds: ['run_active_1'],
            clearedQueueCount: 1,
            status: 'aborted',
          });
        }
        if (url.endsWith('/api/channels/ch_rfc/rfc-synthesize')) {
          return makeMockResponse(200, {
            channelId: 'ch_rfc',
            card: rfcCard,
            extractionMode: 'llm',
            rfcRule: 'debate',
            consensusLocked: true,
          });
        }
        if (url.endsWith('/api/plans/from-rfc')) {
          return makeMockResponse(201, {
            card: {
              ...rfcCard,
              status: 'handed_off',
              targetPlannerChannelId: 'ch_from_rfc',
            },
            plannerChannel: handedPlanner,
            handoffMessage: {
              id: 88,
              channelId: 'ch_from_rfc',
              senderType: 'system',
              senderAgentId: null,
              content: 'Handoff from RFC',
              metadata: { requirementCardId: 'card_rfc_1' },
              createdAt: '2026-12-05T00:00:01.000Z',
            },
            inheritedScenarioId: 'sc_audit',
          });
        }
        return makeMockResponse(200, {});
      },
    });

    const appStore = createAppStore({ getApiClient: () => api });
    appStore.setState({ selectedWorkspaceId: 'ws_1' });
    const probed = await appStore.getState().loadDriversModels(true);
    assert.equal(probed.engines[0]?.adapterId, 'claude-code');
    assert.equal(appStore.getState().driversModels?.readonlyIntegrations.length, 1);
    assert.ok(
      requested.some((r) => r.url.includes('/api/drivers/models?refresh=1&workspaceId=ws_1')),
    );

    appStore.getState().setFocusedDiffFilePath('packages/web/src/client/App.tsx');
    assert.equal(appStore.getState().focusedDiffFilePath, 'packages/web/src/client/App.tsx');

    appStore.getState().addComposerAnchor({
      filePath: 'packages/web/src/client/App.tsx',
      lineNo: 42,
      comment: 'Extract helper',
    });
    // Duplicate anchor with same file/line/comment is deduplicated
    appStore.getState().addComposerAnchor({
      filePath: 'packages/web/src/client/App.tsx',
      lineNo: 42,
      comment: 'Extract helper',
    });
    assert.equal(appStore.getState().composerAnchors.length, 1);
    const anchorId = appStore.getState().composerAnchors[0]?.id;
    assert.ok(anchorId);
    appStore.getState().removeComposerAnchor(anchorId);
    assert.equal(appStore.getState().composerAnchors.length, 0);

    appStore.getState().setDirectorMode(true);
    assert.equal(appStore.getState().directorMode, true);

    const chatStore = createChatStore({ getApiClient: () => api });
    chatStore.setState({
      activeRunIdsByChannel: { ch_1: ['run_active_1'] },
      liveStreamsByRunId: {
        run_active_1: {
          runId: 'run_active_1',
          sessionId: 'sess_1',
          channelId: 'ch_1',
          workspaceId: 'ws_1',
          status: 'running',
          text: 'working...',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-12-05T00:00:00.000Z',
          finishedAt: null,
        },
      },
    });

    const steerRes = await chatStore.getState().steerChannel('ch_1', {
      prompt: 'Focus on error handling',
    });
    assert.equal(steerRes.mode, 'native');

    const queueRes = await chatStore.getState().queueChannelMessage('ch_1', {
      content: 'Follow-up check',
    });
    assert.equal(queueRes.queuedCount, 1);
    assert.equal(chatStore.getState().queuedCountByChannel['ch_1'], 1);
    assert.equal(chatStore.getState().queuedItemsByChannel['ch_1']?.[0]?.preview, 'Follow-up check');

    chatStore.getState().handleDomainEvent(
      makeEnvelope(30, 'channel.queue_updated', {
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        queuedCount: 1,
        queuedRunIds: ['q_1'],
      }),
    );
    assert.equal(chatStore.getState().queuedItemsByChannel['ch_1']?.[0]?.position, 1);

    const abortRes = await chatStore.getState().abortChannel('ch_1');
    assert.equal(abortRes.status, 'aborted');
    assert.equal(chatStore.getState().queuedCountByChannel['ch_1'], 0);
    assert.equal(chatStore.getState().activeRunIdsByChannel['ch_1']?.length, 0);
    assert.equal(chatStore.getState().liveStreamsByRunId['run_active_1']?.failureReason, 'aborted');

    // RFC synthesize + WS rfc.consensus_locked + one-click createPlanFromRfc
    const synthRes = await chatStore.getState().synthesizeRfc('ch_rfc', { lock: true });
    assert.equal(synthRes.consensusLocked, true);
    assert.equal(chatStore.getState().consensusCardByChannel['ch_rfc']?.id, 'card_rfc_1');

    chatStore.getState().handleDomainEvent(
      makeEnvelope(31, 'rfc.consensus_locked', {
        workspaceId: 'ws_1',
        channelId: 'ch_rfc_ws',
        requirementCardId: 'card_rfc_1',
        rfcRule: 'audit',
        summary: 'Lock M2 Auth Spec',
      }),
    );
    assert.equal(chatStore.getState().consensusCardByChannel['ch_rfc_ws']?.id, 'card_rfc_1');

    const handoffRes = await chatStore.getState().createPlanFromRfc({
      requirementCardId: 'card_rfc_1',
      startPlannerTurn: true,
    });
    assert.equal(handoffRes.inheritedScenarioId, 'sc_audit');
    assert.equal(handoffRes.plannerChannel.id, 'ch_from_rfc');
    assert.equal(
      chatStore.getState().consensusCardByChannel['ch_rfc']?.targetPlannerChannelId,
      'ch_from_rfc',
    );
    assert.equal(chatStore.getState().messagesByChannel['ch_from_rfc']?.[0]?.id, 88);

    chatStore.getState().openSubtaskDrawer('st_99');
    assert.equal(chatStore.getState().subtaskDrawerId, 'st_99');
  });

  it('M3 ApiClient, appStore, planStore syncAfterWorkspaceApply, silentGitInit, worktree GC & WS reducers', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const folderWs: Workspace = {
      id: 'ws_m3',
      name: 'M3 Docs',
      kind: 'folder',
      repoPath: '/docs/m3',
      defaultBranch: null,
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
      worktreeInclude: ['.env'],
      memoryPath: '/state/memories/workspaces/ws_m3.md',
      linkedRepoDocPaths: [],
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const gitWs: Workspace = {
      ...folderWs,
      kind: 'git',
      defaultBranch: 'main',
    };
    const activePlan: ExecutionPlan = {
      id: 'plan_m3',
      workspaceId: 'ws_m3',
      plannerChannelId: 'ch_m3',
      requirementCardId: null,
      plannerAgentId: 'ag_1',
      title: 'M3 Plan',
      summary: 'Deliver diff workbench',
      status: 'ready_to_merge',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_m3',
      integrationWorktreePath: '/state/worktrees/ws_m3/int',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: '2026-12-05T00:00:01.000Z',
      mergedAt: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:01.000Z',
    };
    const planDetail: PlanDetailResponse = {
      plan: activePlan,
      subtasks: [],
      runs: [],
      integrationWorktree: {
        planId: 'plan_m3',
        workspaceId: 'ws_m3',
        repoPath: '/docs/m3',
        targetBranch: 'main',
        baseRef: 'HEAD',
        baselineMode: 'clean_head',
        dirtySnapshotCommit: null,
        branchName: 'integration/plan_m3',
        worktreePath: '/state/worktrees/ws_m3/int',
        status: 'active',
        createdAt: '2026-12-05T00:00:01.000Z',
        cleanedAt: null,
      },
      subtaskWorktrees: [],
    };

    const makeDiff = (
      scope: ScopedDiffResponse['scope'],
      fileDecision: 'kept' | 'reverted' | null = null,
      hunkDecision: 'kept' | 'reverted' | null = null,
      planStatus: ExecutionPlan['status'] | null = 'ready_to_merge',
    ): ScopedDiffResponse => ({
      workspaceId: 'ws_m3',
      workspaceKind: 'git',
      scope,
      scopeLabel: scope,
      totalAdditions: 2,
      totalDeletions: 1,
      files: [
        {
          filePath: 'src/index.ts',
          status: 'modified',
          oldPath: null,
          additions: 2,
          deletions: 1,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          fileDecision,
          hunks: [
            {
              hunkKey: 'hk_1',
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 3,
              header: '@@ -1,2 +1,3 @@',
              decision: hunkDecision,
              lines: [
                { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'const a = 1;' },
                { kind: 'remove', oldLineNo: 2, newLineNo: null, content: 'const b = 2;' },
                { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'const b = 3;' },
              ],
            },
          ],
        },
      ],
      generatedAt: '2026-12-05T00:00:00.000Z',
      targetPath: '/docs/m3',
      availableRoleCodes: ['BE'],
      activePlanId: 'plan_m3',
      planStatus,
      targetBranch: 'main',
      canApply: planStatus === 'ready_to_merge',
      snapshotId: null,
      truncated: false,
    });

    let worktreeActiveCount = 2;
    const worktreesPayload = (): WorkspaceWorktreesResponse => ({
      workspaceId: 'ws_m3',
      maxSlots: 15,
      activeCount: worktreeActiveCount,
      worktreeInclude: ['.env'],
      snapshots: [
        {
          id: 'snap_1',
          workspaceId: 'ws_m3',
          planId: 'plan_m3',
          channelId: null,
          worktreePath: '/state/worktrees/ws_m3/snap_1',
          baseCommit: '1111111',
          headCommit: '2222222',
          snapshotRef: 'refs/delegate/snapshots/snap_1',
          branchName: 'integration/plan_m3',
          state: worktreeActiveCount > 2 ? 'active' : 'pruned',
          lastUsedAt: '2026-12-05T00:00:00.000Z',
          createdAt: '2026-12-05T00:00:00.000Z',
          protected: false,
          protectedReason: null,
          roleTag: 'BE',
          changedFilesCount: 1,
        },
      ],
    });

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m3',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        apiCalls.push({ method, url, body });

        if (url.includes('/api/workspaces/ws_m3/diff/decision')) {
          const b = body as { decision: 'kept' | null; hunkKey?: string };
          const res: DiffDecisionResponse = {
            workspaceId: 'ws_m3',
            mark: b.decision
              ? {
                  id: 'mark_1',
                  workspaceId: 'ws_m3',
                  diffScope: 'last_turn',
                  filePath: 'src/index.ts',
                  hunkKey: b.hunkKey ?? '__file__',
                  decision: 'kept',
                  undoPayloadJson: null,
                  updatedAt: '2026-12-05T00:00:00.000Z',
                }
              : null,
            cleared: b.decision === null,
            diff: makeDiff('last_turn', b.decision, null),
          };
          return makeMockResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_m3/diff/revert')) {
          const res: DiffRevertResponse = {
            workspaceId: 'ws_m3',
            mark: {
              id: 'mark_rev',
              workspaceId: 'ws_m3',
              diffScope: 'last_turn',
              filePath: 'src/index.ts',
              hunkKey: 'hk_1',
              decision: 'reverted',
              undoPayloadJson: '{"mode":"hunk"}',
              updatedAt: '2026-12-05T00:00:00.000Z',
            },
            revertedPaths: ['src/index.ts'],
            diff: makeDiff('last_turn', null, 'reverted'),
          };
          return makeMockResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_m3/diff/undo')) {
          const res: DiffUndoResponse = {
            workspaceId: 'ws_m3',
            clearedMarkId: 'mark_rev',
            restoredPaths: ['src/index.ts'],
            diff: makeDiff('last_turn', null, null),
          };
          return makeMockResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_m3/diff')) {
          const parsed = new URL(url);
          const scope = (parsed.searchParams.get('scope') ?? 'last_turn') as ScopedDiffResponse['scope'];
          const snapshotId = parsed.searchParams.get('snapshotId');
          return makeMockResponse(200, {
            ...makeDiff(scope),
            snapshotId,
          });
        }
        if (url.endsWith('/api/workspaces/ws_m3/apply')) {
          const b = body as { mode?: WorkspaceApplyResponse['mode'] };
          if (b.mode === 'create_pr') {
            const res: WorkspaceApplyResponse = {
              workspaceId: 'ws_m3',
              mode: 'create_pr',
              applied: true,
              prUrl: 'https://github.com/org/repo/pull/77',
              prNumber: 77,
              cleanedWorktreePaths: [],
              diff: makeDiff('last_turn', null, null, 'ready_to_merge'),
            };
            return makeMockResponse(200, res);
          }
          const res: WorkspaceApplyResponse = {
            workspaceId: 'ws_m3',
            mode: b.mode ?? 'merge_commit',
            applied: true,
            mergedCommit: 'abc9999',
            targetBranch: 'main',
            cleanedWorktreePaths: ['/state/worktrees/ws_m3/int'],
            diff: makeDiff('last_turn', null, null, 'merged'),
          };
          return makeMockResponse(200, res);
        }
        if (url.endsWith('/api/workspaces/ws_m3/git-init')) {
          const res: SilentGitInitResponse = {
            workspace: gitWs,
            initialCommit: '0000111',
            defaultBranch: 'main',
          };
          return makeMockResponse(200, res);
        }
        if (url.endsWith('/api/workspaces/ws_m3/worktrees/snap_1/restore')) {
          worktreeActiveCount = 3;
          const res: RestoreWorktreeSnapshotResponse = {
            workspaceId: 'ws_m3',
            snapshot: {
              id: 'snap_1',
              workspaceId: 'ws_m3',
              planId: 'plan_m3',
              channelId: null,
              worktreePath: '/state/worktrees/restored/ws_m3/snap_1',
              baseCommit: '1111111',
              headCommit: '2222222',
              snapshotRef: 'refs/delegate/snapshots/snap_1',
              branchName: 'integration/plan_m3',
              state: 'active',
              lastUsedAt: '2026-12-05T00:01:00.000Z',
              createdAt: '2026-12-05T00:00:00.000Z',
            },
            worktreePath: '/state/worktrees/restored/ws_m3/snap_1',
            activeCount: 3,
          };
          return makeMockResponse(200, res);
        }
        if (url.endsWith('/api/workspaces/ws_m3/worktrees')) {
          return makeMockResponse(200, worktreesPayload());
        }
        return makeMockResponse(200, {});
      },
    });

    let onAppliedHook: ((res: WorkspaceApplyResponse, req?: unknown) => void) | undefined;
    const planStore = createPlanStore({ getApiClient: () => api });
    planStore.setState({
      plansByWorkspace: { ws_m3: [activePlan] },
      selectedPlanId: 'plan_m3',
      planDetailsById: { plan_m3: planDetail },
    });

    const appStore = createAppStore({
      getApiClient: () => api,
      onWorkspaceApplied: (res, req) => {
        onAppliedHook?.(res, req);
        planStore.getState().syncAfterWorkspaceApply(res, req);
      },
    });
    appStore.setState({
      workspaces: [folderWs],
      selectedWorkspaceId: 'ws_m3',
      diffPaneCollapsed: true,
      diffPaneExplicitlyCollapsed: false,
    });

    // 1. silentGitInit upgrades folder -> git, purges stale scoped diffs, and loads worktrees
    await appStore.getState().loadWorkspaceDiff('ws_m3', { scope: 'last_turn', statOnly: true });
    assert.ok(apiCalls.some((c) => c.url.includes('/api/workspaces/ws_m3/diff?scope=last_turn&statOnly=true')));
    assert.ok(appStore.getState().scopedDiffsByKey[makeScopedDiffKey('ws_m3', 'last_turn')]);

    const initRes = await appStore.getState().silentGitInit('ws_m3', { defaultBranch: 'main' });
    assert.equal(initRes.workspace.kind, 'git');
    assert.equal(appStore.getState().workspaces[0]?.kind, 'git');
    assert.equal(appStore.getState().scopedDiffsByKey[makeScopedDiffKey('ws_m3', 'last_turn')], undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(appStore.getState().worktreesByWorkspace['ws_m3']?.activeCount, 2);

    // 2. loadWorkspaceDiff with snapshotId sets activeDiffSnapshotId; setActiveDiffScope clears it
    await appStore.getState().loadWorkspaceDiff('ws_m3', {
      scope: 'working_tree',
      snapshotId: 'snap_1',
    });
    assert.equal(appStore.getState().activeDiffScope, 'working_tree');
    assert.equal(appStore.getState().activeDiffSnapshotId, 'snap_1');

    appStore.getState().setActiveDiffScope('last_turn');
    assert.equal(appStore.getState().activeDiffScope, 'last_turn');
    assert.equal(appStore.getState().activeDiffSnapshotId, null);

    appStore.getState().setDiffViewMode('split');
    assert.equal(appStore.getState().diffViewMode, 'split');

    // 3. markDiffDecision, revertDiff, undoDiff
    await appStore.getState().markDiffDecision('ws_m3', {
      diffScope: 'last_turn',
      filePath: 'src/index.ts',
      decision: 'kept',
    });
    assert.equal(
      appStore.getState().scopedDiffsByKey[makeScopedDiffKey('ws_m3', 'last_turn')]?.files[0]?.fileDecision,
      'kept',
    );

    await appStore.getState().revertDiff('ws_m3', {
      diffScope: 'last_turn',
      filePath: 'src/index.ts',
      hunkKey: 'hk_1',
    });
    assert.equal(
      appStore.getState().scopedDiffsByKey[makeScopedDiffKey('ws_m3', 'last_turn')]?.files[0]?.hunks[0]?.decision,
      'reverted',
    );

    await appStore.getState().undoDiff('ws_m3', {
      diffScope: 'last_turn',
      filePath: 'src/index.ts',
      hunkKey: 'hk_1',
    });
    assert.equal(
      appStore.getState().scopedDiffsByKey[makeScopedDiffKey('ws_m3', 'last_turn')]?.files[0]?.hunks[0]?.decision,
      null,
    );

    // 4. applyWorkspace (create_pr then merge_commit) syncs planStore immediately
    const prRes = await appStore.getState().applyWorkspace('ws_m3', {
      mode: 'create_pr',
      planId: 'plan_m3',
      prTitle: 'M3 PR',
      baseBranch: 'main',
    });
    assert.equal(prRes.prNumber, 77);
    assert.equal(
      planStore.getState().planDetailsById['plan_m3']?.plan.prUrl,
      'https://github.com/org/repo/pull/77',
    );

    let appliedCalled = 0;
    onAppliedHook = () => {
      appliedCalled += 1;
    };
    await appStore.getState().applyWorkspace('ws_m3', {
      mode: 'merge_commit',
      planId: 'plan_m3',
    });
    assert.equal(appliedCalled, 1);
    assert.equal(planStore.getState().plansByWorkspace['ws_m3']?.[0]?.status, 'merged');
    assert.equal(planStore.getState().plansByWorkspace['ws_m3']?.[0]?.integrationWorktreePath, null);

    // 5. Worktree GC modal + restoreWorktreeSnapshot
    appStore.getState().setWorktreeGcOpen(true);
    assert.equal(appStore.getState().worktreeGcOpen, true);
    const restored = await appStore.getState().restoreWorktreeSnapshot('ws_m3', 'snap_1');
    assert.equal(restored.activeCount, 3);
    assert.equal(appStore.getState().worktreesByWorkspace['ws_m3']?.activeCount, 3);

    // 6. WS events: workspace.files_changed & worktree.snapshot_updated
    appStore.getState().handleDomainEvent(
      makeEnvelope(50, 'workspace.files_changed', {
        workspaceId: 'ws_m3',
        channelId: 'ch_m3',
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(appStore.getState().diffPaneCollapsed, false);

    // Explicit collapse prevents auto-expand on subsequent workspace.files_changed
    appStore.getState().setDiffPaneCollapsed(true, { explicit: true });
    appStore.getState().handleDomainEvent(
      makeEnvelope(51, 'workspace.files_changed', {
        workspaceId: 'ws_m3',
        channelId: 'ch_m3',
      }),
    );
    assert.equal(appStore.getState().diffPaneCollapsed, true);

    appStore.getState().handleDomainEvent(
      makeEnvelope(52, 'worktree.snapshot_updated', {
        workspaceId: 'ws_m3',
        snapshotId: 'snap_1',
        state: 'pruned',
        activeCount: 1,
      }),
    );
    assert.equal(appStore.getState().worktreesByWorkspace['ws_m3']?.activeCount, 1);
    assert.equal(appStore.getState().worktreesByWorkspace['ws_m3']?.snapshots[0]?.state, 'pruned');
  });

  it('M4 ApiClient 8 native-session methods, createNativeSessionStore debounce/race-guards/reset, and appStore native_session.indexed WS refresh', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];

    const makeSession = (
      id: string,
      overrides?: Partial<NativeSessionSummary>,
    ): NativeSessionSummary => ({
      id,
      source: 'codex',
      nativeSessionId: `native_${id}`,
      title: `Session ${id}`,
      cwd: 'D:\\repo\\app',
      projectName: 'app',
      branch: 'main',
      model: 'gpt-5.3-codex',
      turnCount: 4,
      endReason: 'completed',
      supportsNativeResume: true,
      resumeDisabledReason: null,
      transcriptExcerpt: 'excerpt',
      filePath: `C:\\Users\\dev\\.codex\\sessions\\${id}.jsonl.zst`,
      fileMtimeMs: 1700000000000,
      indexedAt: '2026-12-05T10:00:00.000Z',
      storageKind: 'jsonl_zst',
      resumeCommandHint: `codex exec resume native_${id}`,
      hasEncryptedReasoning: false,
      compactionFilteredCount: 0,
      hasBranching: false,
      ...overrides,
    });

    const s1 = makeSession('ns_1');
    const s2 = makeSession('ns_2', {
      source: 'pi',
      hasBranching: true,
      storageKind: 'tree_jsonl',
      resumeCommandHint: 'pi --session <cloned>',
    });

    const deferredListResolvers: Array<(res: ListNativeSessionsResponse) => void> = [];
    const deferredTranscriptResolvers: Array<
      (res: GetNativeSessionTranscriptResponse) => void
    > = [];
    let deferListCalls = false;
    let deferTranscriptCalls = false;
    let listCallCount = 0;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m4',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        apiCalls.push({ method, url, body });

        if (url.includes('/api/native-sessions/reindex') && method === 'POST') {
          const res: ReindexNativeSessionsResponse = {
            upsertedCount: 2,
            skippedCount: 1,
            removedCount: 0,
            totalIndexed: 2,
            bySource: {
              'claude-code': { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
              codex: { discovered: 2, upserted: 1, skipped: 1, removed: 0 },
              opencode: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
              pi: { discovered: 1, upserted: 1, skipped: 0, removed: 0 },
              cursor: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
              antigravity: { discovered: 0, upserted: 0, skipped: 0, removed: 0 },
            },
            diagnostics: [],
            scannedAt: '2026-12-05T10:05:00.000Z',
          };
          return makeMockResponse(200, res);
        }

        if (url.includes('/api/native-sessions/scan-roots') && method === 'GET') {
          const cfg: NativeSessionScanRootsConfig = {
            includeDefaultWindowsRoots: true,
            extraRoots: ['D:\\extra\\.claude'],
          };
          return makeMockResponse(200, cfg);
        }

        if (url.includes('/api/native-sessions/scan-roots') && method === 'PUT') {
          const input = body as NativeSessionScanRootsConfig;
          return makeMockResponse(200, input);
        }

        if (url.includes('/transcript')) {
          if (deferTranscriptCalls) {
            return new Promise<Response>((resolve) => {
              deferredTranscriptResolvers.push((payload) => {
                resolve(makeMockResponse(200, payload));
              });
            });
          }
          const res: GetNativeSessionTranscriptResponse = {
            session: s2,
            branches: [
              { branchId: 'main', label: 'main', leafNodeId: 'n2', nodeCount: 2, isDefault: true },
              {
                branchId: 'alt',
                label: '分支 2',
                leafNodeId: 'n3',
                nodeCount: 2,
                isDefault: false,
              },
            ],
            activeBranchId: 'main',
            nodes: [
              {
                nodeId: 'n1',
                parentNodeId: null,
                role: 'user',
                text: 'Inspect auth flow',
                toolName: null,
                toolCategory: null,
                timestamp: '2026-12-05T10:00:00.000Z',
                isBranchHead: false,
                redactedZdr: false,
                interrupted: false,
              },
            ],
            redactedZdrCount: 0,
            compactionFilteredCount: 0,
            warnings: [],
          };
          return makeMockResponse(200, res);
        }

        if (url.includes('/briefing')) {
          return makeMockResponse(200, {
            briefing: {
              sourceSessionId: 'ns_1',
              source: 'codex',
              title: 'Session ns_1',
              goalSummary: 'Fix auth bug',
              modifiedFiles: ['src/auth.ts'],
              inspectedFiles: ['src/index.ts'],
              keyConclusions: ['Fixed token check'],
              stopReason: 'completed',
              stopReasonDetail: null,
              gitStatusHint: 'M src/auth.ts',
              byteLength: 2300,
              markdown: '# 跨工具会话交接简报\n' + 'x'.repeat(2260),
              generatedAt: '2026-12-05T10:06:00.000Z',
            },
          });
        }

        if (url.includes('/fork') && method === 'POST') {
          const res: ForkNativeSessionResponse = {
            sourceSessionId: 'ns_1',
            source: 'codex',
            channel: {
              id: 'ch_forked',
              workspaceId: 'ws_1',
              type: 'planner',
              title: 'Fork: Session ns_1',
              pinned: false,
              activeScenarioId: null,
              isolationMode: 'worktree',
              rfcRule: 'debate',
              defaultRoleId: 'ag_exec',
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: null,
              activePlanId: null,
              createdAt: '2026-12-05T10:07:00.000Z',
              updatedAt: '2026-12-05T10:07:00.000Z',
            },
            targetCwd: 'D:\\worktrees\\direct_ch_forked',
            isolationMode: 'worktree',
            adapterId: 'codex',
            forkedNativeSessionId: 'native_ns_1_forked',
            resumeCommand: 'codex exec resume native_ns_1',
            launchedExternalApp: false,
            runTriggered: false,
            runId: null,
          };
          return makeMockResponse(200, res);
        }

        if (url.includes('/handoff') && method === 'POST') {
          const res: HandoffNativeSessionResponse = {
            channel: {
              id: 'ch_handoff',
              workspaceId: 'ws_1',
              type: 'planner',
              title: 'Handoff: Session ns_1',
              pinned: false,
              activeScenarioId: null,
              isolationMode: 'worktree',
              rfcRule: 'debate',
              defaultRoleId: 'ag_planner',
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: 'ag_planner',
              activePlanId: null,
              createdAt: '2026-12-05T10:08:00.000Z',
              updatedAt: '2026-12-05T10:08:00.000Z',
            },
            message: {
              id: 401,
              channelId: 'ch_handoff',
              senderType: 'user',
              senderAgentId: null,
              content: 'Briefing',
              metadata: {},
              createdAt: '2026-12-05T10:08:00.000Z',
            },
            briefing: {
              sourceSessionId: 'ns_1',
              source: 'codex',
              title: 'Session ns_1',
              goalSummary: 'Fix auth bug',
              modifiedFiles: ['src/auth.ts'],
              inspectedFiles: [],
              keyConclusions: [],
              stopReason: 'completed',
              stopReasonDetail: null,
              gitStatusHint: null,
              byteLength: 2400,
              markdown: '# Briefing',
              generatedAt: '2026-12-05T10:08:00.000Z',
            },
            runTriggered: true,
          };
          return makeMockResponse(200, res);
        }

        if (url.includes('/api/native-sessions') && method === 'GET') {
          listCallCount += 1;
          if (deferListCalls) {
            return new Promise<Response>((resolve) => {
              deferredListResolvers.push((payload) => {
                resolve(makeMockResponse(200, payload));
              });
            });
          }
          const res: ListNativeSessionsResponse = {
            sessions: [s1, s2],
            total: 2,
            bySourceCount: {
              'claude-code': 0,
              codex: 1,
              opencode: 0,
              pi: 1,
              cursor: 0,
              antigravity: 0,
            },
            ftsReady: true,
            lastScannedAt: '2026-12-05T10:05:00.000Z',
          };
          return makeMockResponse(200, res);
        }

        return makeMockResponse(200, {});
      },
    });

    // 1. Verify all 8 ApiClient M4 endpoints
    await api.listNativeSessions({
      q: '鉴权',
      source: 'codex',
      endReason: 'interrupted',
      limit: 25,
      offset: 5,
    });
    await api.reindexNativeSessions({ sources: ['codex'], fullRescan: true });
    await api.getNativeSessionTranscript('ns_2', { branchId: 'alt' });
    await api.getNativeSessionBriefing('ns_1', { targetWorkspaceId: 'ws_1', branchId: 'main' });
    await api.forkNativeSession('ns_1', { targetWorkspaceId: 'ws_1', isolationMode: 'worktree' });
    await api.handoffNativeSession('ns_1', {
      targetWorkspaceId: 'ws_1',
      autoSend: true,
    });
    await api.getNativeSessionScanRoots();
    await api.updateNativeSessionScanRoots({
      includeDefaultWindowsRoots: false,
      extraRoots: ['D:\\custom\\.pi'],
    });

    assert.ok(
      apiCalls.some(
        (c) =>
          c.method === 'GET' &&
          c.url.includes(
            '/api/native-sessions?q=%E9%89%B4%E6%9D%83&source=codex&endReason=interrupted&limit=25&offset=5',
          ),
      ),
    );
    assert.ok(
      apiCalls.some((c) => c.method === 'POST' && c.url.endsWith('/api/native-sessions/reindex')),
    );
    assert.ok(
      apiCalls.some(
        (c) =>
          c.method === 'GET' &&
          c.url.endsWith('/api/native-sessions/ns_2/transcript?branchId=alt'),
      ),
    );
    assert.ok(
      apiCalls.some(
        (c) =>
          c.method === 'GET' &&
          c.url.endsWith('/api/native-sessions/ns_1/briefing?targetWorkspaceId=ws_1&branchId=main'),
      ),
    );
    assert.ok(
      apiCalls.some((c) => c.method === 'POST' && c.url.endsWith('/api/native-sessions/ns_1/fork')),
    );
    assert.ok(
      apiCalls.some(
        (c) => c.method === 'POST' && c.url.endsWith('/api/native-sessions/ns_1/handoff'),
      ),
    );
    assert.ok(
      apiCalls.some(
        (c) => c.method === 'GET' && c.url.endsWith('/api/native-sessions/scan-roots'),
      ),
    );
    assert.ok(
      apiCalls.some(
        (c) => c.method === 'PUT' && c.url.endsWith('/api/native-sessions/scan-roots'),
      ),
    );

    // 2. Verify createNativeSessionStore search debounce, monotonic race guards, and reset()
    const store = createNativeSessionStore({
      getApiClient: () => api,
      searchDebounceMs: 25,
    });

    const callsBeforeSearch = listCallCount;
    store.getState().setSearchQuery('first');
    assert.equal(store.getState().searchQuery, 'first');
    store.getState().setSearchQuery('second');
    assert.equal(store.getState().searchQuery, 'second');
    assert.equal(listCallCount, callsBeforeSearch);

    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(listCallCount, callsBeforeSearch + 1);
    assert.ok(apiCalls[apiCalls.length - 1]?.url.includes('q=second'));

    // Monotonic listRequestSeq guard: out-of-order older response is discarded
    deferListCalls = true;
    const pListOld = store.getState().loadSessions({ q: 'stale_query' });
    const pListNew = store.getState().loadSessions({ q: 'fresh_query' });
    assert.equal(deferredListResolvers.length, 2);

    deferredListResolvers[1]?.({
      sessions: [s2],
      total: 1,
      bySourceCount: {
        'claude-code': 0,
        codex: 0,
        opencode: 0,
        pi: 1,
        cursor: 0,
        antigravity: 0,
      },
      ftsReady: true,
      lastScannedAt: null,
    });
    await pListNew;
    assert.deepEqual(
      store.getState().sessions.map((s) => s.id),
      ['ns_2'],
    );

    deferredListResolvers[0]?.({
      sessions: [s1],
      total: 1,
      bySourceCount: {
        'claude-code': 0,
        codex: 1,
        opencode: 0,
        pi: 0,
        cursor: 0,
        antigravity: 0,
      },
      ftsReady: true,
      lastScannedAt: null,
    });
    const staleResult = await pListOld;
    assert.equal(staleResult, null);
    assert.deepEqual(
      store.getState().sessions.map((s) => s.id),
      ['ns_2'],
    );
    deferListCalls = false;

    // Monotonic transcriptRequestSeq guard: out-of-order older branch transcript is discarded
    deferTranscriptCalls = true;
    const pTrOld = store.getState().selectSession('ns_2', 'main');
    const pTrNew = store.getState().selectSession('ns_2', 'alt');
    assert.equal(deferredTranscriptResolvers.length, 2);

    deferredTranscriptResolvers[1]?.({
      session: s2,
      branches: [
        { branchId: 'main', label: 'main', leafNodeId: 'n2', nodeCount: 1, isDefault: true },
        { branchId: 'alt', label: '分支 2', leafNodeId: 'n3', nodeCount: 1, isDefault: false },
      ],
      activeBranchId: 'alt',
      nodes: [
        {
          nodeId: 'n3',
          parentNodeId: null,
          role: 'assistant',
          text: 'Fresh alt branch',
          toolName: null,
          toolCategory: null,
          timestamp: null,
          isBranchHead: true,
          redactedZdr: false,
          interrupted: false,
        },
      ],
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings: [],
    });
    await pTrNew;
    assert.equal(store.getState().selectedBranchBySessionId['ns_2'], 'alt');
    assert.ok(store.getState().transcriptsByKey[makeTranscriptKey('ns_2', 'alt')]);

    deferredTranscriptResolvers[0]?.({
      session: s2,
      branches: [],
      activeBranchId: 'main',
      nodes: [],
      redactedZdrCount: 0,
      compactionFilteredCount: 0,
      warnings: [],
    });
    const staleTr = await pTrOld;
    assert.equal(staleTr, null);
    assert.equal(store.getState().transcriptsByKey[makeTranscriptKey('ns_2', 'main')], undefined);
    deferTranscriptCalls = false;

    // loadBriefing, scanRoots, and reset() canceling pending debounce timer
    await store.getState().loadBriefing('ns_1', 'ws_1', 'main');
    assert.ok(store.getState().briefingsByKey[makeBriefingKey('ns_1', 'ws_1', 'main')]);
    await store.getState().loadScanRoots();
    assert.deepEqual(store.getState().scanRootsConfig?.extraRoots, ['D:\\extra\\.claude']);

    const callsBeforeReset = listCallCount;
    store.getState().setSearchQuery('cancelled_by_reset');
    store.getState().reset();
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(listCallCount, callsBeforeReset);
    assert.equal(store.getState().searchQuery, '');
    assert.equal(store.getState().sessions.length, 0);

    // 3. Verify appStore native_session.indexed WS event handling (stale-mark vs immediate refresh)
    let indexedRefreshCount = 0;
    const appStore = createAppStore({
      getApiClient: () => api,
      onNativeSessionsIndexed: () => {
        indexedRefreshCount += 1;
      },
    });

    // When activeView !== 'sessions', event marks stale without immediate refresh
    assert.equal(appStore.getState().activeView, 'workspaces');
    appStore.getState().handleDomainEvent(
      makeEnvelope(60, 'native_session.indexed', {
        source: 'codex',
        upsertedCount: 2,
        removedCount: 0,
      }),
    );
    assert.equal(indexedRefreshCount, 0);

    // Switching into 'sessions' triggers the deferred refresh once
    appStore.getState().setActiveView('sessions');
    assert.equal(indexedRefreshCount, 1);

    // Re-entering 'sessions' when not stale does not redundantly trigger
    appStore.getState().setActiveView('workspaces');
    appStore.getState().setActiveView('sessions');
    assert.equal(indexedRefreshCount, 1);

    // While activeView === 'sessions', native_session.indexed refreshes immediately
    appStore.getState().handleDomainEvent(
      makeEnvelope(61, 'native_session.indexed', {
        source: 'pi',
        upsertedCount: 1,
        removedCount: 0,
      }),
    );
    assert.equal(indexedRefreshCount, 2);

    // Verify shared useAppStore -> useNativeSessionStore integration
    useAppStore.getState().reset();
    useNativeSessionStore.getState().reset();
    setSharedApiClient(api);
    useAppStore.getState().setActiveView('sessions');
    const callsBeforeSharedWs = listCallCount;
    useAppStore.getState().handleDomainEvent(
      makeEnvelope(62, 'native_session.indexed', {
        source: 'codex',
        upsertedCount: 1,
        removedCount: 0,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(listCallCount, callsBeforeSharedWs + 1);
    assert.equal(useNativeSessionStore.getState().sessions.length, 2);
    useNativeSessionStore.getState().reset();
    useAppStore.getState().reset();
    setSharedApiClient(null);
  });

  it('AD-04, AD-22, AD-28 (W03): reconciles stale runs on daemonInstanceId change, isolates per-channel drafts, and falls back to sibling channel on delete', async () => {
    let instanceId = 'inst_old';
    let serverActiveRuns = 0;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m4_store',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/health')) {
          return makeMockResponse(200, {
            ok: true,
            status: 'ok',
            version: '0.1.0',
            pid: 999,
            uptimeMs: 1000,
            sqliteWal: true,
            supervisorBackend: 'node',
            latestSeqId: 12,
            daemonInstanceId: instanceId,
          });
        }
        if (url.startsWith('http://127.0.0.1:4123/api/runtime/status')) {
          return makeMockResponse(200, {
            activeRuns: serverActiveRuns,
            globalMaxParallel: 4,
            perAdapterActive: {},
            codexQuota: null,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
            latestSeqId: 12,
          });
        }
        if (url.endsWith('/api/workspaces/ws_w03/channels')) {
          return makeMockResponse(200, { channels: [] });
        }
        if (url.endsWith('/api/channels/ch_1') && method === 'DELETE') {
          return makeMockResponse(200, { id: 'ch_1', deleted: true });
        }
        if (url.endsWith('/api/channels/ch_2') && method === 'DELETE') {
          return makeMockResponse(200, { id: 'ch_2', deleted: true });
        }
        if (url.endsWith('/api/channels/ch_3') && method === 'DELETE') {
          return makeMockResponse(200, { id: 'ch_3', deleted: true });
        }
        if (url.endsWith('/api/channels/ch_2')) {
          return makeMockResponse(200, {
            channel: makePlannerChannel('ch_2', 'ws_w03', 'Second'),
            members: [],
            sessions: [],
          });
        }
        if (url.includes('/api/channels/ch_2/messages')) {
          return makeMockResponse(200, { messages: [] });
        }
        return makeMockResponse(200, {});
      },
    });

    function makePlannerChannel(id: string, workspaceId: string, title: string): Channel {
      return {
        id,
        workspaceId,
        type: 'planner',
        title,
        pinned: false,
        activeScenarioId: null,
        isolationMode: 'worktree',
        rfcRule: 'debate',
        defaultRoleId: null,
        sessionModelOverride: null,
        sessionEffortOverride: null,
        autoApprovePlans: false,
        plannerAgentId: null,
        activePlanId: null,
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      };
    }

    const chatStore = createChatStore({ getApiClient: () => api });
    const appStore = createAppStore({
      getApiClient: () => api,
      onDaemonReconnected: (info) => chatStore.getState().reconcileAfterDaemonReconnect(info),
    });

    // AD-22: Per-channel draft isolation
    chatStore.getState().setChannelDraft('ch_1', 'Draft for ch_1');
    chatStore.getState().setChannelDraft('ch_2', 'Draft for ch_2');
    assert.equal(chatStore.getState().draftByChannelId['ch_1'], 'Draft for ch_1');
    assert.equal(chatStore.getState().draftByChannelId['ch_2'], 'Draft for ch_2');
    chatStore.getState().clearChannelDraft('ch_1');
    assert.equal(chatStore.getState().draftByChannelId['ch_1'], undefined);
    assert.equal(chatStore.getState().draftByChannelId['ch_2'], 'Draft for ch_2');

    // AD-28 (W03): Sibling fallback on deleteChannel & channel.deleted
    chatStore.setState({
      channelsByWorkspace: {
        ws_w03: [
          makePlannerChannel('ch_1', 'ws_w03', 'First'),
          makePlannerChannel('ch_2', 'ws_w03', 'Second'),
          makePlannerChannel('ch_3', 'ws_w03', 'Third'),
        ],
      },
      selectedChannelId: 'ch_1',
    });
    await chatStore.getState().deleteChannel('ch_1');
    assert.equal(chatStore.getState().selectedChannelId, 'ch_2');

    chatStore.getState().handleDomainEvent(
      makeEnvelope(20, 'channel.deleted', { channelId: 'ch_2', workspaceId: 'ws_w03' }),
    );
    assert.equal(chatStore.getState().selectedChannelId, 'ch_3');

    await chatStore.getState().deleteChannel('ch_3');
    assert.equal(chatStore.getState().selectedChannelId, null);

    // AD-04: Reconcile hanging prior-channel runs on daemonInstanceId change via WS reconnect
    await appStore.getState().loginWithToken('tok_m4_store');
    appStore.setState({ selectedWorkspaceId: 'ws_w03' });
    appStore.getState().setWsStatus('LIVE', 12);
    await new Promise((r) => setTimeout(r, 20));

    chatStore.setState({
      channelsByWorkspace: { ws_w03: [makePlannerChannel('ch_2', 'ws_w03', 'Second')] },
      selectedChannelId: 'ch_2',
      sendingMessage: true,
      activeRunIdsByChannel: { ch_2: ['run_hanging_1'] },
      liveStreamsByRunId: {
        run_hanging_1: {
          runId: 'run_hanging_1',
          sessionId: 'sess_1',
          channelId: 'ch_2',
          workspaceId: 'ws_w03',
          status: 'running',
          text: 'partial...',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-12-06T00:00:00.000Z',
          finishedAt: null,
        },
      },
    });

    instanceId = 'inst_new_after_tray_restart';
    serverActiveRuns = 0;
    appStore.getState().setWsStatus('DISCONNECTED');
    appStore.getState().setWsStatus('REPLAYING', 12);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(chatStore.getState().sendingMessage, false);
    assert.deepEqual(chatStore.getState().activeRunIdsByChannel, {});
    assert.equal(chatStore.getState().liveStreamsByRunId['run_hanging_1']?.status, 'failed');
    assert.equal(
      chatStore.getState().liveStreamsByRunId['run_hanging_1']?.failureReason,
      'daemon_restarted',
    );
  });
});
