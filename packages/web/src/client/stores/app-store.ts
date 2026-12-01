import type {
  AdapterId,
  AgentMemo,
  CanonicalAgentEvent,
  CreateRosterAgentRequest,
  CreateSkillRequest,
  EventEnvelope,
  GroupTurnStatePayload,
  PermissionDecision,
  PermissionRequestRecord,
  RosterAgent,
  RuntimeStatusResponse,
  ScanLocalSkillsRequest,
  Skill,
  UpdateAgentMemoRequest,
  UpdateRosterAgentRequest,
  UpdateSkillRequest,
  UpdateWorkspaceMemoryRequest,
  UpdateWorkspaceRequest,
  UsageUpdatedEvent,
  Workspace,
  WorkspaceMemory,
} from '@agent-delegate/shared';
import { create } from 'zustand';
import {
  ApiClient,
  type CreateRosterAgentInput,
  type CreateSkillInput,
  type CreateWorkspaceInput,
  type ImportLocalSkillsInput,
  type InitPresetsInput,
  type SyncWorkspaceMemoryInput,
} from '../lib/api-client.js';
import {
  bootstrapTokenFromLocation,
  clearStoredToken,
  setStoredToken,
} from '../lib/auth.js';
import { DaemonWsClient, type WsConnectionStatus } from '../lib/ws-client.js';
import type {
  AgentLiveStatus,
  AppStoreSnapshot,
  ClientNotification,
  RightWorkbenchTab,
  RunUsageWatermark,
  ThemeMode,
} from './types.js';

export interface AppStoreActions {
  setToken(token: string | null): void;
  bootstrapAuth(): Promise<string | null>;
  loginWithToken(token: string): Promise<boolean>;
  logout(reason?: string): void;
  setWsStatus(status: WsConnectionStatus, latestSeqId?: number): void;
  setTheme(theme: ThemeMode): void;
  setRightTab(tab: RightWorkbenchTab): void;
  setRightPanelOpen(open: boolean): void;
  selectWorkspace(workspaceId: string | null): void;
  loadInitialData(): Promise<void>;
  refreshRuntimeStatus(refreshQuota?: boolean): Promise<RuntimeStatusResponse>;
  refreshDoctor(includeQuota?: boolean): Promise<void>;
  createWorkspace(input: CreateWorkspaceInput): Promise<Workspace>;
  updateWorkspace(id: string, patch: UpdateWorkspaceRequest): Promise<Workspace>;
  deleteWorkspace(id: string): Promise<void>;
  loadWorkspaceMemory(id: string): Promise<WorkspaceMemory>;
  saveWorkspaceMemory(id: string, body: UpdateWorkspaceMemoryRequest): Promise<WorkspaceMemory>;
  syncWorkspaceMemory(id: string, body: SyncWorkspaceMemoryInput): Promise<WorkspaceMemory>;
  createRosterAgent(input: CreateRosterAgentInput): Promise<RosterAgent>;
  updateRosterAgent(id: string, patch: UpdateRosterAgentRequest): Promise<RosterAgent>;
  deleteRosterAgent(id: string): Promise<void>;
  loadAgentMemo(id: string): Promise<AgentMemo>;
  saveAgentMemo(id: string, body: UpdateAgentMemoRequest): Promise<AgentMemo>;
  initPresets(input?: InitPresetsInput): Promise<void>;
  createSkill(input: CreateSkillInput): Promise<void>;
  updateSkill(id: string, patch: UpdateSkillRequest): Promise<void>;
  deleteSkill(id: string): Promise<void>;
  loadSkillDetail(id: string): Promise<void>;
  scanLocalSkills(body?: ScanLocalSkillsRequest): Promise<void>;
  importLocalSkills(body: ImportLocalSkillsInput): Promise<void>;
  refreshPendingPermissions(): Promise<void>;
  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void>;
  pushNotification(
    level: ClientNotification['level'],
    title: string,
    message: string,
  ): void;
  dismissNotification(id: string): void;
  handleDomainEvent(event: EventEnvelope): void;
  reset(): void;
}

export type AppStore = AppStoreSnapshot & AppStoreActions;

