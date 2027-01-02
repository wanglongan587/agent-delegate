import type {
  AdapterId,
  Channel,
  ExecutionPlan,
  Message,
  PermissionDecision,
  QueueChannelMessageRequestInput,
  RosterAgent,
  Workspace,
} from '@agent-delegate/contracts';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  defaultModelForEngine,
  selectAvailableEngine,
} from '../../../shared/lib/engine-availability.js';
import { pickDefaultRoomMembers } from '../../../shared/lib/room-model.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import {
  isExpiredOrStaleError,
  requestInboxRefresh,
  resolveInboxPermissionViaBridge,
  useInboxBridgeStore,
} from '../../../shared/state/inbox-bridge.js';
import type { ComposerSubmitOutcome, PendingComposerImage } from '../../composer/index.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';
import { usePlanStore } from '../../plan-dag/model.js';
import { submissionIdentity, acknowledgeSubmission } from './task-submission.js';
import { useChatStore } from '../model/chat-store.js';
import { formatSubmissionError, uploadPendingImages } from './stream-helpers.js';

type TurnOptions = Pick<
  QueueChannelMessageRequestInput,
  'adapterOverride' | 'modelOverride' | 'effortOverride'
>;

function executionOptions(
  channel: Channel,
  turn: TurnOptions | undefined,
  includePins: boolean,
): TurnOptions {
  if (channel.type !== 'planner') return {};
  const adapter = turn?.adapterOverride ?? (includePins ? channel.sessionAdapterOverride : null);
  const model = turn?.modelOverride ?? (includePins ? channel.sessionModelOverride : null);
  const effort =
    turn?.effortOverride ??
    (includePins && !turn?.modelOverride ? channel.sessionEffortOverride : null);
  return {
    ...(adapter ? { adapterOverride: adapter } : {}),
    ...(model ? { modelOverride: model } : {}),
    ...(effort ? { effortOverride: effort } : {}),
  };
}

