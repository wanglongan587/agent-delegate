import {
  type AdapterId,
  type GroupRoom,
  type Message,
  type MessageChangedFileRef,
  type MessageMetadata,
  parseSafeNativeSessionId,
  PositiveSafeIntSchema,
  type ReasoningEffort,
  type RosterAgent,
  type SafeSessionId,
  type Workspace,
} from '@agent-delegate/contracts';
import {
  type DriverRunCompletion,
  type DriverRunService,
  hasPiSessionFile,
  safeUnlinkPiSessionFile,
} from '../runs/index.js';
import { resolveSessionOverlayDir, type StatePaths } from '../../config/index.js';
import type {
  MessagesRepositoryPort as MessagesRepository,
  RoomAgentSessionsRepositoryPort as RoomAgentSessionsRepository,
} from '../../ports/repositories.js';
import {
  buildDeltaTranscript,
  buildGroupSessionId,
  buildRoomSystemInstructions,
  type GroupParticipant,
} from '../../domain/room/room-turn-prompt.js';
import {
  extractInspectedFiles,
  extractThinkingText,
  isPolicyFailureCompletion,
} from '../../domain/runs/turn-event-projection.js';
import { type LocalFsPort, requireLocalFs } from '../../ports/local-fs.js';
import type { DriverImageAttachment } from '../../ports/agent-driver.js';
import {
  extractFallbackChangedFilesFromEvents,
  extractTurnTimeline,
  extractWorkTraceSteps,
  safeBuildTurnMessageMetadata,
  TOOL_ONLY_TURN_CONTENT,
} from '../plans/turn-timeline.js';
import type { ChannelAttachmentService } from '../workspaces/channel-attachment-service.js';

export interface DeltaEnvelopeRunnerOptions {
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly messagesRepo: MessagesRepository;
  readonly driverRunService: DriverRunService;
  readonly statePaths: StatePaths;
  readonly localFs?: LocalFsPort;
  readonly channelAttachments?: Pick<ChannelAttachmentService, 'getAttachment'>;
  readonly isStoreOpen?: () => boolean;
  readonly getLastTurnChangedFiles?: (input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly runId: string;
    readonly roleCode: string | null;
  }) => Promise<readonly MessageChangedFileRef[]> | readonly MessageChangedFileRef[];
}

export interface DeltaEnvelopeTurnInput {
  readonly room: GroupRoom;
  readonly workspace: Workspace;
  readonly agent: RosterAgent;
  readonly roleInRoom: string | null;
  readonly participants: readonly GroupParticipant[];
  readonly agentNamesById: ReadonlyMap<string, string>;
  readonly transientSkillIds?: readonly string[];
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly relayHop?: number;
  readonly onRunStarted?: (runId: string) => void;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface DeltaEnvelopeTurnResult {
  readonly status: 'completed' | 'aborted' | 'failed' | 'timed_out';
  readonly runId: string | null;
  readonly sessionId: SafeSessionId;
  readonly adapterId: AdapterId;
  readonly message: Message | null;
  readonly inspectedFiles: readonly string[];
  readonly recoveredFromStaleSession: boolean;
  readonly completion: DriverRunCompletion | null;
  readonly error: string | null;
}

const EMPTY_DELTA_CONTINUATION_PROMPT =
  'No new messages since your last turn. Continue the room discussion from your role perspective.';

/**
 * Executes a single GroupRoom agent turn using `(channel_id, roster_agent_id)` delta transcript
 * envelopes (`id > last_seen_msg_id`), persistent native CLI session reuse, and single-retry
 * stale-session recovery.
 */
export class DeltaEnvelopeRunner {
  private readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  private readonly messagesRepo: MessagesRepository;
  private readonly driverRunService: DriverRunService;
  private readonly statePaths: StatePaths;
  private readonly localFs: LocalFsPort;
  private readonly channelAttachments: Pick<ChannelAttachmentService, 'getAttachment'> | undefined;
  private readonly isStoreOpen: () => boolean;
  private readonly getLastTurnChangedFiles: DeltaEnvelopeRunnerOptions['getLastTurnChangedFiles'];

