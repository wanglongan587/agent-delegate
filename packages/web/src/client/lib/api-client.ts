import type {
  AbortChannelResponse,
  AbortDriverRunResponse,
  AdapterId,
  AddChannelMemberRequest,
  AgentDomain,
  AgentMemoResponse,
  ApprovePlanRequest,
  ApprovePlanResponse,
  CancelPlanRequestInput,
  CancelPlanResponse,
  ChannelMemberResponse,
  ChannelResponse,
  ContinueGroupRoomRequest,
  ContinueGroupRoomResponse,
  ContinueSubtaskRequest,
  CreateChannelRequestInput,
  CreateDriverRunRequest,
  CreateDriverRunResponse,
  CreatePlanFromRfcRequestInput,
  CreatePlanFromRfcResponse,
  CreatePlanPrRequestInput,
  CreatePlanPrResponse,
  DeleteChannelResponse,
  DeleteRosterAgentResponse,
  DeleteSkillResponse,
  DeleteWorkspaceResponse,
  DiffDecisionRequestInput,
  DiffDecisionResponse,
  DiffRevertRequestInput,
  DiffRevertResponse,
  DiffUndoRequestInput,
  DiffUndoResponse,
  DoctorReport,
  DoctorScanRequest,
  DriverRunDetailResponse,
  DriversModelsResponse,
  EventsPageResponse,
  EventsQueryInput,
  ExtractRequirementCardRequest,
  ForkNativeSessionRequestInput,
  ForkNativeSessionResponse,
  GetNativeSessionBriefingQuery,
  GetNativeSessionBriefingResponse,
  GetNativeSessionTranscriptQuery,
  GetNativeSessionTranscriptResponse,
  GetPlanDiffQueryInput,
  GetSubtaskDiffQueryInput,
  GetSubtaskLogsQueryInput,
  GetWorkspaceDiffQueryInput,
  GroupRoomDetailResponse,
  HandoffNativeSessionRequestInput,
  HandoffNativeSessionResponse,
  HandoffRequirementCardRequest,
  HandoffRequirementCardResponse,
  HealthResponse,
  ImportLocalSkillsResponse,
  InitPresetsResponse,
  ListChannelMembersResponse,
  ListChannelMessagesQueryInput,
  ListChannelMessagesResponse,
  ListChannelsQuery,
  ListChannelsResponse,
  ListNativeSessionsQueryInput,
  ListNativeSessionsResponse,
  ListPermissionsQuery,
  ListPermissionsResponse,
  ListPlansQuery,
  ListPlansResponse,
  ListRequirementCardsResponse,
  ListRoomTemplatesResponse,
  ListRosterAgentsQuery,
  ListRosterAgentsResponse,
  ListScenariosQuery,
  ListScenariosResponse,
  ListSkillsResponse,
  ListWorkspacesResponse,
  McpServerRef,
  MergePlanRequestInput,
  MergePlanResponse,
  NativeSessionScanRootsConfig,
  PauseGroupRoomResponse,
  PausePlanRequestInput,
  PauseSubtaskRequest,
  PlanDetailResponse,
  PlanDiffResponse,
  PlanStateMutationResponse,
  PostChannelMessageRequestInput,
  PostChannelMessageResponse,
  PostDirectorInstructionRequestInput,
  PostDirectorInstructionResponse,
  QueueChannelMessageRequest,
  QueueChannelMessageResponse,
  ReasoningEffort,
  ReassignSubtaskRequestInput,
  ReindexNativeSessionsRequestInput,
  ReindexNativeSessionsResponse,
  RemoveChannelMemberResponse,
  RequirementCardResponse,
  ResolvePermissionRequest,
  ResolvePermissionResponse,
  RestoreWorktreeSnapshotResponse,
  ResumePlanRequest,
  RfcSynthesizeRequestInput,
  RfcSynthesizeResponse,
  RosterAgentResponse,
  RuntimeStatusResponse,
  ScanLocalSkillsRequest,
  ScanLocalSkillsResponse,
  ScopedDiffResponse,
  SilentGitInitRequestInput,
  SilentGitInitResponse,
  SkillDetailResponse,
  SkillTemplateFile,
  SteerChannelRequest,
  SteerChannelResponse,
  SubtaskLogsResponse,
  SubtaskMutationResponse,
  SyncWorkspaceMemoryResponse,
  TrustMode,
  UpdateAgentMemoRequest,
  UpdateChannelMemberRequest,
  UpdateChannelRequest,
  UpdateGroupRoomRequest,
  UpdateNativeSessionScanRootsRequestInput,
  UpdateRequirementCardRequest,
  UpdateRosterAgentRequest,
  UpdateSkillRequest,
  UpdateWorkspaceMemoryRequest,
  UpdateWorkspaceRequest,
  WorkspaceApplyRequestInput,
  WorkspaceApplyResponse,
  WorkspaceKind,
  WorkspaceMemoryResponse,
  WorkspaceMemorySyncDirection,
  WorkspaceResponse,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/shared';
import {
  AbsorbExternalAssetResponseSchema,
  AssetsOverviewResponseSchema,
  DeleteMcpAssetResponseSchema,
  DeleteMemoryAssetResponseSchema,
  DeleteScenarioResponseSchema,
  DriverRunReceiptResponseSchema,
  ListAssetBackupsResponseSchema,
  ListMcpAssetsResponseSchema,
  ListMemoryAssetsResponseSchema,
  McpAssetResponseSchema,
  MemoryAssetResponseSchema,
  PromoteSkillResponseSchema,
  RollbackBackupResponseSchema,
  ScenarioResponseSchema,
  SkillsMatrixResponseSchema,
  SyncAssetResultResponseSchema,
  SyncOperationResultItemSchema,
  UpdateToolSyncSettingsResponseSchema,
  type AbsorbExternalAssetRequest,
  type AbsorbExternalAssetResponse,
  type AssetsOverviewResponse,
  type CreateMcpAssetRequestInput,
  type CreateMemoryAssetRequestInput,
  type CreateScenarioRequestInput,
  type DeleteMcpAssetResponse,
  type DeleteMemoryAssetResponse,
  type DeleteScenarioResponse,
  type DriverRunReceiptResponse,
  type ListAssetBackupsResponse,
  type ListMcpAssetsResponse,
  type ListMemoryAssetsQuery,
  type ListMemoryAssetsResponse,
  type McpAssetResponse,
  type MemoryAssetResponse,
  type PromoteSkillRequestInput,
  type PromoteSkillResponse,
  type ResolveConflictRequest,
  type RollbackBackupResponse,
  type ScenarioResponse,
  type SkillsMatrixResponse,
  type SyncAssetResultResponse,
  type SyncMcpTargetsRequest,
  type SyncMemoryTargetsRequest,
  type SyncOperationResultItem,
  type SyncSkillTargetsRequest,
  type UnifiedAssetSyncRequest,
  type UpdateMcpAssetRequest,
  type UpdateMemoryAssetRequest,
  type UpdateScenarioRequest,
  type UpdateToolSyncSettingsRequest,
  type UpdateToolSyncSettingsResponse,
} from '@agent-delegate/shared';

export interface CreateWorkspaceInput {
  readonly name?: string;
  readonly path?: string;
  readonly kind?: WorkspaceKind;
  readonly repoPath?: string | null;
  readonly defaultBranch?: string | null;
  readonly defaultTrustMode?: TrustMode;
  readonly worktreeInitHook?: string | null;
  readonly worktreeInclude?: readonly string[];
  readonly linkedRepoDocPaths?: readonly string[];
}

export interface SyncWorkspaceMemoryInput {
  readonly direction: WorkspaceMemorySyncDirection;
  readonly repoDocPath?: string;
  readonly linkPath?: boolean;
}

export interface CreateRosterAgentInput {
  readonly displayName: string;
  readonly avatar?: string | null;
  readonly monogram?: string | null;
  readonly domain?: AgentDomain;
  readonly canDelegate?: boolean;
  readonly specialtySummary?: string;
  readonly adapterId: AdapterId;
  readonly model?: string | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly personaPrompt?: string;
  readonly skillIds?: readonly string[];
  readonly mcpRefs?: readonly McpServerRef[];
  readonly defaultTrustMode?: TrustMode;
  readonly enabled?: boolean;
}

export interface CreateSkillInput {
  readonly name: string;
  readonly description?: string;
  readonly contentMarkdown: string;
  readonly templates?: readonly SkillTemplateFile[];
}

export interface ImportLocalSkillItemInput {
  readonly sourcePath: string;
  readonly name?: string;
  readonly overwrite?: boolean;
}

export interface ImportLocalSkillsInput {
  readonly items: readonly ImportLocalSkillItemInput[];
}

export interface InitPresetsInput {
  readonly forceRefreshAdapters?: boolean;
  readonly rebindDisabledPresets?: boolean;
}

export interface DaemonShutdownResponse {
  readonly ok: true;
  readonly shuttingDown: true;
  readonly pid: number;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly getToken: () => string | null;
  readonly onUnauthorized?: () => void;
  readonly fetchImpl?: FetchLike;
}

function buildQueryString(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      sp.set(key, String(value));
    }
  }
  const encoded = sp.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

