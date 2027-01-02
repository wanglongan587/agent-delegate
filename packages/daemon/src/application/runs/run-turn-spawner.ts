import {
  type AdapterId,
  type CreateDriverRunRequest,
  CreateDriverRunRequestSchema,
  DEFAULT_TRUST_MODE,
  EntityIdSchema,
  type McpSessionRole,
  type RosterAgent,
  type Workspace,
} from '@agent-delegate/contracts';
import {
  resolveAgentMemoryPath,
  resolveWorkspaceMemoryPath,
  type StatePaths,
} from '../../domain/paths/state-paths-policy.js';
import {
  FILE_CITATION_RULE,
  mergeOperatorBinaryOverrides,
  resolveAllowedMcpToolsForRole,
} from '../../domain/runs/run-policy.js';
import type {
  AgentDriver,
  AgentDriverRegistryPort,
  DriverTurnHandle,
} from '../../ports/agent-driver.js';
import type {
  RosterAgentsRepositoryPort,
  SkillsIndexRepositoryPort,
  WorkspacesRepositoryPort,
} from '../../ports/repositories.js';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { EventBusPort, McpSessionServerPort } from '../../ports/runtime.js';
import type { MountedOverlayPortResult, SessionOverlayPort } from '../../ports/workspace-vcs.js';
import type { WorktreeSlotIsolationPort } from '../../ports/worktree-isolation.js';
import {
  assertRunCwdUsable,
  isSkillIdMountFault,
  resolveMergedSkillPaths,
} from './run-cwd-and-skills.js';
import {
  type BeforeWritableTurnContext,
  type DriverRunCompletion,
  type DriverRunInternalOptions,
  type DriverRunServiceOptions,
  DriverRunServiceError,
  type RunRecord,
} from './run-types.js';

interface ValidatedRunSetup {
  readonly memory: import('../../ports/automatic-memory.js').MemoryPrompt | undefined;
  readonly req: CreateDriverRunRequest;
  readonly workspaceId: string | null;
  readonly workspaceIdValidEntity: boolean;
  readonly workspace: Workspace | null;
  readonly agent: RosterAgent | null;
  readonly adapterId: AdapterId;
  readonly driver: AgentDriver;
  readonly effectiveCwd: string | undefined;
  readonly workspaceBound: boolean;
  readonly runId: string;
  readonly hasExplicitSession: boolean;
  readonly sessionId: string;
  readonly channelId: string | null;
  readonly effectiveTrustMode: NonNullable<CreateDriverRunRequest['trustMode']>;
  readonly effectiveModel: string | undefined;
  readonly effectiveEffort: NonNullable<CreateDriverRunRequest['effort']> | undefined;
  readonly personaPrompt: string | undefined;
  readonly workspaceMemoryPath: string | undefined;
  readonly agentMemoPath: string | undefined;
  readonly mcpRefs: NonNullable<DriverRunInternalOptions['mcpRefs']>;
  readonly effectiveSubtaskId: string | null;
  readonly effectiveAgentId: string | null;
}