export interface AppStoreDeps {
  getApiClient: () => ApiClient;
  onAuthenticated?: (token: string) => void;
  onLoggedOut?: () => void;
  readonly notificationAutoDismissMs?: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function toInitialAppSnapshot(): AppStoreSnapshot {
  return {
    token: null,
    authStatus: 'checking',
    authError: null,
    wsStatus: 'DISCONNECTED',
    latestSeqId: 0,
    theme: 'dark',
    rightTab: 'dag',
    rightPanelOpen: true,
    health: null,
    runtimeStatus: null,
    runtimeStatusBaselineSeqId: 0,
    runUsageWatermarks: {},
    doctorReport: null,
    doctorScanning: false,
    workspaces: [],
    selectedWorkspaceId: null,
    workspaceMemories: {},
    rosterAgents: [],
    agentMemos: {},
    skills: [],
    skillDetails: {},
    scannedSkills: [],
    roomTemplates: [],
    pendingPermissions: [],
    activeRunsByAgentId: {},
    notifications: [],
    loading: false,
    error: null,
  };
}

let notificationSeq = 0;

function extractUsageEvent(event: EventEnvelope): UsageUpdatedEvent | null {
  if (event.event_type === 'agent.usage_updated' && isObjectRecord(event.payload)) {
    const p = event.payload;
    if (
      p['type'] === 'usage_updated' &&
      typeof p['runId'] === 'string' &&
      typeof p['inputTokens'] === 'number' &&
      typeof p['outputTokens'] === 'number'
    ) {
      return p as UsageUpdatedEvent;
    }
  }
  if (event.event_type === 'subtask_run.output' && isObjectRecord(event.payload)) {
    const inner = event.payload['event'];
    if (
      isObjectRecord(inner) &&
      inner['type'] === 'usage_updated' &&
      typeof inner['runId'] === 'string' &&
      typeof inner['inputTokens'] === 'number' &&
      typeof inner['outputTokens'] === 'number'
    ) {
      return inner as UsageUpdatedEvent;
    }
  }
  return null;
}

function extractTurnStartedRunId(event: EventEnvelope): string | null {
  if (event.event_type === 'agent.turn_started' && isObjectRecord(event.payload)) {
    const runId = event.payload['runId'];
    return typeof runId === 'string' ? runId : null;
  }
  if (event.event_type === 'subtask_run.output' && isObjectRecord(event.payload)) {
    const inner = event.payload['event'];
    if (isObjectRecord(inner) && inner['type'] === 'turn_started') {
      const runId = inner['runId'];
      return typeof runId === 'string' ? runId : null;
    }
  }
  return null;
}

export function createAppStore(deps: AppStoreDeps) {
  const autoDismissMs = deps.notificationAutoDismissMs ?? 4000;
  const notificationTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function clearNotificationTimer(id: string): void {
    const existing = notificationTimers.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      notificationTimers.delete(id);
    }
  }