function isErrorPayload(
  value: unknown,
): value is { code?: unknown; message?: unknown; error?: unknown; details?: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class ApiClient {
  private baseUrl: string;
  private readonly getToken: () => string | null;
  private readonly onUnauthorized: (() => void) | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(options: ApiClientOptions) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.getToken = options.getToken;
    this.onUnauthorized = options.onUnauthorized;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const token = this.getToken();
    if (token !== null && token.trim().length > 0) {
      headers['Authorization'] = `Bearer ${token.trim()}`;
    }

    const init: RequestInit = {
      method,
      headers,
    };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, init);

    if (res.status === 401) {
      this.onUnauthorized?.();
    }

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (!res.ok) {
      if (isErrorPayload(parsed)) {
        const code =
          typeof parsed.code === 'string' && parsed.code.length > 0
            ? parsed.code
            : `HTTP_${res.status}`;
        const message =
          typeof parsed.message === 'string' && parsed.message.length > 0
            ? parsed.message
            : typeof parsed.error === 'string' && parsed.error.length > 0
              ? parsed.error
              : `Request failed with status ${res.status}`;
        throw new ApiClientError(res.status, code, message, parsed.details);
      }
      throw new ApiClientError(
        res.status,
        `HTTP_${res.status}`,
        text.length > 0 ? text : `Request failed with status ${res.status}`,
      );
    }

    return parsed as T;
  }

  // --- Daemon / Runtime / Doctor / Events ---

  getHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/api/health');
  }

  getRuntimeStatus(options?: { readonly refreshQuota?: boolean }): Promise<RuntimeStatusResponse> {
    const qs = buildQueryString({
      refreshQuota: options?.refreshQuota ? '1' : undefined,
    });
    return this.request<RuntimeStatusResponse>('GET', `/api/runtime/status${qs}`);
  }

  getEvents(query?: EventsQueryInput): Promise<EventsPageResponse> {
    const qs = buildQueryString({
      after_seq: query?.after_seq,
      limit: query?.limit,
    });
    return this.request<EventsPageResponse>('GET', `/api/events${qs}`);
  }

  shutdownDaemon(): Promise<DaemonShutdownResponse> {
    return this.request<DaemonShutdownResponse>('POST', '/api/daemon/shutdown', {});
  }

  getDoctor(): Promise<DoctorReport> {
    return this.request<DoctorReport>('GET', '/api/doctor');
  }

  scanDoctor(body?: DoctorScanRequest): Promise<DoctorReport> {
    return this.request<DoctorReport>('POST', '/api/doctor/scan', body ?? {});
  }

  getDriversModels(refresh = false, workspaceId?: string): Promise<DriversModelsResponse> {
    const qs = buildQueryString({
      refresh: refresh ? '1' : '0',
      workspaceId,
    });
    return this.request<DriversModelsResponse>('GET', `/api/drivers/models${qs}`);
  }

  // --- Driver Runs & Permissions ---

  createDriverRun(body: CreateDriverRunRequest): Promise<CreateDriverRunResponse> {
    return this.request<CreateDriverRunResponse>('POST', '/api/driver-runs', body);
  }

  getDriverRun(runId: string): Promise<DriverRunDetailResponse> {
    return this.request<DriverRunDetailResponse>(
      'GET',
      `/api/driver-runs/${encodeURIComponent(runId)}`,
    );
  }

  async getDriverRunReceipt(runId: string): Promise<DriverRunReceiptResponse> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/driver-runs/${encodeURIComponent(runId)}/receipt`,
    );
    return DriverRunReceiptResponseSchema.parse(raw);
  }

  abortDriverRun(runId: string): Promise<AbortDriverRunResponse> {
    return this.request<AbortDriverRunResponse>(
      'POST',
      `/api/driver-runs/${encodeURIComponent(runId)}/abort`,
      {},
    );
  }

  listPermissions(query?: ListPermissionsQuery): Promise<ListPermissionsResponse> {
    const qs = buildQueryString({
      status: query?.status,
      runId: query?.runId,
      sessionId: query?.sessionId,
    });
    return this.request<ListPermissionsResponse>('GET', `/api/permissions${qs}`);
  }

  resolvePermission(
    requestId: string,
    body: ResolvePermissionRequest,
  ): Promise<ResolvePermissionResponse> {
    return this.request<ResolvePermissionResponse>(
      'POST',
      `/api/permissions/${encodeURIComponent(requestId)}/resolve`,
      body,
    );
  }

  // --- Workspaces & Memory ---

  listWorkspaces(): Promise<ListWorkspacesResponse> {
    return this.request<ListWorkspacesResponse>('GET', '/api/workspaces');
  }

  createWorkspace(body: CreateWorkspaceInput): Promise<WorkspaceResponse> {
    return this.request<WorkspaceResponse>('POST', '/api/workspaces', body);
  }

  getWorkspace(id: string): Promise<WorkspaceResponse> {
    return this.request<WorkspaceResponse>('GET', `/api/workspaces/${encodeURIComponent(id)}`);
  }

  updateWorkspace(id: string, body: UpdateWorkspaceRequest): Promise<WorkspaceResponse> {
    return this.request<WorkspaceResponse>(
      'PATCH',
      `/api/workspaces/${encodeURIComponent(id)}`,
      body,
    );
  }

  deleteWorkspace(id: string): Promise<DeleteWorkspaceResponse> {
    return this.request<DeleteWorkspaceResponse>(
      'DELETE',
      `/api/workspaces/${encodeURIComponent(id)}`,
    );
  }

  getWorkspaceMemory(id: string): Promise<WorkspaceMemoryResponse> {
    return this.request<WorkspaceMemoryResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(id)}/memory`,
    );
  }

  updateWorkspaceMemory(
    id: string,
    body: UpdateWorkspaceMemoryRequest,
  ): Promise<WorkspaceMemoryResponse> {
    return this.request<WorkspaceMemoryResponse>(
      'PUT',
      `/api/workspaces/${encodeURIComponent(id)}/memory`,
      body,
    );
  }

  syncWorkspaceMemory(
    id: string,
    body: SyncWorkspaceMemoryInput,
  ): Promise<SyncWorkspaceMemoryResponse> {
    return this.request<SyncWorkspaceMemoryResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(id)}/memory/sync`,
      body,
    );
  }

  // --- Roster Agents & Memo ---

  listRosterAgents(query?: ListRosterAgentsQuery): Promise<ListRosterAgentsResponse> {
    const qs = buildQueryString({
      enabledOnly: query?.enabledOnly,
      adapterId: query?.adapterId,
    });
    return this.request<ListRosterAgentsResponse>('GET', `/api/roster-agents${qs}`);
  }

  createRosterAgent(body: CreateRosterAgentInput): Promise<RosterAgentResponse> {
    return this.request<RosterAgentResponse>('POST', '/api/roster-agents', body);
  }

  getRosterAgent(id: string): Promise<RosterAgentResponse> {
    return this.request<RosterAgentResponse>('GET', `/api/roster-agents/${encodeURIComponent(id)}`);
  }

  updateRosterAgent(id: string, body: UpdateRosterAgentRequest): Promise<RosterAgentResponse> {
    return this.request<RosterAgentResponse>(
      'PATCH',
      `/api/roster-agents/${encodeURIComponent(id)}`,
      body,
    );
  }

  deleteRosterAgent(id: string): Promise<DeleteRosterAgentResponse> {
    return this.request<DeleteRosterAgentResponse>(
      'DELETE',
      `/api/roster-agents/${encodeURIComponent(id)}`,
    );
  }

  getAgentMemo(id: string): Promise<AgentMemoResponse> {
    return this.request<AgentMemoResponse>(
      'GET',
      `/api/roster-agents/${encodeURIComponent(id)}/memo`,
    );
  }

  updateAgentMemo(id: string, body: UpdateAgentMemoRequest): Promise<AgentMemoResponse> {
    return this.request<AgentMemoResponse>(
      'PUT',
      `/api/roster-agents/${encodeURIComponent(id)}/memo`,
      body,
    );
  }

  // --- Skills, Presets & Room Templates ---

  listSkills(): Promise<ListSkillsResponse> {
    return this.request<ListSkillsResponse>('GET', '/api/skills');
  }

  createSkill(body: CreateSkillInput): Promise<SkillDetailResponse> {
    return this.request<SkillDetailResponse>('POST', '/api/skills', body);
  }

  scanSkills(body?: ScanLocalSkillsRequest): Promise<ScanLocalSkillsResponse> {
    return this.request<ScanLocalSkillsResponse>('POST', '/api/skills/scan', body ?? {});
  }

  importSkills(body: ImportLocalSkillsInput): Promise<ImportLocalSkillsResponse> {
    return this.request<ImportLocalSkillsResponse>('POST', '/api/skills/import', body);
  }

  getSkill(id: string): Promise<SkillDetailResponse> {
    return this.request<SkillDetailResponse>('GET', `/api/skills/${encodeURIComponent(id)}`);
  }

  updateSkill(id: string, body: UpdateSkillRequest): Promise<SkillDetailResponse> {
    return this.request<SkillDetailResponse>('PATCH', `/api/skills/${encodeURIComponent(id)}`, body);
  }

  deleteSkill(id: string): Promise<DeleteSkillResponse> {
    return this.request<DeleteSkillResponse>('DELETE', `/api/skills/${encodeURIComponent(id)}`);
  }

  initPresets(body?: InitPresetsInput): Promise<InitPresetsResponse> {
    return this.request<InitPresetsResponse>('POST', '/api/presets/init', body ?? {});
  }

  listRoomTemplates(): Promise<ListRoomTemplatesResponse> {
    return this.request<ListRoomTemplatesResponse>('GET', '/api/room-templates');
  }

  listScenarios(query?: ListScenariosQuery): Promise<ListScenariosResponse> {
    const qs = buildQueryString({
      workspaceId: query?.workspaceId,
    });
    return this.request<ListScenariosResponse>('GET', `/api/scenarios${qs}`);
  }

  async getScenario(id: string): Promise<ScenarioResponse> {
    const raw = await this.request<unknown>('GET', `/api/scenarios/${encodeURIComponent(id)}`);
    return ScenarioResponseSchema.parse(raw);
  }

  async createScenario(body: CreateScenarioRequestInput): Promise<ScenarioResponse> {
    const raw = await this.request<unknown>('POST', '/api/scenarios', body);
    return ScenarioResponseSchema.parse(raw);
  }

  async updateScenario(id: string, body: UpdateScenarioRequest): Promise<ScenarioResponse> {
    const raw = await this.request<unknown>(
      'PATCH',
      `/api/scenarios/${encodeURIComponent(id)}`,
      body,
    );
    return ScenarioResponseSchema.parse(raw);
  }

  async deleteScenario(id: string): Promise<DeleteScenarioResponse> {
    const raw = await this.request<unknown>('DELETE', `/api/scenarios/${encodeURIComponent(id)}`);
    return DeleteScenarioResponseSchema.parse(raw);
  }

  async promoteSkillToRole(
    scenarioId: string,
    body: PromoteSkillRequestInput,
  ): Promise<PromoteSkillResponse> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/scenarios/${encodeURIComponent(scenarioId)}/promote-skill`,
      body,
    );
    return PromoteSkillResponseSchema.parse(raw);
  }

  // --- M5: Unified Asset Sync Center & Delegate MCP Hub ---

  async getAssetsOverview(): Promise<AssetsOverviewResponse> {
    const raw = await this.request<unknown>('GET', '/api/assets/overview');
    return AssetsOverviewResponseSchema.parse(raw);
  }

  async syncAssets(body: UnifiedAssetSyncRequest): Promise<SyncAssetResultResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/sync', body);
    return SyncAssetResultResponseSchema.parse(raw);
  }

  async updateAutoReceive(
    body: UpdateToolSyncSettingsRequest,
  ): Promise<UpdateToolSyncSettingsResponse> {
    const raw = await this.request<unknown>('PUT', '/api/assets/auto-receive', body);
    return UpdateToolSyncSettingsResponseSchema.parse(raw);
  }

  async getSkillsMatrix(): Promise<SkillsMatrixResponse> {
    const raw = await this.request<unknown>('GET', '/api/assets/skills/matrix');
    return SkillsMatrixResponseSchema.parse(raw);
  }

  async syncSkills(body: SyncSkillTargetsRequest): Promise<SyncAssetResultResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/skills/sync', body);
    return SyncAssetResultResponseSchema.parse(raw);
  }

  async updateSkillSyncDefaults(
    body: UpdateToolSyncSettingsRequest,
  ): Promise<UpdateToolSyncSettingsResponse> {
    const raw = await this.request<unknown>('PUT', '/api/assets/skills/defaults', body);
    return UpdateToolSyncSettingsResponseSchema.parse(raw);
  }

  async listMcpAssets(): Promise<ListMcpAssetsResponse> {
    const raw = await this.request<unknown>('GET', '/api/assets/mcp');
    return ListMcpAssetsResponseSchema.parse(raw);
  }

  async createMcpAsset(body: CreateMcpAssetRequestInput): Promise<McpAssetResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/mcp', body);
    return McpAssetResponseSchema.parse(raw);
  }

  async updateMcpAsset(id: string, body: UpdateMcpAssetRequest): Promise<McpAssetResponse> {
    const raw = await this.request<unknown>(
      'PATCH',
      `/api/assets/mcp/${encodeURIComponent(id)}`,
      body,
    );
    return McpAssetResponseSchema.parse(raw);
  }

  async deleteMcpAsset(id: string): Promise<DeleteMcpAssetResponse> {
    const raw = await this.request<unknown>('DELETE', `/api/assets/mcp/${encodeURIComponent(id)}`);
    return DeleteMcpAssetResponseSchema.parse(raw);
  }

  async syncMcpTargets(body: SyncMcpTargetsRequest): Promise<SyncAssetResultResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/mcp/sync', body);
    return SyncAssetResultResponseSchema.parse(raw);
  }

  async listMemoryAssets(query?: ListMemoryAssetsQuery): Promise<ListMemoryAssetsResponse> {
    const qs = buildQueryString({
      scope: query?.scope,
      targetId: query?.targetId,
    });
    const raw = await this.request<unknown>('GET', `/api/assets/memory${qs}`);
    return ListMemoryAssetsResponseSchema.parse(raw);
  }

  async createMemoryAsset(body: CreateMemoryAssetRequestInput): Promise<MemoryAssetResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/memory', body);
    return MemoryAssetResponseSchema.parse(raw);
  }

  async updateMemoryAsset(
    id: string,
    body: UpdateMemoryAssetRequest,
  ): Promise<MemoryAssetResponse> {
    const raw = await this.request<unknown>(
      'PATCH',
      `/api/assets/memory/${encodeURIComponent(id)}`,
      body,
    );
    return MemoryAssetResponseSchema.parse(raw);
  }

  async deleteMemoryAsset(id: string): Promise<DeleteMemoryAssetResponse> {
    const raw = await this.request<unknown>(
      'DELETE',
      `/api/assets/memory/${encodeURIComponent(id)}`,
    );
    return DeleteMemoryAssetResponseSchema.parse(raw);
  }

  async syncMemoryTargets(body: SyncMemoryTargetsRequest): Promise<SyncAssetResultResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/memory/sync', body);
    return SyncAssetResultResponseSchema.parse(raw);
  }

  async absorbExternalAsset(
    body: AbsorbExternalAssetRequest,
  ): Promise<AbsorbExternalAssetResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/absorb', body);
    return AbsorbExternalAssetResponseSchema.parse(raw);
  }

  async resolveAssetConflict(body: ResolveConflictRequest): Promise<SyncOperationResultItem> {
    const raw = await this.request<unknown>('POST', '/api/assets/resolve-conflict', body);
    return SyncOperationResultItemSchema.parse(raw);
  }

  async listAssetBackups(): Promise<ListAssetBackupsResponse> {
    const raw = await this.request<unknown>('GET', '/api/assets/backups');
    return ListAssetBackupsResponseSchema.parse(raw);
  }

  async restoreAssetBackup(backupId: string): Promise<RollbackBackupResponse> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/assets/backups/${encodeURIComponent(backupId)}/restore`,
      {},
    );
    return RollbackBackupResponseSchema.parse(raw);
  }

  async rollbackAssetBackup(backupId: string): Promise<RollbackBackupResponse> {
    const raw = await this.request<unknown>('POST', '/api/assets/backups/rollback', { backupId });
    return RollbackBackupResponseSchema.parse(raw);
  }

  // --- Channels, Members, Messages, Director & RequirementCards ---

  listChannels(workspaceId: string, query?: ListChannelsQuery): Promise<ListChannelsResponse> {
    const qs = buildQueryString({ type: query?.type });
    return this.request<ListChannelsResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/channels${qs}`,
    );
  }

  createChannel(workspaceId: string, body: CreateChannelRequestInput): Promise<ChannelResponse> {
    return this.request<ChannelResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/channels`,
      body,
    );
  }

  getChannel(channelId: string): Promise<GroupRoomDetailResponse> {
    return this.request<GroupRoomDetailResponse>(
      'GET',
      `/api/channels/${encodeURIComponent(channelId)}`,
    );
  }

  updateChannel(
    channelId: string,
    body: UpdateChannelRequest | UpdateGroupRoomRequest,
  ): Promise<ChannelResponse> {
    return this.request<ChannelResponse>(
      'PATCH',
      `/api/channels/${encodeURIComponent(channelId)}`,
      body,
    );
  }

  deleteChannel(channelId: string): Promise<DeleteChannelResponse> {
    return this.request<DeleteChannelResponse>(
      'DELETE',
      `/api/channels/${encodeURIComponent(channelId)}`,
    );
  }

  listChannelMembers(channelId: string): Promise<ListChannelMembersResponse> {
    return this.request<ListChannelMembersResponse>(
      'GET',
      `/api/channels/${encodeURIComponent(channelId)}/members`,
    );
  }

  addChannelMember(
    channelId: string,
    body: AddChannelMemberRequest,
  ): Promise<ChannelMemberResponse> {
    return this.request<ChannelMemberResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/members`,
      body,
    );
  }

  updateChannelMember(
    channelId: string,
    agentId: string,
    body: UpdateChannelMemberRequest,
  ): Promise<ChannelMemberResponse> {
    return this.request<ChannelMemberResponse>(
      'PATCH',
      `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(agentId)}`,
      body,
    );
  }

  removeChannelMember(
    channelId: string,
    agentId: string,
  ): Promise<RemoveChannelMemberResponse> {
    return this.request<RemoveChannelMemberResponse>(
      'DELETE',
      `/api/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(agentId)}`,
    );
  }

  listMessages(
    channelId: string,
    query?: ListChannelMessagesQueryInput,
  ): Promise<ListChannelMessagesResponse> {
    const qs = buildQueryString({
      afterId: query?.afterId,
      limit: query?.limit,
    });
    return this.request<ListChannelMessagesResponse>(
      'GET',
      `/api/channels/${encodeURIComponent(channelId)}/messages${qs}`,
    );
  }

  postMessage(
    channelId: string,
    body: PostChannelMessageRequestInput,
  ): Promise<PostChannelMessageResponse> {
    return this.request<PostChannelMessageResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/messages`,
      body,
    );
  }

  postDirectorInstruction(
    channelId: string,
    body: PostDirectorInstructionRequestInput,
  ): Promise<PostDirectorInstructionResponse> {
    return this.request<PostDirectorInstructionResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/director`,
      body,
    );
  }

  continueGroupRoom(
    channelId: string,
    body?: ContinueGroupRoomRequest,
  ): Promise<ContinueGroupRoomResponse> {
    return this.request<ContinueGroupRoomResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/continue`,
      body ?? {},
    );
  }

  pauseGroupRoom(channelId: string): Promise<PauseGroupRoomResponse> {
    return this.request<PauseGroupRoomResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/pause`,
      {},
    );
  }

  extractRequirementCard(
    channelId: string,
    body?: ExtractRequirementCardRequest,
  ): Promise<RequirementCardResponse> {
    return this.request<RequirementCardResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/extract-requirement`,
      body ?? {},
    );
  }

  listChannelRequirementCards(channelId: string): Promise<ListRequirementCardsResponse> {
    return this.request<ListRequirementCardsResponse>(
      'GET',
      `/api/channels/${encodeURIComponent(channelId)}/requirement-cards`,
    );
  }

  listWorkspaceRequirementCards(workspaceId: string): Promise<ListRequirementCardsResponse> {
    return this.request<ListRequirementCardsResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/requirement-cards`,
    );
  }

  getRequirementCard(cardId: string): Promise<RequirementCardResponse> {
    return this.request<RequirementCardResponse>(
      'GET',
      `/api/requirement-cards/${encodeURIComponent(cardId)}`,
    );
  }

  updateRequirementCard(
    cardId: string,
    body: UpdateRequirementCardRequest,
  ): Promise<RequirementCardResponse> {
    return this.request<RequirementCardResponse>(
      'PATCH',
      `/api/requirement-cards/${encodeURIComponent(cardId)}`,
      body,
    );
  }

  handoffRequirementCard(
    cardId: string,
    body?: HandoffRequirementCardRequest,
  ): Promise<HandoffRequirementCardResponse> {
    return this.request<HandoffRequirementCardResponse>(
      'POST',
      `/api/requirement-cards/${encodeURIComponent(cardId)}/handoff`,
      body ?? {},
    );
  }

  steerChannel(channelId: string, body: SteerChannelRequest): Promise<SteerChannelResponse> {
    return this.request<SteerChannelResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/steer`,
      body,
    );
  }

  queueChannelMessage(
    channelId: string,
    body: QueueChannelMessageRequest,
  ): Promise<QueueChannelMessageResponse> {
    return this.request<QueueChannelMessageResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/queue`,
      body,
    );
  }

  abortChannel(channelId: string): Promise<AbortChannelResponse> {
    return this.request<AbortChannelResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/abort`,
      {},
    );
  }

  synthesizeRfc(
    channelId: string,
    body?: RfcSynthesizeRequestInput,
  ): Promise<RfcSynthesizeResponse> {
    return this.request<RfcSynthesizeResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/rfc-synthesize`,
      body ?? {},
    );
  }

  createPlanFromRfc(body: CreatePlanFromRfcRequestInput): Promise<CreatePlanFromRfcResponse> {
    return this.request<CreatePlanFromRfcResponse>('POST', '/api/plans/from-rfc', body);
  }

  // --- Plans & Subtasks ---

  listPlans(
    workspaceId: string,
    query?: Omit<ListPlansQuery, 'workspaceId'>,
  ): Promise<ListPlansResponse> {
    const qs = buildQueryString({
      plannerChannelId: query?.plannerChannelId,
      status: query?.status,
    });
    return this.request<ListPlansResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/plans${qs}`,
    );
  }

  getPlan(planId: string): Promise<PlanDetailResponse> {
    return this.request<PlanDetailResponse>('GET', `/api/plans/${encodeURIComponent(planId)}`);
  }

  approvePlan(planId: string, body?: ApprovePlanRequest): Promise<ApprovePlanResponse> {
    return this.request<ApprovePlanResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/approve`,
      body ?? {},
    );
  }

  pausePlan(planId: string, body?: PausePlanRequestInput): Promise<PlanStateMutationResponse> {
    return this.request<PlanStateMutationResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/pause`,
      body ?? {},
    );
  }

  resumePlan(planId: string, body?: ResumePlanRequest): Promise<PlanStateMutationResponse> {
    return this.request<PlanStateMutationResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/resume`,
      body ?? {},
    );
  }

  cancelPlan(planId: string, body?: CancelPlanRequestInput): Promise<CancelPlanResponse> {
    return this.request<CancelPlanResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/cancel`,
      body ?? {},
    );
  }

  getPlanDiff(planId: string, query?: GetPlanDiffQueryInput): Promise<PlanDiffResponse> {
    const qs = buildQueryString({
      subtaskId: query?.subtaskId,
      statOnly: query?.statOnly,
    });
    return this.request<PlanDiffResponse>(
      'GET',
      `/api/plans/${encodeURIComponent(planId)}/diff${qs}`,
    );
  }

  mergePlan(planId: string, body?: MergePlanRequestInput): Promise<MergePlanResponse> {
    return this.request<MergePlanResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/merge`,
      body ?? {},
    );
  }

  createPlanPr(planId: string, body?: CreatePlanPrRequestInput): Promise<CreatePlanPrResponse> {
    return this.request<CreatePlanPrResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/create-pr`,
      body ?? {},
    );
  }

  pauseSubtask(subtaskId: string, body?: PauseSubtaskRequest): Promise<SubtaskMutationResponse> {
    return this.request<SubtaskMutationResponse>(
      'POST',
      `/api/subtasks/${encodeURIComponent(subtaskId)}/pause`,
      body ?? {},
    );
  }

  continueSubtask(
    subtaskId: string,
    body?: ContinueSubtaskRequest,
  ): Promise<SubtaskMutationResponse> {
    return this.request<SubtaskMutationResponse>(
      'POST',
      `/api/subtasks/${encodeURIComponent(subtaskId)}/continue`,
      body ?? {},
    );
  }

  reassignSubtask(
    subtaskId: string,
    body: ReassignSubtaskRequestInput,
  ): Promise<SubtaskMutationResponse> {
    return this.request<SubtaskMutationResponse>(
      'POST',
      `/api/subtasks/${encodeURIComponent(subtaskId)}/reassign`,
      body,
    );
  }

  getSubtaskDiff(subtaskId: string, query?: GetSubtaskDiffQueryInput): Promise<PlanDiffResponse> {
    const qs = buildQueryString({
      statOnly: query?.statOnly,
    });
    return this.request<PlanDiffResponse>(
      'GET',
      `/api/subtasks/${encodeURIComponent(subtaskId)}/diff${qs}`,
    );
  }

  getSubtaskLogs(subtaskId: string, query?: GetSubtaskLogsQueryInput): Promise<SubtaskLogsResponse> {
    const qs = buildQueryString({
      runId: query?.runId,
      attemptNumber: query?.attemptNumber,
      tailLines: query?.tailLines,
    });
    return this.request<SubtaskLogsResponse>(
      'GET',
      `/api/subtasks/${encodeURIComponent(subtaskId)}/logs${qs}`,
    );
  }

  // --- M3: Scoped Diff, Revert/Undo, Apply, Silent Git Init & Worktree GC ---

  getWorkspaceDiff(
    workspaceId: string,
    query?: GetWorkspaceDiffQueryInput,
  ): Promise<ScopedDiffResponse> {
    const qs = buildQueryString({
      scope: query?.scope,
      channelId: query?.channelId,
      planId: query?.planId,
      snapshotId: query?.snapshotId,
      statOnly: query?.statOnly,
    });
    return this.request<ScopedDiffResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/diff${qs}`,
    );
  }

  setDiffDecision(
    workspaceId: string,
    body: DiffDecisionRequestInput,
  ): Promise<DiffDecisionResponse> {
    return this.request<DiffDecisionResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/diff/decision`,
      body,
    );
  }

  revertDiff(
    workspaceId: string,
    body: DiffRevertRequestInput,
  ): Promise<DiffRevertResponse> {
    return this.request<DiffRevertResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/diff/revert`,
      body,
    );
  }

  undoDiff(workspaceId: string, body: DiffUndoRequestInput): Promise<DiffUndoResponse> {
    return this.request<DiffUndoResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/diff/undo`,
      body,
    );
  }

  applyWorkspace(
    workspaceId: string,
    body?: WorkspaceApplyRequestInput,
  ): Promise<WorkspaceApplyResponse> {
    return this.request<WorkspaceApplyResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/apply`,
      body ?? {},
    );
  }

  silentGitInit(
    workspaceId: string,
    body?: SilentGitInitRequestInput,
  ): Promise<SilentGitInitResponse> {
    return this.request<SilentGitInitResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git-init`,
      body ?? {},
    );
  }

  listWorkspaceWorktrees(workspaceId: string): Promise<WorkspaceWorktreesResponse> {
    return this.request<WorkspaceWorktreesResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
    );
  }

  restoreWorktreeSnapshot(
    workspaceId: string,
    snapId: string,
  ): Promise<RestoreWorktreeSnapshotResponse> {
    return this.request<RestoreWorktreeSnapshotResponse>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees/${encodeURIComponent(snapId)}/restore`,
      {},
    );
  }

  // --- M4: External Native Sessions (Strictly Read-Only Index, Safe Fork & Briefing Handoff) ---

  listNativeSessions(query?: ListNativeSessionsQueryInput): Promise<ListNativeSessionsResponse> {
    const qs = buildQueryString({
      q: query?.q,
      source: query?.source,
      endReason: query?.endReason,
      limit: query?.limit,
      offset: query?.offset,
    });
    return this.request<ListNativeSessionsResponse>('GET', `/api/native-sessions${qs}`);
  }

  reindexNativeSessions(
    body?: ReindexNativeSessionsRequestInput,
  ): Promise<ReindexNativeSessionsResponse> {
    return this.request<ReindexNativeSessionsResponse>(
      'POST',
      '/api/native-sessions/reindex',
      body ?? {},
    );
  }

  getNativeSessionTranscript(
    id: string,
    query?: GetNativeSessionTranscriptQuery,
  ): Promise<GetNativeSessionTranscriptResponse> {
    const qs = buildQueryString({
      branchId: query?.branchId,
    });
    return this.request<GetNativeSessionTranscriptResponse>(
      'GET',
      `/api/native-sessions/${encodeURIComponent(id)}/transcript${qs}`,
    );
  }

  getNativeSessionBriefing(
    id: string,
    query?: GetNativeSessionBriefingQuery,
  ): Promise<GetNativeSessionBriefingResponse> {
    const qs = buildQueryString({
      targetWorkspaceId: query?.targetWorkspaceId,
      branchId: query?.branchId,
    });
    return this.request<GetNativeSessionBriefingResponse>(
      'GET',
      `/api/native-sessions/${encodeURIComponent(id)}/briefing${qs}`,
    );
  }

  forkNativeSession(
    id: string,
    body: ForkNativeSessionRequestInput,
  ): Promise<ForkNativeSessionResponse> {
    return this.request<ForkNativeSessionResponse>(
      'POST',
      `/api/native-sessions/${encodeURIComponent(id)}/fork`,
      body,
    );
  }

  handoffNativeSession(
    id: string,
    body: HandoffNativeSessionRequestInput,
  ): Promise<HandoffNativeSessionResponse> {
    return this.request<HandoffNativeSessionResponse>(
      'POST',
      `/api/native-sessions/${encodeURIComponent(id)}/handoff`,
      body,
    );
  }

  getNativeSessionScanRoots(): Promise<NativeSessionScanRootsConfig> {
    return this.request<NativeSessionScanRootsConfig>(
      'GET',
      '/api/native-sessions/scan-roots',
    );
  }

  updateNativeSessionScanRoots(
    body: UpdateNativeSessionScanRootsRequestInput,
  ): Promise<NativeSessionScanRootsConfig> {
    return this.request<NativeSessionScanRootsConfig>(
      'PUT',
      '/api/native-sessions/scan-roots',
      body,
    );
  }
}
