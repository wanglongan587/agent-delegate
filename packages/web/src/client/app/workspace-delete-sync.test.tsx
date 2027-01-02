import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  EventEnvelope,
  ExecutionPlan,
  RequirementCard,
  Workspace,
} from '@agent-delegate/contracts';
import { ApiClientError } from '../shared/api/api-types.js';
import { createTestDaemonClient } from '../shared/api/test-daemon-client.js';
import {
  createAppStore,
  dispatchDomainEvent,
  setSharedApiClient,
  useAppStore,
} from '../shared/state/app-store.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useRoomCardsStore } from '../features/rfc-room/model.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useInboxStore } from './inbox/inbox-store.js';

function makeWorkspace(id: string, name: string, opts?: Partial<Workspace>): Workspace {
  return {
    id,
    name,
    kind: 'git',
    repoPath: `/repos/${name}`,
    defaultBranch: 'main',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: `/state/memories/${id}.md`,
    linkedRepoDocPaths: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...opts,
  };
}

function makeChannel(id: string, workspaceId: string, title: string): Channel {
  return {
    id,
    workspaceId,
    type: 'planner',
    title,
    pinned: false,
    isolationMode: 'local',
    plannerAgentId: 'ag_1',
    activePlanId: null,
    defaultRoleId: null,
    sessionAdapterOverride: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function makePlan(id: string, workspaceId: string, plannerChannelId: string): ExecutionPlan {
  return {
    id,
    workspaceId,
    plannerChannelId,
    requirementCardId: null,
    plannerAgentId: 'ag_1',
    title: `Plan ${id}`,
    summary: 'Summary',
    status: 'cancelled',
    targetBranch: 'main',
    baseRef: 'abc1234',
    baselineMode: 'clean_head',
    dirtySnapshotCommit: null,
    integrationBranch: null,
    integrationWorktreePath: null,
    deliverySummary: null,
    verificationNotes: null,
    verificationEvidence: null,
    clauseTraceMatrix: null,
    prUrl: null,
    prNumber: null,
    previousPlanId: null,
    approvedAt: null,
    mergedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function resetAllStores(): void {
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useReviewStore.getState().reset();
  useRoomCardsStore.getState().reset();
  useInboxStore.getState().reset();
  setSharedApiClient(null);
}

describe('Workspace deletion cross-store sync, inbox 404 guards & multi-tab race protection', () => {
  afterEach(() => {
    resetAllStores();
  });

  it('purges all dependent feature stores on workspace.deleted and remains idempotent on duplicate events', async () => {
    const ws1 = makeWorkspace('ws_1', 'alpha');
    const ws2 = makeWorkspace('ws_2', 'beta');
    const ch1 = makeChannel('ch_1', 'ws_1', 'Alpha Chat');
    const ch2 = makeChannel('ch_2', 'ws_2', 'Beta Chat');
    const plan2 = makePlan('plan_2', 'ws_2', 'ch_2');

    const api = createTestDaemonClient({
      deleteWorkspace: async (id) => ({ id, deleted: true }),
      listMessages: async () => ({ messages: [], hasMore: false }),
      listPermissions: async () => ({ requests: [] }),
      listWorkspaces: async () => ({ workspaces: [ws1] }),
      listChannels: async () => ({ channels: [ch1] }),
      listPlans: async () => ({ plans: [] }),
      getEvents: async () => ({ events: [], latestSeqId: 1 }),
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [ws1, ws2],
      selectedWorkspaceId: 'ws_2',
      workspaceMemories: {
        ws_1: {
          workspaceId: 'ws_1',
          filePath: '/m1.md',
          contentMarkdown: '# 1',
          syncedRepoDocPath: null,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        ws_2: {
          workspaceId: 'ws_2',
          filePath: '/m2.md',
          contentMarkdown: '# 2',
          syncedRepoDocPath: null,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      },
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1], ws_2: [ch2] },
      selectedChannelId: 'ch_2',
      draftByChannelId: { ch_1: 'keep', ch_2: 'drop' },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [], ws_2: [plan2] },
      selectedPlanId: 'plan_2',
    });
    useWorkbenchStore.setState({
      rootEntriesByScope: {
        'ws_1:ch_1': { files: [], dirs: [] },
        'ws_2:ch_2': { files: [], dirs: [] },
      },
    });
    useReviewStore.setState({
      open: true,
      workspaceId: 'ws_2',
      channelId: 'ch_2',
      planId: 'plan_2',
    });
    useRoomCardsStore.setState({
      cardsByChannelId: {
        ch_2: [
          {
            id: 'rc_2',
            workspaceId: 'ws_2',
            sourceGroupRoomId: 'ch_2',
            targetPlannerChannelId: null,
            sourceMessageIds: [],
            title: 'Card',
            backgroundGoal: 'Goal',
            agreedDecisions: [],
            excludedScope: [],
            unresolved: [],
            relatedCodePaths: [],
            status: 'draft',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          } satisfies RequirementCard,
        ],
      },
    });

    await useAppStore.getState().deleteWorkspace('ws_2');

    assert.deepEqual(
      useAppStore.getState().workspaces.map((w) => w.id),
      ['ws_1'],
    );
    assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_1');
    assert.equal(useAppStore.getState().workspaceMemories['ws_2'], undefined);
    assert.ok(useAppStore.getState().workspaceMemories['ws_1']);
    assert.equal(useChatStore.getState().channelsByWorkspace['ws_2'], undefined);
    assert.equal(useChatStore.getState().selectedChannelId, 'ch_1');
    assert.equal(useChatStore.getState().draftByChannelId['ch_2'], undefined);
    assert.equal(useChatStore.getState().draftByChannelId['ch_1'], 'keep');
    assert.equal(usePlanStore.getState().plansByWorkspace['ws_2'], undefined);
    assert.equal(usePlanStore.getState().selectedPlanId, null);
    assert.equal(useWorkbenchStore.getState().rootEntriesByScope['ws_2:ch_2'], undefined);
    assert.ok('ws_1:ch_1' in useWorkbenchStore.getState().rootEntriesByScope);
    assert.equal(useReviewStore.getState().open, false);
    assert.equal(useRoomCardsStore.getState().cardsByChannelId['ch_2'], undefined);

    const dupEvent: EventEnvelope = {
      seq_id: 99,
      event_type: 'workspace.deleted',
      workspace_id: 'ws_2',
      channel_id: null,
      run_id: null,
      created_at: '2026-12-01T00:01:00.000Z',
      payload: { workspaceId: 'ws_2' },
    };
    dispatchDomainEvent(dupEvent);
    assert.deepEqual(
      useAppStore.getState().workspaces.map((w) => w.id),
      ['ws_1'],
    );
  });

  it('skips lessons fetch and ignores 404 WORKSPACE_NOT_FOUND when a workspace is deleted mid-flight during inbox refresh', async () => {
    const ws1 = makeWorkspace('ws_1', 'alpha');
    const ws2 = makeWorkspace('ws_2', 'beta');
    const lessonsCalledFor: string[] = [];
    let releaseListChannels: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseListChannels = resolve;
    });

    const api = createTestDaemonClient({
      deleteWorkspace: async (id) => ({ id, deleted: true }),
      listChannels: async (wsId) => {
        if (wsId === 'ws_2') {
          await gate;
          throw new ApiClientError(404, 'WORKSPACE_NOT_FOUND', 'Workspace deleted');
        }
        return { channels: [] };
      },
      listPlans: async () => ({ plans: [] }),
      listPermissions: async () => ({ requests: [] }),
      getEvents: async () => ({ events: [], latestSeqId: 1 }),
      getRuntimeStatus: async () => ({
        activeRuns: 0,
        globalMaxParallel: 4,
        perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0, antigravity: 0 },
        codexQuota: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
        latestSeqId: 1,
        activePlanRuns: 0,
      }),
      listWorkspaceLessons: async (wsId) => {
        lessonsCalledFor.push(wsId);
        return {
          workspaceId: wsId,
          lessons: [],
          counts: { observed: 0, promotionReady: 0, hardened: 0, dismissed: 0 },
        };
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [ws1, ws2],
      selectedWorkspaceId: 'ws_1',
    });

    const refreshPromise = useInboxStore.getState().refresh();
    await useAppStore.getState().deleteWorkspace('ws_2');
    releaseListChannels();
    await refreshPromise;

    assert.deepEqual(lessonsCalledFor, ['ws_1']);
    assert.equal(useInboxStore.getState().error, null);
  });

  it('ignores 404 PLAN_NOT_FOUND from in-flight getPlan/getPlanReviewState/getPlanDiff during inbox refresh when a workspace is deleted concurrently', async () => {
    const ws1 = makeWorkspace('ws_1', 'alpha');
    const ws2 = makeWorkspace('ws_2', 'beta');
    const readyPlan = {
      ...makePlan('plan_del_race', 'ws_2', 'ch_2'),
      status: 'ready_to_merge' as const,
    };
    let releaseGetPlan: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releaseGetPlan = resolve;
    });

    const api = createTestDaemonClient({
      deleteWorkspace: async (id) => ({ id, deleted: true }),
      listChannels: async () => ({ channels: [] }),
      listPlans: async (wsId) => ({ plans: wsId === 'ws_2' ? [readyPlan] : [] }),
      getPlan: async (planId) => {
        if (planId === 'plan_del_race') {
          await planGate;
          throw new ApiClientError(404, 'PLAN_NOT_FOUND', 'Plan cascade-deleted with workspace');
        }
        throw new Error(`unexpected plan ${planId}`);
      },
      getPlanReviewState: async () => {
        throw new ApiClientError(404, 'PLAN_NOT_FOUND', 'Plan gone');
      },
      getPlanDiff: async () => {
        throw new ApiClientError(404, 'PLAN_NOT_FOUND', 'Plan gone');
      },
      listPermissions: async () => ({ requests: [] }),
      getEvents: async () => ({ events: [], latestSeqId: 1 }),
      getRuntimeStatus: async () => ({
        activeRuns: 0,
        globalMaxParallel: 4,
        perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0, antigravity: 0 },
        codexQuota: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
        latestSeqId: 1,
        activePlanRuns: 0,
      }),
      listWorkspaceLessons: async (wsId) => ({
        workspaceId: wsId,
        lessons: [],
        counts: { observed: 0, promotionReady: 0, hardened: 0, dismissed: 0 },
      }),
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [ws1, ws2],
      selectedWorkspaceId: 'ws_1',
    });

    const refreshPromise = useInboxStore.getState().refresh();
    await new Promise((r) => setTimeout(r, 10));
    await useAppStore.getState().deleteWorkspace('ws_2');
    releaseGetPlan();
    await refreshPromise;

    assert.equal(useInboxStore.getState().error, null);
  });

  it('drops stale in-flight fetches after remote WS workspace.deleted, reconciles refreshWorkspaces, converges 404 delete, and isolates deletingWorkspaceIds per store', async () => {
    const ws1 = makeWorkspace('ws_1', 'alpha');
    const ws2 = makeWorkspace('ws_2', 'beta');
    const ch1 = makeChannel('ch_1', 'ws_1', 'Alpha');
    const ch2 = makeChannel('ch_2', 'ws_2', 'Beta');

    let releaseInFlightChannels: () => void = () => {};
    const chGate = new Promise<void>((resolve) => {
      releaseInFlightChannels = resolve;
    });
    let releaseInFlightPlans: () => void = () => {};
    const planGate = new Promise<void>((resolve) => {
      releaseInFlightPlans = resolve;
    });
    let releaseInFlightWorktrees: () => void = () => {};
    const wtGate = new Promise<void>((resolve) => {
      releaseInFlightWorktrees = resolve;
    });

    const api = createTestDaemonClient({
      deleteWorkspace: async () => {
        throw new ApiClientError(404, 'WORKSPACE_NOT_FOUND', 'Already deleted in another tab');
      },
      listChannels: async (wsId) => {
        if (wsId === 'ws_2') {
          await chGate;
          return { channels: [ch2] };
        }
        return { channels: [ch1] };
      },
      listPlans: async (wsId) => {
        if (wsId === 'ws_2') {
          await planGate;
          return { plans: [makePlan('plan_stale', 'ws_2', 'ch_2')] };
        }
        return { plans: [] };
      },
      listWorkspaceWorktrees: async (wsId) => {
        if (wsId === 'ws_2') {
          await wtGate;
        }
        return {
          workspaceId: wsId,
          maxSlots: 15,
          activeCount: 0,
          worktreeInclude: [],
          snapshots: [],
        };
      },
      listWorkspaces: async () => ({ workspaces: [ws1] }),
      listMessages: async () => ({ messages: [], hasMore: false }),
      listPermissions: async () => ({ requests: [] }),
      getEvents: async () => ({ events: [], latestSeqId: 1 }),
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [ws1, ws2],
      selectedWorkspaceId: 'ws_2',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1], ws_2: [ch2] },
      selectedChannelId: 'ch_2',
    });

    const inflightCh = useChatStore.getState().loadWorkspaceChannels('ws_2');
    const inflightPl = usePlanStore.getState().loadWorkspacePlans('ws_2');
    const inflightWt = useAppStore.getState().loadWorkspaceWorktrees('ws_2');

    dispatchDomainEvent({
      seq_id: 50,
      event_type: 'workspace.deleted',
      workspace_id: 'ws_2',
      channel_id: null,
      run_id: null,
      created_at: '2026-12-01T00:05:00.000Z',
      payload: { workspaceId: 'ws_2' },
    });

    assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_1');

    releaseInFlightChannels();
    releaseInFlightPlans();
    releaseInFlightWorktrees();
    await Promise.all([inflightCh, inflightPl, inflightWt]);

    assert.equal(useChatStore.getState().channelsByWorkspace['ws_2'], undefined);
    assert.equal(usePlanStore.getState().plansByWorkspace['ws_2'], undefined);
    assert.equal(useAppStore.getState().worktreesByWorkspace['ws_2'], undefined);

    const ws3 = makeWorkspace('ws_3', 'gamma');
    useAppStore.setState({ workspaces: [ws1, ws3], selectedWorkspaceId: 'ws_3' });
    await useAppStore.getState().refreshWorkspaces();
    assert.deepEqual(
      useAppStore.getState().workspaces.map((w) => w.id),
      ['ws_1'],
    );
    assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_1');

    await useAppStore.getState().deleteWorkspace('ws_1');
    assert.deepEqual(useAppStore.getState().workspaces, []);
    assert.equal(useAppStore.getState().selectedWorkspaceId, null);

    let releaseSlowDelete: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowDelete = resolve;
    });
    const storeA = createAppStore({
      getApiClient: () =>
        createTestDaemonClient({
          deleteWorkspace: async (id) => {
            await slowGate;
            return { id, deleted: true };
          },
        }),
      getWsClient: () =>
        ({ connect() {}, disconnect() {}, send() {}, getStatus: () => 'DISCONNECTED' }) as never,
    });
    const storeB = createAppStore({
      getApiClient: () => createTestDaemonClient({}),
      getWsClient: () =>
        ({ connect() {}, disconnect() {}, send() {}, getStatus: () => 'DISCONNECTED' }) as never,
    });
    storeA.setState({ workspaces: [ws1] });
    storeB.setState({ workspaces: [ws1] });
    const pendingA = storeA.getState().deleteWorkspace('ws_1');
    assert.equal(storeA.getState().isWorkspaceUnavailable('ws_1'), true);
    assert.equal(storeB.getState().isWorkspaceUnavailable('ws_1'), false);
    releaseSlowDelete();
    await pendingA;
    assert.equal(storeA.getState().deletingWorkspaceIds.length, 0);
    assert.equal(storeA.getState().isWorkspaceUnavailable('ws_1'), true);
    assert.equal(storeB.getState().isWorkspaceUnavailable('ws_1'), false);
  });
});
