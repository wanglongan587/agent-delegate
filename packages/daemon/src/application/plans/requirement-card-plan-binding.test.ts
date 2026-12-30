import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type PlannerChannel, SafeSessionIdSchema } from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import type { ActiveMcpSessionPort } from '../../ports/runtime.js';
import type { ActiveSubtaskExecution, DagOrchestratorContext } from './dag-orchestrator-types.js';
import { executeSubmitFinalDelivery } from './final-delivery-coordinator.js';
import { buildPlannerWakeupPrompt } from './planner-wakeup-prompt.js';
import { runSubtaskLifecycleImpl } from './dag-subtask-lifecycle.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { startTier1DelegationImpl } from './quick-delegation-runner.js';

const TS = '2026-12-27T12:00:00.000Z';

function seedFixture() {
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const ws = store.repos.workspaces.create({
    id: 'ws_req',
    name: 'Req Binding WS',
    kind: 'folder',
    repoPath: '/tmp/req-ws',
    createdAt: TS,
    updatedAt: TS,
  });
  const room = store.repos.channels.create({
    id: 'ch_room_req',
    workspaceId: ws.id,
    type: 'group',
    title: 'Design Room',
    createdAt: TS,
    updatedAt: TS,
  });
  const plannerCh = store.repos.channels.create({
    id: 'ch_plan_req',
    workspaceId: ws.id,
    type: 'planner',
    title: 'Handed Off Planner',
    createdAt: TS,
    updatedAt: TS,
  }) as PlannerChannel;
  const plainPlannerCh = store.repos.channels.create({
    id: 'ch_plan_plain',
    workspaceId: ws.id,
    type: 'planner',
    title: 'Plain Planner',
    createdAt: TS,
    updatedAt: TS,
  }) as PlannerChannel;
  const planner = store.repos.rosterAgents.create({
    id: 'ag_planner_req',
    displayName: 'Planner',
    adapterId: 'claude-code',
    enabled: true,
    createdAt: TS,
    updatedAt: TS,
  });
  const worker = store.repos.rosterAgents.create({
    id: 'ag_worker_req',
    displayName: 'Worker',
    adapterId: 'codex',
    canDelegate: false,
    enabled: true,
    createdAt: TS,
    updatedAt: TS,
  });

  store.repos.channels.update(plannerCh.id, { plannerAgentId: planner.id, updatedAt: TS });
  store.repos.channels.update(plainPlannerCh.id, { plannerAgentId: planner.id, updatedAt: TS });

  const card = store.repos.requirementCards.create({
    id: 'card_handed_1',
    workspaceId: ws.id,
    sourceGroupRoomId: room.id,
    sourceMessageIds: [1],
    title: 'Parser Boundary Spec',
    backgroundGoal: 'Tighten parser boundaries',
    agreedDecisions: ['Keep parser pure'],
    excludedScope: ['Do not alter CLI flags'],
    unresolved: [],
    relatedCodePaths: ['src/parser.ts'],
    createdAt: TS,
  });
  const handedCard = store.repos.requirementCards.markHandedOff(card.id, plannerCh.id, TS);

  let nextId = 1;
  const idGenerator = () => `id_${nextId++}`;
  const orchestratorCtx = {
    store,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    channelsRepo: store.repos.channels,
    messagesRepo: store.repos.messages,
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    executionPlansRepo: store.repos.executionPlans,
    subtasksRepo: store.repos.subtasks,
    subtaskRunsRepo: store.repos.subtaskRuns,
    processRunsRepo: store.repos.processRuns,
    eventBus,
    requirementCardsRepo: store.repos.requirementCards,
    driverRunService: {
      create: async () => {
        throw new Error('NOT_CONFIGURED');
      },
    },
    mounter: {
      captureWorkspaceBaseline: async () => ({}),
    },
    worktreeManager: {},
    worktreeSnapshotService: undefined,
    channelAttachments: undefined,
    statePaths: { sessionsDir: '/tmp/sessions' },
    activeSubtasks: new Map(),
    cancellingPlans: new Set(),
    isDisposed: () => false,
    isStoreOpen: () => store.isOpen,
    now: () => TS,
    idGenerator,
    antigravityCompanionHandoff: async () => {
      throw new Error('UNUSED');
    },
    getLastTurnChangedFiles: () => undefined,
    safePublish: (ev: Parameters<EventBus['publish']>[0]) => {
      eventBus.publish(ev);
    },
    enqueueWakeup: () => {},
    scheduleAsyncReschedule: () => {},
    scheduleReadySubtasks: async () => [],
    notifyChannelTurnIdleIfReady: () => {},
    invalidateCodexQuotaCache: () => {},
    recordRateLimitedRole: () => {},
    isPlannerCompatibleAdapter: () => true,
    isSubtaskActive: () => false,
    runVerifyCommand: async () => ({ exitCode: 0, outputTail: '' }),
    beginPlanCancellation: () => {},
    endPlanCancellation: () => {},
    abortPlanExecutions: async () => [],
    disposeSubtaskSession: async () => {},
  } as unknown as DagOrchestratorContext;

  const handlers = createPlannerMcpToolHandlers({
    store,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    channelsRepo: store.repos.channels,
    messagesRepo: store.repos.messages,
    executionPlansRepo: store.repos.executionPlans,
    subtasksRepo: store.repos.subtasks,
    subtaskRunsRepo: store.repos.subtaskRuns,
    requirementCardsRepo: store.repos.requirementCards,
    eventBus,
    worktreeManager: {} as never,
    orchestrator: {
      assertPlannerAgentCompatible: () => {},
      cancelTier1Plan: async () => {},
      isSubtaskActive: () => false,
      startTier1Delegation: (input: Parameters<typeof startTier1DelegationImpl>[1]) =>
        startTier1DelegationImpl(orchestratorCtx, input),
    } as never,
    now: () => TS,
    idGenerator,
  });

  const makeSession = (channelId: string): ActiveMcpSessionPort => ({
    sessionId: SafeSessionIdSchema.parse(`pln_${channelId}`),
    runId: `run_${channelId}`,
    adapterId: 'claude-code',
    token: 'tok',
    processRunId: null,
    workspaceId: ws.id,
    channelId,
    subtaskId: null,
    agentId: planner.id,
    mcpSessionRole: 'planner',
    abortController: new AbortController(),
  });

  return {
    store,
    eventBus,
    ws,
    room,
    plannerCh,
    plainPlannerCh,
    planner,
    worker,
    handedCard,
    orchestratorCtx,
    handlers,
    makeSession,
  };
}

