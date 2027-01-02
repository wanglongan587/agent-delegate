import type * as C from '@agent-delegate/contracts';
import {
  type AbortDriverRunResponse,
  type ActiveRoutingGroupResponse,
  type ApplyCompiledRoutingRequestInput,
  type ApplyCompiledRoutingResponse,
  type ApplyRecommendedTeamResponse,
  type ApprovePlanRequest,
  type ApprovePlanResponse,
  type CancelPlanRequestInput,
  type CancelPlanResponse,
  type CompileNaturalLanguageRoutingRequest,
  type ContinueSubtaskRequest,
  type CreateDriverRunRequest,
  type CreateDriverRunResponse,
  type CreatePlanPrRequestInput,
  type CreatePlanPrResponse,
  type DiffRevertRequestInput,
  type DiffRevertResponse,
  type DiffUndoRequestInput,
  type DiffUndoResponse,
  type DriverRunDetailResponse,
  type DryRunRoutingRequestInput,
  type DryRunRoutingResponse,
  encodeHunkId,
  type GetPlanDiffQueryInput,
  type GetSubtaskDiffQueryInput,
  type GetSubtaskLogsQueryInput,
  type GetWorkspaceDiffQueryInput,
  type ListDeliberateDecisionsQuery,
  type ListDeliberateDecisionsResponse,
  type ListPermissionsQuery,
  type ListPermissionsResponse,
  type ListPlansQuery,
  type ListPlansResponse,
  type ListRoutingGroupRevisionsResponse,
  type MergePlanRequestInput,
  type MergePlanResponse,
  type PausePlanRequestInput,
  type PauseSubtaskRequest,
  type PlanDetailResponse,
  type PlanDiffResponse,
  type PlanReviewStateResponse,
  type PlanStateMutationResponse,
  type PlanTraceResponse,
  type ReassignSubtaskRequestInput,
  type ResolvePermissionRequest,
  type ResolvePermissionResponse,
  type ResumePlanRequest,
  type RollbackRoutingGroupResponse,
  type RoutingCompilationPreview,
  type ScopedDiffResponse,
  type SetHunkDecisionRequest,
  type SetHunkDecisionResponse,
  type SubtaskLogsResponse,
  type SubtaskMutationResponse,
  type ToolCallFullOutputResponse,
  type UpsertDeliberateDecisionRequestInput,
  type UpsertDeliberateDecisionResponse,
  type UpsertRoutingGroupRequestInput,
} from '@agent-delegate/contracts';
import { buildQueryString, type DaemonHttpTransport } from './http-transport.js';

