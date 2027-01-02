import { type ActiveRoutingGroupResponse, getEngineAvailability } from '@agent-delegate/contracts';
import { captureNavigationOrigin } from './navigation-channel.js';
import { adapterDisplayName } from '../lib/engine-availability.js';
import {
  type AppStoreActions,
  type AppStoreSliceContext,
  isObjectRecord,
  removeById,
  upsertById,
} from './app-store-types.js';

type AppRosterRoutingSliceKeys =
  | 'refreshRuntimeStatus'
  | 'refreshDoctor'
  | 'loadDriversModels'
  | 'findOrCreatePlannerAgent'
  | 'createRosterAgent'
  | 'updateRosterAgent'
  | 'deleteRosterAgent'
  | 'loadActiveRoutingGroup'
  | 'saveRoutingTeam'
  | 'changeRoutingSelection'
  | 'saveActiveRoutingGroup'
  | 'compileNaturalLanguageRouting'
  | 'applyCompiledRouting'
  | 'dryRunRouting'
  | 'listRoutingGroupRevisions'
  | 'rollbackRoutingGroup'
  | 'applyRecommendedTeam'
  | 'openRoutingStudio'
  | 'openMemoryStudio'
  | 'clearChannelRoutingReceipt'
  | 'initPresets'
  | 'createSkill'
  | 'updateSkill'
  | 'deleteSkill'
  | 'loadSkillDetail'
  | 'scanLocalSkills'
  | 'importLocalSkills'
  | 'refreshPendingPermissions'
  | 'resolvePermission';

