import { hasWorkers, interruptForHandoff, settleLead } from './lead-handoff.js';
import type { PlannerWakeupTrigger } from '@agent-delegate/contracts';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import {
  buildChannelSessionIds,
  type DagOrchestratorContext,
  type DirectSpecialistTurnInput,
  type EnqueueWakeupInput,
  type StartingSubtaskExecution,
  type WakeupChannelState,
} from './dag-orchestrator-types.js';
import { stopPendingCheck } from './specialist-continuation.js';
import { executeDirectSpecialistTurnImpl } from './direct-specialist-turn-runner.js';
import { executePlannerWakeupImpl } from './planner-wakeup-runner.js';

export class WakeupChannelCoordinator {
  private readonly activeDirect = new WeakMap<WakeupChannelState, DirectSpecialistTurnInput>();
  private readonly wakeupStates = new Map<string, WakeupChannelState>();

  constructor(
    private readonly ctx: DagOrchestratorContext,
    private readonly startingSubtasks: ReadonlyMap<string, StartingSubtaskExecution>,
    private readonly wakeupDebounceMs: number,
  ) {}

  private getOrCreateWakeupState(plannerChannelId: string): WakeupChannelState {
    let state = this.wakeupStates.get(plannerChannelId);
    if (state === undefined) {
      state = {
        generation: 0,
        debounceTimer: null,
        inFlightPromise: null,
        activeAbortController: null,
        activeRunId: null,
        pendingTriggers: new Set<PlannerWakeupTrigger>(),
        pendingSubtaskIds: new Set<string>(),
        pendingNotes: [],
        pendingSkillIds: new Set<string>(),
        pendingPlanId: null,
        plannerAgentIdOverride: null,
        adapterOverride: undefined,
        modelOverride: undefined,
        effortOverride: undefined,
        orchestratorReadOnly: false,
        routingGroup: null,
        routingReceipt: null,
        verifyReviewerAgent: null,
        lastOrchestratorReadOnly: false,
        lastRoutingGroup: null,
        pendingDeliveryVerifyReviewer: null,
        pendingDeliveryUserRequest: null,
        pendingDirectTurns: [],
      };
      this.wakeupStates.set(plannerChannelId, state);
    }
    return state;
  }

  private readonly stopping = new Set<string>();
  requestHandoff(channel: import('@agent-delegate/contracts').PlannerChannel) {
    if (channel.pendingLead?.timing === 'now' && !this.stopping.has(channel.id)) {
      this.stopping.add(channel.id);
      void interruptForHandoff(this.ctx, channel, this.getOrCreateWakeupState(channel.id)).finally(
        () => {
          this.stopping.delete(channel.id);
          this.checkHandoff(channel.id);
        },
      );
    } else this.checkHandoff(channel.id);
  }
  checkHandoff(id: string): boolean {
    if (this.ctx.isDisposed() || !this.ctx.isStoreOpen()) return false;
    const channel = this.ctx.channelsRepo?.findById?.(id);
    if (channel?.type !== 'planner' || !channel.pendingLead) return false;
    const state = this.getOrCreateWakeupState(id);
    if (
      this.stopping.has(id) ||
      state.inFlightPromise ||
      hasWorkers(this.ctx, this.startingSubtasks, id)
    )
      return true;
    if (settleLead(this.ctx, channel, state)) {
      state.resumeAfterHandoff = true;
      this.armWakeupTimer(id, state, 0);
    }
    return true;
  }

  hasBusyTurnOrQueue(channelId: string): boolean {
    const state = this.wakeupStates.get(channelId);
    return (
      state !== undefined &&
      (state.inFlightPromise !== null ||
        state.debounceTimer !== null ||
        state.pendingTriggers.size > 0 ||
        state.pendingDirectTurns.length > 0)
    );
  }

  enqueueDirectSpecialistTurn(input: DirectSpecialistTurnInput): void {
    if (this.ctx.isDisposed() || !this.ctx.isStoreOpen()) {
      return;
    }

    const state = this.getOrCreateWakeupState(input.channel.id);
    state.pendingDirectTurns.push(input);

    if (state.inFlightPromise !== null) {
      return;
    }

    if (state.debounceTimer !== null) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }

