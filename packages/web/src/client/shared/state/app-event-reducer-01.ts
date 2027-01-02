import type {
  ActiveRoutingGroupResponse,
  AgentMemo,
  EventEnvelope,
  GroupTurnStatePayload,
  PermissionRequestRecord,
  RosterAgent,
  Skill,
  TaskRoutingGroup,
  TaskRoutingReceipt,
  Workspace,
  WorkspaceMemory,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/contracts';
import {
  type AppStoreSliceContext,
  isObjectRecord,
  removeById,
  upsertById,
} from './app-store-types.js';
import type { AgentLiveStatus } from './types.js';

function omitKey<T>(
  record: Readonly<Record<string, T>>,
  keyToRemove: string,
): Readonly<Record<string, T>> {
  if (!(keyToRemove in record)) {
    return record;
  }
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== keyToRemove) {
      next[k] = v;
    }
  }
  return next;
}

function omitPrefixedKeys<T>(
  record: Readonly<Record<string, T>>,
  prefix: string,
): Readonly<Record<string, T>> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k.startsWith(prefix)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : record;
}

export function applyWorkspaceDeleted(ctx: AppStoreSliceContext, workspaceId: string): void {
  ctx.deletedWorkspaceIds.add(workspaceId);
  ctx.bumpWorkspaceMemorySeq(workspaceId);
  const diffPrefix = `${workspaceId}:`;
  for (const key of ctx.diffRequestSeqByKey.keys()) {
    if (key.startsWith(diffPrefix) || key.includes(`|${workspaceId}|`)) {
      ctx.diffRequestSeqByKey.set(key, (ctx.diffRequestSeqByKey.get(key) ?? 0) + 1);
    }
  }
  ctx.set((state) => {
    const workspaces = removeById(state.workspaces, workspaceId);
    const wasSelected = state.selectedWorkspaceId === workspaceId;
    const selectedWorkspaceId = wasSelected
      ? (workspaces[0]?.id ?? null)
      : state.selectedWorkspaceId;
    const pendingPermissions = state.pendingPermissions.filter(
      (p) => p.workspaceId !== workspaceId,
    );
    const navigationOrigin =
      state.navigationOrigin?.workspaceId === workspaceId ? null : state.navigationOrigin;
    return {
      workspaces,
      selectedWorkspaceId,
      workspaceMemories: omitKey(state.workspaceMemories, workspaceId),
      workspaceMemoryRevisionByWorkspaceId: omitKey(
        state.workspaceMemoryRevisionByWorkspaceId,
        workspaceId,
      ),
      worktreesByWorkspace: omitKey(state.worktreesByWorkspace, workspaceId),
      activeRoutingGroupByScope: omitKey(state.activeRoutingGroupByScope, workspaceId),
      scopedDiffsByKey: omitPrefixedKeys(state.scopedDiffsByKey, diffPrefix),
      scopedDiffStatsByKey: omitPrefixedKeys(state.scopedDiffStatsByKey, diffPrefix),
      scopedDiffFullByKey: omitPrefixedKeys(state.scopedDiffFullByKey, diffPrefix),
      scopedDiffStatOnlyByKey: omitPrefixedKeys(state.scopedDiffStatOnlyByKey, diffPrefix),
      pendingPermissions,
      navigationOrigin,
      ...(wasSelected
        ? {
            activeDiffSnapshotId: null,
            focusedDiffFilePath: null,
            topologyModalState: null,
            pinnedTopologySelection: null,
            topologySidebarOpen: false,
          }
        : {}),
    };
  });
}

