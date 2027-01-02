import { getEngineAvailability, type ScopedDiffResponse } from '@agent-delegate/contracts';
import { ApiClientError } from '../api/api-types.js';
import {
  dedupeInFlightDiffRequest,
  makeDiffInFlightKey,
  type ScopedDiffKeyExtras,
} from '../lib/diff-adapter.js';
import { applyWorkspaceDeleted } from './app-event-reducer-01.js';
import {
  type AppStoreActions,
  type AppStoreSliceContext,
  InvalidScopedDiffError,
  isValidScopedDiffResponse,
  makeScopedDiffKey,
  upsertById,
} from './app-store-types.js';

type AppWorkspaceDiffSliceKeys =
  | 'loadWorkspaceDiff'
  | 'setActiveDiffScope'
  | 'setActiveDiffSnapshotId'
  | 'setDiffViewMode'
  | 'revertDiff'
  | 'undoDiff'
  | 'applyWorkspace'
  | 'discardChannelWorktree'
  | 'loadWorkspaceWorktrees'
  | 'refreshWorkspaces'
  | 'restoreWorktreeSnapshot'
  | 'selectWorkspace'
  | 'loadInitialData'
  | 'importWorkspace'
  | 'toggleChannelPin'
  | 'createWorkspace'
  | 'updateWorkspace'
  | 'deleteWorkspace'
  | 'isWorkspaceUnavailable'
  | 'loadWorkspaceMemory'
  | 'saveWorkspaceMemory'
  | 'syncWorkspaceMemory';

