import type {
  AdapterId,
  AgentDomain,
  AgentStance,
  EventEnvelope,
  McpServerRef,
  PermissionDecision,
  PermissionRequest,
  PermissionRequestStatus,
  ProcessBackend,
  ProcessRunRecord,
  ProcessRunStatus,
  ReasoningEffort,
  RoleExecutionTarget,
  RolePermissionMode,
  RosterAgent,
  Skill,
  SkillSource,
  TERMINAL_PROCESS_RUN_STATUSES,
  ToolCategory,
  TrustMode,
  Workspace,
  WorkspaceKind,
} from '@agent-delegate/contracts';

export interface AppendEventInputPort {
    event_type: string;
    workspace_id?: string | null;
    channel_id?: string | null;
    run_id?: string | null;
    payload: unknown;
    created_at?: string;
}
export interface ListEventsAfterSeqOptionsPort {
    limit?: number;
    workspaceId?: string;
    channelId?: string;
    runId?: string;
    eventType?: string;
}
export interface ListEventsByRunIdOptionsPort {
    readonly limit?: number;
    readonly maxPayloadBytes?: number;
}
export interface ListEventsByRunIdResultPort {
    readonly events: EventEnvelope[];
    readonly truncated: boolean;
}
export interface EventSequenceBoundsPort {
    readonly earliestSeqId: number | null;
    readonly latestSeqId: number | null;
    readonly count: number;
    readonly highWaterSeqId: number;
}
export interface EventsLogRepositoryPort {
    append(input: AppendEventInputPort): EventEnvelope;
    getBySeqId(seqId: number): EventEnvelope | null;
    listAfterSeq(afterSeq: number, options?: ListEventsAfterSeqOptionsPort): EventEnvelope[];
    listByRunId(runId: string, eventTypes?: readonly string[], options?: ListEventsByRunIdOptionsPort): ListEventsByRunIdResultPort;
    getLatestSeqId(): number;
    getSequenceBounds(): EventSequenceBoundsPort;
    pruneBeforeSeq(seqId: number): number;
    deleteBySeqId(seqId: number): boolean;
    deleteFromSeq(seqId: number): number;
}

export type TerminalProcessRunStatusPort = (typeof TERMINAL_PROCESS_RUN_STATUSES)[number];
export interface CreateProcessRunInputPort {
    id: string;
    backend: ProcessBackend;
    status?: ProcessRunStatus;
    pid?: number | null;
    pgid?: number | null;
    bootId?: string | null;
    processStartTicks?: string | null;
    systemdUnit?: string | null;
    command: string[];
    cwd: string;
    logPath: string;
    stderrPath: string;
    stopRequested?: boolean;
    exitCode?: number | null;
    signal?: string | null;
    startedAt?: string;
    finishedAt?: string | null;
}
export interface ProcessRuntimeIdentityUpdatePort {
    pid?: number | null;
    pgid?: number | null;
    bootId?: string | null;
    processStartTicks?: string | null;
    systemdUnit?: string | null;
}
export interface MarkProcessFinishedInputPort {
    status: TerminalProcessRunStatusPort;
    exitCode?: number | null;
    signal?: string | null;
    stopRequested?: boolean;
    finishedAt?: string;
}
export interface ProcessRunsRepositoryPort {
    create(input: CreateProcessRunInputPort): ProcessRunRecord;
    findById(id: string): ProcessRunRecord | null;
    listNonTerminal(): ProcessRunRecord[];
    listByStatus(status: ProcessRunStatus): ProcessRunRecord[];
    listAll(options?: {
        limit?: number;
    }): ProcessRunRecord[];
    /**
     * Monotonic transition: advances `starting -> running` (never regressing `stopping` and never
     * overwriting an already-terminal row) while recording OS runtime identity fields.
     * Returns the updated `ProcessRunRecord`, or `null` if the row does not exist or is already terminal.
     */
    updateRuntimeIdentity(id: string, identity: ProcessRuntimeIdentityUpdatePort): ProcessRunRecord | null;
    markRunning(id: string, identity: ProcessRuntimeIdentityUpdatePort): ProcessRunRecord | null;
    /**
     * Monotonic transition: marks a non-terminal run as `stopping`, optionally setting `stop_requested = 1`
     * (defaults to `true`; pass `{ stopRequested: false }` for wall-clock timeout teardowns so a crash
     * mid-timeout reconciles as `'failed'` rather than `'stopped'`). Never modifies an already-terminal row.
     */
    markStopping(id: string, options?: {
        stopRequested?: boolean;
    }): ProcessRunRecord | null;
    markStopRequested(id: string): ProcessRunRecord | null;
    /**
     * Monotonic transition: marks a non-terminal run as terminal (`completed | failed | stopped | timed_out`).
     * Never overwrites an already-terminal row.
     */
    markFinished(id: string, input: MarkProcessFinishedInputPort): ProcessRunRecord | null;
    markTerminal(id: string, input: MarkProcessFinishedInputPort): ProcessRunRecord | null;
    delete(id: string): boolean;
}