export function useCenterStreamActions(params: {
  readonly activeChannel: Channel | null;
  readonly channelWorkspace: Workspace | null;
  readonly workspaceId: string | null;
  readonly activeRole: RosterAgent | undefined;
  readonly channelEffectiveRoot: string | null;
  readonly creatingStarterChannel: boolean;
  readonly setCreatingStarterChannel: (v: boolean) => void;
  readonly isNearBottomRef: MutableRefObject<boolean>;
  readonly inFlightPermIdsRef: MutableRefObject<Set<string>>;
  readonly inFlightPlanActionRef: MutableRefObject<Set<string>>;
  readonly permStateById: Readonly<
    Record<string, { readonly message: string; readonly expired: boolean }>
  >;
  readonly setPermStateById: Dispatch<
    SetStateAction<
      Readonly<Record<string, { readonly message: string; readonly expired: boolean }>>
    >
  >;
  readonly setResolvingPermIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
}) {
  const {
    activeChannel,
    channelWorkspace,
    workspaceId,
    activeRole,
    channelEffectiveRoot,
    creatingStarterChannel,
    setCreatingStarterChannel,
    isNearBottomRef,
    inFlightPermIdsRef,
    inFlightPlanActionRef,
    permStateById,
    setPermStateById,
    setResolvingPermIds,
  } = params;

  const driversModels = useAppStore((s) => s.driversModels);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const clearChannelRoutingReceipt = useAppStore((s) => s.clearChannelRoutingReceipt);
  const setFocusedDiffFilePath = useAppStore((s) => s.setFocusedDiffFilePath);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const findOrCreatePlannerAgent = useAppStore((s) => s.findOrCreatePlannerAgent);

  const beginChannelSubmission = useChatStore((s) => s.beginChannelSubmission);
  const completeChannelSubmission = useChatStore((s) => s.completeChannelSubmission);
  const beginChannelAbort = useChatStore((s) => s.beginChannelAbort);
  const finishChannelAbort = useChatStore((s) => s.finishChannelAbort);
  const createChannel = useChatStore((s) => s.createChannel);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const queueChannelMessage = useChatStore((s) => s.queueChannelMessage);
  const steerChannel = useChatStore((s) => s.steerChannel);
  const abortChannel = useChatStore((s) => s.abortChannel);

  const approvePlan = usePlanStore((s) => s.approvePlan);
  const cancelPlan = usePlanStore((s) => s.cancelPlan);

  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);

  async function ensureExecutionDefaults(
    targetChannel: Channel | null = activeChannel,
  ): Promise<void> {
    if (
      targetChannel === null ||
      targetChannel.type !== 'planner' ||
      (targetChannel.defaultRoleId === null &&
        (
          activeRoutingGroupByScope[targetChannel.workspaceId] ??
          activeRoutingGroupByScope['__global__']
        )?.persisted) ||
      targetChannel.sessionAdapterOverride === null ||
      targetChannel.sessionModelOverride !== null ||
      driversModels === null
    ) {
      return;
    }
    const engine = driversModels.engines.find(
      (entry) => entry.adapterId === targetChannel.sessionAdapterOverride,
    );
    const model = defaultModelForEngine(engine);
    if (engine !== undefined && model !== null) {
      await updateChannel(targetChannel.id, {
        sessionModelOverride: model,
        sessionEffortOverride: engine.defaultEffort,
      });
    }
  }

  function handleOpenContentFile(rawPath: string): void {
    const chKey = activeChannel?.id ?? '__default__';
    setFocusedDiffFilePath(rawPath);
    openFileTab({
      channelId: chKey,
      workspaceId: workspaceId ?? undefined,
      path: rawPath,
      intent: 'content',
      source: 'chat',
      pin: true,
      effectiveRoot: channelEffectiveRoot,
    });
  }

  function handleFocusDiffFile(
    filePath: string,
    context?: { readonly runId?: string; readonly subtaskId?: string },
  ): void {
    const chKey = activeChannel?.id ?? '__default__';
    setFocusedDiffFilePath(filePath);
    openFileTab({
      channelId: chKey,
      workspaceId: workspaceId ?? undefined,
      path: filePath,
      intent: 'diff',
      source: 'chat',
      pin: true,
      effectiveRoot: channelEffectiveRoot,
      ...(context?.subtaskId !== undefined ? { subtaskId: context.subtaskId } : {}),
      ...(context?.runId !== undefined ? { runId: context.runId } : {}),
    });
  }

  function handleOpenAllChanges(): void {
    openAllChangesTab(activeChannel?.id ?? '__default__');
  }

  async function handleSendRegular(
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: readonly PendingComposerImage[],
    options?: TurnOptions & {
      readonly clearDraftOnSuccess?: boolean;
      readonly existingAttachmentIds?: readonly string[];
      readonly retryTaskId?: number;
    },
  ): Promise<ComposerSubmitOutcome> {
    if (activeChannel === null) return { ok: false, shouldClearReferences: false };
    const targetChannel = activeChannel;
    const targetChannelId = targetChannel.id;
    const submission = beginChannelSubmission(targetChannelId, 'send');
    if (submission === null) return { ok: false, shouldClearReferences: false };
    const targetTaskId =
      options?.clearDraftOnSuccess === false
        ? options.retryTaskId
        : useChatStore.getState().taskTargetByChannel[targetChannelId];
    isNearBottomRef.current = true;
    try {
      clearChannelRoutingReceipt(targetChannelId);
      if (!options?.modelOverride) await ensureExecutionDefaults(targetChannel);
      const routingEntry =
        activeRoutingGroupByScope[targetChannel.workspaceId] ??
        activeRoutingGroupByScope['__global__'] ??
        null;
      if (
        targetChannel.type === 'planner' &&
        activeRole === undefined &&
        routingEntry?.persisted !== true
      ) {
        const agent = await findOrCreatePlannerAgent();
        await updateChannel(targetChannelId, { plannerAgentId: agent.id });
      }
      const uploadedAttachmentIds = await uploadPendingImages(targetChannelId, images);
      const attachmentIds = [...(options?.existingAttachmentIds ?? []), ...uploadedAttachmentIds];
      const latestCh =
        useChatStore
          .getState()
          .channelsByWorkspace[targetChannel.workspaceId]?.find((c) => c.id === targetChannelId) ??
        targetChannel;
      const isAutoRoutingThread =
        routingEntry?.persisted === true &&
        latestCh.type === 'planner' &&
        latestCh.defaultRoleId === null;
      const identity = submissionIdentity(targetChannel, submission, targetTaskId, [
        options,
        mentionedAgentIds,
        mentionedSkillIds,
        attachmentIds,
      ]);
      await sendMessage(targetChannelId, {
        ...identity,
        content,
        senderType: 'user',
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds: [...mentionedAgentIds] } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds: [...mentionedSkillIds] } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...executionOptions(
          latestCh,
          options,
          mentionedAgentIds.length === 0 &&
            (!isAutoRoutingThread ||
              (!routingEntry?.group.classifierConfig.sources &&
                latestCh.sessionModelOverride != null)),
        ),
      });
      acknowledgeSubmission(targetChannelId, identity.requestId);
      const { cleared } = completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
        clearDraftOnSuccess: options?.clearDraftOnSuccess ?? true,
      });
      return { ok: true, shouldClearReferences: cleared };
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: formatSubmissionError(err, '发送消息失败'),
      });
      return { ok: false, shouldClearReferences: false };
    }
  }

  async function handleQueueMessage(
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
    images?: readonly PendingComposerImage[],
    options?: TurnOptions,
  ): Promise<ComposerSubmitOutcome> {
    if (activeChannel === null) return { ok: false, shouldClearReferences: false };
    const targetChannel = activeChannel;
    const targetChannelId = targetChannel.id;
    const submission = beginChannelSubmission(targetChannelId, 'queue');
    if (submission === null) return { ok: false, shouldClearReferences: false };
    const targetTaskId = useChatStore.getState().taskTargetByChannel[targetChannelId];
    try {
      if (!options?.modelOverride) await ensureExecutionDefaults(targetChannel);
      const attachmentIds = await uploadPendingImages(targetChannelId, images);
      const routingEntry =
        activeRoutingGroupByScope[targetChannel.workspaceId] ??
        activeRoutingGroupByScope['__global__'] ??
        null;
      const latestCh =
        useChatStore
          .getState()
          .channelsByWorkspace[targetChannel.workspaceId]?.find((c) => c.id === targetChannelId) ??
        targetChannel;
      const isAutoRoutingThread =
        routingEntry?.persisted === true &&
        latestCh.type === 'planner' &&
        latestCh.defaultRoleId === null;
      const shouldPassDefaultRoleId =
        mentionedAgentIds.length === 0 &&
        routingEntry?.persisted !== true &&
        activeRole !== undefined;
      const identity = submissionIdentity(targetChannel, submission, targetTaskId, [
        options,
        mentionedAgentIds,
        mentionedSkillIds,
        attachmentIds,
      ]);
      await queueChannelMessage(targetChannelId, {
        ...identity,
        content,
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds: [...mentionedAgentIds] } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds: [...mentionedSkillIds] } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(shouldPassDefaultRoleId ? { roleId: activeRole.id } : {}),
        ...executionOptions(
          latestCh,
          options,
          mentionedAgentIds.length === 0 &&
            (!isAutoRoutingThread ||
              (!routingEntry?.group.classifierConfig.sources &&
                latestCh.sessionModelOverride != null)),
        ),
      });
      acknowledgeSubmission(targetChannelId, identity.requestId);
      const { cleared } = completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
      });
      return { ok: true, shouldClearReferences: cleared };
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: formatSubmissionError(err, '排队消息失败'),
      });
      return { ok: false, shouldClearReferences: false };
    }
  }

  async function handleSteerMessage(prompt: string): Promise<ComposerSubmitOutcome> {
    if (activeChannel === null) return { ok: false, shouldClearReferences: false };
    const targetChannelId = activeChannel.id;
    const trimmed = prompt.trim();
    if (trimmed.length === 0) return { ok: false, shouldClearReferences: false };
    const submission = beginChannelSubmission(targetChannelId, 'steer');
    if (submission === null) return { ok: false, shouldClearReferences: false };
    const targetTaskId = useChatStore.getState().taskTargetByChannel[targetChannelId];
    try {
      const identity = submissionIdentity(activeChannel, submission, targetTaskId, []);
      const res = await steerChannel(targetChannelId, { ...identity, prompt: trimmed });
      const notice =
        res.mode === 'queued'
          ? '已为目标任务排队，当前运行不受影响。'
          : res.mode === 'abort_resume'
            ? '已中止原回合并续跑（当前引擎不支持回合内直接插话）。'
            : undefined;
      acknowledgeSubmission(targetChannelId, identity.requestId);
      const { cleared } = completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
        ...(notice !== undefined ? { notice } : {}),
      });
      if (notice !== undefined) {
        pushNotification(
          'info',
          res.mode === 'queued' ? '已为目标任务排队' : '已插话（已中止原回合并续跑）',
          notice,
        );
      }
      return { ok: true, shouldClearReferences: cleared };
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: formatSubmissionError(err, '插话失败'),
      });
      return { ok: false, shouldClearReferences: false };
    }
  }

  async function handleAbortRun(): Promise<false | { clearedQueueCount: number }> {
    if (activeChannel === null) return false;
    const targetChannelId = activeChannel.id;
    if (!beginChannelAbort(targetChannelId)) return false;
    try {
      const res = await abortChannel(targetChannelId);
      clearChannelRoutingReceipt(targetChannelId);
      finishChannelAbort(targetChannelId);
      if (
        useChatStore.getState().selectedChannelId !== targetChannelId ||
        useAppStore.getState().activeView !== 'workspaces'
      ) {
        const cleared =
          res.clearedQueueCount > 0 ? `，已清空 ${res.clearedQueueCount} 条待发消息` : '';
        pushNotification('info', '运行已停止', `${activeChannel.title}${cleared}。`);
      }
      return { clearedQueueCount: res.clearedQueueCount };
    } catch (err) {
      finishChannelAbort(
        targetChannelId,
        err instanceof Error
          ? `${err.message}（状态已保留，可重试停止）`
          : '停止运行失败，请重试。',
      );
      return false;
    }
  }

  async function handleRetryWithEngine(message: Message, adapterId: AdapterId): Promise<void> {
    if (activeChannel === null) return;
    const targetChannelId = activeChannel.id;
    const submission = beginChannelSubmission(targetChannelId, 'send');
    if (submission === null) return;
    try {
      const engine = driversModels?.engines.find((entry) => entry.adapterId === adapterId);
      const retryModel = defaultModelForEngine(engine);
      const retryEffort = engine?.defaultEffort ?? null;
      const routingEntry =
        activeRoutingGroupByScope[activeChannel.workspaceId] ??
        activeRoutingGroupByScope['__global__'] ??
        null;
      const isAutoRoutingThread =
        routingEntry?.persisted === true &&
        activeChannel.type === 'planner' &&
        activeChannel.defaultRoleId === null;
      if (!isAutoRoutingThread) {
        await updateChannel(targetChannelId, {
          sessionAdapterOverride: adapterId,
          sessionModelOverride: retryModel,
          sessionEffortOverride: retryEffort,
        });
      }
      const retryAttachmentIds = (message.metadata.attachments ?? []).map((att) => att.id);
      const taskId = message.metadata.routingReceipt?.taskMessageId ?? message.id;
      const identity = submissionIdentity(
        activeChannel,
        submission,
        routingEntry?.persisted ? taskId : undefined,
        [message.id, adapterId],
      );
      await sendMessage(targetChannelId, {
        ...identity,
        content: message.content,
        senderType: 'user',
        ...(message.metadata.mentionedAgentIds && message.metadata.mentionedAgentIds.length > 0
          ? { mentionedAgentIds: [...message.metadata.mentionedAgentIds] }
          : {}),
        ...(message.metadata.mentionedSkillIds && message.metadata.mentionedSkillIds.length > 0
          ? { mentionedSkillIds: [...message.metadata.mentionedSkillIds] }
          : {}),
        ...(retryAttachmentIds.length > 0 ? { attachmentIds: retryAttachmentIds } : {}),
        adapterOverride: adapterId,
        ...(retryModel !== null ? { modelOverride: retryModel } : {}),
        ...(retryEffort !== null ? { effortOverride: retryEffort } : {}),
      });
      acknowledgeSubmission(targetChannelId, identity.requestId);
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: true,
        clearDraftOnSuccess: false,
      });
    } catch (err) {
      completeChannelSubmission(targetChannelId, submission.token, {
        ok: false,
        error: err instanceof Error ? err.message : '切换引擎并重试失败。',
      });
    }
  }

  async function handleQuickCreateChannel(
    type: 'planner' | 'group',
    isolationMode: 'local' | 'worktree' = 'local',
  ): Promise<void> {
    if (channelWorkspace === null || creatingStarterChannel) return;
    setCreatingStarterChannel(true);
    try {
      const enabled = rosterAgents.filter((a) => a.enabled);
      const defaultAgent = enabled.find((a) => a.canDelegate) ?? enabled[0];
      const defaultAgentId = defaultAgent?.id ?? null;
      const recoveryEngine =
        driversModels !== null && defaultAgent !== undefined
          ? selectAvailableEngine(driversModels.engines, defaultAgent.adapterId)
          : null;
      const hasActiveRoutingGroup =
        (activeRoutingGroupByScope[channelWorkspace.id] ?? activeRoutingGroupByScope['__global__'])
          ?.persisted === true;
      const defaultAdapterOverride =
        !hasActiveRoutingGroup &&
        recoveryEngine !== null &&
        defaultAgent !== undefined &&
        recoveryEngine.adapterId !== defaultAgent.adapterId
          ? recoveryEngine.adapterId
          : null;
      const title =
        type === 'group' ? '群聊' : isolationMode === 'worktree' ? '工作树对话' : '新对话';
      const ch = await createChannel(
        channelWorkspace.id,
        type === 'group'
          ? {
              type: 'group',
              title,
              isolationMode: 'local',
              defaultResponderMode: 'auto',
              members: pickDefaultRoomMembers(rosterAgents, driversModels, 3).members.map((a) => ({
                rosterAgentId: a.id,
              })),
            }
          : {
              type: 'planner',
              title,
              isolationMode: channelWorkspace.kind === 'git' ? isolationMode : 'local',
              ...(defaultAgentId !== null ? { plannerAgentId: defaultAgentId } : {}),
              ...(defaultAdapterOverride !== null
                ? { sessionAdapterOverride: defaultAdapterOverride }
                : {}),
              ...(recoveryEngine !== null && defaultAdapterOverride !== null
                ? {
                    sessionModelOverride: defaultModelForEngine(recoveryEngine),
                    sessionEffortOverride: recoveryEngine.defaultEffort,
                  }
                : {}),
            },
      );
      await selectChannel(ch.id);
    } catch (err) {
      pushNotification(
        'error',
        '创建对话失败',
        err instanceof Error ? err.message : '无法创建对话。',
      );
    } finally {
      setCreatingStarterChannel(false);
    }
  }

  async function handleApprovePlan(
    planId: string,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ): Promise<void> {
    if (inFlightPlanActionRef.current.has(planId)) return;
    inFlightPlanActionRef.current.add(planId);
    try {
      const outcome = await approvePlan(
        planId,
        baselineMode !== undefined ? { baselineMode } : undefined,
      );
      if (outcome.ok) pushNotification('success', '执行计划已批准', '正在派发执行子任务。');
      void requestInboxRefresh().catch(() => {});
    } catch (err) {
      const expired = isExpiredOrStaleError(err);
      pushNotification(
        'error',
        expired ? '执行计划状态已变化' : '批准执行计划失败',
        expired
          ? '该计划已处理或已失效，请刷新同步最新状态。'
          : err instanceof Error
            ? err.message
            : '无法批准当前执行计划。',
      );
      if (expired) void requestInboxRefresh().catch(() => {});
    } finally {
      inFlightPlanActionRef.current.delete(planId);
    }
  }

  async function handleCancelAwaitingPlan(plan: ExecutionPlan): Promise<void> {
    if (inFlightPlanActionRef.current.has(plan.id)) return;
    inFlightPlanActionRef.current.add(plan.id);
    try {
      await cancelPlan(plan.id, { cleanupWorktrees: true });
      pushNotification('warning', '执行计划已取消', `已取消计划「${plan.title}」。`);
      void requestInboxRefresh().catch(() => {});
    } catch (err) {
      const expired = isExpiredOrStaleError(err);
      pushNotification(
        'error',
        expired ? '执行计划状态已变化' : '取消执行计划失败',
        expired
          ? '该计划已处理或已失效，请刷新同步最新状态。'
          : err instanceof Error
            ? err.message
            : '无法取消该执行计划。',
      );
      if (expired) void requestInboxRefresh().catch(() => {});
    } finally {
      inFlightPlanActionRef.current.delete(plan.id);
    }
  }

  async function handleResolvePermission(
    requestId: string,
    decision: PermissionDecision,
  ): Promise<void> {
    const sharedLifecycle = useInboxBridgeStore.getState().permissionLifecycleById[requestId];
    if (
      inFlightPermIdsRef.current.has(requestId) ||
      permStateById[requestId]?.expired === true ||
      sharedLifecycle?.status === 'pending_submit' ||
      sharedLifecycle?.status === 'resolved' ||
      sharedLifecycle?.status === 'expired'
    ) {
      return;
    }
    inFlightPermIdsRef.current.add(requestId);
    setResolvingPermIds((prev) => new Set([...prev, requestId]));
    setPermStateById((prev) => {
      if (!(requestId in prev)) return prev;
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
    try {
      await resolveInboxPermissionViaBridge(requestId, decision);
    } catch (err) {
      const expired = isExpiredOrStaleError(err);
      const message = expired
        ? '该权限请求已过期或已处理，不可重复操作。请刷新同步状态。'
        : err instanceof Error
          ? err.message
          : '无法处理该权限请求。';
      setPermStateById((prev) => ({ ...prev, [requestId]: { message, expired } }));
      pushNotification('error', expired ? '权限请求已失效' : '权限审批失败', message);
    } finally {
      inFlightPermIdsRef.current.delete(requestId);
      setResolvingPermIds((prev) => {
        const next = new Set(prev);
        next.delete(requestId);
        return next;
      });
    }
  }

  return {
    handleOpenContentFile,
    handleFocusDiffFile,
    handleOpenAllChanges,
    handleSendRegular,
    handleQueueMessage,
    handleSteerMessage,
    handleAbortRun,
    handleRetryWithEngine,
    handleQuickCreateChannel,
    handleApprovePlan,
    handleCancelAwaitingPlan,
    handleResolvePermission,
  };
}