describe('RequirementCard -> ExecutionPlan binding & executor prompt injection', () => {
  it('binds handed-off RequirementCard on Tier-2 proposePlan (and preserves across superseded proposal)', async () => {
    const f = seedFixture();
    try {
      const v1 = await f.handlers.proposePlan(
        {
          title: 'Plan v1',
          summary: 'Initial plan',
          subtasks: [
            {
              id: 'st_bind_v1',
              title: 'Edit parser',
              prompt: 'Update parser logic',
              dependsOn: [],
              assigneeRosterId: f.worker.id,
              allowPaths: ['src/parser.ts'],
              readonlyPaths: ['src/parser.test.ts'],
              clauseIds: ['cl_inv_1'],
              optional: false,
            },
          ],
        },
        f.makeSession(f.plannerCh.id),
      );
      assert.equal(
        f.store.repos.executionPlans.findById(v1.planId)?.requirementCardId,
        f.handedCard.id,
      );
      const subV1 = f.store.repos.subtasks.findById('st_bind_v1')!;
      assert.deepEqual(
        [subV1.readonlyPaths, subV1.clauseIds],
        [['src/parser.test.ts'], ['cl_inv_1']],
      );
      assert.equal(
        f.store.repos.executionPlans.findById(v1.planId)?.clauseTraceMatrix?.coverageRatio,
        1,
      );

      const v2 = await f.handlers.proposePlan(
        {
          title: 'Plan v2',
          summary: 'Revised plan superseding v1',
          subtasks: [
            {
              id: 'st_bind_v2',
              title: 'Edit parser v2',
              prompt: 'Update parser logic cleanly',
              dependsOn: [],
              assigneeRosterId: f.worker.id,
              allowPaths: ['src/parser.ts'],
              optional: false,
            },
          ],
        },
        f.makeSession(f.plannerCh.id),
      );
      assert.equal(
        f.store.repos.executionPlans.findById(v2.planId)?.requirementCardId,
        f.handedCard.id,
      );

      const plainPlan = await f.handlers.proposePlan(
        {
          title: 'Plain Plan',
          summary: 'No handed off card',
          subtasks: [
            {
              id: 'st_plain_1',
              title: 'Standalone edit',
              prompt: 'Edit readme',
              dependsOn: [],
              assigneeRosterId: f.worker.id,
              allowPaths: ['README.md'],
              optional: false,
            },
          ],
        },
        f.makeSession(f.plainPlannerCh.id),
      );
      assert.equal(
        f.store.repos.executionPlans.findById(plainPlan.planId)?.requirementCardId,
        null,
      );
    } finally {
      await f.eventBus.close();
      f.store.close();
    }
  });

  it('binds handed-off RequirementCard on Tier-1 startTier1Delegation', async () => {
    const f = seedFixture();
    try {
      const delegated = await f.handlers.delegateSubtask!(
        {
          title: 'Quick parser tweak',
          prompt: 'Fix edge case',
          assigneeRosterId: f.worker.id,
          allowPaths: ['src/parser.ts'],
          isolationPreference: 'local',
        },
        f.makeSession(f.plannerCh.id),
      );
      assert.equal(
        f.store.repos.executionPlans.findById(delegated.delegationId)?.requirementCardId,
        f.handedCard.id,
      );

      const plainDelegated = await f.handlers.delegateSubtask!(
        {
          title: 'Plain tweak',
          prompt: 'Fix typo',
          assigneeRosterId: f.worker.id,
          allowPaths: ['README.md'],
          isolationPreference: 'local',
        },
        f.makeSession(f.plainPlannerCh.id),
      );
      assert.equal(
        f.store.repos.executionPlans.findById(plainDelegated.delegationId)?.requirementCardId,
        null,
      );
    } finally {
      await f.eventBus.close();
      f.store.close();
    }
  });

  it('injects linked RequirementCard agreedDecisions & excludedScope into subtask prompt only when non-empty', async () => {
    const f = seedFixture();
    try {
      const capturedPrompts: string[] = [];
      const capturingCtx = {
        ...f.orchestratorCtx,
        driverRunService: {
          create: async (req: { readonly prompt: string }) => {
            capturedPrompts.push(req.prompt);
            throw new Error('PROMPT_CAPTURED');
          },
        },
      } as unknown as DagOrchestratorContext;

      const makeExec = (
        planId: string,
        subtaskId: string,
        runId: string,
      ): ActiveSubtaskExecution => ({
        planId,
        subtaskId,
        subtaskRunId: runId,
        sessionId: SafeSessionIdSchema.parse(`sub_${subtaskId}`),
        adapterId: 'codex',
        runId: null,
        awaitingPermission: false,
        controlAction: null,
        abortController: new AbortController(),
        verifyAbortController: null,
        promise: Promise.resolve(),
      });

      const runWithCard = async (planId: string, subtaskId: string, cardId: string | null) => {
        const plan = f.store.repos.executionPlans.create({
          id: planId,
          workspaceId: f.ws.id,
          plannerChannelId: f.plannerCh.id,
          requirementCardId: cardId,
          plannerAgentId: f.planner.id,
          title: `Plan ${planId}`,
          summary: 'Prompt test',
          status: 'running',
          createdAt: TS,
          updatedAt: TS,
        });
        const subtask = f.store.repos.subtasks.create({
          id: subtaskId,
          planId: plan.id,
          title: 'Run task',
          prompt: 'Do the work',
          dependsOn: [],
          assigneeRosterId: f.worker.id,
          allowPaths: [],
          status: 'running',
          createdAt: TS,
          updatedAt: TS,
        });
        const run = f.store.repos.subtaskRuns.create({
          id: `sr_${subtaskId}`,
          subtaskId: subtask.id,
          attemptNumber: 1,
          adapterId: 'codex',
          status: 'running',
          startedAt: TS,
        });
        await runSubtaskLifecycleImpl(
          capturingCtx,
          plan,
          subtask,
          run,
          makeExec(plan.id, subtask.id, run.id),
          undefined,
          '/tmp/req-ws',
        );
      };

      // 1) Card with agreedDecisions & excludedScope -> injected
      await runWithCard('plan_with_card', 'st_with_card', f.handedCard.id);
      assert.equal(capturedPrompts.length, 1);
      assert.match(
        capturedPrompts[0]!,
        /### Linked Requirement Card Constraints \(Parser Boundary Spec\)/,
      );
      assert.match(capturedPrompts[0]!, /Agreed decisions \(must preserve\):/);
      assert.match(capturedPrompts[0]!, /- Keep parser pure/);
      assert.match(capturedPrompts[0]!, /Excluded scope \(do NOT implement or expand into\):/);
      assert.match(capturedPrompts[0]!, /- Do not alter CLI flags/);

      // 2) Card with empty arrays -> NOT injected
      const emptyCard = f.store.repos.requirementCards.create({
        id: 'card_empty_1',
        workspaceId: f.ws.id,
        sourceGroupRoomId: f.room.id,
        sourceMessageIds: [1],
        title: 'Empty Spec',
        backgroundGoal: 'No decisions yet',
        agreedDecisions: [],
        excludedScope: [],
        unresolved: [],
        relatedCodePaths: [],
        createdAt: TS,
      });
      await runWithCard('plan_empty_card', 'st_empty_card', emptyCard.id);
      assert.equal(capturedPrompts.length, 2);
      assert.doesNotMatch(capturedPrompts[1]!, /Linked Requirement Card Constraints/);

      // 3) No card -> NOT injected
      await runWithCard('plan_no_card', 'st_no_card', null);
      assert.equal(capturedPrompts.length, 3);
      assert.doesNotMatch(capturedPrompts[2]!, /Linked Requirement Card Constraints/);
    } finally {
      await f.eventBus.close();
      f.store.close();
    }
  });

  it('persists verificationEvidence, clauseTraceMatrix, and deliberate decisions across FinalDelivery + prompts', async () => {
    const f = seedFixture();
    try {
      const r = f.store.repos;
      const p0 = { workspaceId: f.ws.id, plannerChannelId: f.plannerCh.id, title: 'D' };
      const plan = r.executionPlans.create({
        id: 'p_del',
        ...p0,
        requirementCardId: f.handedCard.id,
        plannerAgentId: f.planner.id,
        summary: 'S',
        status: 'running',
      });
      const sub = r.subtasks.create({
        id: 's_del',
        planId: plan.id,
        title: 'P',
        prompt: 'V',
        assigneeRosterId: f.worker.id,
        clauseIds: ['cl_inv_1'],
        status: 'merged',
      });
      const nr = { status: 'not_run' as const, reason: 'N/A' };
      const verificationRunner = {
        runRedCheck: async () => ({ taskKind: 'feature', receipt: { ...nr, taskKind: 'feature' } }),
        runHoldoutSuite: async () => nr,
        runCharacterization: async () => nr,
      } as never;
      await executeSubmitFinalDelivery(
        {
          ...f.orchestratorCtx,
          deliberateDecisionsRepo: r.deliberateDecisions,
          verificationRunner,
          orchestrator: f.orchestratorCtx,
        } as never,
        plan,
        { summary: 'Done', verificationNotes: 'OK' },
        () => TS,
        () => 'g1',
      );
      const deliveredPlan = r.executionPlans.findById(plan.id)!;
      assert.equal(deliveredPlan.status, 'ready_to_merge');
      assert.equal(deliveredPlan.verificationEvidence?.holdoutSuite.status, 'not_run');
      assert.equal(deliveredPlan.clauseTraceMatrix?.coverageRatio, 1);
      const decisions = r.deliberateDecisions.listByWorkspace(f.ws.id, { status: 'active' });
      assert.equal(decisions.length, 2);
      const wakeup = buildPlannerWakeupPrompt(r.subtaskRuns, {
        channel: f.plannerCh,
        plan: deliveredPlan,
        subtasks: [sub],
        triggers: ['user_message'],
        changedSubtaskIds: [],
        notes: [],
        unseenMessages: [],
        agentNamesById: new Map(),
        deliberateDecisions: decisions,
      });
      assert.match(wakeup, /### Deliberate Decisions \(Do Not Reverse\)/);
      assert.match(wakeup, /Keep parser pure/);
      assert.match(wakeup, /Excluded alternatives: Do not alter CLI flags/);
    } finally {
      await f.eventBus.close();
      f.store.close();
    }
  });
});