  return create<AppStore>()((set, get) => ({
    ...toInitialAppSnapshot(),

    setToken(token) {
      set({ token });
    },

    async bootstrapAuth() {
      set({ authStatus: 'checking', authError: null });
      const token = bootstrapTokenFromLocation();
      if (token === null) {
        set({ token: null, authStatus: 'unauthenticated', authError: null });
        return null;
      }
      set({ token });
      try {
        const health = await deps.getApiClient().getHealth();
        set({
          health,
          latestSeqId: Math.max(get().latestSeqId, health.latestSeqId),
          authStatus: 'authenticated',
          authError: null,
        });
        deps.onAuthenticated?.(token);
        return token;
      } catch (err) {
        clearStoredToken();
        set({
          token: null,
          authStatus: 'invalid_token',
          authError: err instanceof Error ? err.message : '令牌校验失败。',
        });
        return null;
      }
    },

    async loginWithToken(rawToken) {
      const trimmed = rawToken.trim();
      if (trimmed.length === 0) {
        set({ authStatus: 'invalid_token', authError: '守护进程令牌不能为空。' });
        return false;
      }
      set({ authStatus: 'checking', authError: null, token: trimmed });
      try {
        const health = await deps.getApiClient().getHealth();
        setStoredToken(trimmed);
        set({
          token: trimmed,
          health,
          latestSeqId: Math.max(get().latestSeqId, health.latestSeqId),
          authStatus: 'authenticated',
          authError: null,
        });
        deps.onAuthenticated?.(trimmed);
        return true;
      } catch (err) {
        clearStoredToken();
        set({
          token: null,
          authStatus: 'invalid_token',
          authError: err instanceof Error ? err.message : '守护进程令牌无效。',
        });
        return false;
      }
    },

    logout(reason) {
      clearStoredToken();
      set({
        token: null,
        authStatus: reason ? 'invalid_token' : 'unauthenticated',
        authError: reason ?? null,
        wsStatus: 'DISCONNECTED',
      });
      deps.onLoggedOut?.();
    },

    setWsStatus(wsStatus, latestSeqId) {
      set((state) => ({
        wsStatus,
        latestSeqId:
          latestSeqId !== undefined ? Math.max(state.latestSeqId, latestSeqId) : state.latestSeqId,
      }));
    },

    setTheme(theme) {
      set({ theme });
      if (typeof globalThis.document !== 'undefined') {
        globalThis.document.documentElement.setAttribute('data-theme', theme);
      }
    },

    setRightTab(rightTab) {
      set({ rightTab, rightPanelOpen: true });
    },

    setRightPanelOpen(rightPanelOpen) {
      set({ rightPanelOpen });
    },

    selectWorkspace(selectedWorkspaceId) {
      set({ selectedWorkspaceId });
    },

    async loadInitialData() {
      const api = deps.getApiClient();
      set({ loading: true, error: null });
      try {
        const [
          health,
          runtimeStatus,
          doctorReport,
          wsRes,
          rosterRes,
          skillsRes,
          templatesRes,
          permsRes,
        ] = await Promise.all([
          api.getHealth(),
          api.getRuntimeStatus(),
          api.getDoctor(),
          api.listWorkspaces(),
          api.listRosterAgents(),
          api.listSkills(),
          api.listRoomTemplates(),
          api.listPermissions({ status: 'pending' }),
        ]);

        const currentSelected = get().selectedWorkspaceId;
        const selectedStillExists =
          currentSelected !== null && wsRes.workspaces.some((w) => w.id === currentSelected);
        const nextSelected = selectedStillExists
          ? currentSelected
          : (wsRes.workspaces[0]?.id ?? null);

        set((state) => ({
          health,
          runtimeStatus,
          runtimeStatusBaselineSeqId: runtimeStatus.latestSeqId,
          doctorReport,
          workspaces: wsRes.workspaces,
          selectedWorkspaceId: nextSelected,
          rosterAgents: rosterRes.agents,
          skills: skillsRes.skills,
          roomTemplates: templatesRes.templates,
          pendingPermissions: permsRes.requests,
          latestSeqId: Math.max(state.latestSeqId, health.latestSeqId, runtimeStatus.latestSeqId),
          loading: false,
        }));
      } catch (err) {
        set({
          loading: false,
          error: err instanceof Error ? err.message : '加载工作台初始数据失败。',
        });
        throw err;
      }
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
        const doctorReport = await deps.getApiClient().scanDoctor({ includeQuota });
        set({ doctorReport, doctorScanning: false });
      } catch (err) {
        set({ doctorScanning: false });
        throw err;
      }
    },

    async createWorkspace(input) {
      const res = await deps.getApiClient().createWorkspace(input);
      set((state) => ({
        workspaces: upsertById(state.workspaces, res.workspace),
        selectedWorkspaceId: state.selectedWorkspaceId ?? res.workspace.id,
      }));
      return res.workspace;
    },

    async updateWorkspace(id, patch) {
      const res = await deps.getApiClient().updateWorkspace(id, patch);
      set((state) => ({
        workspaces: upsertById(state.workspaces, res.workspace),
      }));
      return res.workspace;
    },

    async deleteWorkspace(id) {
      await deps.getApiClient().deleteWorkspace(id);
      set((state) => {
        const workspaces = removeById(state.workspaces, id);
        const selectedWorkspaceId =
          state.selectedWorkspaceId === id ? (workspaces[0]?.id ?? null) : state.selectedWorkspaceId;
        return { workspaces, selectedWorkspaceId };
      });
    },

    async loadWorkspaceMemory(id) {
      const res = await deps.getApiClient().getWorkspaceMemory(id);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
      }));
      return res.memory;
    },

    async saveWorkspaceMemory(id, body) {
      const res = await deps.getApiClient().updateWorkspaceMemory(id, body);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
      }));
      return res.memory;
    },

    async syncWorkspaceMemory(id, body) {
      const res = await deps.getApiClient().syncWorkspaceMemory(id, body);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
        workspaces: upsertById(state.workspaces, res.workspace),
      }));
      return res.memory;
    },

    async createRosterAgent(input) {
      const res = await deps.getApiClient().createRosterAgent(input);
      set((state) => ({
        rosterAgents: upsertById(state.rosterAgents, res.agent),
      }));
      return res.agent;
    },

    async updateRosterAgent(id, patch) {
      const res = await deps.getApiClient().updateRosterAgent(id, patch);
      set((state) => ({
        rosterAgents: upsertById(state.rosterAgents, res.agent),
      }));
      return res.agent;
    },

    async deleteRosterAgent(id) {
      await deps.getApiClient().deleteRosterAgent(id);
      set((state) => ({
        rosterAgents: removeById(state.rosterAgents, id),
      }));
    },

    async loadAgentMemo(id) {
      const res = await deps.getApiClient().getAgentMemo(id);
      set((state) => ({
        agentMemos: { ...state.agentMemos, [id]: res.memo },
      }));
      return res.memo;
    },

    async saveAgentMemo(id, body) {
      const res = await deps.getApiClient().updateAgentMemo(id, body);
      set((state) => ({
        agentMemos: { ...state.agentMemos, [id]: res.memo },
      }));
      return res.memo;
    },

    async initPresets(input) {
      const res = await deps.getApiClient().initPresets(input);
      set({
        skills: res.skills,
        rosterAgents: res.agents,
        roomTemplates: res.roomTemplates,
      });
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
        return {
          skills: removeById(state.skills, id),
          skillDetails: nextDetails,
        };
      });
    },

    async loadSkillDetail(id) {
      const res = await deps.getApiClient().getSkill(id);
      set((state) => ({
        skillDetails: { ...state.skillDetails, [id]: res.skill },
      }));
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
      set({ pendingPermissions: res.requests });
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

    pushNotification(level, title, message) {
      const id = `notif_${++notificationSeq}`;
      const entry: ClientNotification = {
        id,
        level,
        title,
        message,
        createdAt: new Date().toISOString(),
      };
      const prevNotifications = get().notifications;
      if (prevNotifications.length >= 20) {
        const evicted = prevNotifications.slice(0, prevNotifications.length - 19);
        for (const old of evicted) {
          clearNotificationTimer(old.id);
        }
      }
      set((state) => ({
        notifications: [...state.notifications.slice(-19), entry],
      }));
      if ((level === 'success' || level === 'info') && autoDismissMs > 0) {
        const timer = setTimeout(() => {
          notificationTimers.delete(id);
          get().dismissNotification(id);
        }, autoDismissMs);
        const unref = (timer as unknown as { readonly unref?: () => void }).unref;
        if (typeof unref === 'function') {
          unref.call(timer);
        }
        notificationTimers.set(id, timer);
      }
    },

    dismissNotification(id) {
      clearNotificationTimer(id);
      set((state) => ({
        notifications: state.notifications.filter((n) => n.id !== id),
      }));
    },

    handleDomainEvent(event) {
      set((state) => ({
        latestSeqId: Math.max(state.latestSeqId, event.seq_id),
      }));

      const payload = event.payload;
      switch (event.event_type) {
        case 'workspace.created':
        case 'workspace.updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['workspace'])) {
            const workspace = payload['workspace'] as Workspace;
            set((state) => ({
              workspaces: upsertById(state.workspaces, workspace),
            }));
          }
          break;
        }
        case 'workspace.deleted': {
          if (isObjectRecord(payload) && typeof payload['workspaceId'] === 'string') {
            const workspaceId = payload['workspaceId'];
            set((state) => {
              const workspaces = removeById(state.workspaces, workspaceId);
              const selectedWorkspaceId =
                state.selectedWorkspaceId === workspaceId
                  ? (workspaces[0]?.id ?? null)
                  : state.selectedWorkspaceId;
              return { workspaces, selectedWorkspaceId };
            });
          }
          break;
        }
        case 'workspace.memory_updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['memory'])) {
            const memory = payload['memory'] as WorkspaceMemory;
            set((state) => ({
              workspaceMemories: { ...state.workspaceMemories, [memory.workspaceId]: memory },
            }));
          }
          break;
        }
        case 'roster_agent.created':
        case 'roster_agent.updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['agent'])) {
            const agent = payload['agent'] as RosterAgent;
            set((state) => ({
              rosterAgents: upsertById(state.rosterAgents, agent),
            }));
          }
          break;
        }
        case 'roster_agent.deleted': {
          if (isObjectRecord(payload) && typeof payload['rosterAgentId'] === 'string') {
            const id = payload['rosterAgentId'];
            set((state) => ({
              rosterAgents: removeById(state.rosterAgents, id),
            }));
          }
          break;
        }
        case 'roster_agent.memo_updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['memo'])) {
            const memo = payload['memo'] as AgentMemo;
            set((state) => ({
              agentMemos: { ...state.agentMemos, [memo.rosterAgentId]: memo },
            }));
          }
          break;
        }
        case 'skill.created':
        case 'skill.updated':
        case 'skill.imported': {
          if (isObjectRecord(payload) && isObjectRecord(payload['skill'])) {
            const skill = payload['skill'] as Skill;
            set((state) => ({
              skills: upsertById(state.skills, skill),
            }));
          }
          break;
        }
        case 'skill.deleted': {
          if (isObjectRecord(payload) && typeof payload['skillId'] === 'string') {
            const id = payload['skillId'];
            set((state) => {
              const nextDetails = { ...state.skillDetails };
              delete nextDetails[id];
              return {
                skills: removeById(state.skills, id),
                skillDetails: nextDetails,
              };
            });
          }
          break;
        }
        case 'presets.initialized': {
          void Promise.all([
            deps.getApiClient().listRosterAgents(),
            deps.getApiClient().listSkills(),
          ]).then(([rosterRes, skillsRes]) => {
            set({ rosterAgents: rosterRes.agents, skills: skillsRes.skills });
          }).catch(() => {
            // Best-effort background refresh; explicit loadInitialData recovers if transient.
          });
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
              runId: typeof p['runId'] === 'string' ? p['runId'] : event.run_id ?? 'unknown',
              sessionId: typeof p['sessionId'] === 'string' ? p['sessionId'] : 'unknown',
              workspaceId: event.workspace_id,
              channelId: event.channel_id,
              toolName: typeof p['toolName'] === 'string' ? p['toolName'] : 'tool',
              category: (typeof p['category'] === 'string'
                ? p['category']
                : 'other') as PermissionRequestRecord['category'],
              description:
                typeof p['description'] === 'string' ? p['description'] : '请求执行权限',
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
              const exists = state.pendingPermissions.some(
                (r) => r.requestId === optimistic.requestId,
              );
              return exists
                ? state
                : { pendingPermissions: [...state.pendingPermissions, optimistic] };
            });
            // Enrich with subtaskId / agentId / adapterId from REST endpoint (Edge Case 7).
            void get().refreshPendingPermissions().catch(() => {
              // Keep optimistic card if enrichment fails transiently.
            });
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
        default:
          break;
      }

      // Live active-run concurrency updates from run.* events
      if (event.event_type.startsWith('run.') && isObjectRecord(payload)) {
        const adapterId = payload['adapterId'] as AdapterId | undefined;
        const status = payload['status'];
        if (adapterId && typeof status === 'string') {
          set((state) => {
            if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
              return state;
            }
            const isStarting = status === 'queued' || status === 'starting';
            const isTerminal =
              status === 'completed' ||
              status === 'failed' ||
              status === 'aborted' ||
              status === 'stopped' ||
              status === 'timed_out';
            if (!isStarting && !isTerminal) {
              return state;
            }
            const delta = isStarting ? 1 : -1;
            const prevAdapterCount = state.runtimeStatus.perAdapterActive[adapterId] ?? 0;
            const nextAdapterCount = Math.max(0, prevAdapterCount + delta);
            const nextActiveRuns = Math.max(0, state.runtimeStatus.activeRuns + delta);
            return {
              runtimeStatus: {
                ...state.runtimeStatus,
                activeRuns: nextActiveRuns,
                perAdapterActive: {
                  ...state.runtimeStatus.perAdapterActive,
                  [adapterId]: nextAdapterCount,
                },
                latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
              },
            };
          });
        }
      }

      // Monotonic single-count usage & turn tracking across agent.* and subtask_run.output
      const turnStartedRunId = extractTurnStartedRunId(event);
      if (turnStartedRunId !== null) {
        set((state) => {
          if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
            return state;
          }
          const prev = state.runUsageWatermarks[turnStartedRunId] ?? {
            inputTokens: 0,
            outputTokens: 0,
            turnCounted: false,
          };
          if (prev.turnCounted) {
            return state;
          }
          return {
            runUsageWatermarks: {
              ...state.runUsageWatermarks,
              [turnStartedRunId]: { ...prev, turnCounted: true },
            },
            runtimeStatus: {
              ...state.runtimeStatus,
              usage: {
                ...state.runtimeStatus.usage,
                turns: state.runtimeStatus.usage.turns + 1,
              },
              latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
            },
          };
        });
      }

      const usageEvent = extractUsageEvent(event);
      if (usageEvent !== null) {
        set((state) => {
          if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
            return state;
          }
          const prev = state.runUsageWatermarks[usageEvent.runId] ?? {
            inputTokens: 0,
            outputTokens: 0,
            turnCounted: false,
          };
          const safeIn = Number.isFinite(usageEvent.inputTokens) && usageEvent.inputTokens >= 0
            ? Math.trunc(usageEvent.inputTokens)
            : 0;
          const safeOut = Number.isFinite(usageEvent.outputTokens) && usageEvent.outputTokens >= 0
            ? Math.trunc(usageEvent.outputTokens)
            : 0;
          const nextIn = Math.max(prev.inputTokens, safeIn);
          const nextOut = Math.max(prev.outputTokens, safeOut);
          const deltaIn = nextIn - prev.inputTokens;
          const deltaOut = nextOut - prev.outputTokens;
          if (deltaIn === 0 && deltaOut === 0) {
            return state;
          }
          return {
            runUsageWatermarks: {
              ...state.runUsageWatermarks,
              [usageEvent.runId]: {
                ...prev,
                inputTokens: nextIn,
                outputTokens: nextOut,
              },
            },
            runtimeStatus: {
              ...state.runtimeStatus,
              usage: {
                ...state.runtimeStatus.usage,
                inputTokens: state.runtimeStatus.usage.inputTokens + deltaIn,
                outputTokens: state.runtimeStatus.usage.outputTokens + deltaOut,
                totalTokens: state.runtimeStatus.usage.totalTokens + deltaIn + deltaOut,
              },
              latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
            },
          };
        });
      }
    },

    reset() {
      for (const timer of notificationTimers.values()) {
        clearTimeout(timer);
      }
      notificationTimers.clear();
      set(toInitialAppSnapshot());
    },
  }));
}