  constructor(options: DeltaEnvelopeRunnerOptions) {
    this.roomAgentSessionsRepo = options.roomAgentSessionsRepo;
    this.messagesRepo = options.messagesRepo;
    this.driverRunService = options.driverRunService;
    this.statePaths = options.statePaths;
    this.localFs = requireLocalFs(options.localFs, 'DeltaEnvelopeRunner');
    this.channelAttachments = options.channelAttachments;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.getLastTurnChangedFiles = options.getLastTurnChangedFiles;
  }

  private resolveTurnImages(
    channelId: string,
    messages: readonly Message[],
  ): DriverImageAttachment[] {
    if (this.channelAttachments === undefined) {
      return [];
    }
    const seen = new Set<string>();
    const images: DriverImageAttachment[] = [];
    for (const msg of messages) {
      const atts = msg.metadata.attachments;
      if (!atts || atts.length === 0) {
        continue;
      }
      for (const att of atts) {
        if (seen.has(att.id)) {
          continue;
        }
        const resolved = this.channelAttachments.getAttachment(channelId, att.id);
        if (resolved !== null) {
          seen.add(att.id);
          images.push({
            id: resolved.id,
            name: resolved.name,
            mimeType: resolved.mimeType,
            filePath: resolved.filePath,
            sizeBytes: resolved.sizeBytes,
          });
        }
      }
    }
    return images;
  }

  private loadMessagesAfter(channelId: string, afterMsgId: number): Message[] {
    const all: Message[] = [];
    let cursor = afterMsgId;
    for (;;) {
      const page = this.messagesRepo.listAfterId(channelId, cursor, 500, {
        fields: 'content_only',
      });
      if (page.length === 0) {
        break;
      }
      all.push(...page);
      if (page.length < 500) {
        break;
      }
      cursor = page[page.length - 1]!.id;
    }
    return all;
  }

  private buildPrompt(
    unseenMessages: readonly Message[],
    agentNamesById: ReadonlyMap<string, string>,
  ): string {
    const transcript = buildDeltaTranscript(unseenMessages, agentNamesById).trim();
    return transcript.length > 0 ? transcript : EMPTY_DELTA_CONTINUATION_PROMPT;
  }

