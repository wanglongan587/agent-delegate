import type {
  AbsorbExternalAssetRequest,
  AbsorbExternalAssetResponse,
  AssetBackupEntry,
  AssetConflictDetail,
  AssetSyncRecord,
  AssetSyncSettings,
  AssetTargetCliId,
  CreateMcpAssetRequestInput,
  CreateMemoryAssetRequestInput,
  CreateScenarioRequestInput,
  ListMemoryAssetsQuery,
  McpAssetServer,
  McpHubServerRuntimeStatus,
  MemoryAssetBlock,
  MemoryGuardrailWarning,
  PreviewMcpSyncRequest,
  PreviewMcpSyncResponse,
  PromoteSkillRequestInput,
  PromoteSkillResponse,
  ResolveConflictRequest,
  RollbackBackupResponse,
  RosterAgent,
  ScenarioProfile,
  SkillMatrixRow,
  SyncAssetResultResponse,
  SyncMcpTargetsRequest,
  SyncMemoryTargetsRequest,
  SyncOperationResultItem,
  SyncSkillTargetsRequest,
  UpdateMcpAssetRequest,
  UpdateMemoryAssetRequest,
  UpdateScenarioRequest,
  UpdateToolSyncSettingsRequest,
  WithdrawSkillTargetsRequest,
  WithdrawSkillTargetsResponse,
} from '@agent-delegate/shared';
import {
  PreviewMcpSyncResponseSchema,
  WithdrawSkillTargetsResponseSchema,
} from '@agent-delegate/shared';
import { create } from 'zustand';
import type { ApiClient } from '../lib/api-client.js';
import { getSharedApiClient, useAppStore } from './app-store.js';
import type { AssetScenarioStoreSnapshot } from './types.js';

export interface AssetScenarioStoreActions {
  setAssetsMounted(mounted: boolean): void;
  setScenarios(scenarios: readonly ScenarioProfile[]): void;
  loadOverview(): Promise<void>;
  loadSkillsMatrix(): Promise<void>;
  loadMcpAssets(): Promise<void>;
  loadMemoryAssets(query?: ListMemoryAssetsQuery): Promise<void>;
  loadBackups(): Promise<void>;
  syncSkills(req: SyncSkillTargetsRequest): Promise<SyncAssetResultResponse>;
  withdrawSkills(req: WithdrawSkillTargetsRequest): Promise<WithdrawSkillTargetsResponse>;
  toggleToolDefault(
    targetCli: AssetTargetCliId,
    patch: Omit<UpdateToolSyncSettingsRequest, 'targetCli'>,
  ): Promise<void>;
  createMcpServer(req: CreateMcpAssetRequestInput): Promise<McpAssetServer>;
  updateMcpServer(id: string, patch: UpdateMcpAssetRequest): Promise<McpAssetServer>;
  deleteMcpServer(id: string): Promise<void>;
  previewMcpSync(req: PreviewMcpSyncRequest): Promise<PreviewMcpSyncResponse>;
  syncMcpServers(req: SyncMcpTargetsRequest): Promise<SyncAssetResultResponse>;
  createMemoryBlock(req: CreateMemoryAssetRequestInput): Promise<MemoryAssetBlock>;
  updateMemoryBlock(id: string, patch: UpdateMemoryAssetRequest): Promise<MemoryAssetBlock>;
  deleteMemoryBlock(id: string): Promise<void>;
  syncMemoryBlocks(req: SyncMemoryTargetsRequest): Promise<SyncAssetResultResponse>;
  absorbExternal(req: AbsorbExternalAssetRequest): Promise<AbsorbExternalAssetResponse>;
  resolveConflict(req: ResolveConflictRequest): Promise<SyncOperationResultItem>;
  dismissConflicts(): void;
  rollbackBackup(backupId: string): Promise<RollbackBackupResponse>;
  createScenario(req: CreateScenarioRequestInput): Promise<ScenarioProfile>;
  updateScenario(id: string, patch: UpdateScenarioRequest): Promise<ScenarioProfile>;
  deleteScenario(id: string): Promise<void>;
  promoteSkillToRole(
    scenarioId: string,
    req: PromoteSkillRequestInput,
  ): Promise<PromoteSkillResponse>;
  refreshAfterSyncEvent(payload: unknown): Promise<void>;
  reset(): void;
}