export interface CreatePermissionRequestInputPort {
    id: string;
    runId: string;
    sessionId: string;
    processRunId?: string | null;
    workspaceId?: string | null;
    channelId?: string | null;
    subtaskId?: string | null;
    agentId?: string | null;
    adapterId: AdapterId;
    toolName: string;
    category: ToolCategory;
    description: string;
    targetPaths?: string[];
    command?: string | null;
    rawInput?: unknown;
    status?: PermissionRequestStatus;
    decision?: PermissionDecision | null;
    resolutionReason?: string | null;
    createdAt?: string;
    resolvedAt?: string | null;
}
export interface ListPermissionRequestsFilterPort {
    status?: PermissionRequestStatus;
    runId?: string;
    sessionId?: string;
    workspaceId?: string;
    channelId?: string;
    subtaskId?: string;
    limit?: number;
}
export interface ResolvePermissionRequestInputPort {
    decision: PermissionDecision;
    resolutionReason?: string | null;
    resolvedAt?: string;
}
export type ResolvePermissionOutcomePort = {
    readonly outcome: 'resolved';
    readonly request: PermissionRequest;
} | {
    readonly outcome: 'not_found';
    readonly request: null;
} | {
    readonly outcome: 'already_resolved';
    readonly request: PermissionRequest;
};
export type ExpirePermissionOutcomePort = {
    readonly outcome: 'expired';
    readonly request: PermissionRequest;
} | {
    readonly outcome: 'not_found';
    readonly request: null;
} | {
    readonly outcome: 'already_resolved';
    readonly request: PermissionRequest;
};
export interface PermissionRequestsRepositoryPort {
    create(input: CreatePermissionRequestInputPort): PermissionRequest;
    findById(id: string): PermissionRequest | null;
    list(filter?: ListPermissionRequestsFilterPort): PermissionRequest[];
    /**
     * Atomically resolves a `pending` permission request. Concurrent or repeated resolution attempts
     * observe `{ outcome: 'already_resolved', request }` without overwriting the first resolution.
     */
    resolve(id: string, input: ResolvePermissionRequestInputPort): ResolvePermissionOutcomePort;
    expire(id: string, input?: {
        resolutionReason?: string | null;
        resolvedAt?: string;
    }): ExpirePermissionOutcomePort;
    expirePendingForRun(runId: string, input?: {
        resolutionReason?: string | null;
        resolvedAt?: string;
    }): number;
    delete(id: string): boolean;
}

export interface CreateWorkspaceInputPort {
    id: string;
    name: string;
    kind?: WorkspaceKind;
    repoPath?: string | null;
    defaultBranch?: string | null;
    defaultTrustMode?: TrustMode;
    worktreeInitHook?: string | null;
    worktreeInclude?: string[];
    memoryPath?: string | null;
    linkedRepoDocPaths?: string[];
    createdAt?: string;
    updatedAt?: string;
}
export interface UpdateWorkspaceInputPort {
    name?: string;
    kind?: WorkspaceKind;
    repoPath?: string | null;
    defaultBranch?: string | null;
    defaultTrustMode?: TrustMode;
    worktreeInitHook?: string | null;
    worktreeInclude?: string[];
    memoryPath?: string | null;
    linkedRepoDocPaths?: string[];
    updatedAt?: string;
}
export interface WorkspacesRepositoryPort {
    create(input: CreateWorkspaceInputPort): Workspace;
    findById(id: string): Workspace | null;
    list(): Workspace[];
    update(id: string, patch: UpdateWorkspaceInputPort): Workspace | null;
    delete(id: string): boolean;
}

export interface CreateRosterAgentInputPort {
    id: string;
    displayName: string;
    avatar?: string | null;
    monogram?: string | null;
    domain?: AgentDomain;
    canDelegate?: boolean;
    specialtySummary?: string;
    permissionMode?: RolePermissionMode;
    executionTarget?: RoleExecutionTarget;
    adapterId: AdapterId;
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    personaPrompt?: string;
    skillIds?: string[];
    mcpRefs?: McpServerRef[];
    defaultTrustMode?: TrustMode;
    defaultStance?: AgentStance;
    memoPath?: string | null;
    isBuiltinPreset?: boolean;
    enabled?: boolean;
    createdAt?: string;
    updatedAt?: string;
}
export interface UpdateRosterAgentInputPort {
    displayName?: string;
    avatar?: string | null;
    monogram?: string | null;
    domain?: AgentDomain;
    canDelegate?: boolean;
    specialtySummary?: string;
    permissionMode?: RolePermissionMode;
    executionTarget?: RoleExecutionTarget;
    adapterId?: AdapterId;
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    personaPrompt?: string;
    skillIds?: string[];
    mcpRefs?: McpServerRef[];
    defaultTrustMode?: TrustMode;
    defaultStance?: AgentStance;
    memoPath?: string | null;
    isBuiltinPreset?: boolean;
    enabled?: boolean;
    updatedAt?: string;
}
export interface RosterAgentsRepositoryPort {
    create(input: CreateRosterAgentInputPort): RosterAgent;
    findById(id: string): RosterAgent | null;
    list(options?: {
        enabledOnly?: boolean;
        adapterId?: AdapterId;
        domain?: AgentDomain;
    }): RosterAgent[];
    update(id: string, patch: UpdateRosterAgentInputPort): RosterAgent | null;
    delete(id: string): boolean;
}

export interface CreateSkillInputPort {
    id: string;
    name: string;
    description?: string;
    skillMdPath: string;
    source: SkillSource;
    originPath?: string | null;
    hasTemplates?: boolean;
    enabled?: boolean;
    createdAt?: string;
    updatedAt?: string;
}
export interface UpdateSkillInputPort {
    name?: string;
    description?: string;
    skillMdPath?: string;
    source?: SkillSource;
    originPath?: string | null;
    hasTemplates?: boolean;
    enabled?: boolean;
    updatedAt?: string;
}
export interface SkillsIndexRepositoryPort {
    create(input: CreateSkillInputPort): Skill;
    findById(id: string): Skill | null;
    findByName(name: string): Skill | null;
    list(): Skill[];
    update(id: string, patch: UpdateSkillInputPort): Skill | null;
    delete(id: string): boolean;
}
