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
  EventEnvelope,
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  RosterAgent,
  Skill,
  Subtask,
  SubtaskRun,
  Workspace,
  WorkspaceMemory,
} from '@agent-delegate/shared';
import { ApiClient, ApiClientError } from './client/lib/api-client.js';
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
import { createAppStore } from './client/stores/app-store.js';
import { createChatStore } from './client/stores/chat-store.js';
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
      repoPath: '/repo/alpha',
      defaultBranch: 'main',
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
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
      specialtySummary: 'System design',
      adapterId: 'claude-code',
      model: null,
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