export function buildAppRosterRoutingSlice(
  ctx: AppStoreSliceContext,
): Pick<AppStoreActions, AppRosterRoutingSliceKeys> {
  const { deps, set, get } = ctx;

  const pending = new Map<string, number>();
  function applySelection(workspaceId: string | null, res: ActiveRoutingGroupResponse) {
    const key = workspaceId ?? '__global__';
    pending.set(key, (pending.get(key) ?? 0) + 1);
    set((state) => ({
      activeRoutingGroupByScope: { ...state.activeRoutingGroupByScope, [key]: res },
    }));
    void deps
      .getApiClient()
      .listRosterAgents()
      .then((fresh) => {
        if (Array.isArray(fresh?.agents)) set({ rosterAgents: fresh.agents });
      })
      .catch(() => {});
    return res;
  }
  return {
    async saveRoutingTeam(input) {
      return applySelection(input.workspaceId, await deps.getApiClient().saveRoutingTeam(input));
    },
    async changeRoutingSelection(input) {
      return applySelection(
        input.workspaceId,
        await deps.getApiClient().changeRoutingSelection(input),
      );
    },
    async refreshRuntimeStatus(refreshQuota = false) {
      const runtimeStatus = await deps.getApiClient().getRuntimeStatus({ refreshQuota });
      set((state) => ({
        runtimeStatus,
        runtimeStatusBaselineSeqId: runtimeStatus.latestSeqId,
        latestSeqId: Math.max(state.latestSeqId, runtimeStatus.latestSeqId),
      }));
      return runtimeStatus;
    },

    async refreshDoctor(includeQuota = false) {
      set({ doctorScanning: true });
      try {
        const api = deps.getApiClient();
        const doctorReport = await api.scanDoctor({ includeQuota });
        set({ doctorReport, doctorScanning: false });
        const hasUsable =
          Array.isArray(doctorReport?.adapters) &&
          doctorReport.adapters.some((entry) => getEngineAvailability(entry).usable);
        const currentRoster = get().rosterAgents;
        if (hasUsable && currentRoster.some((agent) => agent.isBuiltinPreset && !agent.enabled)) {
          try {
            const fresh = await api.listRosterAgents();
            if (Array.isArray(fresh?.agents) && fresh.agents.length > 0) {
              set({ rosterAgents: fresh.agents });
            }
          } catch {
            // Best-effort sync after startup preset rebind.
          }
        }
        return doctorReport;
      } catch (err) {
        set({ doctorScanning: false });
        throw err;
      }
    },

    async loadDriversModels(refresh = false, workspaceId) {
      set({ modelsLoading: true });
      try {
        const api = deps.getApiClient();
        const targetWorkspaceId = workspaceId ?? get().selectedWorkspaceId ?? undefined;
        const driversModels = await api.getDriversModels(refresh, targetWorkspaceId);
        set({ driversModels, modelsLoading: false });
        const hasUsable =
          Array.isArray(driversModels?.engines) &&
          driversModels.engines.some((entry) => getEngineAvailability(entry).usable);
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
        return driversModels;
      } catch (err) {
        set({ modelsLoading: false });
        throw err;
      }
    },

    findOrCreatePlannerAgent() {
      ctx.pendingPlannerSetup ??= get()
        .refreshDoctor()
        .then((report) => {
          const existingEnabled = get().rosterAgents.find((agent) => agent.enabled);
          if (existingEnabled !== undefined) {
            return existingEnabled;
          }
          const adapters = Array.isArray(report?.adapters) ? report.adapters : [];
          const readyAdapters = adapters.filter(
            (adapter) => adapter.installed && adapter.authStatus === 'authenticated',
          );
          const adapter = readyAdapters[0];
          if (adapter === undefined) {
            throw new Error('未检测到已登录的本地 CLI 引擎。请在「设置 → 引擎」检查连接状态。');
          }
          return get().createRosterAgent({
            displayName: `默认智能体 (${adapterDisplayName(adapter.adapterId)})`,
            adapterId: adapter.adapterId,
            canDelegate: true,
            defaultTrustMode: 'sandbox_smart',
          });
        })
        .finally(() => {
          ctx.pendingPlannerSetup = undefined;
        });
      return ctx.pendingPlannerSetup;
    },

    async createRosterAgent(input) {
      const res = await deps.getApiClient().createRosterAgent(input);
      set((state) => ({ rosterAgents: upsertById(state.rosterAgents, res.agent) }));
      return res.agent;
    },

    async updateRosterAgent(id, patch) {
      const res = await deps.getApiClient().updateRosterAgent(id, patch);
      set((state) => ({ rosterAgents: upsertById(state.rosterAgents, res.agent) }));
      return res.agent;
    },

    async deleteRosterAgent(id) {
      await deps.getApiClient().deleteRosterAgent(id);
      set((state) => ({ rosterAgents: removeById(state.rosterAgents, id) }));
    },

    async loadActiveRoutingGroup(workspaceId) {
      const scopeKey = workspaceId ?? '__global__';
      try {
        const seq = (pending.get(scopeKey) ?? 0) + 1;
        pending.set(scopeKey, seq);
        const res = await deps.getApiClient().getActiveRoutingGroup(workspaceId ?? null);
        if (pending.get(scopeKey) !== seq) return get().activeRoutingGroupByScope[scopeKey] ?? null;
        if (
          !isObjectRecord(res) ||
          !isObjectRecord(res['group']) ||
          typeof res['group']['id'] !== 'string' ||
          !Array.isArray(res['group']['rules'])
        ) {
          return null;
        }
        set((state) => ({
          activeRoutingGroupByScope: { ...state.activeRoutingGroupByScope, [scopeKey]: res },
        }));
        return res;
      } catch {
        return null;
      }
    },

    async saveActiveRoutingGroup(input) {
      const res = await deps.getApiClient().saveActiveRoutingGroup(input);
      const scopeKey = input.workspaceId ?? '__global__';
      const isGlobal = input.workspaceId === null || input.workspaceId === undefined;
      set((state) => {
        const nextMap: Record<string, ActiveRoutingGroupResponse> = {
          ...state.activeRoutingGroupByScope,
          [scopeKey]: res,
        };
        if (isGlobal) {
          for (const [k, entry] of Object.entries(nextMap)) {
            if (k !== '__global__' && entry.inheritedFromGlobal) {
              nextMap[k] = {
                group: res.group,
                inheritedFromGlobal: true,
                persisted: res.persisted,
              };
            }
          }
        }
        return { activeRoutingGroupByScope: nextMap };
      });
      return res;
    },

    async compileNaturalLanguageRouting(input) {
      return deps.getApiClient().compileNaturalLanguageRouting(input);
    },

    async applyCompiledRouting(input) {
      const res = await deps.getApiClient().applyCompiledRouting(input);
      const scopeKey = input.workspaceId ?? '__global__';
      const isGlobal = input.workspaceId === null || input.workspaceId === undefined;
      set((state) => {
        let nextAgents = state.rosterAgents;
        for (const created of res.createdRoles) {
          nextAgents = upsertById(nextAgents, created);
        }
        const nextMap: Record<string, ActiveRoutingGroupResponse> = {
          ...state.activeRoutingGroupByScope,
          [scopeKey]: { group: res.group, inheritedFromGlobal: false, persisted: true },
        };
        if (isGlobal) {
          for (const [k, entry] of Object.entries(nextMap)) {
            if (k !== '__global__' && entry.inheritedFromGlobal) {
              nextMap[k] = { group: res.group, inheritedFromGlobal: true, persisted: true };
            }
          }
        }
        return { rosterAgents: nextAgents, activeRoutingGroupByScope: nextMap };
      });
      return res;
    },

    async dryRunRouting(input) {
      return deps.getApiClient().dryRunRouting(input);
    },

    async listRoutingGroupRevisions(groupId) {
      return deps.getApiClient().listRoutingGroupRevisions(groupId);
    },

    async rollbackRoutingGroup(groupId, targetRevision, expectedRevision) {
      const res = await deps
        .getApiClient()
        .rollbackRoutingGroup(groupId, targetRevision, expectedRevision);
      const isGlobal = res.group.workspaceId === null;
      const scopeKey = res.group.workspaceId ?? '__global__';
      set((state) => {
        const nextMap: Record<string, ActiveRoutingGroupResponse> = {
          ...state.activeRoutingGroupByScope,
          [scopeKey]: { group: res.group, inheritedFromGlobal: false, persisted: true },
        };
        if (isGlobal) {
          for (const [k, entry] of Object.entries(nextMap)) {
            if (k !== '__global__' && entry.inheritedFromGlobal) {
              nextMap[k] = { group: res.group, inheritedFromGlobal: true, persisted: true };
            }
          }
        }
        return { activeRoutingGroupByScope: nextMap };
      });
      return res;
    },

    async applyRecommendedTeam(workspaceId, expectedRevision) {
      const res = await deps
        .getApiClient()
        .applyRecommendedTeam(workspaceId ?? null, expectedRevision);
      const isGlobal = workspaceId === null || workspaceId === undefined;
      const scopeKey = isGlobal ? '__global__' : workspaceId;
      set((state) => {
        let nextAgents = state.rosterAgents;
        for (const role of res.roles) {
          nextAgents = upsertById(nextAgents, role);
        }
        const nextMap: Record<string, ActiveRoutingGroupResponse> = {
          ...state.activeRoutingGroupByScope,
          [scopeKey]: { group: res.group, inheritedFromGlobal: false, persisted: true },
        };
        if (isGlobal) {
          for (const [k, entry] of Object.entries(nextMap)) {
            if (k !== '__global__' && entry.inheritedFromGlobal) {
              nextMap[k] = { group: res.group, inheritedFromGlobal: true, persisted: true };
            }
          }
        }
        return { rosterAgents: nextAgents, activeRoutingGroupByScope: nextMap };
      });
      return res;
    },

    openRoutingStudio() {
      const state = get();
      if (state.activeView === 'assets' && state.assetsInitialTab === 'routing') {
        if (state.mobileDrawerOpen) {
          set({ mobileDrawerOpen: false });
        }
        return;
      }
      state.requestGuardedAction(() => {
        captureNavigationOrigin(get());
        set({
          activeView: 'assets',
          assetsInitialTab: 'routing',
          memoryLessonId: null,
          memoryEntryId: null,
          mobileDrawerOpen: false,
        });
      });
    },

    openMemoryStudio(lesson) {
      const state = get();
      if (!lesson && state.activeView === 'assets' && state.assetsInitialTab === 'memory') {
        set({ mobileDrawerOpen: false });
        return;
      }
      state.requestGuardedAction(() => {
        captureNavigationOrigin(get());
        if (lesson) get().selectWorkspace(lesson.workspaceId);
        set({
          activeView: 'assets',
          assetsInitialTab: 'memory',
          memoryLessonId: lesson?.lessonId ?? null,
          memoryEntryId: lesson?.entryId ?? null,
          mobileDrawerOpen: false,
        });
      });
    },

    clearChannelRoutingReceipt(channelId) {
      set((state) => {
        if (!(channelId in state.latestRoutingReceiptByChannelId)) {
          return state;
        }
        const next = { ...state.latestRoutingReceiptByChannelId };
        delete next[channelId];
        return { latestRoutingReceiptByChannelId: next };
      });
    },

    async initPresets(input) {
      const res = await deps.getApiClient().initPresets(input);
      set({ skills: res.skills, rosterAgents: res.agents });
    },

    async createSkill(input) {
      const res = await deps.getApiClient().createSkill(input);
      set((state) => ({
        skills: upsertById(state.skills, res.skill),
        skillDetails: { ...state.skillDetails, [res.skill.id]: res.skill },
      }));
    },

    async updateSkill(id, patch) {
      const res = await deps.getApiClient().updateSkill(id, patch);
      set((state) => ({
        skills: upsertById(state.skills, res.skill),
        skillDetails: { ...state.skillDetails, [id]: res.skill },
      }));
    },

    async deleteSkill(id) {
      await deps.getApiClient().deleteSkill(id);
      set((state) => {
        const nextDetails = { ...state.skillDetails };
        delete nextDetails[id];
        return { skills: removeById(state.skills, id), skillDetails: nextDetails };
      });
    },

    async loadSkillDetail(id) {
      const res = await deps.getApiClient().getSkill(id);
      set((state) => ({ skillDetails: { ...state.skillDetails, [id]: res.skill } }));
    },

    async scanLocalSkills(body) {
      const res = await deps.getApiClient().scanSkills(body);
      set({ scannedSkills: res.candidates });
    },

    async importLocalSkills(body) {
      const res = await deps.getApiClient().importSkills(body);
      set((state) => {
        let nextSkills = state.skills;
        for (const imported of res.imported) {
          nextSkills = upsertById(nextSkills, imported);
        }
        return { skills: nextSkills };
      });
    },

    async refreshPendingPermissions() {
      const res = await deps.getApiClient().listPermissions({ status: 'pending' });
      set({ pendingPermissions: Array.isArray(res?.requests) ? res.requests : [] });
    },

    async resolvePermission(requestId, decision, reason) {
      await deps.getApiClient().resolvePermission(requestId, {
        decision,
        ...(reason !== undefined ? { reason } : {}),
      });
      set((state) => ({
        pendingPermissions: state.pendingPermissions.filter((r) => r.requestId !== requestId),
      }));
    },
  };
}
