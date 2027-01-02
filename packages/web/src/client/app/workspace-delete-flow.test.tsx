import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Channel, ExecutionPlan, RequirementCard, Workspace } from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { ApiClientError } from '../shared/api/api-types.js';
import { createTestDaemonClient } from '../shared/api/test-daemon-client.js';
import { dispatchDomainEvent, setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useRoomCardsStore } from '../features/rfc-room/model.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { LeftSidebar } from './LeftSidebar.js';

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

interface MountedDom {
  readonly win: Window;
  readonly host: HTMLElement;
  cleanup(): Promise<void>;
}

async function mountSidebar(): Promise<MountedDom> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const g = globalThis as Record<string, unknown>;
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'Node',
    'Element',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const vals: unknown[] = [
    win,
    win.document,
    win.HTMLElement,
    win.Node,
    win.Element,
    win.Event,
    win.KeyboardEvent,
    win.MouseEvent,
    win.MouseEvent,
    true,
  ];
  const prev = keys.map((k, idx) => {
    const desc = Object.getOwnPropertyDescriptor(g, k);
    g[k] = vals[idx];
    return [k, desc] as const;
  });

  const { createRoot } = await import('react-dom/client');
  const host = win.document.body.appendChild(
    win.document.createElement('div'),
  ) as unknown as HTMLElement;
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(LeftSidebar));
  });

  return {
    win,
    host,
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.happyDOM.close();
      for (const [k, desc] of prev) {
        if (desc === undefined) {
          delete g[k];
        } else {
          Object.defineProperty(g, k, desc);
        }
      }
    },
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