export type {
  CanonicalAgentEvent,
  CreateRosterAgentRequest,
  CreateSkillRequest,
};

type DomainEventListener = (event: EventEnvelope) => void;
const domainEventListeners = new Set<DomainEventListener>();

export function registerDomainEventListener(listener: DomainEventListener): () => void {
  domainEventListeners.add(listener);
  return () => {
    domainEventListeners.delete(listener);
  };
}

export function dispatchDomainEvent(event: EventEnvelope): void {
  useAppStore.getState().handleDomainEvent(event);
  for (const listener of domainEventListeners) {
    listener(event);
  }
}

let customApiClient: ApiClient | null = null;

export function setSharedApiClient(client: ApiClient | null): void {
  customApiClient = client;
}

const defaultApiClient = new ApiClient({
  getToken: () => useAppStore.getState().token,
  onUnauthorized: () => {
    useAppStore.getState().logout('会话未授权（401），请重新输入守护进程令牌。');
  },
});

export function getSharedApiClient(): ApiClient {
  return customApiClient ?? defaultApiClient;
}

let sharedWsClient: DaemonWsClient | null = null;

export function getSharedWsClient(): DaemonWsClient {
  if (sharedWsClient === null) {
    sharedWsClient = new DaemonWsClient({
      fetchEvents: (afterSeq, limit) =>
        getSharedApiClient().getEvents({ after_seq: afterSeq, limit }),
      onEvent: (event) => {
        dispatchDomainEvent(event);
      },
      onStatusChange: (status, latestSeqId) => {
        useAppStore.getState().setWsStatus(status, latestSeqId);
      },
      onUnauthorized: (reason) => {
        useAppStore.getState().logout(reason);
      },
      onError: (err) => {
        useAppStore.getState().pushNotification('warning', 'WebSocket 连接提示', err.message);
      },
    });
  }
  return sharedWsClient;
}

export const useAppStore = createAppStore({
  getApiClient: getSharedApiClient,
  onAuthenticated: (token) => {
    getSharedWsClient().connect(token, useAppStore.getState().latestSeqId);
  },
  onLoggedOut: () => {
    sharedWsClient?.close();
  },
});