export function validateAndPrepareRunSetup(params: {
  readonly memoryPrompt?: DriverRunServiceOptions['memoryPrompt'];
  readonly rawRequest: unknown;
  readonly internalOpts: DriverRunInternalOptions | undefined;
  readonly registry: AgentDriverRegistryPort;
  readonly workspacesRepo: WorkspacesRepositoryPort | undefined;
  readonly rosterAgentsRepo: RosterAgentsRepositoryPort | undefined;
  readonly statePaths: StatePaths | undefined;
  readonly localFs: LocalFsPort;
  readonly defaultCwd: string | undefined;
  readonly idGenerator: () => string;
}): ValidatedRunSetup {
  const parsed = CreateDriverRunRequestSchema.safeParse(params.rawRequest);
  if (!parsed.success) {
    throw new DriverRunServiceError('INVALID_REQUEST', 'Invalid driver run request.', {
      details: parsed.error.issues,
    });
  }
  const parsedReq: CreateDriverRunRequest = parsed.data;
  const internalOpts = params.internalOpts;

  const workspaceId = parsedReq.workspaceId ?? null;
  const workspaceIdValidEntity =
    workspaceId !== null && EntityIdSchema.safeParse(workspaceId).success;
  let workspace: Workspace | null = null;
  if (workspaceIdValidEntity && params.workspacesRepo !== undefined) {
    workspace = params.workspacesRepo.findById(workspaceId);
  }

  let agent: RosterAgent | null = null;
  if (parsedReq.rosterAgentId !== undefined) {
    if (params.rosterAgentsRepo === undefined) {
      throw new DriverRunServiceError(
        'ROSTER_AGENT_NOT_FOUND',
        `RosterAgent "${parsedReq.rosterAgentId}" not found (rosterAgentsRepo is not configured).`,
      );
    }
    agent = params.rosterAgentsRepo.findById(parsedReq.rosterAgentId);
    if (agent === null) {
      throw new DriverRunServiceError(
        'ROSTER_AGENT_NOT_FOUND',
        `RosterAgent "${parsedReq.rosterAgentId}" not found.`,
      );
    }
    if (!agent.enabled && !internalOpts?.allowDisabledRosterAgent) {
      throw new DriverRunServiceError(
        'ROSTER_AGENT_DISABLED',
        `RosterAgent "${agent.id}" is disabled.`,
      );
    }
  }

  // Hard invariant: readonly_review agents can never be elevated to writable by any caller.
  const req: CreateDriverRunRequest =
    agent?.permissionMode === 'readonly_review' && parsedReq.readOnly !== true
      ? { ...parsedReq, readOnly: true }
      : parsedReq;

  const adapterId = req.adapterId ?? agent?.adapterId;
  if (adapterId === undefined) {
    throw new DriverRunServiceError(
      'INVALID_REQUEST',
      'Either adapterId or rosterAgentId must be provided.',
    );
  }

  const driver = params.registry.get(adapterId);
  if (driver === undefined) {
    throw new DriverRunServiceError(
      'ADAPTER_UNAVAILABLE',
      `No AgentDriver registered for adapter "${adapterId}".`,
    );
  }

  const effectiveCwd = req.cwd ?? workspace?.repoPath ?? params.defaultCwd;
  const workspaceBound =
    req.workspaceBound ?? (workspace !== null ? workspace.repoPath !== null : true);
  if (workspaceBound && effectiveCwd !== undefined) {
    assertRunCwdUsable(effectiveCwd, params.localFs);
  }

  const runId = params.idGenerator();
  let hasExplicitSession = req.sessionId !== undefined && req.sessionId.trim().length > 0;
  let sessionId = req.sessionId ?? `sess_${params.idGenerator()}`;
  const memory =
    workspace && !internalOpts?.suppressBusEvents
      ? params.memoryPrompt?.(workspace.id, sessionId)
      : undefined;
  if (memory?.freshSession) {
    delete req.resumeNativeSessionId;
    delete req.forkSession;
    sessionId = 'sess_' + params.idGenerator();
    hasExplicitSession = false;
  }
  const channelId = req.channelId ?? null;
  const effectiveTrustMode =
    req.trustMode ?? agent?.defaultTrustMode ?? workspace?.defaultTrustMode ?? DEFAULT_TRUST_MODE;
  const agentAdapterMatches =
    agent === null || req.adapterId === undefined || req.adapterId === agent.adapterId;
  const effectiveModel = req.model ?? (agentAdapterMatches ? agent?.model : null) ?? undefined;
  const effectiveEffort =
    req.effort ??
    internalOpts?.effort ??
    (agentAdapterMatches ? agent?.reasoningEffort : null) ??
    undefined;
  const personaPrompt =
    internalOpts?.personaPromptOverride !== undefined
      ? internalOpts.personaPromptOverride.trim().length > 0
        ? internalOpts.personaPromptOverride
        : undefined
      : agent !== null && agent.personaPrompt.trim().length > 0
        ? agent.personaPrompt
        : undefined;
  const workspaceMemoryPath =
    workspace !== null
      ? (workspace.memoryPath ??
        (params.statePaths !== undefined
          ? resolveWorkspaceMemoryPath(params.statePaths, workspace.id)
          : undefined))
      : undefined;
  const agentMemoPath =
    agent !== null
      ? (agent.memoPath ??
        (params.statePaths !== undefined
          ? resolveAgentMemoryPath(params.statePaths, agent.id)
          : undefined))
      : undefined;

  return {
    memory,
    req,
    workspaceId,
    workspaceIdValidEntity,
    workspace,
    agent,
    adapterId,
    driver,
    effectiveCwd,
    workspaceBound,
    runId,
    hasExplicitSession,
    sessionId,
    channelId,
    effectiveTrustMode,
    effectiveModel,
    effectiveEffort,
    personaPrompt,
    workspaceMemoryPath,
    agentMemoPath,
    mcpRefs: [...(agent?.mcpRefs ?? []), ...(internalOpts?.mcpRefs ?? [])],
    effectiveSubtaskId: internalOpts?.subtaskId ?? null,
    effectiveAgentId: agent?.id ?? null,
  };
}