export function createPlansRunsAndDiffApi(transport: DaemonHttpTransport) {
  return {
    createDriverRun(body: CreateDriverRunRequest): Promise<CreateDriverRunResponse> {
      return transport.request<CreateDriverRunResponse>('POST', '/api/driver-runs', body);
    },
    getDriverRun(runId: string): Promise<DriverRunDetailResponse> {
      return transport.request<DriverRunDetailResponse>(
        'GET',
        `/api/driver-runs/${encodeURIComponent(runId)}`,
      );
    },
    abortDriverRun(runId: string): Promise<AbortDriverRunResponse> {
      return transport.request<AbortDriverRunResponse>(
        'POST',
        `/api/driver-runs/${encodeURIComponent(runId)}/abort`,
        {},
      );
    },
    getToolCallFullOutput(
      runId: string,
      toolCallId: string,
      options?: { readonly messageId?: number },
    ): Promise<ToolCallFullOutputResponse> {
      const qs = buildQueryString({
        messageId: options?.messageId,
      });
      return transport.request<ToolCallFullOutputResponse>(
        'GET',
        `/api/driver-runs/${encodeURIComponent(runId)}/tool-calls/${encodeURIComponent(toolCallId)}/output${qs}`,
      );
    },
    listPermissions(query?: ListPermissionsQuery): Promise<ListPermissionsResponse> {
      const qs = buildQueryString({
        status: query?.status,
        runId: query?.runId,
        sessionId: query?.sessionId,
      });
      return transport.request<ListPermissionsResponse>('GET', `/api/permissions${qs}`);
    },
    resolvePermission(
      requestId: string,
      body: ResolvePermissionRequest,
    ): Promise<ResolvePermissionResponse> {
      return transport.request<ResolvePermissionResponse>(
        'POST',
        `/api/permissions/${encodeURIComponent(requestId)}/resolve`,
        body,
      );
    },
    listPlans(
      workspaceId: string,
      query?: Omit<ListPlansQuery, 'workspaceId'>,
    ): Promise<ListPlansResponse> {
      const qs = buildQueryString({
        plannerChannelId: query?.plannerChannelId,
        status: query?.status,
      });
      return transport.request<ListPlansResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/plans${qs}`,
      );
    },
    getPlan(planId: string): Promise<PlanDetailResponse> {
      return transport.request<PlanDetailResponse>(
        'GET',
        `/api/plans/${encodeURIComponent(planId)}`,
      );
    },
    approvePlan(planId: string, body?: ApprovePlanRequest): Promise<ApprovePlanResponse> {
      return transport.request<ApprovePlanResponse>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/approve`,
        body ?? {},
      );
    },
    pausePlan(planId: string, body?: PausePlanRequestInput): Promise<PlanStateMutationResponse> {
      return transport.request<PlanStateMutationResponse>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/pause`,
        body ?? {},
      );
    },
    resumePlan(planId: string, body?: ResumePlanRequest): Promise<PlanStateMutationResponse> {
      return transport.request<PlanStateMutationResponse>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/resume`,
        body ?? {},
      );
    },
    cancelPlan(planId: string, body?: CancelPlanRequestInput): Promise<CancelPlanResponse> {
      return transport.request<CancelPlanResponse>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/cancel`,
        body ?? {},
      );
    },
    getPlanDiff(planId: string, query?: GetPlanDiffQueryInput): Promise<PlanDiffResponse> {
      const qs = buildQueryString({
        subtaskId: query?.subtaskId,
        statOnly: query?.statOnly,
      });
      return transport.request<PlanDiffResponse>(
        'GET',
        `/api/plans/${encodeURIComponent(planId)}/diff${qs}`,
      );
    },
    mergePlan(planId: string, body?: MergePlanRequestInput): Promise<MergePlanResponse> {
      return transport.request<MergePlanResponse>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/merge`,
        body ?? {},
      );
    },
    setHunkDecision(
      planId: string,
      hunkKey: string,
      body: SetHunkDecisionRequest,
    ): Promise<SetHunkDecisionResponse> {
      return transport.request<SetHunkDecisionResponse>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/hunks/${encodeHunkId(hunkKey)}/decision`,
        body,
      );
    },
    getPlanReviewState(planId: string): Promise<PlanReviewStateResponse> {
      return transport.request<PlanReviewStateResponse>(
        'GET',
        `/api/plans/${encodeURIComponent(planId)}/review`,
      );
    },
    getPlanTrace(planId: string): Promise<PlanTraceResponse> {
      return transport.request<PlanTraceResponse>(
        'GET',
        `/api/plans/${encodeURIComponent(planId)}/trace`,
      );
    },
    listDeliberateDecisions(
      workspaceId: string,
      query?: ListDeliberateDecisionsQuery,
    ): Promise<ListDeliberateDecisionsResponse> {
      return transport.request<ListDeliberateDecisionsResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/decisions${buildQueryString({ status: query?.status })}`,
      );
    },
    upsertDeliberateDecision(
      workspaceId: string,
      body: UpsertDeliberateDecisionRequestInput,
    ): Promise<UpsertDeliberateDecisionResponse> {
      return transport.request<UpsertDeliberateDecisionResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/decisions`,
        body,
      );
    },
    listTournaments: (wsId: string): Promise<C.ListTournamentsResponse> =>
      transport.request('GET', `/api/workspaces/${encodeURIComponent(wsId)}/tournaments`),
    createTournament: (
      wsId: string,
      body: C.CreateTournamentRequestInput,
    ): Promise<C.CreateTournamentResponse> =>
      transport.request('POST', `/api/workspaces/${encodeURIComponent(wsId)}/tournaments`, body),
    promoteTournamentCandidate: (
      tid: string,
      body: C.PromoteTournamentRequest,
    ): Promise<C.PromoteTournamentResponse> =>
      transport.request('POST', `/api/tournaments/${encodeURIComponent(tid)}/promote`, body),
    discardTournament: (
      tid: string,
      body?: C.DiscardTournamentRequest,
    ): Promise<C.DiscardTournamentResponse> =>
      transport.request('POST', `/api/tournaments/${encodeURIComponent(tid)}/discard`, body ?? {}),
    createPlanPr(planId: string, body?: CreatePlanPrRequestInput): Promise<CreatePlanPrResponse> {
      return transport.request<CreatePlanPrResponse>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/create-pr`,
        body ?? {},
      );
    },
    pauseSubtask(subtaskId: string, body?: PauseSubtaskRequest): Promise<SubtaskMutationResponse> {
      return transport.request<SubtaskMutationResponse>(
        'POST',
        `/api/subtasks/${encodeURIComponent(subtaskId)}/pause`,
        body ?? {},
      );
    },
    continueSubtask(
      subtaskId: string,
      body?: ContinueSubtaskRequest,
    ): Promise<SubtaskMutationResponse> {
      return transport.request<SubtaskMutationResponse>(
        'POST',
        `/api/subtasks/${encodeURIComponent(subtaskId)}/continue`,
        body ?? {},
      );
    },
    reassignSubtask(
      subtaskId: string,
      body: ReassignSubtaskRequestInput,
    ): Promise<SubtaskMutationResponse> {
      return transport.request<SubtaskMutationResponse>(
        'POST',
        `/api/subtasks/${encodeURIComponent(subtaskId)}/reassign`,
        body,
      );
    },
    getSubtaskDiff(subtaskId: string, query?: GetSubtaskDiffQueryInput): Promise<PlanDiffResponse> {
      const qs = buildQueryString({
        statOnly: query?.statOnly,
      });
      return transport.request<PlanDiffResponse>(
        'GET',
        `/api/subtasks/${encodeURIComponent(subtaskId)}/diff${qs}`,
      );
    },
    getSubtaskLogs(
      subtaskId: string,
      query?: GetSubtaskLogsQueryInput,
    ): Promise<SubtaskLogsResponse> {
      const qs = buildQueryString({
        runId: query?.runId,
        attemptNumber: query?.attemptNumber,
        tailLines: query?.tailLines,
      });
      return transport.request<SubtaskLogsResponse>(
        'GET',
        `/api/subtasks/${encodeURIComponent(subtaskId)}/logs${qs}`,
      );
    },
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
      return transport.request<ScopedDiffResponse>(
        'GET',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/diff${qs}`,
      );
    },
    revertDiff(workspaceId: string, body: DiffRevertRequestInput): Promise<DiffRevertResponse> {
      return transport.request<DiffRevertResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/diff/revert`,
        body,
      );
    },
    undoDiff(workspaceId: string, body: DiffUndoRequestInput): Promise<DiffUndoResponse> {
      return transport.request<DiffUndoResponse>(
        'POST',
        `/api/workspaces/${encodeURIComponent(workspaceId)}/diff/undo`,
        body,
      );
    },
    saveRoutingTeam(body: C.SaveRoutingTeamRequest) {
      return transport.request<ActiveRoutingGroupResponse>(
        'POST',
        '/api/routing-groups/team',
        body,
      );
    },
    changeRoutingSelection(body: C.RoutingSelectionRequest) {
      return transport.request<ActiveRoutingGroupResponse>(
        'POST',
        '/api/routing-groups/selection',
        body,
      );
    },
    listChannelTasks(channelId: string) {
      return transport.request<C.ChannelTasksResponse>(
        'GET',
        '/api/channels/' + encodeURIComponent(channelId) + '/tasks',
      );
    },
    changeChannelTask(channelId: string, body: C.ChangeChannelTaskRequest) {
      return transport.request<C.ChannelTasksResponse>(
        'POST',
        '/api/channels/' + encodeURIComponent(channelId) + '/tasks',
        body,
      );
    },
    getActiveRoutingGroup(workspaceId?: string | null): Promise<ActiveRoutingGroupResponse> {
      const qs = buildQueryString({
        workspaceId: workspaceId ?? undefined,
      });
      return transport.request<ActiveRoutingGroupResponse>(
        'GET',
        `/api/routing-groups/active${qs}`,
      );
    },
    saveActiveRoutingGroup(
      body: UpsertRoutingGroupRequestInput,
    ): Promise<ActiveRoutingGroupResponse> {
      return transport.request<ActiveRoutingGroupResponse>(
        'PUT',
        '/api/routing-groups/active',
        body,
      );
    },
    compileNaturalLanguageRouting(
      body: CompileNaturalLanguageRoutingRequest,
    ): Promise<RoutingCompilationPreview> {
      return transport.request<RoutingCompilationPreview>(
        'POST',
        '/api/routing-groups/compile-nl',
        body,
      );
    },
    applyCompiledRouting(
      body: ApplyCompiledRoutingRequestInput,
    ): Promise<ApplyCompiledRoutingResponse> {
      return transport.request<ApplyCompiledRoutingResponse>(
        'POST',
        '/api/routing-groups/apply-compiled',
        body,
      );
    },
    dryRunRouting(body: DryRunRoutingRequestInput): Promise<DryRunRoutingResponse> {
      return transport.request<DryRunRoutingResponse>('POST', '/api/routing-groups/dry-run', body);
    },
    listRoutingGroupRevisions(groupId: string): Promise<ListRoutingGroupRevisionsResponse> {
      return transport.request<ListRoutingGroupRevisionsResponse>(
        'GET',
        `/api/routing-groups/${encodeURIComponent(groupId)}/revisions`,
      );
    },
    rollbackRoutingGroup(
      groupId: string,
      targetRevision: number,
      expectedRevision?: number,
    ): Promise<RollbackRoutingGroupResponse> {
      return transport.request<RollbackRoutingGroupResponse>(
        'POST',
        `/api/routing-groups/${encodeURIComponent(groupId)}/rollback`,
        { targetRevision, expectedRevision },
      );
    },
    applyRecommendedTeam(
      workspaceId?: string | null,
      expectedRevision?: number,
    ): Promise<ApplyRecommendedTeamResponse> {
      return transport.request<ApplyRecommendedTeamResponse>(
        'POST',
        '/api/routing-groups/apply-recommended-team',
        { workspaceId, expectedRevision },
      );
    },
  };
}