    const myGen = state.generation;
    this.startDirectSpecialistTurn(input.channel.id, state, myGen);
  }

  private startDirectSpecialistTurn(
    channelId: string,
    state: WakeupChannelState,
    myGen: number,
  ): void {
    if (
      this.ctx.isDisposed() ||
      !this.ctx.isStoreOpen() ||
      state.inFlightPromise !== null ||
      state.pendingDirectTurns.length === 0
    ) {
      return;
    }

    const nextReq = state.pendingDirectTurns.shift()!;
    this.activeDirect.set(state, nextReq);
    const controller = new AbortController();
    state.activeAbortController = controller;

    const p: Promise<void> = executeDirectSpecialistTurnImpl(this.ctx, {
      req: nextReq,
      state,
      myGen,
      controller,
    })
      .catch(() => {
        // Keep specialist turn failures isolated from crashing daemon process.
      })
      .finally(() => {
        if (state.inFlightPromise === p) {
          state.inFlightPromise = null;
        }
        if (state.activeAbortController === controller) {
          state.activeAbortController = null;
        }
        this.activeDirect.delete(state);
        state.activeRunId = null;

        if (!this.ctx.isDisposed() && this.ctx.isStoreOpen() && state.generation === myGen) {
          if (!state.pendingDirectTurns[0]?.isVerificationTurn && this.checkHandoff(channelId))
            return;
          if (state.pendingDirectTurns.length > 0) {
            this.startDirectSpecialistTurn(channelId, state, myGen);
          } else if (state.pendingTriggers.size > 0) {
            this.armWakeupTimer(channelId, state, this.wakeupDebounceMs);
          } else {
            this.ctx.notifyChannelTurnIdleIfReady(channelId);
          }
        }
      });

    state.inFlightPromise = p;
  }

  enqueueWakeup(input: EnqueueWakeupInput): void {
    if (this.ctx.isDisposed() || !this.ctx.isStoreOpen()) {
      return;
    }

    const state = this.getOrCreateWakeupState(input.plannerChannelId);
    // A handoff can be cancelled until the next boundary. It must never consume an actual request.
    if (input.handoffOnly && state.pendingTriggers.size) return;
    state.handoffOnly = input.handoffOnly === true;
    state.pendingTriggers.add(input.trigger);
    if (input.subtaskId !== undefined) {
      state.pendingSubtaskIds.add(input.subtaskId);
    }
    if (input.note !== undefined && input.note.trim().length > 0) {
      state.pendingNotes.push(input.note.trim());
    }
    if (input.skillIds !== undefined) {
      for (const skillId of input.skillIds) {
        state.pendingSkillIds.add(skillId);
      }
    }
    if (input.planId !== undefined) {
      state.pendingPlanId = input.planId;
    }
    if (input.plannerAgentIdOverride !== undefined) {
      state.plannerAgentIdOverride = input.plannerAgentIdOverride;
    }
    if (input.adapterOverride !== undefined) {
      state.adapterOverride = input.adapterOverride;
    }
    if (input.modelOverride !== undefined) {
      state.modelOverride = input.modelOverride;
    }
    if (input.effortOverride !== undefined) {
      state.effortOverride = input.effortOverride;
    }
    if (input.trigger === 'user_message' && input.orchestratorReadOnly !== true) {
      state.orchestratorReadOnly = false;
      state.lastOrchestratorReadOnly = false;
      state.routingGroup = null;
      state.lastRoutingGroup = null;
      state.routingReceipt = null;
      state.verifyReviewerAgent = null;
      state.pendingDeliveryVerifyReviewer = null;
    }
    if (input.orchestratorReadOnly !== undefined) {
      state.orchestratorReadOnly = input.orchestratorReadOnly;
      state.lastOrchestratorReadOnly = input.orchestratorReadOnly;
    }
    if (input.routingGroup !== undefined) {
      state.routingGroup = input.routingGroup;
      state.lastRoutingGroup = input.routingGroup;
    }
    if (input.routingReceipt !== undefined) {
      state.routingReceipt = input.routingReceipt;
    }
    if (input.verifyReviewerAgent !== undefined) {
      state.verifyReviewerAgent = input.verifyReviewerAgent;
      state.pendingDeliveryVerifyReviewer = input.verifyReviewerAgent;
    }

    if (state.inFlightPromise !== null) {
      return;
    }

    this.armWakeupTimer(
      input.plannerChannelId,
      state,
      input.immediate === true ? 0 : this.wakeupDebounceMs,
    );
  }

  private armWakeupTimer(
    plannerChannelId: string,
    state: WakeupChannelState,
    delayMs: number,
  ): void {
    if (state.debounceTimer !== null) {
      if (delayMs === 0) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      } else {
        return;
      }
    }

    const myGen = state.generation;
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      if (this.ctx.isDisposed() || !this.ctx.isStoreOpen() || state.generation !== myGen) {
        return;
      }
      this.startPlannerTurn(plannerChannelId, state, myGen);
    }, delayMs);
    state.debounceTimer.unref?.();
  }

  private startPlannerTurn(
    plannerChannelId: string,
    state: WakeupChannelState,
    myGen: number,
  ): void {
    if (
      this.ctx.isDisposed() ||
      !this.ctx.isStoreOpen() ||
      state.inFlightPromise !== null ||
      state.pendingTriggers.size === 0
    ) {
      return;
    }

    if (this.checkHandoff(plannerChannelId)) return;
    const triggers = [...state.pendingTriggers];
    const subtaskIds = [...state.pendingSubtaskIds];
    const notes = [...state.pendingNotes];
    const skillIds = [...state.pendingSkillIds];
    const resumeAfterHandoff = state.resumeAfterHandoff;
    state.resumeAfterHandoff = false;
    const hintedPlanId = state.pendingPlanId;
    const plannerAgentIdOverride = state.plannerAgentIdOverride;
    const adapterOverride = state.adapterOverride;
    const modelOverride = state.modelOverride;
    const effortOverride = state.effortOverride;
    const orchestratorReadOnly = state.orchestratorReadOnly || state.lastOrchestratorReadOnly;
    const routingGroup = state.routingGroup ?? state.lastRoutingGroup;
    const routingReceipt = state.routingReceipt;
    const verifyReviewerAgent = state.verifyReviewerAgent;
    state.pendingTriggers.clear();
    state.pendingSubtaskIds.clear();
    state.pendingNotes.length = 0;
    state.pendingSkillIds.clear();
    state.pendingPlanId = null;
    state.plannerAgentIdOverride = null;
    state.adapterOverride = undefined;
    state.modelOverride = undefined;
    state.effortOverride = undefined;
    state.orchestratorReadOnly = false;
    state.routingGroup = null;
    state.routingReceipt = null;
    state.verifyReviewerAgent = null;
    const handoffOnly = state.handoffOnly === true;
    if (handoffOnly) {
      state.handoffOnly = false;
      const current = this.ctx.channelsRepo.findById(plannerChannelId);
      if (
        current?.type !== 'planner' ||
        !current.defaultRoleId ||
        current.defaultRoleId !== current.plannerAgentId
      ) {
        this.ctx.notifyChannelTurnIdleIfReady(plannerChannelId);
        return;
      }
    }

    const controller = new AbortController();
    state.activeAbortController = controller;

    const p: Promise<void> = executePlannerWakeupImpl(this.ctx, {
      handoffOnly,
      plannerChannelId,
      triggers,
      subtaskIds,
      notes,
      skillIds,
      hintedPlanId,
      plannerAgentIdOverride,
      adapterOverride,
      modelOverride,
      effortOverride,
      orchestratorReadOnly,
      routingGroup,
      routingReceipt,
      verifyReviewerAgent,
      state,
      myGen,
      controller,
    })
      .catch(() => {
        // Keep wakeup failures isolated from crashing daemon process.
      })
      .finally(() => {
        if (state.inFlightPromise === p) {
          state.inFlightPromise = null;
        }
        if (state.activeAbortController === controller) {
          state.activeAbortController = null;
        }
        state.activeRunId = null;

        if (!this.ctx.isDisposed() && this.ctx.isStoreOpen() && state.generation === myGen) {
          if (
            !state.pendingDirectTurns[0]?.isVerificationTurn &&
            this.checkHandoff(plannerChannelId)
          )
            return;
          if (resumeAfterHandoff) this.ctx.scheduleAsyncReschedule();
          if (state.pendingDirectTurns.length > 0) {
            this.startDirectSpecialistTurn(plannerChannelId, state, myGen);
          } else if (state.pendingTriggers.size > 0) {
            this.armWakeupTimer(plannerChannelId, state, this.wakeupDebounceMs);
          } else {
            this.ctx.notifyChannelTurnIdleIfReady(plannerChannelId);
          }
        }
      });

    state.inFlightPromise = p;
  }

  async abortPlannerChannel(
    plannerChannelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): Promise<readonly string[]> {
    const abortedRunIds: string[] = [];
    const state = this.wakeupStates.get(plannerChannelId);
    if (state !== undefined) {
      state.generation += 1;
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.pendingTriggers.clear();
      state.pendingSubtaskIds.clear();
      state.pendingNotes.length = 0;
      state.pendingSkillIds.clear();
      state.pendingPlanId = null;
      state.plannerAgentIdOverride = null;
      state.modelOverride = undefined;
      state.effortOverride = undefined;
      const active = this.activeDirect.get(state);
      if (active) stopPendingCheck(this.ctx, active);
      for (const pending of state.pendingDirectTurns) stopPendingCheck(this.ctx, pending);
      state.pendingDirectTurns.length = 0;

      state.activeAbortController?.abort(new Error('Planner channel aborted.'));
      if (state.activeRunId !== null) {
        const primaryRunId = state.activeRunId;
        try {
          const res = await this.ctx.driverRunService.abort(primaryRunId);
          if (res.aborted) {
            abortedRunIds.push(primaryRunId);
          }
        } catch {
          // Ignore abort errors when planner run already settled.
        }
      }
      if (state.inFlightPromise !== null) {
        await state.inFlightPromise.catch(() => {
          // Wakeup errors are already isolated inside startPlannerTurn.
        });
      }
    }

    if (opts?.includeSubtasks === true) {
      const planIds = new Set<string>();
      for (const plan of this.ctx.executionPlansRepo.listByChannel(plannerChannelId)) {
        if (isPlanNonTerminalActiveStatus(plan.status)) {
          planIds.add(plan.id);
        }
      }
      for (const exec of this.ctx.activeSubtasks.values()) {
        const plan = this.ctx.executionPlansRepo.findById(exec.planId);
        if (plan?.plannerChannelId === plannerChannelId) {
          planIds.add(plan.id);
        }
      }
      for (const starting of this.startingSubtasks.values()) {
        const plan = this.ctx.executionPlansRepo.findById(starting.planId);
        if (plan?.plannerChannelId === plannerChannelId) {
          planIds.add(plan.id);
        }
      }
      for (const exec of this.ctx.activeSubtasks.values()) {
        if (planIds.has(exec.planId) && exec.runId !== null) {
          abortedRunIds.push(exec.runId);
        }
      }
      for (const planId of planIds) {
        await this.ctx.abortPlanExecutions(planId, 'cancel');
      }
    }

    return [...new Set(abortedRunIds)];
  }

  async disposePlannerChannelSessions(channelId: string): Promise<void> {
    const sessions = this.ctx.roomAgentSessionsRepo.listByChannel(channelId);
    const agentIds = new Set(sessions.map((s) => s.rosterAgentId));
    const channel = this.ctx.channelsRepo.findById(channelId);
    if (channel?.type === 'planner') {
      if (channel.plannerAgentId !== null) {
        agentIds.add(channel.plannerAgentId);
      }
      if (channel.defaultRoleId !== null) {
        agentIds.add(channel.defaultRoleId);
      }
    }
    for (const agentId of agentIds) {
      for (const sessionId of buildChannelSessionIds(channelId, agentId)) {
        await this.ctx.driverRunService.disposeSession(sessionId);
        try {
          await this.ctx.mounter.disposeOverlay(sessionId);
        } catch {
          // Ignore already-absent overlay.
        }
      }
    }
    if (channel !== null) {
      const workspace = this.ctx.workspacesRepo.findById(channel.workspaceId);
      const directRes = await this.ctx.worktreeManager
        .removeDirectChannelWorktree({
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          workspace,
        })
        .catch(() => ({ cleanedWorktreePaths: [] as string[] }));
      if (this.ctx.worktreeSnapshotService !== undefined) {
        for (const cleanedPath of directRes.cleanedWorktreePaths) {
          this.ctx.worktreeSnapshotService.markWorktreeStateByPath(
            channel.workspaceId,
            cleanedPath,
            'abandoned',
          );
        }
      }
    }
  }

  abortAll(): void {
    for (const state of this.wakeupStates.values()) {
      state.generation += 1;
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.pendingTriggers.clear();
      state.pendingSubtaskIds.clear();
      state.pendingNotes.length = 0;
      state.pendingSkillIds.clear();
      state.pendingPlanId = null;
      state.plannerAgentIdOverride = null;
      state.modelOverride = undefined;
      state.effortOverride = undefined;
      state.pendingDirectTurns.length = 0;
      state.activeAbortController?.abort(new Error('DagOrchestrator disposed.'));
      if (state.activeRunId !== null) {
        void this.ctx.driverRunService.abort(state.activeRunId).catch(() => {
          // Ignore abort errors during orchestrator shutdown.
        });
      }
    }
  }

  collectInFlightPromises(): Promise<unknown>[] {
    const promises: Promise<unknown>[] = [];
    for (const state of this.wakeupStates.values()) {
      if (state.inFlightPromise !== null) {
        promises.push(state.inFlightPromise);
      }
    }
    return promises;
  }
}
