import type {
  AnalyzeWorkspaceLessonsResponse,
  DeleteWorkspaceResponse,
  DoctorReport,
  DoctorScanRequest,
  DriversModelsResponse,
  EventsPageResponse,
  EventsQueryInput,
  FileContentResponse,
  FileSearchResponse,
  FileTreeResponse,
  GetWorkspaceFileContentQueryInput,
  GetWorkspaceFileTreeQueryInput,
  HealthResponse,
  ListWorkspaceLessonsResponse,
  ListWorkspacesResponse,
  RestoreWorktreeSnapshotResponse,
  RuntimeStatusResponse,
  SearchWorkspaceFilesQueryInput,
  SyncWorkspaceMemoryResponse,
  UpdateWorkspaceMemoryRequest,
  UpdateWorkspaceRequest,
  WorkspaceApplyRequestInput,
  WorkspaceApplyResponse,
  WorkspaceLessonResponse,
  WorkspaceLessonStatus,
  WorkspaceMemoryResponse,
  WorkspaceResponse,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/contracts';
import type {
  CreateWorkspaceInput,
  DaemonShutdownResponse,
  SyncWorkspaceMemoryInput,
} from './api-types.js';
import { buildQueryString, type DaemonHttpTransport } from './http-transport.js';

export function createWorkspacesAndRuntimeApi(transport: DaemonHttpTransport) {
  return {
    getHealth(): Promise<HealthResponse> {
      return transport.request<HealthResponse>('GET', '/api/health');
    },
    getRuntimeStatus(options?: {
      readonly refreshQuota?: boolean;
    }): Promise<RuntimeStatusResponse> {
      const qs = buildQueryString({
        refreshQuota: options?.refreshQuota ? '1' : undefined,
      });
      return transport.request<RuntimeStatusResponse>('GET', `/api/runtime/status${qs}`);
    },
    getEvents(query?: EventsQueryInput): Promise<EventsPageResponse> {
      const qs = buildQueryString({
        after_seq: query?.after_seq,
        limit: query?.limit,
      });
      return transport.request<EventsPageResponse>('GET', `/api/events${qs}`);
    },
    shutdownDaemon(): Promise<DaemonShutdownResponse> {
      return transport.request<DaemonShutdownResponse>('POST', '/api/daemon/shutdown', {});
    },
    getDoctor(): Promise<DoctorReport> {
      return transport.request<DoctorReport>('GET', '/api/doctor');
    },
    scanDoctor(body?: DoctorScanRequest): Promise<DoctorReport> {
      return transport.request<DoctorReport>('POST', '/api/doctor/scan', body ?? {});
    },
    getDriversModels(refresh = false, workspaceId?: string): Promise<DriversModelsResponse> {
      const qs = buildQueryString({
        refresh: refresh ? '1' : '0',
        workspaceId,
      });
      return transport.request<DriversModelsResponse>('GET', `/api/drivers/models${qs}`);
    },
    listWorkspaces(): Promise<ListWorkspacesResponse> {
      return transport.request<ListWorkspacesResponse>('GET', '/api/workspaces');
    },
    listWorkspaceLessons(
      workspaceId: string,
      query?: { readonly status?: WorkspaceLessonStatus },
    ): Promise<ListWorkspaceLessonsResponse> {
      const qs = buildQueryString({ status: query?.status });
      return transport.request<ListWorkspaceLessonsResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/lessons${qs}`,
      );
    },
    analyzeWorkspaceLessons(
      workspaceId: string,
      body?: { readonly nowIso?: string },
    ): Promise<AnalyzeWorkspaceLessonsResponse> {
      return transport.request<AnalyzeWorkspaceLessonsResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/lessons/analyze`,
        body ?? {},
      );
    },
    updateWorkspaceLessonStatus(
      workspaceId: string,
      lessonId: string,
      body: { readonly status: WorkspaceLessonStatus },
    ): Promise<WorkspaceLessonResponse> {
      return transport.request<WorkspaceLessonResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/lessons/${encodeURIComponent(lessonId)}/status`,
        body,
      );
    },
    createWorkspace(body: CreateWorkspaceInput): Promise<WorkspaceResponse> {
      return transport.request<WorkspaceResponse>('POST', '/api/workspaces', body);
    },
    getWorkspace(id: string): Promise<WorkspaceResponse> {
      return transport.request<WorkspaceResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(id)}`,
      );
    },
    updateWorkspace(id: string, body: UpdateWorkspaceRequest): Promise<WorkspaceResponse> {
      return transport.request<WorkspaceResponse>(
        'PATCH',
        `/api/workspaces/${encodeURIComponent(id)}`,
        body,
      );
    },
    deleteWorkspace(id: string): Promise<DeleteWorkspaceResponse> {
      return transport.request<DeleteWorkspaceResponse>(
        'DELETE',
        `/api/workspaces/${encodeURIComponent(id)}`,
      );
    },
    getWorkspaceMemory(id: string): Promise<WorkspaceMemoryResponse> {
      return transport.request<WorkspaceMemoryResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(id)}/memory`,
      );
    },
    updateWorkspaceMemory(
      id: string,
      body: UpdateWorkspaceMemoryRequest,
    ): Promise<WorkspaceMemoryResponse> {
      return transport.request<WorkspaceMemoryResponse>(
        'PUT',
        `/api/workspaces/${encodeURIComponent(id)}/memory`,
        body,
      );
    },
    syncWorkspaceMemory(
      id: string,
      body: SyncWorkspaceMemoryInput,
    ): Promise<SyncWorkspaceMemoryResponse> {
      return transport.request<SyncWorkspaceMemoryResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(id)}/memory/sync`,
        body,
      );
    },
    applyWorkspace(
      workspaceId: string,
      body?: WorkspaceApplyRequestInput,
    ): Promise<WorkspaceApplyResponse> {
      return transport.request<WorkspaceApplyResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/apply`,
        body ?? {},
      );
    },
    listWorkspaceWorktrees(workspaceId: string): Promise<WorkspaceWorktreesResponse> {
      return transport.request<WorkspaceWorktreesResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees`,
      );
    },
    restoreWorktreeSnapshot(
      workspaceId: string,
      snapId: string,
    ): Promise<RestoreWorktreeSnapshotResponse> {
      return transport.request<RestoreWorktreeSnapshotResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/worktrees/${encodeURIComponent(snapId)}/restore`,
        {},
      );
    },
    getWorkspaceFileTree(
      workspaceId: string,
      query?: GetWorkspaceFileTreeQueryInput,
    ): Promise<FileTreeResponse> {
      const qs = buildQueryString({
        channelId: query?.channelId,
        dirPath: query?.dirPath,
      });
      return transport.request<FileTreeResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/tree${qs}`,
      );
    },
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
      return transport.request<FileSearchResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/search${qs}`,
        undefined,
        options,
      );
    },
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
      return transport.request<FileContentResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/content${qs}`,
      );
    },
    getWorkspaceFileBlob(
      workspaceId: string,
      query: GetWorkspaceFileContentQueryInput,
    ): Promise<{ readonly blob: Blob; readonly mimeType: string }> {
      const qs = buildQueryString({
        channelId: query.channelId,
        subtaskId: query.subtaskId,
        runId: query.runId,
        path: query.path,
      });
      return transport.requestAuthenticatedBlob(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/raw${qs}`,
        'image',
      );
    },
  };
}