  private async executeRun(
    input: DeltaEnvelopeTurnInput,
    sessionId: SafeSessionId,
    effectiveAdapterId: AdapterId,
    prompt: string,
    extraInstructions: readonly string[],
    resumeNativeSessionId: string | undefined,
    effectiveModel: string | undefined,
    effectiveEffort: ReasoningEffort | undefined,
    images?: readonly DriverImageAttachment[],
  ): Promise<{
    completion: DriverRunCompletion | null;
    runId: string | null;
    startError: string | null;
  }> {
    const isRepoBound = input.workspace.repoPath !== null;
    let createdRunId: string;
    try {
      const created = await this.driverRunService.create(
        {
          workspaceId: input.room.workspaceId,
          channelId: input.room.id,
          rosterAgentId: input.agent.id,
          adapterId: effectiveAdapterId,
          sessionId,
          prompt,
          ...(isRepoBound && input.workspace.repoPath !== null
            ? { cwd: input.workspace.repoPath }
            : {}),
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(input.transientSkillIds !== undefined && input.transientSkillIds.length > 0
            ? { skillIds: input.transientSkillIds }
            : {}),
          ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
          readOnly: true,
          workspaceBound: isRepoBound,
          disableAllTools: !isRepoBound,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
        {
          mcpSessionRole: 'group_member',
          allowDisabledRosterAgent: false,
          extraInstructions,
          allowWholeWorkspace: false,
          isolationMode: input.room.isolationMode,
          roleCode: input.agent.monogram ?? null,
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(images !== undefined && images.length > 0 ? { images } : {}),
        },
      );
      createdRunId = created.runId;
    } catch (err) {
      return {
        completion: null,
        runId: null,
        startError: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      input.onRunStarted?.(createdRunId);
    } catch {
      // Ignore callback errors so run lifecycle stays deterministic.
    }

    let onAbort: (() => void) | undefined;
    if (input.abortSignal !== undefined) {
      if (input.abortSignal.aborted) {
        void this.driverRunService.abort(createdRunId).catch(() => {});
      } else {
        onAbort = () => {
          void this.driverRunService.abort(createdRunId).catch(() => {});
        };
        input.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    try {
      const completion = await this.driverRunService.waitForRun(createdRunId);
      return { completion, runId: createdRunId, startError: null };
    } catch (err) {
      return {
        completion: null,
        runId: createdRunId,
        startError: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (input.abortSignal !== undefined && onAbort !== undefined) {
        input.abortSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  async runTurn(input: DeltaEnvelopeTurnInput): Promise<DeltaEnvelopeTurnResult> {
    const adapterOverride = input.room.sessionAdapterOverride ?? null;
    const hasAdapterOverride =
      adapterOverride !== null && adapterOverride !== input.agent.adapterId;
    const effectiveAdapterId: AdapterId = hasAdapterOverride
      ? adapterOverride
      : input.agent.adapterId;
    const sessionId = buildGroupSessionId(
      input.room.id,
      input.agent.id,
      hasAdapterOverride ? effectiveAdapterId : null,
    );

    if (input.abortSignal?.aborted || !this.isStoreOpen()) {
      return {
        status: 'aborted',
        runId: null,
        sessionId,
        adapterId: effectiveAdapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession: false,
        completion: null,
        error: 'Turn aborted before start.',
      };
    }

    const storedSession = this.roomAgentSessionsRepo.find(input.room.id, input.agent.id);
    const defaultSandboxPath = resolveSessionOverlayDir(this.statePaths, sessionId);
    const switchedAdapterSandbox =
      storedSession !== null &&
      storedSession.sandboxPath !== null &&
      storedSession.sandboxPath !== defaultSandboxPath;
    if (switchedAdapterSandbox && effectiveAdapterId === 'pi') {
      safeUnlinkPiSessionFile(defaultSandboxPath, this.statePaths.sessionsDir, this.localFs);
    }
    const existingSession = switchedAdapterSandbox ? null : storedSession;
    const knownSandboxPath = existingSession?.sandboxPath ?? defaultSandboxPath;
    const hadPiSessionFile =
      effectiveAdapterId === 'pi' &&
      hasPiSessionFile(knownSandboxPath, this.statePaths.sessionsDir, this.localFs);
    const effectiveResumeCliSessionId =
      effectiveAdapterId === 'pi' ? undefined : (existingSession?.cliSessionId ?? undefined);
    const hadPriorSession =
      effectiveAdapterId === 'pi' ? hadPiSessionFile : Boolean(effectiveResumeCliSessionId);

    const lastSeenMsgId = existingSession?.lastSeenMsgId ?? 0;
    const unseenMessages = this.loadMessagesAfter(input.room.id, lastSeenMsgId);
    let maxInputMsgId =
      unseenMessages.length > 0 ? unseenMessages[unseenMessages.length - 1]!.id : lastSeenMsgId;
    const promptMessages = hadPriorSession
      ? unseenMessages.filter(
          (m) => !(m.senderType === 'agent' && m.senderAgentId === input.agent.id),
        )
      : unseenMessages;
    const prompt = this.buildPrompt(promptMessages, input.agentNamesById);
    const turnImages = this.resolveTurnImages(input.room.id, promptMessages);
    const effectiveModel =
      input.modelOverride ??
      input.room.sessionModelOverride ??
      (hasAdapterOverride ? undefined : (input.agent.model ?? undefined));
    const effectiveEffort =
      input.effortOverride ??
      input.room.sessionEffortOverride ??
      (hasAdapterOverride ? undefined : (input.agent.reasoningEffort ?? undefined));
    const extraInstructions = buildRoomSystemInstructions({
      room: input.room,
      workspace: input.workspace,
      agent: input.agent,
      roleInRoom: input.roleInRoom,
      participants: input.participants,
    });

    let recoveredFromStaleSession = false;
    let attempt = await this.executeRun(
      input,
      sessionId,
      effectiveAdapterId,
      prompt,
      extraInstructions,
      effectiveResumeCliSessionId,
      effectiveModel,
      effectiveEffort,
      turnImages,
    );

    if (attempt.completion === null) {
      return {
        status: input.abortSignal?.aborted ? 'aborted' : 'failed',
        runId: attempt.runId,
        sessionId,
        adapterId: effectiveAdapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession: false,
        completion: null,
        error: attempt.startError ?? 'Driver run failed to start.',
      };
    }

    if (
      hadPriorSession &&
      attempt.completion.status === 'failed' &&
      attempt.completion.failureReason === 'error' &&
      !isPolicyFailureCompletion(attempt.completion) &&
      !input.abortSignal?.aborted &&
      this.isStoreOpen()
    ) {
      this.roomAgentSessionsRepo.clearCliSession(input.room.id, input.agent.id, {
        resetLastSeen: true,
      });
      await this.driverRunService.disposeSession(sessionId);
      if (existingSession?.sandboxPath) {
        safeUnlinkPiSessionFile(
          existingSession.sandboxPath,
          this.statePaths.sessionsDir,
          this.localFs,
        );
      }
      safeUnlinkPiSessionFile(defaultSandboxPath, this.statePaths.sessionsDir, this.localFs);

      if (!input.abortSignal?.aborted && this.isStoreOpen()) {
        recoveredFromStaleSession = true;
        const fullMessages = this.loadMessagesAfter(input.room.id, 0);
        maxInputMsgId = fullMessages.length > 0 ? fullMessages[fullMessages.length - 1]!.id : 0;
        const fullPrompt = this.buildPrompt(fullMessages, input.agentNamesById);
        const fullImages = this.resolveTurnImages(input.room.id, fullMessages);
        attempt = await this.executeRun(
          input,
          sessionId,
          effectiveAdapterId,
          fullPrompt,
          extraInstructions,
          undefined,
          effectiveModel,
          effectiveEffort,
          fullImages,
        );

        if (attempt.completion === null) {
          return {
            status: input.abortSignal?.aborted ? 'aborted' : 'failed',
            runId: attempt.runId,
            sessionId,
            adapterId: effectiveAdapterId,
            message: null,
            inspectedFiles: [],
            recoveredFromStaleSession,
            completion: null,
            error: attempt.startError ?? 'Retry driver run failed to start.',
          };
        }
      }
    }

    const persistAbortedSession = (abortedCompletion: DriverRunCompletion): void => {
      if (!this.isStoreOpen()) {
        return;
      }
      const abortedNativeId = parseSafeNativeSessionId(abortedCompletion.nativeSessionId);
      if (abortedNativeId !== null || existingSession !== null) {
        this.roomAgentSessionsRepo.upsert({
          channelId: input.room.id,
          rosterAgentId: input.agent.id,
          cliSessionId: abortedNativeId ?? existingSession?.cliSessionId ?? null,
          sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
          lastSeenMsgId: existingSession?.lastSeenMsgId ?? 0,
        });
      }
    };

    const completion = attempt.completion;
    if (input.abortSignal?.aborted || !this.isStoreOpen()) {
      persistAbortedSession(completion);
      return {
        status: 'aborted',
        runId: completion.runId,
        sessionId,
        adapterId: completion.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession,
        completion,
        error: completion.error ?? 'Run aborted.',
      };
    }

    if (completion.status !== 'completed') {
      const normalizedStatus =
        completion.status === 'aborted' || completion.status === 'stopped'
          ? 'aborted'
          : completion.status === 'timed_out'
            ? 'timed_out'
            : 'failed';
      if (normalizedStatus === 'aborted') {
        persistAbortedSession(completion);
      }
      return {
        status: normalizedStatus,
        runId: completion.runId,
        sessionId,
        adapterId: completion.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession,
        completion,
        error: completion.error,
      };
    }

    const trimmedContent = completion.text.trim();
    const traceRepoPath = input.workspace.repoPath;
    const workTraceSteps = extractWorkTraceSteps(completion.events, traceRepoPath);
    const { timeline, durationMs } = extractTurnTimeline(completion.events, {
      repoPath: traceRepoPath,
    });
    if (trimmedContent.length === 0 && timeline.length === 0 && workTraceSteps.length === 0) {
      return {
        status: 'failed',
        runId: completion.runId,
        sessionId,
        adapterId: completion.adapterId,
        message: null,
        inspectedFiles: [],
        recoveredFromStaleSession,
        completion,
        error: 'Agent completed turn with empty response.',
      };
    }

    const isToolOnly = trimmedContent.length === 0;
    const toolCallCount =
      timeline.filter((item) => item.kind === 'tool_call').length || workTraceSteps.length;
    const finalContent = isToolOnly ? TOOL_ONLY_TURN_CONTENT(toolCallCount) : trimmedContent;
    const validRelayHop =
      input.relayHop !== undefined ? PositiveSafeIntSchema.parse(input.relayHop) : undefined;

    const inspectedFiles = extractInspectedFiles(completion.events, traceRepoPath);
    const thinking = extractThinkingText(completion.events);
    const roleCode = input.agent.monogram?.trim() ? input.agent.monogram.trim() : null;
    let changedFiles: readonly MessageChangedFileRef[] = [];
    if (this.getLastTurnChangedFiles !== undefined && input.workspace.kind !== 'virtual') {
      try {
        changedFiles = await this.getLastTurnChangedFiles({
          workspaceId: input.room.workspaceId,
          channelId: input.room.id,
          runId: completion.runId,
          roleCode,
        });
      } catch {
        changedFiles = [];
      }
    } else if (input.workspace.kind !== 'virtual') {
      changedFiles = extractFallbackChangedFilesFromEvents(
        completion.events,
        traceRepoPath,
        roleCode,
      );
    }
    const resolvedModelMeta =
      effectiveModel ?? (hasAdapterOverride ? undefined : (input.agent.model ?? undefined));
    const legacyBase: MessageMetadata = {
      runId: completion.runId,
      adapterId: completion.adapterId,
      ...(resolvedModelMeta !== undefined ? { model: resolvedModelMeta } : {}),
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(validRelayHop !== undefined ? { relayHop: validRelayHop } : {}),
      ...(workTraceSteps.length > 0 ? { workTraceSteps } : {}),
      ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
      ...(changedFiles.length > 0 ? { changedFiles: [...changedFiles] } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(isToolOnly ? { toolOnlyTurn: true } : {}),
    };
    const metadata = safeBuildTurnMessageMetadata(
      legacyBase,
      {
        ...(timeline.length > 0 ? { timeline } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
      (warn) => {
        process.stderr.write(`[delta-envelope] timeline metadata fallback: ${warn}\n`);
      },
    );

    const agentMessage = this.messagesRepo.create({
      channelId: input.room.id,
      senderType: 'agent',
      senderAgentId: input.agent.id,
      content: finalContent,
      metadata,
    });

    const nextCliSessionId =
      parseSafeNativeSessionId(completion.nativeSessionId) ??
      (recoveredFromStaleSession ? null : (existingSession?.cliSessionId ?? null));

    const concurrentUnseen = this.loadMessagesAfter(input.room.id, maxInputMsgId).filter(
      (m) => m.id !== agentMessage.id && m.id < agentMessage.id,
    );
    const nextLastSeenMsgId =
      concurrentUnseen.length === 0
        ? agentMessage.id
        : Math.max(maxInputMsgId, concurrentUnseen[0]!.id - 1);

    this.roomAgentSessionsRepo.upsert({
      channelId: input.room.id,
      rosterAgentId: input.agent.id,
      cliSessionId: nextCliSessionId,
      sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
      lastSeenMsgId: nextLastSeenMsgId,
    });

    return {
      status: 'completed',
      runId: completion.runId,
      sessionId,
      adapterId: completion.adapterId,
      message: agentMessage,
      inspectedFiles,
      recoveredFromStaleSession,
      completion,
      error: null,
    };
  }
}
