import {
  type AdapterId,
  GROUP_ROUTE_EVERYONE,
  type GroupRoutingReasonCode,
  parseAgentMentions,
  type RosterAgent,
} from '@agent-delegate/contracts';
import { buildGroupSessionId } from '../../domain/room/room-turn-prompt.js';
import {
  availabilityReasonText,
  buildGroupAgentNamesMap,
  type ChannelLoopState,
  type GroupServiceContext,
  loadEnabledGroupParticipants,
  loadGroupChannelMemberEntries,
  maybeAutoTitleGroupOrChannel,
  publishGroupSystemNotice,
  RECENT_ROUTING_MESSAGES_LIMIT,
  resolveGroupMemberAvailability,
  type TurnLoopTriggerContext,
} from './group-service-helpers.js';

export const MAX_GROUP_RELAY_HOPS = 3;

export async function executeGroupOpenMausCycle(params: {
  readonly ctx: GroupServiceContext;
  readonly channelId: string;
  readonly myGen: number;
  readonly loopState: ChannelLoopState;
  readonly controller: AbortController;
  readonly triggerContext: TurnLoopTriggerContext;
}): Promise<void> {
  const { ctx, channelId, myGen, loopState, controller, triggerContext } = params;
  const isCancelled = (): boolean =>
    ctx.isDisposed() ||
    myGen !== loopState.generation ||
    controller.signal.aborted ||
    !ctx.isStoreOpen();

  if (isCancelled()) {
    return;
  }

  const roomChannel = ctx.channelsRepo.findById(channelId);
  if (roomChannel === null || roomChannel.type !== 'group') {
    return;
  }
  const workspace = ctx.workspacesRepo.findById(roomChannel.workspaceId);
  if (workspace === null) {
    return;
  }

  const enabledParticipants = loadEnabledGroupParticipants(ctx, roomChannel.id);
  const participants = enabledParticipants.filter(
    (participant) => resolveGroupMemberAvailability(ctx, participant.agent).available,
  );
  if (participants.length === 0) {
    const memberEntries = loadGroupChannelMemberEntries(ctx, roomChannel.id);
    const details =
      memberEntries.length === 0
        ? '房间还没有成员'
        : memberEntries
            .map((entry) => {
              const availability =
                entry.agent === null
                  ? { available: false, reason: 'missing' }
                  : resolveGroupMemberAvailability(ctx, entry.agent);
              return `${entry.agent?.displayName ?? '未知成员'}（${availabilityReasonText(availability.reason)}）`;
            })
            .join('、');
    publishGroupSystemNotice(ctx, roomChannel, `⚠️ 群聊暂无成员可以发言：${details}。`);
    return;
  }

  const memberEntries = loadGroupChannelMemberEntries(ctx, roomChannel.id);
  const originalLeadEntry = memberEntries[0] ?? null;
  const originalLeadAgent = originalLeadEntry?.agent ?? null;
  const leadAvailability =
    originalLeadAgent === null
      ? { available: false, reason: 'missing' }
      : resolveGroupMemberAvailability(ctx, originalLeadAgent);
  const leadUnavailable = originalLeadAgent !== null && !leadAvailability.available;
  const actingLead = participants[0]!;
  let leadDegradationPending = leadUnavailable && originalLeadAgent !== null;

  const enabledIdSet = new Set(enabledParticipants.map((p) => p.agent.id));
  const availableIdSet = new Set(participants.map((p) => p.agent.id));
  let selectedTargets: string[] = [];
  let cycleReason: string | null = null;
  let cycleReasonCode: GroupRoutingReasonCode | null = null;

  if (triggerContext.mentionedEveryone) {
    selectedTargets = participants.map((p) => p.agent.id);
    const skippedEveryone = enabledParticipants
      .filter((participant) => !availableIdSet.has(participant.agent.id))
      .map((participant) => {
        const availability = resolveGroupMemberAvailability(ctx, participant.agent);
        return `${participant.agent.displayName}（${availabilityReasonText(availability.reason)}）`;
      });
    if (skippedEveryone.length > 0) {
      publishGroupSystemNotice(
        ctx,
        roomChannel,
        `已跳过当前暂不可发言的成员：${skippedEveryone.join('、')}。`,
      );
    }
    cycleReason = 'Explicit @everyone/@所有人 broadcast.';
    cycleReasonCode = 'everyone_mention';
    ctx.safePublish({
      event_type: 'group.routing_decision',
      workspace_id: roomChannel.workspaceId,
      channel_id: roomChannel.id,
      payload: {
        channelId: roomChannel.id,
        tier: 'L0',
        decision: {
          target: GROUP_ROUTE_EVERYONE,
          confidence: 'high',
          nextSpeakerIds: selectedTargets,
          reason: cycleReason,
          reasonCode: cycleReasonCode,
          isLeadFallback: false,
        },
        adapterId: null,
        latencyMs: 0,
      },
    });
  } else if (triggerContext.mentionedAgentIds.length > 0) {
    const seen = new Set<string>();
    const skippedUnavailable: string[] = [];
    for (const id of triggerContext.mentionedAgentIds) {
      if (!enabledIdSet.has(id) || seen.has(id)) {
        continue;
      }
      seen.add(id);
      if (availableIdSet.has(id)) {
        selectedTargets.push(id);
      } else {
        const skippedAgent = enabledParticipants.find((p) => p.agent.id === id)?.agent;
        if (skippedAgent !== undefined) {
          const availability = resolveGroupMemberAvailability(ctx, skippedAgent);
          skippedUnavailable.push(
            `${skippedAgent.displayName}（${availabilityReasonText(availability.reason)}）`,
          );
        }
      }
    }
    if (skippedUnavailable.length > 0) {
      publishGroupSystemNotice(
        ctx,
        roomChannel,
        `已跳过当前暂不可发言的成员：${skippedUnavailable.join('、')}。`,
      );
    }
    if (selectedTargets.length > 0) {
      cycleReason = 'Explicit @mention routing.';
      cycleReasonCode = 'agent_mention';
      ctx.safePublish({
        event_type: 'group.routing_decision',
        workspace_id: roomChannel.workspaceId,
        channel_id: roomChannel.id,
        payload: {
          channelId: roomChannel.id,
          tier: 'L0',
          decision: {
            ...(selectedTargets.length === 1 ? { target: selectedTargets[0] } : {}),
            confidence: 'high',
            nextSpeakerIds: selectedTargets,
            reason: cycleReason,
            reasonCode: cycleReasonCode,
            isLeadFallback: false,
          },
          adapterId: null,
          latencyMs: 0,
        },
      });
    }
  }

  if (selectedTargets.length === 0) {
    if (
      roomChannel.defaultResponderMode === 'member' &&
      roomChannel.defaultResponderMemberId !== null
    ) {
      if (availableIdSet.has(roomChannel.defaultResponderMemberId)) {
        selectedTargets = [roomChannel.defaultResponderMemberId];
        cycleReason = 'Configured default responder member.';
        cycleReasonCode = 'default_responder';
        ctx.safePublish({
          event_type: 'group.routing_decision',
          workspace_id: roomChannel.workspaceId,
          channel_id: roomChannel.id,
          payload: {
            channelId: roomChannel.id,
            tier: 'L0',
            decision: {
              target: roomChannel.defaultResponderMemberId,
              confidence: 'high',
              nextSpeakerIds: selectedTargets,
              reason: cycleReason,
              reasonCode: cycleReasonCode,
              isLeadFallback: false,
            },
            adapterId: null,
            latencyMs: 0,
          },
        });
      } else {
        const leadId = participants[0]!.agent.id;
        selectedTargets = [leadId];
        if (leadUnavailable && originalLeadAgent !== null) {
          cycleReason = `Lead "${originalLeadAgent.displayName}" is unavailable; "${actingLead.agent.displayName}" is acting Lead.`;
          cycleReasonCode = 'lead_unavailable';
        } else {
          cycleReason = 'Configured default responder unavailable; fell back to Lead.';
          cycleReasonCode = 'default_responder_unavailable';
        }
        ctx.safePublish({
          event_type: 'group.routing_decision',
          workspace_id: roomChannel.workspaceId,
          channel_id: roomChannel.id,
          payload: {
            channelId: roomChannel.id,
            tier: 'fallback',
            decision: {
              target: leadId,
              confidence: 'low',
              nextSpeakerIds: selectedTargets,
              reason: cycleReason,
              reasonCode: cycleReasonCode,
              isLeadFallback: true,
            },
            adapterId: null,
            latencyMs: 0,
          },
        });
      }
    } else {
      const recentMessages = ctx.messagesRepo.listRecent(
        roomChannel.id,
        RECENT_ROUTING_MESSAGES_LIMIT,
      );
      const routeResult = await ctx.router.routeOpenMaus({
        room: roomChannel,
        enabledMembers: participants,
        recentMessages,
        latestMessage: recentMessages[recentMessages.length - 1] ?? null,
      });
      if (isCancelled()) {
        return;
      }
      const originalDecision = routeResult.decision;
      const decision =
        leadUnavailable &&
        originalLeadAgent !== null &&
        originalDecision.nextSpeakerIds.length === 1 &&
        originalDecision.nextSpeakerIds[0] === actingLead.agent.id &&
        (originalDecision.reasonCode === 'lead_fallback' ||
          originalDecision.reasonCode === 'single_member')
          ? {
              ...originalDecision,
              reasonCode: 'lead_unavailable' as const,
              reason: `Lead "${originalLeadAgent.displayName}" is unavailable; "${actingLead.agent.displayName}" is acting Lead.`,
              isLeadFallback: true,
            }
          : originalDecision;
      cycleReason = decision.reason;
      cycleReasonCode = decision.reasonCode ?? null;
      ctx.safePublish({
        event_type: 'group.routing_decision',
        workspace_id: roomChannel.workspaceId,
        channel_id: roomChannel.id,
        payload: {
          channelId: roomChannel.id,
          tier: routeResult.tier,
          decision,
          ...(routeResult.adapterId !== undefined ? { adapterId: routeResult.adapterId } : {}),
          ...(routeResult.latencyMs !== undefined ? { latencyMs: routeResult.latencyMs } : {}),
        },
      });
      selectedTargets = [...decision.nextSpeakerIds];
    }
  }

  if (selectedTargets.length === 0 || isCancelled()) {
    return;
  }
  const speakerQueue: Array<{
    readonly agentId: string;
    readonly relayHop?: number;
    readonly reasonCode?: GroupRoutingReasonCode;
    readonly reason?: string;
  }> = selectedTargets.map((agentId) => ({ agentId }));
  const initialSkillIds = triggerContext.mentionedSkillIds ?? [];
  let isFirstSpeaker = true;
  let relayHopsUsed = 0;
  const attemptedSpeakerIds = new Set<string>();

  while (speakerQueue.length > 0 && !isCancelled()) {
    const nextSpeaker = speakerQueue.shift()!;
    const freshRoom = ctx.channelsRepo.findById(roomChannel.id);
    if (freshRoom === null || freshRoom.type !== 'group') {
      break;
    }

    const latestEnabled = loadEnabledGroupParticipants(ctx, freshRoom.id);
    const latestParticipants = latestEnabled.filter(
      (participant) => resolveGroupMemberAvailability(ctx, participant.agent).available,
    );
    const participant = latestParticipants.find((p) => p.agent.id === nextSpeaker.agentId);
    if (participant === undefined) {
      attemptedSpeakerIds.add(nextSpeaker.agentId);
      const memberEntry = loadGroupChannelMemberEntries(ctx, freshRoom.id).find(
        (entry) => entry.agent?.id === nextSpeaker.agentId,
      );
      const unavailableAgent =
        memberEntry?.agent ?? ctx.rosterAgentsRepo.findById(nextSpeaker.agentId);
      const removedFromRoom = memberEntry === undefined || memberEntry.agent === null;
      const unavailableReason = removedFromRoom
        ? '已不在群聊中'
        : unavailableAgent === null
          ? '已不在群聊中'
          : availabilityReasonText(resolveGroupMemberAvailability(ctx, unavailableAgent).reason);
      const queuedIds = new Set(speakerQueue.map((item) => item.agentId));
      const replacement = latestParticipants.find(
        (candidate) =>
          !attemptedSpeakerIds.has(candidate.agent.id) && !queuedIds.has(candidate.agent.id),
      );
      const unavailableName = unavailableAgent?.displayName ?? nextSpeaker.agentId;
      if (replacement === undefined) {
        if (speakerQueue.length > 0) {
          publishGroupSystemNotice(
            ctx,
            freshRoom,
            `成员「${unavailableName}」当前暂不可发言（${unavailableReason}），已跳过。`,
          );
          continue;
        }
        publishGroupSystemNotice(
          ctx,
          freshRoom,
          `成员「${unavailableName}」当前暂不可发言（${unavailableReason}），且没有其他可用成员可以接替。`,
        );
        break;
      }
      publishGroupSystemNotice(
        ctx,
        freshRoom,
        `成员「${unavailableName}」当前暂不可发言（${unavailableReason}），已改由「${replacement.agent.displayName}」发言。`,
      );
      speakerQueue.unshift({
        agentId: replacement.agent.id,
        ...(nextSpeaker.relayHop !== undefined ? { relayHop: nextSpeaker.relayHop } : {}),
        reasonCode: 'member_unavailable_skipped',
        reason: `Member "${unavailableName}" is unavailable; replaced by acting speaker.`,
      });
      continue;
    }
    attemptedSpeakerIds.add(participant.agent.id);

    const adapterOverride = freshRoom.sessionAdapterOverride ?? null;
    const hasAdapterOverride =
      adapterOverride !== null && adapterOverride !== participant.agent.adapterId;
    const effectiveAdapterId: AdapterId = hasAdapterOverride
      ? adapterOverride
      : participant.agent.adapterId;
    const sessionId = buildGroupSessionId(
      freshRoom.id,
      participant.agent.id,
      hasAdapterOverride ? effectiveAdapterId : null,
    );
    const agentNamesById = buildGroupAgentNamesMap(ctx, latestParticipants);
    const turnSkillIds = isFirstSpeaker ? initialSkillIds : [];
    isFirstSpeaker = false;
    const speakerReasonCode = nextSpeaker.reasonCode ?? cycleReasonCode;
    const speakerReason = nextSpeaker.reason ?? cycleReason;

    let turnResult;
    try {
      turnResult = await ctx.envelopeRunner.runTurn({
        room: freshRoom,
        workspace,
        agent: participant.agent,
        roleInRoom: participant.roleInRoom,
        participants: latestParticipants,
        agentNamesById,
        ...(turnSkillIds.length > 0 ? { transientSkillIds: turnSkillIds } : {}),
        ...(nextSpeaker.relayHop !== undefined ? { relayHop: nextSpeaker.relayHop } : {}),
        ...(triggerContext.modelOverride !== undefined
          ? { modelOverride: triggerContext.modelOverride }
          : {}),
        ...(triggerContext.effortOverride !== undefined
          ? { effortOverride: triggerContext.effortOverride }
          : {}),
        abortSignal: controller.signal,
        onRunStarted: (runId) => {
          if (isCancelled()) {
            return;
          }
          loopState.activeRunId = runId;
          if (leadDegradationPending && leadUnavailable && originalLeadAgent !== null) {
            leadDegradationPending = false;
            const action = speakerReasonCode === 'lead_unavailable' ? '接替主持' : '发言';
            publishGroupSystemNotice(
              ctx,
              roomChannel,
              `群聊 Lead「${originalLeadAgent.displayName}」当前暂不可发言（${availabilityReasonText(leadAvailability.reason)}），本次由「${participant.agent.displayName}」${action}。`,
            );
          }
          ctx.safePublish({
            event_type: 'group.turn_state',
            workspace_id: freshRoom.workspaceId,
            channel_id: freshRoom.id,
            run_id: runId,
            payload: {
              channelId: freshRoom.id,
              state: 'started',
              rosterAgentId: participant.agent.id,
              runId,
              sessionId,
              adapterId: effectiveAdapterId,
              speakerId: participant.agent.id,
              reasonCode: speakerReasonCode,
              reason: speakerReason,
            },
          });
        },
      });
    } finally {
      loopState.activeRunId = null;
    }

    if (isCancelled() || turnResult.status === 'aborted') {
      break;
    }

    if (turnResult.status === 'completed' && turnResult.message !== null) {
      ctx.safePublish({
        event_type: 'message.created',
        workspace_id: freshRoom.workspaceId,
        channel_id: freshRoom.id,
        run_id: turnResult.runId ?? undefined,
        created_at: turnResult.message.createdAt,
        payload: { message: turnResult.message },
      });

      ctx.safePublish({
        event_type: 'group.turn_state',
        workspace_id: freshRoom.workspaceId,
        channel_id: freshRoom.id,
        run_id: turnResult.runId ?? undefined,
        payload: {
          channelId: freshRoom.id,
          state: 'completed',
          rosterAgentId: participant.agent.id,
          runId: turnResult.runId,
          sessionId: turnResult.sessionId,
          adapterId: turnResult.adapterId,
          messageId: turnResult.message.id,
          speakerId: participant.agent.id,
          reasonCode: speakerReasonCode,
          reason: speakerReason,
        },
      });

      maybeAutoTitleGroupOrChannel(ctx, freshRoom.id, { requireAgentReply: true });

      if (relayHopsUsed < MAX_GROUP_RELAY_HOPS && !isCancelled()) {
        const relayCandidates = loadGroupChannelMemberEntries(ctx, freshRoom.id)
          .map((entry) => entry.agent)
          .filter(
            (agent): agent is RosterAgent => agent !== null && agent.id !== participant.agent.id,
          );
        const relayedIds = parseAgentMentions(
          turnResult.message.content,
          relayCandidates.map((agent) => ({
            rosterAgentId: agent.id,
            displayName: agent.displayName,
            enabled: true,
          })),
        );
        const skippedRelay: string[] = [];
        for (const relayedId of relayedIds) {
          const target = relayCandidates.find((agent) => agent.id === relayedId);
          if (target === undefined) {
            continue;
          }
          const availability = resolveGroupMemberAvailability(ctx, target);
          if (!availability.available) {
            skippedRelay.push(
              `${target.displayName}（${availabilityReasonText(availability.reason)}）`,
            );
            continue;
          }
          if (relayHopsUsed >= MAX_GROUP_RELAY_HOPS) {
            break;
          }
          relayHopsUsed += 1;
          speakerQueue.push({
            agentId: relayedId,
            relayHop: relayHopsUsed,
            reasonCode: 'relay_mention',
            reason: `Relayed by @mention from ${participant.agent.displayName}.`,
          });
        }
        if (skippedRelay.length > 0) {
          publishGroupSystemNotice(
            ctx,
            freshRoom,
            `已跳过当前暂不可发言的成员：${skippedRelay.join('、')}。`,
          );
        }
      }
    } else {
      const errorMessage = turnResult.error ?? 'Agent turn failed.';
      try {
        const errorMsg = ctx.messagesRepo.create({
          channelId: freshRoom.id,
          senderType: 'system',
          senderAgentId: null,
          content: `⚠️ ${participant.agent.displayName}（${turnResult.adapterId}）回复失败：${errorMessage}`,
          metadata: {
            adapterId: turnResult.adapterId,
            failureReason: turnResult.completion?.failureReason ?? 'error',
            ...(turnResult.runId !== null ? { runId: turnResult.runId } : {}),
          },
          createdAt: ctx.now(),
        });
        ctx.safePublish({
          event_type: 'message.created',
          workspace_id: freshRoom.workspaceId,
          channel_id: freshRoom.id,
          run_id: turnResult.runId ?? undefined,
          created_at: errorMsg.createdAt,
          payload: { message: errorMsg },
        });
      } catch {
        // Best-effort system error message persistence.
      }

      ctx.safePublish({
        event_type: 'group.turn_state',
        workspace_id: freshRoom.workspaceId,
        channel_id: freshRoom.id,
        run_id: turnResult.runId ?? undefined,
        payload: {
          channelId: freshRoom.id,
          state: 'failed',
          rosterAgentId: participant.agent.id,
          runId: turnResult.runId,
          sessionId: turnResult.sessionId,
          adapterId: turnResult.adapterId,
          error: errorMessage,
          failureReason: turnResult.completion?.failureReason ?? 'error',
          speakerId: participant.agent.id,
          reasonCode: speakerReasonCode,
          reason: speakerReason,
        },
      });
      break;
    }
  }

  if (!isCancelled()) {
    ctx.safePublish({
      event_type: 'group.turn_state',
      workspace_id: roomChannel.workspaceId,
      channel_id: roomChannel.id,
      created_at: ctx.now(),
      payload: {
        channelId: roomChannel.id,
        state: 'idle',
      },
    });
  }
}