describe('LeftSidebar delete workspace modal and interaction flow', () => {
  afterEach(() => {
    resetAllStores();
  });

  it('opens confirmation modal from workspace delete button, protects initial focus, closes on Esc/Cancel without API call, and deletes non-selected workspace with full cache cleanup', async () => {
    const ws1 = makeWorkspace('ws_1', 'alpha');
    const ws2 = makeWorkspace('ws_2', 'beta');
    const ch1 = makeChannel('ch_1', 'ws_1', 'Alpha Chat');
    const ch2 = makeChannel('ch_2', 'ws_2', 'Beta Chat');
    const plan2 = makePlan('plan_2', 'ws_2', 'ch_2');
    const deletedIds: string[] = [];

    const api = createTestDaemonClient({
      deleteWorkspace: async (id) => {
        deletedIds.push(id);
        return { id, deleted: true };
      },
      listPermissions: async () => ({ requests: [] }),
      listWorkspaces: async () => ({ workspaces: [ws1] }),
      listChannels: async () => ({ channels: [ch1] }),
      listPlans: async () => ({ plans: [] }),
      getEvents: async () => ({ events: [], latestSeqId: 1 }),
    });
    setSharedApiClient(api);

    const dom = await mountSidebar();
    try {
      await act(async () => {
        useAppStore.setState({
          authStatus: 'authenticated',
          initialDataLoaded: true,
          workspaces: [ws1, ws2],
          selectedWorkspaceId: 'ws_1',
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
          selectedChannelId: 'ch_1',
          draftByChannelId: { ch_1: 'keep', ch_2: 'drop' },
        });
        usePlanStore.setState({
          plansByWorkspace: { ws_1: [], ws_2: [plan2] },
          selectedPlanId: null,
        });
        useWorkbenchStore.setState({
          rootEntriesByScope: {
            'ws_1:ch_1': { files: [], dirs: [] },
            'ws_2:ch_2': { files: [], dirs: [] },
          },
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
      });

      const directDeleteBtn = dom.host.querySelector<HTMLButtonElement>(
        '[data-ws-delete-for="ws_2"]',
      );
      assert.ok(directDeleteBtn);
      await act(async () => {
        directDeleteBtn.click();
      });

      const modalBody = dom.host.querySelector('[data-testid="delete-workspace-modal-body"]');
      assert.ok(modalBody);
      assert.match(modalBody.textContent ?? '', /beta/);
      assert.match(modalBody.textContent ?? '', /不会删除本地磁盘/);

      const confirmBtnInitial = dom.host.querySelector<HTMLButtonElement>(
        '[data-testid="confirm-delete-workspace-btn"]',
      );
      assert.ok(confirmBtnInitial);
      assert.notEqual(dom.win.document.activeElement, confirmBtnInitial);

      const cancelBtn = dom.host.querySelector<HTMLButtonElement>(
        '[data-testid="cancel-delete-workspace-btn"]',
      );
      assert.ok(cancelBtn);
      await act(async () => {
        cancelBtn.click();
      });
      assert.equal(
        dom.host.querySelector('[data-testid="delete-workspace-modal-body"]') === null,
        true,
      );
      assert.deepEqual(deletedIds, []);

      await act(async () => {
        directDeleteBtn.click();
      });
      assert.equal(
        dom.host.querySelector('[data-testid="delete-workspace-modal-body"]') !== null,
        true,
      );
      await act(async () => {
        dom.win.document.dispatchEvent(
          new dom.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
      assert.equal(
        dom.host.querySelector('[data-testid="delete-workspace-modal-body"]') === null,
        true,
      );
      assert.deepEqual(deletedIds, []);

      await act(async () => {
        directDeleteBtn.click();
      });
      const confirmBtn = dom.host.querySelector<HTMLButtonElement>(
        '[data-testid="confirm-delete-workspace-btn"]',
      );
      assert.ok(confirmBtn);
      await act(async () => {
        confirmBtn.click();
      });

      assert.deepEqual(deletedIds, ['ws_2']);
      assert.equal(
        dom.host.querySelector('[data-testid="delete-workspace-modal-body"]') === null,
        true,
      );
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
      assert.equal(useWorkbenchStore.getState().rootEntriesByScope['ws_2:ch_2'], undefined);
      assert.ok('ws_1:ch_1' in useWorkbenchStore.getState().rootEntriesByScope);
      assert.equal(useRoomCardsStore.getState().cardsByChannelId['ch_2'], undefined);
    } finally {
      await dom.cleanup();
    }
  });

  it('shows inline 409 WORKSPACE_IN_USE error and preserves workspace state when deletion is blocked, then switches selection when deleting active workspace and handles last workspace', async () => {
    const ws1 = makeWorkspace('ws_1', 'alpha');
    const ws2 = makeWorkspace('ws_2', 'virtual-room', { kind: 'virtual', repoPath: null });
    const ch1 = makeChannel('ch_1', 'ws_1', 'Alpha Chat');
    const ch2 = makeChannel('ch_2', 'ws_2', 'Virtual Chat');
    let blockFirstDelete = true;

    const api = createTestDaemonClient({
      deleteWorkspace: async (id) => {
        if (id === 'ws_1' && blockFirstDelete) {
          throw new ApiClientError(409, 'WORKSPACE_IN_USE', 'Workspace has active plan', {
            planId: 'plan_active_1',
            status: 'running',
          });
        }
        return { id, deleted: true };
      },
      listMessages: async () => ({ messages: [], hasMore: false }),
      listPermissions: async () => ({ requests: [] }),
      listWorkspaces: async () => ({ workspaces: [...useAppStore.getState().workspaces] }),
      listChannels: async () => ({ channels: [] }),
      listPlans: async () => ({ plans: [] }),
      getEvents: async () => ({ events: [], latestSeqId: 1 }),
    });
    setSharedApiClient(api);

    const dom = await mountSidebar();
    try {
      await act(async () => {
        useAppStore.setState({
          authStatus: 'authenticated',
          initialDataLoaded: true,
          workspaces: [ws1, ws2],
          selectedWorkspaceId: 'ws_1',
        });
        useChatStore.setState({
          channelsByWorkspace: { ws_1: [ch1], ws_2: [ch2] },
          selectedChannelId: 'ch_1',
        });
        usePlanStore.setState({
          plansByWorkspace: { ws_1: [makePlan('plan_active_1', 'ws_1', 'ch_1')], ws_2: [] },
          selectedPlanId: 'plan_active_1',
        });
        useReviewStore.setState({
          open: true,
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          planId: 'plan_active_1',
        });
      });

      const del1 = dom.host.querySelector<HTMLButtonElement>('[data-ws-delete-for="ws_1"]');
      assert.ok(del1);
      await act(async () => {
        del1.click();
      });
      const confirm1 = dom.host.querySelector<HTMLButtonElement>(
        '[data-testid="confirm-delete-workspace-btn"]',
      );
      assert.ok(confirm1);
      await act(async () => {
        confirm1.click();
      });

      const errEl = dom.host.querySelector('[data-testid="delete-workspace-error"]');
      assert.ok(errEl);
      assert.match(errEl.textContent ?? '', /plan_active_1/);
      assert.equal(useAppStore.getState().workspaces.length, 2);
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_1');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_1');

      blockFirstDelete = false;
      await act(async () => {
        confirm1.click();
      });

      assert.equal(
        dom.host.querySelector('[data-testid="delete-workspace-modal-body"]') === null,
        true,
      );
      assert.deepEqual(
        useAppStore.getState().workspaces.map((w) => w.id),
        ['ws_2'],
      );
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_2');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_2');
      assert.equal(usePlanStore.getState().selectedPlanId, null);
      assert.equal(useReviewStore.getState().open, false);

      const del2 = dom.host.querySelector<HTMLButtonElement>('[data-ws-delete-for="ws_2"]');
      assert.ok(del2);
      await act(async () => {
        del2.click();
      });
      const body2 = dom.host.querySelector('[data-testid="delete-workspace-modal-body"]');
      assert.ok(body2);
      assert.match(body2.textContent ?? '', /自由空间/);
      const confirm2 = dom.host.querySelector<HTMLButtonElement>(
        '[data-testid="confirm-delete-workspace-btn"]',
      );
      assert.ok(confirm2);
      await act(async () => {
        confirm2.click();
      });

      assert.deepEqual(useAppStore.getState().workspaces, []);
      assert.equal(useAppStore.getState().selectedWorkspaceId, null);
      assert.equal(useChatStore.getState().selectedChannelId, null);
    } finally {
      await dom.cleanup();
    }
  });

  it('auto-closes an open delete modal when remote WS workspace.deleted arrives for that workspace', async () => {
    const ws1 = makeWorkspace('ws_1', 'alpha');
    const ws2 = makeWorkspace('ws_2', 'beta');
    const ch1 = makeChannel('ch_1', 'ws_1', 'Alpha');
    const ch2 = makeChannel('ch_2', 'ws_2', 'Beta');

    const api = createTestDaemonClient({
      listWorkspaces: async () => ({ workspaces: [ws1] }),
      listMessages: async () => ({ messages: [], hasMore: false }),
      listPermissions: async () => ({ requests: [] }),
      getEvents: async () => ({ events: [], latestSeqId: 1 }),
    });
    setSharedApiClient(api);

    const dom = await mountSidebar();
    try {
      await act(async () => {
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
      });

      const delBtn = dom.host.querySelector<HTMLButtonElement>('[data-ws-delete-for="ws_2"]');
      assert.ok(delBtn);
      await act(async () => {
        delBtn.click();
      });
      assert.ok(dom.host.querySelector('[data-testid="delete-workspace-modal-body"]'));

      await act(async () => {
        dispatchDomainEvent({
          seq_id: 50,
          event_type: 'workspace.deleted',
          workspace_id: 'ws_2',
          channel_id: null,
          run_id: null,
          created_at: '2026-12-01T00:05:00.000Z',
          payload: { workspaceId: 'ws_2' },
        });
      });

      assert.equal(dom.host.querySelector('[data-testid="delete-workspace-modal-body"]'), null);
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_1');
    } finally {
      await dom.cleanup();
    }
  });
});