export function buildAppWorkspaceDiffSlice(
  ctx: AppStoreSliceContext,
): Pick<AppStoreActions, AppWorkspaceDiffSliceKeys> {
  const { deps, set, get } = ctx;

  return {
    async loadWorkspaceDiff(workspaceId, opts) {
      const scope = opts?.scope ?? get().activeDiffScope;
      const channelKey = opts?.channelId ?? '';
      const isStatOnly = opts?.statOnly === true;
      const keyExtra: ScopedDiffKeyExtras | undefined =
        opts?.snapshotId !== undefined || opts?.planId !== undefined || opts?.runId !== undefined
          ? {
              ...(opts?.planId !== undefined ? { planId: opts.planId } : {}),
              ...(opts?.snapshotId !== undefined ? { snapshotId: opts.snapshotId } : {}),
              ...(opts?.runId !== undefined ? { runId: opts.runId } : {}),
            }
          : undefined;
      const requestedKey = makeScopedDiffKey(workspaceId, scope, channelKey, keyExtra);
      const inFlightKey = makeDiffInFlightKey({
        workspaceId,
        scope,
        channelId: channelKey,
        planId: opts?.planId ?? null,
        snapshotId: opts?.snapshotId ?? null,
        runId: opts?.runId ?? null,
        granularity: isStatOnly ? 'stat' : 'full',
      });
      return dedupeInFlightDiffRequest(inFlightKey, async () => {
        const seq = (ctx.diffRequestSeqByKey.get(inFlightKey) ?? 0) + 1;
        ctx.diffRequestSeqByKey.set(inFlightKey, seq);
        const snapReqToken = opts?.snapshotId !== undefined ? ++ctx.activeSnapshotRequestSeq : null;
        const { legacyFallbackPlanDiff: _legacyFallbackPlanDiff, ...apiOpts } = opts ?? {};
        const rawDiff = await deps.getApiClient().getWorkspaceDiff(workspaceId, {
          ...apiOpts,
          scope,
        });

        let resolvedDiff: ScopedDiffResponse;
        if (isValidScopedDiffResponse(rawDiff)) {
          resolvedDiff = rawDiff;
        } else {
          if (ctx.diffRequestSeqByKey.get(inFlightKey) === seq) {
            set((state) => {
              const nextDiffs = { ...state.scopedDiffsByKey };
              const nextFull = { ...state.scopedDiffFullByKey };
              const nextStats = { ...state.scopedDiffStatsByKey };
              let changed = false;
              if (
                requestedKey in nextDiffs &&
                !isValidScopedDiffResponse(nextDiffs[requestedKey])
              ) {
                delete nextDiffs[requestedKey];
                changed = true;
              }
              if (
                !isStatOnly &&
                requestedKey in nextFull &&
                !isValidScopedDiffResponse(nextFull[requestedKey])
              ) {
                delete nextFull[requestedKey];
                changed = true;
              }
              if (
                isStatOnly &&
                requestedKey in nextStats &&
                !isValidScopedDiffResponse(nextStats[requestedKey])
              ) {
                delete nextStats[requestedKey];
                changed = true;
              }
              return changed
                ? {
                    scopedDiffsByKey: nextDiffs,
                    scopedDiffFullByKey: nextFull,
                    scopedDiffStatsByKey: nextStats,
                  }
                : state;
            });
          }
          throw new InvalidScopedDiffError('实时增量对比返回了无效数据格式，请重试。', rawDiff);
        }

        if (
          ctx.diffRequestSeqByKey.get(inFlightKey) !== seq ||
          ctx.deletedWorkspaceIds.has(workspaceId) ||
          get().deletingWorkspaceIds.includes(workspaceId)
        ) {
          return resolvedDiff;
        }

        const responseKey = makeScopedDiffKey(
          workspaceId,
          resolvedDiff.scope,
          channelKey,
          keyExtra,
        );
        const allowSnapshotActivation =
          opts?.snapshotId !== undefined &&
          snapReqToken === ctx.activeSnapshotRequestSeq &&
          get().selectedWorkspaceId === workspaceId;

        set((state) => {
          if (isStatOnly) {
            const nextStats = {
              ...state.scopedDiffStatsByKey,
              [requestedKey]: resolvedDiff,
              [responseKey]: resolvedDiff,
            };
            const nextDiffs = { ...state.scopedDiffsByKey };
            const nextStatFlags = { ...state.scopedDiffStatOnlyByKey };
            if (state.scopedDiffFullByKey[requestedKey] === undefined) {
              nextDiffs[requestedKey] = resolvedDiff;
              nextStatFlags[requestedKey] = true;
            }
            if (state.scopedDiffFullByKey[responseKey] === undefined) {
              nextDiffs[responseKey] = resolvedDiff;
              nextStatFlags[responseKey] = true;
            }
            return {
              scopedDiffStatsByKey: nextStats,
              scopedDiffsByKey: nextDiffs,
              scopedDiffStatOnlyByKey: nextStatFlags,
              ...(allowSnapshotActivation
                ? {
                    activeDiffScope: resolvedDiff.scope,
                    activeDiffSnapshotId: opts.snapshotId ?? null,
                  }
                : {}),
            };
          }

          return {
            scopedDiffFullByKey: {
              ...state.scopedDiffFullByKey,
              [requestedKey]: resolvedDiff,
              [responseKey]: resolvedDiff,
            },
            scopedDiffsByKey: {
              ...state.scopedDiffsByKey,
              [requestedKey]: resolvedDiff,
              [responseKey]: resolvedDiff,
            },
            scopedDiffStatOnlyByKey: {
              ...state.scopedDiffStatOnlyByKey,
              [requestedKey]: false,
              [responseKey]: false,
            },
            ...(allowSnapshotActivation
              ? {
                  activeDiffScope: resolvedDiff.scope,
                  activeDiffSnapshotId: opts.snapshotId ?? null,
                }
              : {}),
          };
        });
        return resolvedDiff;
      });
    },

    setActiveDiffScope(activeDiffScope) {
      ctx.activeSnapshotRequestSeq += 1;
      set({ activeDiffScope, activeDiffSnapshotId: null });
    },

    setActiveDiffSnapshotId(activeDiffSnapshotId) {
      ctx.activeSnapshotRequestSeq += 1;
      set({ activeDiffSnapshotId });
    },

    setDiffViewMode(diffViewMode) {
      set({ diffViewMode });
    },

    async revertDiff(workspaceId, req) {
      const res = await deps.getApiClient().revertDiff(workspaceId, req);
      if (!isValidScopedDiffResponse(res?.diff)) {
        throw new InvalidScopedDiffError('还原响应格式无效。', res);
      }
      const channelKey = req.channelId ?? '';
      const extra: ScopedDiffKeyExtras | undefined =
        req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : undefined;
      const k1 = makeScopedDiffKey(workspaceId, req.diffScope, channelKey, extra);
      const k2 = makeScopedDiffKey(workspaceId, res.diff.scope, channelKey, extra);
      set((state) => ({
        scopedDiffsByKey: { ...state.scopedDiffsByKey, [k1]: res.diff, [k2]: res.diff },
        scopedDiffFullByKey: { ...state.scopedDiffFullByKey, [k1]: res.diff, [k2]: res.diff },
        scopedDiffStatOnlyByKey: { ...state.scopedDiffStatOnlyByKey, [k1]: false, [k2]: false },
      }));
      return res;
    },

    async undoDiff(workspaceId, req) {
      const res = await deps.getApiClient().undoDiff(workspaceId, req);
      if (!isValidScopedDiffResponse(res?.diff)) {
        throw new InvalidScopedDiffError('撤销还原响应格式无效。', res);
      }
      const channelKey = req.channelId ?? '';
      const extra: ScopedDiffKeyExtras | undefined =
        req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : undefined;
      const k1 = makeScopedDiffKey(workspaceId, req.diffScope, channelKey, extra);
      const k2 = makeScopedDiffKey(workspaceId, res.diff.scope, channelKey, extra);
      set((state) => ({
        scopedDiffsByKey: { ...state.scopedDiffsByKey, [k1]: res.diff, [k2]: res.diff },
        scopedDiffFullByKey: { ...state.scopedDiffFullByKey, [k1]: res.diff, [k2]: res.diff },
        scopedDiffStatOnlyByKey: { ...state.scopedDiffStatOnlyByKey, [k1]: false, [k2]: false },
      }));
      return res;
    },

    async applyWorkspace(workspaceId, req) {
      const res = await deps.getApiClient().applyWorkspace(workspaceId, req);
      const currentScope = get().activeDiffScope;
      const channelKey = req?.channelId ?? '';
      const k1 = makeScopedDiffKey(workspaceId, res.diff.scope, channelKey);
      const k2 = makeScopedDiffKey(workspaceId, currentScope, channelKey);
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [k1]: res.diff,
          ...(currentScope !== res.diff.scope ? { [k2]: res.diff } : {}),
        },
        scopedDiffFullByKey: {
          ...state.scopedDiffFullByKey,
          [k1]: res.diff,
          ...(currentScope !== res.diff.scope ? { [k2]: res.diff } : {}),
        },
        scopedDiffStatOnlyByKey: {
          ...state.scopedDiffStatOnlyByKey,
          [k1]: false,
          ...(currentScope !== res.diff.scope ? { [k2]: false } : {}),
        },
      }));
      deps.onWorkspaceApplied?.(res, req);
      if (res.cleanedWorktreePaths.length > 0 || res.snapshotId !== undefined) {
        void get()
          .loadWorkspaceWorktrees(workspaceId)
          .catch(() => {});
      }
      return res;
    },

    async discardChannelWorktree(channelId) {
      const res = await deps.getApiClient().discardChannelWorktree(channelId);
      const wsId = res.diff.workspaceId;
      const currentScope = get().activeDiffScope;
      const k1 = makeScopedDiffKey(wsId, res.diff.scope, channelId);
      const k2 = makeScopedDiffKey(wsId, 'working_tree', channelId);
      const k3 = makeScopedDiffKey(wsId, currentScope, channelId);
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [k1]: res.diff,
          [k2]: res.diff,
          ...(currentScope !== res.diff.scope && currentScope !== 'working_tree'
            ? { [k3]: res.diff }
            : {}),
        },
        scopedDiffFullByKey: {
          ...state.scopedDiffFullByKey,
          [k1]: res.diff,
          [k2]: res.diff,
          ...(currentScope !== res.diff.scope && currentScope !== 'working_tree'
            ? { [k3]: res.diff }
            : {}),
        },
        scopedDiffStatOnlyByKey: {
          ...state.scopedDiffStatOnlyByKey,
          [k1]: false,
          [k2]: false,
          ...(currentScope !== res.diff.scope && currentScope !== 'working_tree'
            ? { [k3]: false }
            : {}),
        },
      }));
      void get()
        .loadWorkspaceWorktrees(wsId)
        .catch(() => {});
      void get()
        .refreshWorkspaces()
        .catch(() => {});
      return res;
    },

    async loadWorkspaceWorktrees(workspaceId) {
      const res = await deps.getApiClient().listWorkspaceWorktrees(workspaceId);
      if (
        ctx.deletedWorkspaceIds.has(workspaceId) ||
        get().deletingWorkspaceIds.includes(workspaceId)
      ) {
        return res;
      }
      set((state) => ({
        worktreesByWorkspace: { ...state.worktreesByWorkspace, [workspaceId]: res },
      }));
      return res;
    },

    async refreshWorkspaces() {
      if (get().authStatus !== 'authenticated') {
        return;
      }
      const deletedBefore = new Set(ctx.deletedWorkspaceIds);
      const prevWorkspaces = get().workspaces;
      const res = await deps.getApiClient().listWorkspaces();
      if (!Array.isArray(res?.workspaces)) {
        return;
      }
      const deletingNow = new Set(get().deletingWorkspaceIds);
      const filtered = res.workspaces.filter(
        (w) =>
          !deletingNow.has(w.id) &&
          !(ctx.deletedWorkspaceIds.has(w.id) && !deletedBefore.has(w.id)),
      );
      const nextIds = new Set(filtered.map((w) => w.id));
      for (const w of filtered) {
        ctx.deletedWorkspaceIds.delete(w.id);
      }
      const removedIds = prevWorkspaces.filter((w) => !nextIds.has(w.id)).map((w) => w.id);
      set({ workspaces: filtered });
      for (const removedId of removedIds) {
        if (deps.onWorkspaceDeleted !== undefined) {
          deps.onWorkspaceDeleted(removedId);
        } else {
          applyWorkspaceDeleted(ctx, removedId);
        }
      }
    },

    async restoreWorktreeSnapshot(workspaceId, snapId) {
      const res = await deps.getApiClient().restoreWorktreeSnapshot(workspaceId, snapId);
      set((state) => {
        const existing = state.worktreesByWorkspace[workspaceId];
        if (existing === undefined || res.snapshot === undefined) {
          return state;
        }
        const exists = existing.snapshots.some((s) => s.id === res.snapshot.id);
        const updatedSnapshots = exists
          ? existing.snapshots.map((s) =>
              s.id === res.snapshot.id
                ? { ...s, ...res.snapshot, worktreePath: res.worktreePath }
                : s,
            )
          : [
              {
                ...res.snapshot,
                worktreePath: res.worktreePath,
                protected: false,
                protectedReason: null,
                roleTag: null,
                changedFilesCount: 0,
              },
              ...existing.snapshots,
            ];
        return {
          worktreesByWorkspace: {
            ...state.worktreesByWorkspace,
            [workspaceId]: {
              ...existing,
              activeCount: res.activeCount,
              snapshots: updatedSnapshots,
            },
          },
        };
      });
      void deps
        .getApiClient()
        .listWorkspaceWorktrees(workspaceId)
        .then((fresh) => {
          if (Array.isArray(fresh?.snapshots)) {
            set((state) => ({
              worktreesByWorkspace: { ...state.worktreesByWorkspace, [workspaceId]: fresh },
            }));
          }
        })
        .catch(() => {});
      return res;
    },

    selectWorkspace(selectedWorkspaceId) {
      set((state) => ({
        selectedWorkspaceId,
        activeDiffSnapshotId:
          state.selectedWorkspaceId !== selectedWorkspaceId ? null : state.activeDiffSnapshotId,
      }));
      if (selectedWorkspaceId !== null) {
        const cached = get().activeRoutingGroupByScope[selectedWorkspaceId];
        if (cached === undefined) {
          void get().loadActiveRoutingGroup(selectedWorkspaceId);
        }
      }
    },

    async loadInitialData() {
      const api = deps.getApiClient();
      set({ loading: true, error: null });
      void api.getDoctor().then(
        (report) => {
          set({ doctorReport: report });
          const hasUsable =
            Array.isArray(report?.adapters) &&
            report.adapters.some((entry) => getEngineAvailability(entry).usable);
          const currentRoster = get().rosterAgents;
          if (hasUsable && currentRoster.some((agent) => agent.isBuiltinPreset && !agent.enabled)) {
            void api
              .listRosterAgents()
              .then((fresh) => {
                if (Array.isArray(fresh?.agents) && fresh.agents.length > 0) {
                  set({ rosterAgents: fresh.agents });
                }
              })
              .catch(() => {});
          }
        },
        (err: unknown) => {
          get().pushNotification(
            'warning',
            '引擎体检读取失败',
            err instanceof Error ? err.message : '无法读取本地引擎体检报告。',
          );
        },
      );
      try {
        const [health, runtimeStatus, wsRes, rosterRes, skillsRes, permsRes] = await Promise.all([
          api.getHealth(),
          api.getRuntimeStatus(),
          api.listWorkspaces(),
          api.listRosterAgents(),
          api.listSkills(),
          api.listPermissions({ status: 'pending' }).catch(() => null),
        ]);

        const safeWorkspaces = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : [];
        const safeAgents = Array.isArray(rosterRes?.agents) ? rosterRes.agents : [];
        const safeSkills = Array.isArray(skillsRes?.skills) ? skillsRes.skills : [];
        const safePermissions = Array.isArray(permsRes?.requests) ? permsRes.requests : [];

        const currentSelected = get().selectedWorkspaceId;
        const selectedStillExists =
          currentSelected !== null && safeWorkspaces.some((w) => w.id === currentSelected);
        const nextSelected = selectedStillExists
          ? currentSelected
          : (safeWorkspaces[0]?.id ?? null);

        const daemonRestarted = ctx.recordHealthAndDetectRestart(health);
        set((state) => ({
          health,
          runtimeStatus,
          runtimeStatusBaselineSeqId: runtimeStatus.latestSeqId,
          workspaces: safeWorkspaces,
          selectedWorkspaceId: nextSelected,
          rosterAgents: safeAgents,
          skills: safeSkills,
          pendingPermissions: safePermissions,
          latestSeqId: Math.max(state.latestSeqId, health.latestSeqId, runtimeStatus.latestSeqId),
          loading: false,
          initialDataLoaded: true,
        }));
        void get().loadActiveRoutingGroup(nextSelected);
        const currentDoctor = get().doctorReport;
        if (
          currentDoctor !== null &&
          Array.isArray(currentDoctor.adapters) &&
          currentDoctor.adapters.some((entry) => getEngineAvailability(entry).usable) &&
          safeAgents.some((agent) => agent.isBuiltinPreset && !agent.enabled)
        ) {
          void api
            .listRosterAgents()
            .then((fresh) => {
              if (Array.isArray(fresh?.agents) && fresh.agents.length > 0) {
                set({ rosterAgents: fresh.agents });
              }
            })
            .catch(() => {});
        }
        if (daemonRestarted) {
          await Promise.resolve(
            deps.onDaemonReconnected?.({
              daemonRestarted: true,
              workspaceId: nextSelected,
              serverActiveRunCount: runtimeStatus.activeRuns,
            }),
          ).catch(() => {});
        }
      } catch (err) {
        set({
          loading: false,
          initialDataLoaded: true,
          error: err instanceof Error ? err.message : '加载工作台初始数据失败。',
        });
        throw err;
      }
    },

    async importWorkspace(input) {
      const res = await deps.getApiClient().createWorkspace(input);
      ctx.deletedWorkspaceIds.delete(res.workspace.id);
      set((state) => ({
        workspaces: upsertById(state.workspaces, res.workspace),
        selectedWorkspaceId: res.workspace.id,
        activeView: 'workspaces',
        mobileDrawerOpen: false,
      }));
      return res.workspace;
    },

    async toggleChannelPin(channelId, pinned) {
      const res = await deps.getApiClient().updateChannel(channelId, { pinned });
      deps.onChannelUpdated?.(res.channel);
      return res.channel;
    },

    async createWorkspace(input) {
      const res = await deps.getApiClient().createWorkspace(input);
      ctx.deletedWorkspaceIds.delete(res.workspace.id);
      set((state) => ({
        workspaces: upsertById(state.workspaces, res.workspace),
        selectedWorkspaceId: state.selectedWorkspaceId ?? res.workspace.id,
      }));
      return res.workspace;
    },

    async updateWorkspace(id, patch) {
      const res = await deps.getApiClient().updateWorkspace(id, patch);
      set((state) => ({ workspaces: upsertById(state.workspaces, res.workspace) }));
      return res.workspace;
    },

    isWorkspaceUnavailable(id) {
      return get().deletingWorkspaceIds.includes(id) || ctx.deletedWorkspaceIds.has(id);
    },

    async deleteWorkspace(id) {
      set((state) => ({
        deletingWorkspaceIds: state.deletingWorkspaceIds.includes(id)
          ? state.deletingWorkspaceIds
          : [...state.deletingWorkspaceIds, id],
      }));
      try {
        try {
          await deps.getApiClient().deleteWorkspace(id);
        } catch (err) {
          const alreadyGone =
            err instanceof ApiClientError &&
            (err.status === 404 || err.code === 'WORKSPACE_NOT_FOUND');
          if (!alreadyGone) {
            throw err;
          }
        }
        if (deps.onWorkspaceDeleted !== undefined) {
          deps.onWorkspaceDeleted(id);
        } else {
          applyWorkspaceDeleted(ctx, id);
        }
      } finally {
        set((state) => ({
          deletingWorkspaceIds: state.deletingWorkspaceIds.filter((item) => item !== id),
        }));
      }
    },

    async loadWorkspaceMemory(id) {
      const seq = ctx.bumpWorkspaceMemorySeq(id);
      const res = await deps.getApiClient().getWorkspaceMemory(id);
      if (ctx.workspaceMemoryReqSeq.get(id) !== seq || !get().workspaces.some((w) => w.id === id)) {
        return get().workspaceMemories[id] ?? res.memory;
      }
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
      }));
      return res.memory;
    },

    async saveWorkspaceMemory(id, body) {
      ctx.bumpWorkspaceMemorySeq(id);
      const res = await deps.getApiClient().updateWorkspaceMemory(id, body);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
        workspaceMemoryRevisionByWorkspaceId: {
          ...state.workspaceMemoryRevisionByWorkspaceId,
          [id]: (state.workspaceMemoryRevisionByWorkspaceId[id] ?? 0) + 1,
        },
      }));
      return res.memory;
    },

    async syncWorkspaceMemory(id, body) {
      ctx.bumpWorkspaceMemorySeq(id);
      const res = await deps.getApiClient().syncWorkspaceMemory(id, body);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
        workspaceMemoryRevisionByWorkspaceId: {
          ...state.workspaceMemoryRevisionByWorkspaceId,
          [id]: (state.workspaceMemoryRevisionByWorkspaceId[id] ?? 0) + 1,
        },
        workspaces: upsertById(state.workspaces, res.workspace),
      }));
      return res.memory;
    },
  };
}
