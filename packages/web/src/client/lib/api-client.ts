import type {
  AbortChannelResponse,
  AbortDriverRunResponse,
  ActiveRoutingGroupResponse,
  AdapterId,
  AddChannelMemberRequest,
  AgentDomain,
  AgentMemoResponse,
  AgentStance,
  ApplyCompiledRoutingRequestInput,
  ApplyCompiledRoutingResponse,
  ApplyRecommendedTeamResponse,
  ApprovePlanRequest,
  ApprovePlanResponse,
  CancelPlanRequestInput,
  CancelPlanResponse,
  ChannelMemberResponse,
  ChannelResponse,
  CompileNaturalLanguageRoutingRequest,
  ContinueSubtaskRequest,
  CreateChannelRequestInput,
  CreateDriverRunRequest,
  CreateDriverRunResponse,
  CreatePlanPrRequestInput,
  CreatePlanPrResponse,
  DeleteChannelResponse,
  DeleteRosterAgentResponse,
  DeleteSkillResponse,
  DeleteWorkspaceResponse,
  DiffRevertRequestInput,
  DiffRevertResponse,
  DiffUndoRequestInput,
  DiffUndoResponse,
  DiscardChannelWorktreeResponse,
  DoctorReport,
  DoctorScanRequest,
  DriverRunDetailResponse,
  DriversModelsResponse,
  DryRunRoutingRequestInput,
  DryRunRoutingResponse,
  EventsPageResponse,
  EventsQueryInput,
  FileContentResponse,
  FileSearchResponse,
  FileTreeResponse,
  GetPlanDiffQueryInput,
  GetSubtaskDiffQueryInput,
  GetSubtaskLogsQueryInput,
  GetWorkspaceDiffQueryInput,
  GetWorkspaceFileContentQueryInput,
  GetWorkspaceFileTreeQueryInput,
  GroupRoomDetailResponse,
  HandoffRequirementCardResponse,
  HealthResponse,
  ImportLocalSkillsResponse,
  InitPresetsResponse,
  ListChannelMembersResponse,
  ListChannelMessagesQueryInput,
  ListChannelMessagesResponse,
  ListChannelsQuery,
  ListChannelsResponse,
  ListPermissionsQuery,
  ListPermissionsResponse,
  ListPlansQuery,
  ListPlansResponse,
  ListRequirementCardsResponse,
  ListRosterAgentsQuery,
  ListRosterAgentsResponse,
  ListRoutingGroupRevisionsResponse,
  ListSkillsResponse,
  ListWorkspacesResponse,
  McpServerRef,
  MergePlanRequestInput,
  MergePlanResponse,
  PausePlanRequestInput,
  PauseSubtaskRequest,
  PlanDetailResponse,
  PlanDiffResponse,
  PlanReviewStateResponse,
  PlanStateMutationResponse,
  PostChannelMessageRequestInput,
  PostChannelMessageResponse,
  QueueChannelMessageRequest,
  QueueChannelMessageRequestInput,
  QueueChannelMessageResponse,
  ReasoningEffort,
  ReassignSubtaskRequestInput,
  RemoveChannelMemberResponse,
  RequirementCardListRole,
  RequirementCardResponse,
  ResolvePermissionRequest,
  ResolvePermissionResponse,
  RestoreWorktreeSnapshotResponse,
  ResumePlanRequest,
  RoleExecutionTarget,
  RolePermissionMode,
  RollbackRoutingGroupResponse,
  RosterAgentResponse,
  RoutingCompilationPreview,
  RuntimeStatusResponse,
  ScanLocalSkillsRequest,
  ScanLocalSkillsResponse,
  ScopedDiffResponse,
  SearchWorkspaceFilesQueryInput,
  SetHunkDecisionRequest,
  SetHunkDecisionResponse,
  SkillDetailResponse,
  SkillTemplateFile,
  SteerChannelRequest,
  SteerChannelResponse,
  SubtaskLogsResponse,
  SubtaskMutationResponse,
  SyncWorkspaceMemoryResponse,
  ToolCallFullOutputResponse,
  TrustMode,
  UpdateAgentMemoRequest,
  UpdateChannelMemberRequest,
  UpdateChannelRequest,
  UpdateGroupRoomRequest,
  UpdateRosterAgentRequest,
  UpdateSkillRequest,
  UpdateWorkspaceMemoryRequest,
  UpdateWorkspaceRequest,
  UploadChannelAttachmentRequest,
  UploadChannelAttachmentResponse,
  UpsertRoutingGroupRequestInput,
  WorkspaceApplyRequestInput,
  WorkspaceApplyResponse,
  WorkspaceKind,
  WorkspaceMemoryResponse,
  WorkspaceMemorySyncDirection,
  WorkspaceResponse,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/contracts';
import { encodeHunkId } from '@agent-delegate/contracts';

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
  readonly permissionMode?: RolePermissionMode;
  readonly executionTarget?: RoleExecutionTarget;
  readonly adapterId: AdapterId;
  readonly model?: string | null;
  readonly reasoningEffort?: ReasoningEffort | null;
  readonly personaPrompt?: string;
  readonly skillIds?: readonly string[];
  readonly mcpRefs?: readonly McpServerRef[];
  readonly defaultTrustMode?: TrustMode;
  readonly defaultStance?: AgentStance;
  readonly memoMarkdown?: string;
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
    options?: { readonly signal?: AbortSignal },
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
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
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

  abortDriverRun(runId: string): Promise<AbortDriverRunResponse> {
    return this.request<AbortDriverRunResponse>(
      'POST',
      `/api/driver-runs/${encodeURIComponent(runId)}/abort`,
      {},
    );
  }

  getToolCallFullOutput(
    runId: string,
    toolCallId: string,
    options?: { readonly messageId?: number },
  ): Promise<ToolCallFullOutputResponse> {
    const qs = buildQueryString({
      messageId: options?.messageId,
    });
    return this.request<ToolCallFullOutputResponse>(
      'GET',
      `/api/driver-runs/${encodeURIComponent(runId)}/tool-calls/${encodeURIComponent(toolCallId)}/output${qs}`,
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

  // --- Roster Agents ---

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

  // --- Skills & Presets ---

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

  // --- Channels, Members & Messages ---

  listChannels(workspaceId: string, query?: ListChannelsQuery): Promise<ListChannelsResponse> {
    const qs = buildQueryString({ type: query?.type });
    return this.request<ListChannelsResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/channels${qs}`,
    );
  }

  // --- Requirement cards (M3 C4-A · 07 §7「需求卡」) ---

  createRequirementCard(channelId: string): Promise<RequirementCardResponse> {
    return this.request<RequirementCardResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/requirement-cards`,
      {},
    );
  }

  listRequirementCards(
    channelId: string,
    role: RequirementCardListRole,
  ): Promise<ListRequirementCardsResponse> {
    return this.request<ListRequirementCardsResponse>(
      'GET',
      `/api/channels/${encodeURIComponent(channelId)}/requirement-cards?role=${role}`,
    );
  }

  handoffRequirementCard(cardId: string): Promise<HandoffRequirementCardResponse> {
    return this.request<HandoffRequirementCardResponse>(
      'POST',
      `/api/requirement-cards/${encodeURIComponent(cardId)}/handoff`,
      {},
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
      includeTimelineOutput: query?.includeTimelineOutput,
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

  uploadChannelAttachment(
    channelId: string,
    body: UploadChannelAttachmentRequest,
  ): Promise<UploadChannelAttachmentResponse> {
    return this.request<UploadChannelAttachmentResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/attachments`,
      body,
    );
  }

  /**
   * Fetches an uploaded channel image attachment strictly via `Authorization: Bearer` header.
   */
  async getChannelAttachmentBlob(
    channelId: string,
    attachmentId: string,
  ): Promise<{ readonly blob: Blob; readonly mimeType: string }> {
    const headers: Record<string, string> = {};
    const token = this.getToken();
    if (token !== null && token.trim().length > 0) {
      headers['Authorization'] = `Bearer ${token.trim()}`;
    }
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/channels/${encodeURIComponent(channelId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: 'GET', headers },
    );
    if (res.status === 401) {
      this.onUnauthorized?.();
    }
    if (!res.ok) {
      let code = `HTTP_${res.status}`;
      let message = `HTTP ${res.status} loading attachment`;
      try {
        const parsed = (await res.json()) as unknown;
        if (isErrorPayload(parsed)) {
          if (typeof parsed.code === 'string' && parsed.code.length > 0) {
            code = parsed.code;
          }
          if (typeof parsed.message === 'string' && parsed.message.length > 0) {
            message = parsed.message;
          }
        }
      } catch {
        // Non-JSON error body
      }
      throw new ApiClientError(res.status, code, message);
    }
    const blob = await res.blob();
    const mimeType = res.headers.get('content-type') ?? blob.type ?? 'application/octet-stream';
    return { blob, mimeType };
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
    body: QueueChannelMessageRequestInput | QueueChannelMessageRequest,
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

  discardChannelWorktree(channelId: string): Promise<DiscardChannelWorktreeResponse> {
    return this.request<DiscardChannelWorktreeResponse>(
      'POST',
      `/api/channels/${encodeURIComponent(channelId)}/worktree/discard`,
      {},
    );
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

  // M1（07 §7）：hunk 级决定写回（hunkId = base64url(hunkKey)，避开安全层对编码斜杠的拦截）。
  setHunkDecision(
    planId: string,
    hunkKey: string,
    body: SetHunkDecisionRequest,
  ): Promise<SetHunkDecisionResponse> {
    return this.request<SetHunkDecisionResponse>(
      'POST',
      `/api/plans/${encodeURIComponent(planId)}/hunks/${encodeHunkId(hunkKey)}/decision`,
      body,
    );
  }

  getPlanReviewState(planId: string): Promise<PlanReviewStateResponse> {
    return this.request<PlanReviewStateResponse>(
      'GET',
      `/api/plans/${encodeURIComponent(planId)}/review`,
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

  // --- Scoped Diff, Revert/Undo, Apply & Worktrees ---

  getWorkspaceDiff(
    workspaceId: string,
    query?: GetWorkspaceDiffQueryInput,
  ): Promise<ScopedDiffResponse> {
    const qs = buildQueryString({
      scope: query?.scope,
      channelId: query?.channelId,
      planId: query?.planId,
      snapshotId: query?.snapshotId,
      runId: query?.runId,
      statOnly: query?.statOnly,
    });
    return this.request<ScopedDiffResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/diff${qs}`,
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

  // --- File Workbench (Tree, Search, Content, Authenticated Raw Image Blob) ---

  getWorkspaceFileTree(
    workspaceId: string,
    query?: GetWorkspaceFileTreeQueryInput,
  ): Promise<FileTreeResponse> {
    const qs = buildQueryString({
      channelId: query?.channelId,
      dirPath: query?.dirPath,
    });
    return this.request<FileTreeResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/tree${qs}`,
    );
  }

  searchWorkspaceFiles(
    workspaceId: string,
    query?: SearchWorkspaceFilesQueryInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<FileSearchResponse> {
    const qs = buildQueryString({
      channelId: query?.channelId,
      q: query?.q,
      limit: query?.limit,
    });
    return this.request<FileSearchResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/search${qs}`,
      undefined,
      options,
    );
  }

  getWorkspaceFileContent(
    workspaceId: string,
    query: GetWorkspaceFileContentQueryInput,
  ): Promise<FileContentResponse> {
    const qs = buildQueryString({
      channelId: query.channelId,
      subtaskId: query.subtaskId,
      runId: query.runId,
      path: query.path,
    });
    return this.request<FileContentResponse>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/files/content${qs}`,
    );
  }

  /**
   * Fetches an image file as a Blob strictly via `Authorization: Bearer` Header (never `?token=`).
   */
  async getWorkspaceFileBlob(
    workspaceId: string,
    query: GetWorkspaceFileContentQueryInput,
  ): Promise<{ readonly blob: Blob; readonly mimeType: string }> {
    const qs = buildQueryString({
      channelId: query.channelId,
      subtaskId: query.subtaskId,
      runId: query.runId,
      path: query.path,
    });
    const headers: Record<string, string> = {};
    const token = this.getToken();
    if (token !== null && token.trim().length > 0) {
      headers['Authorization'] = `Bearer ${token.trim()}`;
    }
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/files/raw${qs}`,
      { method: 'GET', headers },
    );
    if (res.status === 401) {
      this.onUnauthorized?.();
    }
    if (!res.ok) {
      let code = `HTTP_${res.status}`;
      let message = `HTTP ${res.status} loading image`;
      try {
        const parsed = (await res.json()) as unknown;
        if (isErrorPayload(parsed)) {
          if (typeof parsed.code === 'string' && parsed.code.length > 0) {
            code = parsed.code;
          }
          if (typeof parsed.message === 'string' && parsed.message.length > 0) {
            message = parsed.message;
          }
        }
      } catch {
        // Non-JSON error body
      }
      throw new ApiClientError(res.status, code, message);
    }
    const blob = await res.blob();
    const mimeType = res.headers.get('content-type') ?? blob.type ?? 'application/octet-stream';
    return { blob, mimeType };
  }

  // ---------------------------------------------------------------------------
  // Task Routing Group REST Endpoints
  // ---------------------------------------------------------------------------

  async getActiveRoutingGroup(
    workspaceId?: string | null,
  ): Promise<ActiveRoutingGroupResponse> {
    const qs = buildQueryString({
      workspaceId: workspaceId ?? undefined,
    });
    return this.request<ActiveRoutingGroupResponse>('GET', `/api/routing-groups/active${qs}`);
  }

  async saveActiveRoutingGroup(
    body: UpsertRoutingGroupRequestInput,
  ): Promise<ActiveRoutingGroupResponse> {
    return this.request<ActiveRoutingGroupResponse>('PUT', '/api/routing-groups/active', body);
  }

  async compileNaturalLanguageRouting(
    body: CompileNaturalLanguageRoutingRequest,
  ): Promise<RoutingCompilationPreview> {
    return this.request<RoutingCompilationPreview>('POST', '/api/routing-groups/compile-nl', body);
  }

  async applyCompiledRouting(
    body: ApplyCompiledRoutingRequestInput,
  ): Promise<ApplyCompiledRoutingResponse> {
    return this.request<ApplyCompiledRoutingResponse>(
      'POST',
      '/api/routing-groups/apply-compiled',
      body,
    );
  }

  async dryRunRouting(body: DryRunRoutingRequestInput): Promise<DryRunRoutingResponse> {
    return this.request<DryRunRoutingResponse>('POST', '/api/routing-groups/dry-run', body);
  }

  async listRoutingGroupRevisions(
    groupId: string,
  ): Promise<ListRoutingGroupRevisionsResponse> {
    return this.request<ListRoutingGroupRevisionsResponse>(
      'GET',
      `/api/routing-groups/${encodeURIComponent(groupId)}/revisions`,
    );
  }

  async rollbackRoutingGroup(
    groupId: string,
    targetRevision: number,
  ): Promise<RollbackRoutingGroupResponse> {
    return this.request<RollbackRoutingGroupResponse>(
      'POST',
      `/api/routing-groups/${encodeURIComponent(groupId)}/rollback`,
      { targetRevision },
    );
  }

  async applyRecommendedTeam(
    workspaceId?: string | null,
  ): Promise<ApplyRecommendedTeamResponse> {
    return this.request<ApplyRecommendedTeamResponse>(
      'POST',
      '/api/routing-groups/apply-recommended-team',
      workspaceId !== undefined && workspaceId !== null ? { workspaceId } : {},
    );
  }
}

const BLOB_OBJECT_URL_CACHE_LIMIT = 32;
const blobObjectUrlCache = new Map<string, string>();

export function getCachedBlobObjectUrl(cacheKey: string): string | undefined {
  const existing = blobObjectUrlCache.get(cacheKey);
  if (existing !== undefined) {
    // Refresh LRU recency
    blobObjectUrlCache.delete(cacheKey);
    blobObjectUrlCache.set(cacheKey, existing);
  }
  return existing;
}

export function putCachedBlobObjectUrl(cacheKey: string, blob: Blob): string {
  const existing = blobObjectUrlCache.get(cacheKey);
  if (existing !== undefined) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(existing);
    }
    blobObjectUrlCache.delete(cacheKey);
  }
  while (blobObjectUrlCache.size >= BLOB_OBJECT_URL_CACHE_LIMIT) {
    const oldestKey = blobObjectUrlCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    const oldestUrl = blobObjectUrlCache.get(oldestKey);
    blobObjectUrlCache.delete(oldestKey);
    if (oldestUrl !== undefined && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(oldestUrl);
    }
  }
  const url =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(blob)
      : '';
  if (url.length > 0) {
    blobObjectUrlCache.set(cacheKey, url);
  }
  return url;
}

export function clearBlobObjectUrlCache(): void {
  for (const url of blobObjectUrlCache.values()) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  }
  blobObjectUrlCache.clear();
}