export function applyCatalogAndWorkspaceEvent(
  ctx: AppStoreSliceContext,
  event: EventEnvelope,
): void {
  const { deps, set, get } = ctx;
  const payload = event.payload;

  switch (event.event_type) {
    case 'channel.created': {
      if (isObjectRecord(payload) && isObjectRecord(payload['channel'])) {
        const ch = payload['channel'] as { readonly type?: unknown };
        if (ch.type === 'group') {
          for (const n of get().notifications) {
            if (n.title === '这个工作区还没有圆桌') {
              get().dismissNotification(n.id);
            }
          }
        }
      }
      break;
    }
    case 'workspace.created':
    case 'workspace.updated': {
      if (isObjectRecord(payload) && isObjectRecord(payload['workspace'])) {
        const workspace = payload['workspace'] as Workspace;
        if (event.event_type === 'workspace.created') {
          ctx.deletedWorkspaceIds.delete(workspace.id);
        }
        set((state) => ({ workspaces: upsertById(state.workspaces, workspace) }));
      }
      break;
    }
    case 'workspace.deleted': {
      const workspaceId =
        isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
          ? payload['workspaceId']
          : event.workspace_id;
      if (typeof workspaceId === 'string' && workspaceId.length > 0) {
        applyWorkspaceDeleted(ctx, workspaceId);
      }
      break;
    }
    case 'workspace.memory_updated': {
      if (isObjectRecord(payload) && isObjectRecord(payload['memory'])) {
        const memory = payload['memory'] as WorkspaceMemory;
        ctx.bumpWorkspaceMemorySeq(memory.workspaceId);
        set((state) => ({
          workspaceMemories: { ...state.workspaceMemories, [memory.workspaceId]: memory },
          workspaceMemoryRevisionByWorkspaceId: {
            ...state.workspaceMemoryRevisionByWorkspaceId,
            [memory.workspaceId]:
              (state.workspaceMemoryRevisionByWorkspaceId[memory.workspaceId] ?? 0) + 1,
          },
        }));
      }
      break;
    }
    case 'roster_agent.memo_updated': {
      if (isObjectRecord(payload) && isObjectRecord(payload['memo'])) {
        const memo = payload['memo'] as AgentMemo;
        if (typeof memo.rosterAgentId === 'string') {
          set((state) => ({
            agentMemosByAgentId: { ...state.agentMemosByAgentId, [memo.rosterAgentId]: memo },
            memoRevisionByAgentId: {
              ...state.memoRevisionByAgentId,
              [memo.rosterAgentId]: (state.memoRevisionByAgentId[memo.rosterAgentId] ?? 0) + 1,
            },
          }));
        }
      }
      break;
    }
    case 'roster_agent.created':
    case 'roster_agent.updated': {
      if (isObjectRecord(payload) && isObjectRecord(payload['agent'])) {
        const agent = payload['agent'] as RosterAgent;
        set((state) => ({ rosterAgents: upsertById(state.rosterAgents, agent) }));
      }
      break;
    }
    case 'roster_agent.deleted': {
      if (isObjectRecord(payload) && typeof payload['rosterAgentId'] === 'string') {
        const id = payload['rosterAgentId'];
        set((state) => ({ rosterAgents: removeById(state.rosterAgents, id) }));
      }
      break;
    }
    case 'skill.created':
    case 'skill.updated':
    case 'skill.imported': {
      if (isObjectRecord(payload) && isObjectRecord(payload['skill'])) {
        const skill = payload['skill'] as Skill;
        set((state) => ({ skills: upsertById(state.skills, skill) }));
      }
      break;
    }
    case 'skill.deleted': {
      if (isObjectRecord(payload) && typeof payload['skillId'] === 'string') {
        const id = payload['skillId'];
        set((state) => {
          const nextDetails = { ...state.skillDetails };
          delete nextDetails[id];
          return { skills: removeById(state.skills, id), skillDetails: nextDetails };
        });
      }
      break;
    }
    case 'presets.initialized': {
      void Promise.all([deps.getApiClient().listRosterAgents(), deps.getApiClient().listSkills()])
        .then(([rosterRes, skillsRes]) => {
          set({ rosterAgents: rosterRes.agents, skills: skillsRes.skills });
        })
        .catch(() => {});
      break;
    }
    case 'group.turn_state': {
      if (isObjectRecord(payload)) {
        const turn = payload as GroupTurnStatePayload;
        if (typeof turn.rosterAgentId === 'string') {
          const agentId = turn.rosterAgentId;
          const liveState: AgentLiveStatus['state'] =
            turn.state === 'started'
              ? 'running'
              : turn.state === 'failed'
                ? turn.failureReason === 'rate_limited'
                  ? 'rate_limited'
                  : 'error'
                : 'idle';
          set((state) => ({
            activeRunsByAgentId: {
              ...state.activeRunsByAgentId,
              [agentId]: {
                runId: turn.runId ?? state.activeRunsByAgentId[agentId]?.runId ?? '',
                adapterId: turn.adapterId ?? state.activeRunsByAgentId[agentId]?.adapterId,
                state: liveState,
              },
            },
          }));
        }
      }
      break;
    }
    case 'agent.permission_requested': {
      if (isObjectRecord(payload) && typeof payload['requestId'] === 'string') {
        const p = payload;
        const optimistic: PermissionRequestRecord = {
          requestId: String(p['requestId']),
          runId: typeof p['runId'] === 'string' ? p['runId'] : (event.run_id ?? 'unknown'),
          sessionId: typeof p['sessionId'] === 'string' ? p['sessionId'] : 'unknown',
          workspaceId: event.workspace_id,
          channelId: event.channel_id,
          toolName: typeof p['toolName'] === 'string' ? p['toolName'] : 'tool',
          category: (typeof p['category'] === 'string'
            ? p['category']
            : 'other') as PermissionRequestRecord['category'],
          description: typeof p['description'] === 'string' ? p['description'] : '请求执行权限',
          targetPaths: Array.isArray(p['targetPaths'])
            ? p['targetPaths'].filter((v): v is string => typeof v === 'string')
            : undefined,
          command: typeof p['command'] === 'string' ? p['command'] : undefined,
          status: 'pending',
          decision: null,
          createdAt: event.created_at,
          resolvedAt: null,
        };
        set((state) => {
          const exists = state.pendingPermissions.some((r) => r.requestId === optimistic.requestId);
          return exists ? state : { pendingPermissions: [...state.pendingPermissions, optimistic] };
        });
        void get()
          .refreshPendingPermissions()
          .catch(() => {});
      }
      break;
    }
    case 'agent.permission_resolved': {
      if (isObjectRecord(payload) && typeof payload['requestId'] === 'string') {
        const requestId = payload['requestId'];
        set((state) => ({
          pendingPermissions: state.pendingPermissions.filter((r) => r.requestId !== requestId),
        }));
      }
      break;
    }
    case 'routing.group_updated': {
      if (isObjectRecord(payload) && isObjectRecord(payload['group'])) {
        const group = payload['group'] as unknown as TaskRoutingGroup;
        const isGlobal = group.workspaceId === null;
        const scopeKey = group.workspaceId ?? '__global__';
        set((state) => {
          const nextMap: Record<string, ActiveRoutingGroupResponse> = {
            ...state.activeRoutingGroupByScope,
            [scopeKey]: { group, inheritedFromGlobal: false, persisted: true },
          };
          if (isGlobal) {
            for (const [k, entry] of Object.entries(nextMap)) {
              if (k !== '__global__' && entry.inheritedFromGlobal) {
                nextMap[k] = { group, inheritedFromGlobal: true, persisted: true };
              }
            }
          }
          return { activeRoutingGroupByScope: nextMap };
        });
      }
      break;
    }
    case 'message.created': {
      if (
        isObjectRecord(payload) &&
        isObjectRecord(payload['message']) &&
        typeof payload['message']['channelId'] === 'string'
      ) {
        const senderType = payload['message']['senderType'];
        if (senderType === 'agent' || senderType === 'system') {
          get().clearChannelRoutingReceipt(payload['message']['channelId']);
        }
      }
      break;
    }
    case 'routing.decided': {
      if (
        isObjectRecord(payload) &&
        typeof payload['channelId'] === 'string' &&
        isObjectRecord(payload['receipt'])
      ) {
        const channelId = payload['channelId'];
        const receipt = payload['receipt'] as unknown as TaskRoutingReceipt;
        set((state) => ({
          latestRoutingReceiptByChannelId: {
            ...state.latestRoutingReceiptByChannelId,
            [channelId]: receipt,
          },
        }));
      }
      break;
    }
    case 'run.aborted':
    case 'run.timed_out': {
      const chId =
        isObjectRecord(payload) && typeof payload['channelId'] === 'string'
          ? payload['channelId']
          : event.channel_id;
      if (typeof chId === 'string' && chId.length > 0) {
        get().clearChannelRoutingReceipt(chId);
      }
      break;
    }
    case 'workspace.files_changed':
    case 'run.completed':
    case 'driver_run.completed': {
      const workspaceId =
        isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
          ? payload['workspaceId']
          : event.workspace_id;
      const rawChannelId =
        isObjectRecord(payload) && typeof payload['channelId'] === 'string'
          ? payload['channelId']
          : event.channel_id;
      const channelId =
        typeof rawChannelId === 'string' && rawChannelId.length > 0
          ? rawChannelId
          : (deps.getSelectedChannelId?.() ?? undefined);
      if (typeof workspaceId === 'string') {
        const state = get();
        const ws = state.workspaces.find((w) => w.id === workspaceId);
        if (workspaceId === state.selectedWorkspaceId && ws?.kind !== 'virtual') {
          void get()
            .loadWorkspaceDiff(workspaceId, {
              scope: 'working_tree',
              ...(channelId !== undefined ? { channelId } : {}),
              ...(state.diffPaneCollapsed ? { statOnly: true } : {}),
            })
            .catch(() => {});
        }
      }
      break;
    }
    case 'worktree.snapshot_updated': {
      const workspaceId =
        isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
          ? payload['workspaceId']
          : event.workspace_id;
      if (typeof workspaceId === 'string') {
        const activeCount =
          isObjectRecord(payload) && typeof payload['activeCount'] === 'number'
            ? payload['activeCount']
            : undefined;
        const snapshotId =
          isObjectRecord(payload) && typeof payload['snapshotId'] === 'string'
            ? payload['snapshotId']
            : undefined;
        const nextState =
          isObjectRecord(payload) && typeof payload['state'] === 'string'
            ? (payload['state'] as WorkspaceWorktreesResponse['snapshots'][number]['state'])
            : undefined;
        if (activeCount !== undefined) {
          set((state) => {
            const existing = state.worktreesByWorkspace[workspaceId];
            if (existing === undefined) {
              return state;
            }
            return {
              worktreesByWorkspace: {
                ...state.worktreesByWorkspace,
                [workspaceId]: {
                  ...existing,
                  activeCount,
                  ...(snapshotId !== undefined && nextState !== undefined
                    ? {
                        snapshots: existing.snapshots.map((snap) =>
                          snap.id === snapshotId ? { ...snap, state: nextState } : snap,
                        ),
                      }
                    : {}),
                },
              },
            };
          });
        }
        const state = get();
        if (
          workspaceId === state.selectedWorkspaceId ||
          state.worktreesByWorkspace[workspaceId] !== undefined
        ) {
          void deps
            .getApiClient()
            .listWorkspaceWorktrees(workspaceId)
            .then((fresh) => {
              if (Array.isArray(fresh?.snapshots)) {
                set((s) => ({
                  worktreesByWorkspace: { ...s.worktreesByWorkspace, [workspaceId]: fresh },
                }));
              }
            })
            .catch(() => {});
        }
      }
      break;
    }
    default:
      break;
  }
}