interface MountedTurnContext {
  readonly record: RunRecord;
  readonly sb: MountedOverlayPortResult;
  readonly combinedSkillPaths: readonly string[];
  readonly effectiveAllowedMcpTools: readonly string[] | undefined;
  readonly effectiveMcpSessionRole: McpSessionRole;
  readonly skipNestedGitScan: boolean;
  readonly deferBeforeWritableTurn: boolean;
  readonly writableTurnContext: BeforeWritableTurnContext | null;
  readonly baselineRef: { current: unknown };
  readonly sessionGate: Promise<void>;
}

export async function mountAndBuildRunRecord(params: {
  readonly setup: ValidatedRunSetup;
  readonly internalOpts: DriverRunInternalOptions | undefined;
  readonly mounter: SessionOverlayPort;
  readonly mcpServer: McpSessionServerPort;
  readonly eventBus?: EventBusPort;
  readonly skillsIndexRepo: SkillsIndexRepositoryPort | undefined;
  readonly statePaths: StatePaths | undefined;
  readonly localFs: LocalFsPort;
  readonly sessionTokens: Map<string, string>;
  readonly keepCompletedSessions: boolean;
  readonly getBaseUrl: () => string;
  readonly daemonToken: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly userHomeDir: string | undefined;
  readonly now: () => string;
  readonly onBeforeWritableTurn:
    ((context: BeforeWritableTurnContext) => Promise<void> | void) | undefined;
}): Promise<MountedTurnContext> {
  const { setup, internalOpts } = params;
  const { req, sessionId, adapterId, runId, workspaceId, channelId, effectiveCwd, workspaceBound } =
    setup;

  const existingSession = params.mcpServer.getSession(sessionId);
  if (existingSession !== undefined && existingSession.adapterId !== adapterId) {
    params.mcpServer.revokeSession(sessionId, 'Session adapter changed; MCP token reissued.');
    params.sessionTokens.delete(sessionId);
  }
  const retainedToken =
    params.keepCompletedSessions && params.mcpServer.hasSession(sessionId)
      ? params.sessionTokens.get(sessionId)
      : undefined;

  const baseUrl = params.getBaseUrl();
  const effectiveMcpSessionRole: McpSessionRole =
    internalOpts?.mcpSessionRole ??
    (retainedToken !== undefined
      ? params.mcpServer.getSession(sessionId)?.mcpSessionRole
      : undefined) ??
    'executor';
  const plannerReadOnlyExtraDirs =
    effectiveMcpSessionRole === 'planner' &&
    req.readOnly === true &&
    params.statePaths !== undefined
      ? [params.statePaths.worktreesDir]
      : undefined;

  const { combinedSkillPaths, resolvedSkillIdCanonicalSet } = resolveMergedSkillPaths({
    req,
    agent: setup.agent,
    skillsIndexRepo: params.skillsIndexRepo,
    statePaths: params.statePaths,
    localFs: params.localFs,
  });

  const shouldInjectFileCitation = setup.workspace !== null && setup.workspace.kind !== 'virtual';
  const shouldInjectCodexReadonlyGuidance =
    adapterId === 'codex' &&
    req.readOnly === true &&
    workspaceBound &&
    req.disableAllTools !== true &&
    effectiveCwd !== undefined;
  const mergedExtraInstructions = [
    ...(internalOpts?.extraInstructions ?? []),
    ...(shouldInjectFileCitation ? [FILE_CITATION_RULE] : []),
    ...(shouldInjectCodexReadonlyGuidance
      ? [
          'This session runs in strict read-only mode where shell commands are disabled. To inspect or locate workspace files, call the built-in MCP tools `read_review_file({ path, startLine, endLine })` and `search_workspace_readonly({ query, subPath })` directly with workspace-relative paths instead of invoking shell/PowerShell commands.',
        ]
      : []),
  ];
  const onDemandDocs =
    setup.workspace !== null && setup.workspace.linkedRepoDocPaths.length > 0
      ? setup.workspace.linkedRepoDocPaths
      : undefined;

  let sb: MountedOverlayPortResult;
  try {
    sb = await params.mounter.mountOverlay({
      ...(setup.memory?.blocks.length ? { memoryBlocks: setup.memory.blocks } : {}),
      sessionId,
      adapterId,
      ...(workspaceBound && effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      ...(req.systemPrompt !== undefined ? { systemPrompt: req.systemPrompt } : {}),
      ...(setup.personaPrompt !== undefined ? { personaPrompt: setup.personaPrompt } : {}),
      ...(setup.workspaceIdValidEntity && workspaceId !== null ? { workspaceId } : {}),
      ...(setup.workspaceMemoryPath !== undefined
        ? { workspaceMemoryPath: setup.workspaceMemoryPath }
        : {}),
      ...(internalOpts?.workspaceMemoryOverride !== undefined
        ? { workspaceMemory: internalOpts.workspaceMemoryOverride }
        : {}),
      ...(setup.agent !== null ? { rosterAgentId: setup.agent.id } : {}),
      ...(setup.agentMemoPath !== undefined ? { agentMemoPath: setup.agentMemoPath } : {}),
      ...(internalOpts?.agentMemoOverride !== undefined
        ? { agentMemo: internalOpts.agentMemoOverride }
        : {}),
      ...(mergedExtraInstructions.length > 0 ? { extraInstructions: mergedExtraInstructions } : {}),
      ...(combinedSkillPaths.length > 0 ? { skillPaths: combinedSkillPaths } : {}),
      ...(onDemandDocs !== undefined ? { onDemandDocs } : {}),
      ...(setup.mcpRefs.length > 0 ? { mcpRefs: setup.mcpRefs } : {}),
      ...(setup.effectiveModel !== undefined ? { model: setup.effectiveModel } : {}),
      ...(req.disableAllTools !== undefined ? { disableAllTools: req.disableAllTools } : {}),
      ...(req.readOnly !== undefined ? { readOnly: req.readOnly } : {}),
      ...(plannerReadOnlyExtraDirs !== undefined
        ? { readOnlyExtraDirs: plannerReadOnlyExtraDirs }
        : {}),
      trustMode: setup.effectiveTrustMode,
      workspaceBound,
      ...(baseUrl.length > 0 ? { mcpUrl: `${baseUrl}/mcp` } : {}),
      ...(retainedToken !== undefined ? { sessionMcpToken: retainedToken } : {}),
      mcpServerName: 'agent-delegate',
      mcpSessionRole: effectiveMcpSessionRole,
      daemonToken: params.daemonToken,
      ...(params.env !== undefined ? { baseEnv: params.env } : {}),
      ...(params.userHomeDir !== undefined ? { userHomeDir: params.userHomeDir } : {}),
    });
  } catch (err) {
    if (isSkillIdMountFault(err, resolvedSkillIdCanonicalSet, params.localFs)) {
      throw new DriverRunServiceError('INVALID_REQUEST', err.message);
    }
    throw err;
  }

  if (
    params.eventBus !== undefined &&
    internalOpts?.suppressBusEvents !== true &&
    sb.budgetReport !== undefined
  ) {
    const validWorkspaceId =
      setup.workspaceIdValidEntity && workspaceId !== null ? workspaceId : null;
    const validChannelId =
      channelId !== null && EntityIdSchema.safeParse(channelId).success ? channelId : null;
    const validRunId = EntityIdSchema.safeParse(runId).success ? runId : null;
    try {
      params.eventBus.publish({
        event_type: 'workspace.prompt_budget_evaluated',
        workspace_id: validWorkspaceId,
        channel_id: validChannelId,
        run_id: validRunId,
        payload: {
          workspaceId: validWorkspaceId,
          channelId: validChannelId,
          runId,
          sessionId,
          adapterId,
          systemPromptBytes: sb.budgetReport.systemPromptBytes,
          softBudgetBytes: sb.budgetReport.softBudgetBytes,
          overBudget: sb.budgetReport.overBudget,
          offloadedSections: [...sb.budgetReport.offloadedSections],
          mountedSkillNames: [...sb.budgetReport.mountedSkillNames],
          mountedSkillPaths: [...(sb.mountedSkillPaths ?? sb.budgetReport.mountedSkillPaths)],
          onDemandDocPaths: [...sb.budgetReport.onDemandDocPaths],
        },
      });
      if (sb.budgetReport.overBudget) {
        params.eventBus.publish({
          event_type: 'workspace.prompt_budget_exceeded',
          workspace_id: validWorkspaceId,
          channel_id: validChannelId,
          run_id: validRunId,
          payload: {
            workspaceId: validWorkspaceId,
            channelId: validChannelId,
            runId,
            sessionId,
            adapterId,
            systemPromptBytes: sb.budgetReport.systemPromptBytes,
            softBudgetBytes: sb.budgetReport.softBudgetBytes,
            excessBytes: sb.budgetReport.excessBytes,
            offloadedSections: [...sb.budgetReport.offloadedSections],
            onDemandRoutingCount: sb.budgetReport.routingIndexEntries.length,
          },
        });
      }
    } catch {
      // Bus closed during shutdown; ignore best-effort prompt budget telemetry.
    }
  }

  const effectiveAllowedMcpTools = resolveAllowedMcpToolsForRole(
    effectiveMcpSessionRole,
    internalOpts?.allowedMcpTools,
    {
      readOnly: req.readOnly === true,
      workspaceBound,
      disableAllTools: req.disableAllTools === true,
    },
  );
  const trustContext = {
    ...(workspaceBound && effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
    trustMode: setup.effectiveTrustMode,
    readOnly: req.readOnly === true,
    workspaceBound,
    disableAllTools: req.disableAllTools === true,
    interactiveApproval: true,
    ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
    ...(effectiveAllowedMcpTools !== undefined
      ? { allowedMcpTools: effectiveAllowedMcpTools }
      : {}),
  };

  if (retainedToken !== undefined && params.mcpServer.hasSession(sessionId)) {
    params.mcpServer.updateSessionRun(sessionId, {
      runId,
      processRunId: runId,
      workspaceId,
      channelId,
      subtaskId: setup.effectiveSubtaskId,
      agentId: setup.effectiveAgentId,
      ...(internalOpts?.mcpSessionRole !== undefined
        ? { mcpSessionRole: internalOpts.mcpSessionRole }
        : {}),
      trustContext,
      taskMessageId: internalOpts?.taskMessageId ?? null,
      reviewContext: internalOpts?.reviewContext ?? null,
    });
  } else {
    params.mcpServer.registerSession({
      sessionId,
      runId,
      adapterId,
      token: sb.sessionMcpToken,
      processRunId: runId,
      workspaceId,
      channelId,
      subtaskId: setup.effectiveSubtaskId,
      agentId: setup.effectiveAgentId,
      mcpSessionRole: effectiveMcpSessionRole,
      trustContext,
      taskMessageId: internalOpts?.taskMessageId ?? null,
      reviewContext: internalOpts?.reviewContext ?? null,
    });
  }
  params.sessionTokens.set(sessionId, sb.sessionMcpToken);

  const skipNestedGitScan =
    req.allowPaths === undefined ||
    req.allowPaths.length === 0 ||
    internalOpts?.allowWholeWorkspace === true;

  const deferBeforeWritableTurn = setup.driver.supportsSessionSlotAcquired === true;
  const baseline =
    !deferBeforeWritableTurn && workspaceBound && effectiveCwd !== undefined
      ? await params.mounter.captureWorkspaceBaseline(effectiveCwd, { skipNestedGitScan })
      : null;
  const baselineRef: { current: unknown } = { current: baseline };
  let releaseSessionGate!: () => void;
  const sessionGate = new Promise<void>((resolve) => {
    releaseSessionGate = resolve;
  });

  const isWritable =
    req.readOnly !== true &&
    req.disableAllTools !== true &&
    internalOpts?.suppressBusEvents !== true &&
    setup.workspace !== null &&
    setup.workspace.kind !== 'virtual' &&
    workspaceBound &&
    effectiveCwd !== undefined;

  const writableTurnContext: BeforeWritableTurnContext | null =
    isWritable && setup.workspace !== null && setup.workspace.kind !== 'virtual'
      ? {
          workspaceId: setup.workspace.id,
          workspaceKind: setup.workspace.kind,
          channelId:
            channelId !== null && EntityIdSchema.safeParse(channelId).success ? channelId : null,
          runId,
          roleCode: internalOpts?.roleCode ?? setup.agent?.monogram ?? null,
          targetDir: effectiveCwd,
          worktreeSnapshotId: internalOpts?.worktreeSnapshotId ?? internalOpts?.snapshotId ?? null,
          planId: internalOpts?.planId ?? null,
          subtaskId: setup.effectiveSubtaskId,
        }
      : null;

  if (
    !deferBeforeWritableTurn &&
    writableTurnContext !== null &&
    params.onBeforeWritableTurn !== undefined
  ) {
    try {
      await params.onBeforeWritableTurn(writableTurnContext);
    } catch (err) {
      if (retainedToken === undefined) {
        try {
          params.mcpServer.revokeSession(sessionId, 'Pre-turn snapshot failed.');
        } catch {
          // Best-effort MCP cleanup on pre-turn failure.
        }
        params.sessionTokens.delete(sessionId);
      }
      throw err;
    }
  }

  let resolveCompletion!: (completion: DriverRunCompletion) => void;
  const completionPromise = new Promise<DriverRunCompletion>((resolve) => {
    resolveCompletion = resolve;
  });

  const record: RunRecord = {
    runId,
    sessionId,
    adapterId,
    status: 'starting',
    nativeSessionId: null,
    processRunId: null,
    logPath: null,
    stderrPath: null,
    events: [],
    startedAt: params.now(),
    finishedAt: null,
    error: null,
    workspaceId,
    channelId,
    subtaskId: setup.effectiveSubtaskId,
    agentId: setup.effectiveAgentId,
    model: setup.effectiveModel ?? null,
    reasoningEffort: setup.effectiveEffort ?? null,
    claudeConfigDir: sb.claudeConfigDir,
    overlaySkillsDir: sb.skillsDir,
    handle: null,
    eventsDrained: Promise.resolve(),
    cleanupPromise: Promise.resolve(),
    abortRequested: false,
    timedOut: false,
    permissionDenied: false,
    abortPromise: null,
    timeoutTimer: null,
    text: '',
    failureReason: null,
    policyFailureKind: null,
    usageInputTokens: 0,
    usageOutputTokens: 0,
    turnCounted: false,
    isWritable,
    executionMode: null,
    executionDiagnostic: null,
    releaseSessionGate,
    beforeWritableTurnCompleted: !deferBeforeWritableTurn,
    effectiveCwd: effectiveCwd ?? null,
    writableTurnContext,
    toolInputsByCallId: new Map(),
    referencedPaths: new Set(),
    referencedPathsGcTimer: null,
    hasEditTools: false,
    hasUnflushedEditTools: false,
    suppressBusEvents: internalOpts?.suppressBusEvents === true,
    ...(internalOpts?.onProcessSpawned !== undefined
      ? { onProcessSpawned: internalOpts.onProcessSpawned }
      : {}),
    completionPromise,
    resolveCompletion,
  };

  return {
    record,
    sb,
    combinedSkillPaths,
    effectiveAllowedMcpTools,
    effectiveMcpSessionRole,
    skipNestedGitScan,
    deferBeforeWritableTurn,
    writableTurnContext,
    baselineRef,
    sessionGate,
  };
}

export function invokeDriverStartTurn(params: {
  readonly setup: ValidatedRunSetup;
  readonly mounted: MountedTurnContext;
  readonly internalOpts: DriverRunInternalOptions | undefined;
  readonly daemonToken: string;
  readonly keepCompletedSessions: boolean;
  readonly mounter: SessionOverlayPort;
  readonly onBeforeWritableTurn:
    ((context: BeforeWritableTurnContext) => Promise<void> | void) | undefined;
  readonly worktreeSlotIsolation?: WorktreeSlotIsolationPort | undefined;
  readonly abortController: AbortController;
}): DriverTurnHandle {
  const { setup, mounted, internalOpts } = params;
  const { req, runId, sessionId, effectiveCwd, workspaceBound } = setup;
  const { sb, record } = mounted;
  const effectiveSystemPrompt =
    sb.systemPromptContent.length > 0 ? sb.systemPromptContent : req.systemPrompt;
  const baseEnv = mergeOperatorBinaryOverrides(sb.env, process.env, [
    params.daemonToken,
    sb.sessionMcpToken,
  ]);
  const slotTarget =
    internalOpts?.worktreePath ?? (setup.effectiveSubtaskId !== null ? effectiveCwd : undefined);
  const turnEnv =
    params.worktreeSlotIsolation !== undefined &&
    workspaceBound &&
    slotTarget !== undefined &&
    (setup.effectiveSubtaskId !== null || internalOpts?.worktreePath != null)
      ? { ...baseEnv, ...params.worktreeSlotIsolation.getWorktreeSlotEnv(slotTarget).env }
      : baseEnv;

  if (internalOpts?.authorizeExtraction && !internalOpts.authorizeExtraction())
    throw new DriverRunServiceError('INVALID_REQUEST', 'Memory source authorization changed.');
  setup.memory?.receipt(runId, sb.systemPromptContent);
  return setup.driver.startTurn({
    ...(internalOpts?.isolatedExtraction ? { isolatedExtraction: true } : {}),
    runId,
    sessionId,
    prompt: req.prompt,
    ...(internalOpts?.images !== undefined && internalOpts.images.length > 0
      ? { images: internalOpts.images }
      : {}),
    ...(workspaceBound && effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
    ...(req.resumeNativeSessionId !== undefined
      ? { resumeNativeSessionId: req.resumeNativeSessionId }
      : {}),
    ...((internalOpts?.forkSession ?? req.forkSession) !== undefined
      ? { forkSession: internalOpts?.forkSession ?? req.forkSession }
      : {}),
    trustMode: setup.effectiveTrustMode,
    ...(req.readOnly !== undefined ? { readOnly: req.readOnly } : {}),
    workspaceBound,
    ...(req.disableAllTools !== undefined ? { disableAllTools: req.disableAllTools } : {}),
    ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
    ...(internalOpts?.allowWholeWorkspace !== undefined
      ? { allowWholeWorkspace: req.readOnly === true ? false : internalOpts.allowWholeWorkspace }
      : {}),
    skipNestedGitScan: mounted.skipNestedGitScan,
    ...(mounted.baselineRef.current !== null
      ? { precomputedBaseline: mounted.baselineRef.current }
      : {}),
    getPrecomputedBaseline: () => mounted.baselineRef.current,
    ...(mounted.effectiveAllowedMcpTools !== undefined
      ? { allowedMcpTools: mounted.effectiveAllowedMcpTools }
      : {}),
    ...(setup.effectiveModel !== undefined ? { model: setup.effectiveModel } : {}),
    ...(setup.effectiveEffort !== undefined ? { reasoningEffort: setup.effectiveEffort } : {}),
    ...(effectiveSystemPrompt !== undefined ? { systemPrompt: effectiveSystemPrompt } : {}),
    ...(mounted.combinedSkillPaths.length > 0 ? { skillPaths: mounted.combinedSkillPaths } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    workspaceId: setup.workspaceId,
    channelId: setup.channelId,
    subtaskId: setup.effectiveSubtaskId,
    agentId: setup.effectiveAgentId,
    mcpSessionRole: mounted.effectiveMcpSessionRole,
    sandboxDir: sb.sandboxDir,
    mcpConfigPath: sb.mcpConfigPath,
    ...(sb.mcpUrl !== undefined ? { mcpEndpointUrl: sb.mcpUrl } : {}),
    sessionMcpToken: sb.sessionMcpToken,
    env: turnEnv,
    persistentSession:
      setup.hasExplicitSession && params.keepCompletedSessions && !internalOpts?.isolatedExtraction,
    signal: params.abortController.signal,
    sessionSlotReleaseGate: mounted.sessionGate,
    onSessionSlotAcquired: async () => {
      if (mounted.deferBeforeWritableTurn && !record.beforeWritableTurnCompleted) {
        if (mounted.writableTurnContext !== null && params.onBeforeWritableTurn !== undefined) {
          await params.onBeforeWritableTurn(mounted.writableTurnContext);
        }
        record.beforeWritableTurnCompleted = true;
      }
      if (workspaceBound && effectiveCwd !== undefined) {
        mounted.baselineRef.current = await params.mounter.captureWorkspaceBaseline(effectiveCwd, {
          skipNestedGitScan: mounted.skipNestedGitScan,
        });
      }
    },
  });
}