export type AssetScenarioStore = AssetScenarioStoreSnapshot & AssetScenarioStoreActions;

export interface AssetScenarioStoreDeps {
  getApiClient: () => ApiClient;
  onScenariosSync?: (scenarios: readonly ScenarioProfile[]) => void;
  onRosterAgentUpdated?: (agent: RosterAgent) => void;
  onSkillListRefresh?: () => Promise<void>;
}

function upsertById<T extends { readonly id: string }>(
  list: readonly T[],
  item: T,
): readonly T[] {
  const index = list.findIndex((existing) => existing.id === item.id);
  if (index === -1) {
    return [...list, item];
  }
  const next = [...list];
  next[index] = item;
  return next;
}

function removeById<T extends { readonly id: string }>(
  list: readonly T[],
  id: string,
): readonly T[] {
  return list.filter((item) => item.id !== id);
}

function toInitialSnapshot(): AssetScenarioStoreSnapshot {
  return {
    skillsMatrix: [],
    skillsGuardrails: [],
    toolSyncSettings: [],
    mcpServers: [],
    mcpStatuses: [],
    mcpSyncRecords: [],
    memoryBlocks: [],
    memorySyncRecords: [],
    memoryWarnings: [],
    backups: [],
    pendingConflicts: [],
    scenarios: [],
    assetsMounted: false,
    syncStale: false,
    loadingOverview: false,
    loadingMatrix: false,
    loadingBackups: false,
    syncing: false,
    mutating: false,
    error: null,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function callApiEndpoint<T>(
  apiClient: ApiClient,
  method: 'POST',
  path: string,
  body: unknown,
): Promise<T> {
  const clientAny = apiClient as unknown as {
    request?: <R>(m: string, p: string, b?: unknown) => Promise<R>;
  };
  if (typeof clientAny.request === 'function') {
    return await clientAny.request<T>(method, path, body);
  }
  const token = useAppStore.getState().token;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(`${apiClient.getBaseUrl()}${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Request failed with status ${res.status}`);
  }
  return (await res.json()) as T;
}

export function createAssetScenarioStore(deps: AssetScenarioStoreDeps) {
  return create<AssetScenarioStore>()((set, get) => ({
    ...toInitialSnapshot(),

    setAssetsMounted(assetsMounted) {
      set({ assetsMounted });
    },

    setScenarios(scenarios) {
      set({ scenarios });
    },

    async loadOverview() {
      set({ loadingOverview: true, error: null });
      try {
        const overview = await deps.getApiClient().getAssetsOverview();
        set({
          skillsMatrix: overview.skillsMatrix.rows,
          skillsGuardrails: overview.skillsMatrix.guardrails,
          toolSyncSettings: overview.skillsMatrix.settings,
          mcpServers: overview.mcp.servers,
          mcpStatuses: overview.mcp.statuses,
          mcpSyncRecords: overview.mcp.syncRecords,
          memoryBlocks: overview.memory.blocks,
          memorySyncRecords: overview.memory.syncRecords,
          memoryWarnings: overview.memory.warnings,
          backups: overview.backups,
          syncStale: false,
          loadingOverview: false,
        });
      } catch (err) {
        set({
          loadingOverview: false,
          error: err instanceof Error ? err.message : '加载资产同步总览失败。',
        });
        throw err;
      }
    },

    async loadSkillsMatrix() {
      set({ loadingMatrix: true, error: null });
      try {
        const matrix = await deps.getApiClient().getSkillsMatrix();
        set({
          skillsMatrix: matrix.rows,
          skillsGuardrails: matrix.guardrails,
          toolSyncSettings: matrix.settings,
          loadingMatrix: false,
        });
      } catch (err) {
        set({
          loadingMatrix: false,
          error: err instanceof Error ? err.message : '加载技能分发矩阵失败。',
        });
        throw err;
      }
    },

    async loadMcpAssets() {
      set({ error: null });
      try {
        const res = await deps.getApiClient().listMcpAssets();
        set({
          mcpServers: res.servers,
          mcpStatuses: res.statuses,
          mcpSyncRecords: res.syncRecords,
        });
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : '加载 MCP 服务资产失败。',
        });
        throw err;
      }
    },

    async loadMemoryAssets(query) {
      set({ error: null });
      try {
        const res = await deps.getApiClient().listMemoryAssets(query);
        set({
          memoryBlocks: res.blocks,
          memorySyncRecords: res.syncRecords,
          memoryWarnings: res.warnings,
        });
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : '加载记忆规则块失败。',
        });
        throw err;
      }
    },

    async loadBackups() {
      set({ loadingBackups: true, error: null });
      try {
        const res = await deps.getApiClient().listAssetBackups();
        set({ backups: res.backups, loadingBackups: false });
      } catch (err) {
        set({
          loadingBackups: false,
          error: err instanceof Error ? err.message : '加载回滚快照失败。',
        });
        throw err;
      }
    },

    async syncSkills(req) {
      set({ syncing: true, error: null });
      try {
        const res = await deps.getApiClient().syncSkills(req);
        if (res.conflicts.length > 0) {
          set((state) => ({
            pendingConflicts: [...state.pendingConflicts, ...res.conflicts],
          }));
        }
        await Promise.all([
          get().loadSkillsMatrix().catch(() => undefined),
          get().loadBackups().catch(() => undefined),
        ]);
        set({ syncing: false });
        return res;
      } catch (err) {
        set({
          syncing: false,
          error: err instanceof Error ? err.message : '技能同步失败。',
        });
        throw err;
      }
    },

    async withdrawSkills(req) {
      set({ syncing: true, error: null });
      try {
        const raw = await callApiEndpoint<unknown>(
          deps.getApiClient(),
          'POST',
          '/api/assets/skills/withdraw',
          req,
        );
        const res = WithdrawSkillTargetsResponseSchema.parse(raw);
        await Promise.all([
          get().loadSkillsMatrix().catch(() => undefined),
          get().loadBackups().catch(() => undefined),
        ]);
        set({ syncing: false });
        return res;
      } catch (err) {
        set({
          syncing: false,
          error: err instanceof Error ? err.message : '撤回外部技能失败。',
        });
        throw err;
      }
    },

    async toggleToolDefault(targetCli, patch) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().updateAutoReceive({
          targetCli,
          ...patch,
        });
        set({ toolSyncSettings: res.settings, mutating: false });
        await get().loadSkillsMatrix().catch(() => undefined);
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '更新工具默认接收开关失败。',
        });
        throw err;
      }
    },

    async createMcpServer(req) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().createMcpAsset(req);
        set((state) => ({
          mcpServers: upsertById(state.mcpServers, res.server),
          mutating: false,
        }));
        await get().loadMcpAssets().catch(() => undefined);
        return res.server;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '创建 MCP 服务失败。',
        });
        throw err;
      }
    },

    async updateMcpServer(id, patch) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().updateMcpAsset(id, patch);
        set((state) => ({
          mcpServers: upsertById(state.mcpServers, res.server),
          mutating: false,
        }));
        await get().loadMcpAssets().catch(() => undefined);
        return res.server;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '更新 MCP 服务失败。',
        });
        throw err;
      }
    },

    async deleteMcpServer(id) {
      set({ mutating: true, error: null });
      try {
        await deps.getApiClient().deleteMcpAsset(id);
        set((state) => ({
          mcpServers: removeById(state.mcpServers, id),
          mcpStatuses: state.mcpStatuses.filter((st) => st.serverId !== id),
          mutating: false,
        }));
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '删除 MCP 服务失败。',
        });
        throw err;
      }
    },

    async previewMcpSync(req) {
      set({ error: null });
      try {
        const raw = await callApiEndpoint<unknown>(
          deps.getApiClient(),
          'POST',
          '/api/assets/mcp/preview',
          req,
        );
        return PreviewMcpSyncResponseSchema.parse(raw);
      } catch (err) {
        set({
          error: err instanceof Error ? err.message : '预览 MCP 同步失败。',
        });
        throw err;
      }
    },

    async syncMcpServers(req) {
      set({ syncing: true, error: null });
      try {
        const res = await deps.getApiClient().syncMcpTargets(req);
        if (res.conflicts.length > 0) {
          set((state) => ({
            pendingConflicts: [...state.pendingConflicts, ...res.conflicts],
          }));
        }
        await Promise.all([
          get().loadMcpAssets().catch(() => undefined),
          get().loadBackups().catch(() => undefined),
        ]);
        set({ syncing: false });
        return res;
      } catch (err) {
        set({
          syncing: false,
          error: err instanceof Error ? err.message : 'MCP 配置同步失败。',
        });
        throw err;
      }
    },

    async createMemoryBlock(req) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().createMemoryAsset(req);
        set((state) => ({
          memoryBlocks: upsertById(state.memoryBlocks, res.block),
          mutating: false,
        }));
        await get().loadMemoryAssets().catch(() => undefined);
        return res.block;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '创建记忆规则块失败。',
        });
        throw err;
      }
    },

    async updateMemoryBlock(id, patch) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().updateMemoryAsset(id, patch);
        set((state) => ({
          memoryBlocks: upsertById(state.memoryBlocks, res.block),
          mutating: false,
        }));
        await get().loadMemoryAssets().catch(() => undefined);
        return res.block;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '更新记忆规则块失败。',
        });
        throw err;
      }
    },

    async deleteMemoryBlock(id) {
      set({ mutating: true, error: null });
      try {
        await deps.getApiClient().deleteMemoryAsset(id);
        set((state) => ({
          memoryBlocks: removeById(state.memoryBlocks, id),
          mutating: false,
        }));
        await get().loadMemoryAssets().catch(() => undefined);
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '删除记忆规则块失败。',
        });
        throw err;
      }
    },

    async syncMemoryBlocks(req) {
      set({ syncing: true, error: null });
      try {
        const res = await deps.getApiClient().syncMemoryTargets(req);
        if (res.conflicts.length > 0) {
          set((state) => ({
            pendingConflicts: [...state.pendingConflicts, ...res.conflicts],
          }));
        }
        await Promise.all([
          get().loadMemoryAssets().catch(() => undefined),
          get().loadBackups().catch(() => undefined),
        ]);
        set({ syncing: false });
        return res;
      } catch (err) {
        set({
          syncing: false,
          error: err instanceof Error ? err.message : '记忆规则同步失败。',
        });
        throw err;
      }
    },

    async absorbExternal(req) {
      set({ syncing: true, error: null });
      try {
        const res = await deps.getApiClient().absorbExternalAsset(req);
        if (req.assetKind === 'skill') {
          await deps.onSkillListRefresh?.().catch(() => undefined);
        }
        await Promise.all([
          get().loadOverview().catch(() => undefined),
        ]);
        set({ syncing: false });
        return res;
      } catch (err) {
        set({
          syncing: false,
          error: err instanceof Error ? err.message : '吸纳外部资产失败。',
        });
        throw err;
      }
    },

    async resolveConflict(req) {
      set({ syncing: true, error: null });
      try {
        const result = await deps.getApiClient().resolveAssetConflict(req);
        set((state) => ({
          pendingConflicts: state.pendingConflicts.filter(
            (c) =>
              !(
                c.assetKind === req.assetKind &&
                c.assetId === req.assetId &&
                c.targetCli === req.targetCli
              ),
          ),
          syncing: false,
        }));
        if (req.assetKind === 'skill') {
          await deps.onSkillListRefresh?.().catch(() => undefined);
        }
        await get().loadOverview().catch(() => undefined);
        return result;
      } catch (err) {
        set({
          syncing: false,
          error: err instanceof Error ? err.message : '解决同步冲突失败。',
        });
        throw err;
      }
    },

    dismissConflicts() {
      set({ pendingConflicts: [] });
    },

    async rollbackBackup(backupId) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().restoreAssetBackup(backupId);
        await get().loadOverview().catch(() => undefined);
        set({ mutating: false });
        return res;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '恢复快照失败。',
        });
        throw err;
      }
    },

    async createScenario(req) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().createScenario(req);
        const nextScenarios = upsertById(get().scenarios, res.scenario);
        set({ scenarios: nextScenarios, mutating: false });
        deps.onScenariosSync?.(nextScenarios);
        return res.scenario;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '创建业务场景失败。',
        });
        throw err;
      }
    },

    async updateScenario(id, patch) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().updateScenario(id, patch);
        const nextScenarios = upsertById(get().scenarios, res.scenario);
        set({ scenarios: nextScenarios, mutating: false });
        deps.onScenariosSync?.(nextScenarios);
        return res.scenario;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '更新业务场景失败。',
        });
        throw err;
      }
    },

    async deleteScenario(id) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().deleteScenario(id);
        const nextScenarios = removeById(get().scenarios, res.deletedId);
        set({ scenarios: nextScenarios, mutating: false });
        deps.onScenariosSync?.(nextScenarios);
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '删除业务场景失败。',
        });
        throw err;
      }
    },

    async promoteSkillToRole(scenarioId, req) {
      set({ mutating: true, error: null });
      try {
        const res = await deps.getApiClient().promoteSkillToRole(scenarioId, req);
        let nextScenarios = get().scenarios;
        if (res.scenario !== null) {
          nextScenarios = upsertById(nextScenarios, res.scenario);
        }
        set({ scenarios: nextScenarios, mutating: false });
        deps.onRosterAgentUpdated?.(res.role);
        if (res.scenario !== null) {
          deps.onScenariosSync?.(nextScenarios);
        }
        return res;
      } catch (err) {
        set({
          mutating: false,
          error: err instanceof Error ? err.message : '提升为角色长期技能失败。',
        });
        throw err;
      }
    },

    async refreshAfterSyncEvent(payload) {
      if (!get().assetsMounted) {
        set({ syncStale: true });
        return;
      }
      const assetKind =
        isObjectRecord(payload) && typeof payload['assetKind'] === 'string'
          ? payload['assetKind']
          : null;
      if (assetKind === 'skill') {
        await Promise.all([
          get().loadSkillsMatrix().catch(() => undefined),
          get().loadBackups().catch(() => undefined),
        ]);
      } else if (assetKind === 'mcp_server') {
        await Promise.all([
          get().loadMcpAssets().catch(() => undefined),
          get().loadBackups().catch(() => undefined),
        ]);
      } else if (assetKind === 'memory_block') {
        await Promise.all([
          get().loadMemoryAssets().catch(() => undefined),
          get().loadBackups().catch(() => undefined),
        ]);
      } else {
        await get().loadOverview().catch(() => undefined);
      }
    },

    reset() {
      set(toInitialSnapshot());
    },
  }));
}

export const useAssetScenarioStore = createAssetScenarioStore({
  getApiClient: getSharedApiClient,
  onScenariosSync: (scenarios) => {
    useAppStore.setState({ scenarios });
  },
  onRosterAgentUpdated: (agent) => {
    useAppStore.setState((state) => ({
      rosterAgents: upsertById(state.rosterAgents, agent),
    }));
  },
  onSkillListRefresh: async () => {
    const skillsRes = await getSharedApiClient().listSkills();
    if (Array.isArray(skillsRes?.skills)) {
      useAppStore.setState({ skills: skillsRes.skills });
    }
  },
});
