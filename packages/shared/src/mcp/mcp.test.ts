import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_DRIVER_CAPABILITIES } from '../drivers/capabilities.js';
import {
  ApproveToolInputSchema,
  ApproveToolMcpInputSchema,
  ApproveToolMcpOutputSchema,
  ApproveToolOutputSchema,
  DelegateSubtaskInputSchema,
  DelegateSubtaskOutputSchema,
  InspectSubtaskInputSchema,
  InspectSubtaskOutputSchema,
  ListRosterAgentsInputSchema,
  ListRosterAgentsOutputSchema,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
  PLANNER_MCP_TOOLS,
  PlannerMcpToolNameSchema,
  ProposePlanInputSchema,
  ProposePlanOutputSchema,
  ReviewSubtaskInputSchema,
  ReviewSubtaskOutputSchema,
  SubmitFinalDeliveryInputSchema,
  SubmitFinalDeliveryOutputSchema,
  UpdatePlanDagInputSchema,
  UpdatePlanDagOutputSchema,
  validateFinalDeliveryReadiness,
  validatePlanDagUpdate,
  validateSubtaskDag,
} from './index.js';

describe('Planner 7 MCP Tools & Deterministic DAG Validators', () => {
  it('exposes exact 7 Planner MCP tool names cleanly separated from approve_tool', () => {
    assert.deepEqual(PLANNER_MCP_TOOL_NAMES, [
      'list_roster_agents',
      'propose_plan',
      'update_plan_dag',
      'inspect_subtask',
      'review_subtask',
      'submit_final_delivery',
      'delegate_subtask',
    ]);
    for (const name of PLANNER_MCP_TOOL_NAMES) {
      assert.equal(PlannerMcpToolNameSchema.parse(name), name);
    }
    assert.equal(PERMISSION_MCP_TOOL_NAME, 'approve_tool');
    assert.equal(
      (PLANNER_MCP_TOOL_NAMES as readonly string[]).includes(PERMISSION_MCP_TOOL_NAME),
      false,
    );
    assert.equal(PLANNER_MCP_TOOLS.PROPOSE_PLAN, 'propose_plan');
    assert.equal(PLANNER_MCP_TOOLS.DELEGATE_SUBTASK, 'delegate_subtask');
  });

  it('validates list_roster_agents input defaults and output summary schema', () => {
    assert.deepEqual(ListRosterAgentsInputSchema.parse({}), { includeUnavailable: false });
    const out = ListRosterAgentsOutputSchema.parse({
      agents: [
        {
          id: 'agent_1',
          displayName: 'Coder',
          specialtySummary: 'Backend TS',
          adapterId: 'codex',
          model: 'gpt-5-codex',
          skillNames: ['strict-tdd'],
          capabilities: DEFAULT_DRIVER_CAPABILITIES.codex,
          availability: 'available',
          activeRuns: 0,
          maxParallel: 4,
          quotaSummary: {
            usedPercent: 20,
            resetsAt: '2026-11-26T12:00:00.000Z',
            windowMinutes: 300,
          },
          unavailableReason: null,
        },
      ],
      activeTotalRuns: 0,
      globalMaxParallel: 4,
    });
    assert.equal(out.agents.length, 1);
  });

  it('validates propose_plan diamond DAG topological order and rejects empty, duplicate, unknown, and cyclic DAGs', () => {
    // Valid diamond DAG: A -> {B, C} -> D
    const diamondInput = ProposePlanInputSchema.parse({
      title: 'Wave 1 Plan',
      summary: 'Diamond execution graph',
      subtasks: [
        {
          id: 'D',
          title: 'Integration',
          prompt: 'Wire B and C',
          dependsOn: ['B', 'C'],
          assigneeRosterId: 'agent_1',
          allowPaths: ['packages/daemon/'],
        },
        {
          id: 'B',
          title: 'Storage',
          prompt: 'Build SQLite store',
          dependsOn: ['A'],
          assigneeRosterId: 'agent_1',
          allowPaths: ['packages/daemon/src/db'],
        },
        {
          id: 'C',
          title: 'Bus',
          prompt: 'Build WS bus',
          dependsOn: ['A'],
          ephemeralSpec: {
            displayName: 'Bus Specialist',
            adapterId: 'claude-code',
            personaPrompt: 'Focus on cursor replay',
          },
          allowPaths: ['packages/daemon/src/bus'],
        },
        {
          id: 'A',
          title: 'Shared',
          prompt: 'Build contracts',
          dependsOn: [],
          assigneeRosterId: 'agent_1',
          allowPaths: ['packages/shared'],
        },
      ],
    });
    assert.deepEqual(diamondInput.subtasks[0]?.allowPaths, ['packages/daemon']);

    const dagCheck = validateSubtaskDag(diamondInput.subtasks);
    assert.equal(dagCheck.ok, true);
    if (dagCheck.ok) {
      const idx = (id: string) => dagCheck.topologicalOrder.indexOf(id);
      assert.ok(idx('A') < idx('B'));
      assert.ok(idx('A') < idx('C'));
      assert.ok(idx('B') < idx('D'));
      assert.ok(idx('C') < idx('D'));

      const out = ProposePlanOutputSchema.parse({
        planId: 'plan_1',
        status: 'awaiting_approval',
        subtaskCount: 4,
        topologicalOrder: dagCheck.topologicalOrder,
        turnDirective: 'end_turn_and_await_wakeup',
      });
      assert.equal(out.subtaskCount, 4);
    }

    // (a) empty subtasks rejected
    assert.equal(
      ProposePlanInputSchema.safeParse({
        title: 'Empty',
        summary: 'Empty',
        subtasks: [],
      }).success,
      false,
    );

    // (b) duplicate subtask IDs rejected
    assert.equal(
      ProposePlanInputSchema.safeParse({
        title: 'Dup',
        summary: 'Dup',
        subtasks: [
          { id: 'A', title: '1', prompt: 'p', assigneeRosterId: 'r1' },
          { id: 'A', title: '2', prompt: 'p', assigneeRosterId: 'r1' },
        ],
      }).success,
      false,
    );

    // (c) unknown dependency ID rejected
    assert.equal(
      ProposePlanInputSchema.safeParse({
        title: 'Unknown',
        summary: 'Unknown',
        subtasks: [
          { id: 'A', title: '1', prompt: 'p', dependsOn: ['MISSING'], assigneeRosterId: 'r1' },
        ],
      }).success,
      false,
    );

    // (d) 2-node cycle A <-> B rejected
    const cycle2 = ProposePlanInputSchema.safeParse({
      title: 'Cycle2',
      summary: 'Cycle2',
      subtasks: [
        { id: 'A', title: 'A', prompt: 'p', dependsOn: ['B'], assigneeRosterId: 'r1' },
        { id: 'B', title: 'B', prompt: 'p', dependsOn: ['A'], assigneeRosterId: 'r1' },
      ],
    });
    assert.equal(cycle2.success, false);

    // (e) 3-node cycle A -> B -> C -> A rejected with exact cycle path in message
    const cycle3Direct = validateSubtaskDag([
      { id: 'A', dependsOn: ['B'] },
      { id: 'B', dependsOn: ['C'] },
      { id: 'C', dependsOn: ['A'] },
    ]);
    assert.equal(cycle3Direct.ok, false);
    if (!cycle3Direct.ok) {
      assert.equal(cycle3Direct.reason, 'cycle_detected');
      assert.match(cycle3Direct.message, /A -> B -> C -> A/);
    }
  });

  it('validates update_plan_dag static & stateful invariants via validatePlanDagUpdate', () => {
    // Static rejections: (a) empty, (b) same ID in update + cancel, (c) add depending on cancelled ID
    assert.equal(
      UpdatePlanDagInputSchema.safeParse({ reason: 'No changes' }).success,
      false,
    );
    assert.equal(
      UpdatePlanDagInputSchema.safeParse({
        update: [{ id: 'B', prompt: 'New prompt' }],
        cancel: ['B'],
        reason: 'Conflicting target',
      }).success,
      false,
    );
    assert.equal(
      UpdatePlanDagInputSchema.safeParse({
        add: [{ id: 'D', title: 'D', prompt: 'p', dependsOn: ['C'], assigneeRosterId: 'r1' }],
        cancel: ['C'],
        reason: 'Depends on cancelled',
      }).success,
      false,
    );

    // Valid static & stateful downstream edit
    const existing = [
      { id: 'A', status: 'merged' as const, dependsOn: [] },
      { id: 'B', status: 'pending' as const, dependsOn: ['A'] },
      { id: 'C', status: 'ready' as const, dependsOn: ['A'] },
    ];
    const validPatch = UpdatePlanDagInputSchema.parse({
      add: [{ id: 'D', title: 'D', prompt: 'p', dependsOn: ['B'], assigneeRosterId: 'r1' }],
      update: [{ id: 'B', prompt: 'Refined prompt' }],
      cancel: ['C'],
      reason: 'Focus on path B -> D',
    });
    const applied = validatePlanDagUpdate(existing, validPatch);
    assert.equal(applied.ok, true);
    if (applied.ok) {
      assert.deepEqual(applied.topologicalOrder, ['A', 'B', 'D']);
      assert.equal(
        UpdatePlanDagOutputSchema.parse({
          planId: 'plan_1',
          status: 'running',
          addedIds: ['D'],
          updatedIds: ['B'],
          cancelledIds: ['C'],
          topologicalOrder: applied.topologicalOrder,
          turnDirective: 'end_turn_and_await_wakeup',
        }).status,
        'running',
      );
    }

    // (d) Reject updating a 'merged' subtask
    const mergedMut = validatePlanDagUpdate(existing, {
      add: [],
      update: [{ id: 'A', dependsOn: [] }],
      cancel: [],
    });
    assert.equal(mergedMut.ok, false);

    // (e) Reject patch introducing a cycle with existing nodes (B dependsOn D while D dependsOn B)
    const cyclicMut = validatePlanDagUpdate(existing, {
      add: [{ id: 'D', dependsOn: ['B'] }],
      update: [{ id: 'B', dependsOn: ['D'] }],
      cancel: [],
    });
    assert.equal(cyclicMut.ok, false);

    // (f) Direct-call guards: reject empty patch, duplicate IDs within add/update/cancel, and overlapping targets across sections
    assert.equal(
      validatePlanDagUpdate(existing, { add: [], update: [], cancel: [] }).ok,
      false,
    );
    assert.equal(
      validatePlanDagUpdate(existing, {
        add: [
          { id: 'D', dependsOn: ['A'] },
          { id: 'D', dependsOn: ['A'] },
        ],
        update: [],
        cancel: [],
      }).ok,
      false,
    );
    assert.equal(
      validatePlanDagUpdate(existing, {
        add: [],
        update: [
          { id: 'B', dependsOn: ['A'] },
          { id: 'B', dependsOn: ['A'] },
        ],
        cancel: [],
      }).ok,
      false,
    );
    assert.equal(
      validatePlanDagUpdate(existing, {
        add: [],
        update: [],
        cancel: ['C', 'C'],
      }).ok,
      false,
    );
    assert.equal(
      validatePlanDagUpdate(existing, {
        add: [],
        update: [{ id: 'C', dependsOn: ['NON_EXISTENT'] }],
        cancel: ['C'],
      }).ok,
      false,
    );
    assert.equal(
      validatePlanDagUpdate(existing, {
        add: [{ id: 'D', dependsOn: ['A'] }],
        update: [{ id: 'D', dependsOn: ['A'] }],
        cancel: [],
      }).ok,
      false,
    );
    assert.equal(
      validatePlanDagUpdate(existing, {
        add: [{ id: 'D', dependsOn: ['A'] }],
        update: [],
        cancel: ['D'],
      }).ok,
      false,
    );
  });

  it('validates inspect_subtask, review_subtask, submit_final_delivery & validateFinalDeliveryReadiness', () => {
    // inspect_subtask defaults and bounds
    assert.deepEqual(InspectSubtaskInputSchema.parse({ subtaskId: 'sub_1' }), {
      subtaskId: 'sub_1',
      includeDiff: true,
      logTailLines: 100,
    });
    assert.equal(
      InspectSubtaskInputSchema.safeParse({ subtaskId: 'sub_1', logTailLines: -1 }).success,
      false,
    );
    assert.equal(
      InspectSubtaskInputSchema.safeParse({ subtaskId: 'sub_1', logTailLines: 50000 }).success,
      false,
    );

    const inspectOut = InspectSubtaskOutputSchema.parse({
      subtaskId: 'sub_1',
      planId: 'plan_1',
      title: 'Shared Schemas',
      status: 'awaiting_review',
      assignee: {
        kind: 'roster',
        rosterAgentId: 'agent_1',
        displayName: 'Coder',
        adapterId: 'codex',
      },
      allowPaths: ['packages/shared'],
      attemptCount: 1,
      summary: 'Implemented contracts',
      verifyCommand: 'pnpm test',
      verifyExitCode: 0,
      verifyOutputTail: 'ok',
      changedPaths: ['packages/shared/src/index.ts'],
      outOfScopePaths: [],
      gitDiff: '+export * from ...',
      diffTruncated: false,
      logTail: ['done'],
    });
    assert.equal(inspectOut.status, 'awaiting_review');

    // review_subtask invalid combinations
    assert.equal(
      ReviewSubtaskInputSchema.safeParse({
        subtaskId: 'sub_1',
        verdict: 'request_changes',
        feedback: '   ',
      }).success,
      false,
    );
    assert.equal(
      ReviewSubtaskInputSchema.safeParse({
        subtaskId: 'sub_1',
        verdict: 'reassign',
        feedback: 'Reassigning',
      }).success,
      false,
    );
    assert.equal(
      ReviewSubtaskInputSchema.safeParse({
        subtaskId: 'sub_1',
        verdict: 'accept_and_merge',
        reassignTo: { assigneeRosterId: 'agent_2' },
      }).success,
      false,
    );

    // Valid review_subtask inputs & outputs
    assert.equal(
      ReviewSubtaskInputSchema.parse({
        subtaskId: 'sub_1',
        verdict: 'accept_and_merge',
      }).verdict,
      'accept_and_merge',
    );
    assert.equal(
      ReviewSubtaskInputSchema.parse({
        subtaskId: 'sub_1',
        verdict: 'request_changes',
        feedback: 'Add missing boundary test',
      }).verdict,
      'request_changes',
    );
    assert.equal(
      ReviewSubtaskInputSchema.parse({
        subtaskId: 'sub_1',
        verdict: 'reassign',
        feedback: 'Switch to Claude',
        reassignTo: { assigneeRosterId: 'agent_claude', keepChanges: true },
      }).verdict,
      'reassign',
    );

    // Exhaustive valid ReviewSubtaskOutputSchema branches (all 5 outcomes)
    const validReviewOutputs = [
      {
        outcome: 'merged',
        subtaskId: 'sub_1',
        subtaskStatus: 'merged',
        mergedCommit: 'abc1234',
        worktreeCleaned: true,
      },
      {
        outcome: 'allow_paths_violation',
        subtaskId: 'sub_1',
        subtaskStatus: 'merge_conflict',
        outOfScopePaths: ['SPEC.md'],
        message: 'Modified files outside allowPaths',
      },
      {
        outcome: 'merge_conflict',
        subtaskId: 'sub_1',
        subtaskStatus: 'merge_conflict',
        conflictFiles: ['packages/shared/src/index.ts'],
        conflictDetails: '<<<<<<< HEAD',
      },
      {
        outcome: 'scheduled_changes',
        subtaskId: 'sub_1',
        subtaskStatus: 'changes_requested',
        turnDirective: 'end_turn_and_await_wakeup',
      },
      {
        outcome: 'scheduled_reassign',
        subtaskId: 'sub_1',
        subtaskStatus: 'changes_requested',
        keepChanges: false,
        turnDirective: 'end_turn_and_await_wakeup',
      },
    ] as const;
    for (const out of validReviewOutputs) {
      assert.equal(ReviewSubtaskOutputSchema.parse(out).outcome, out.outcome);
    }

    // Invalid ReviewSubtaskOutputSchema combinations rejected
    const invalidReviewOutputs: unknown[] = [
      // merged missing mergedCommit or carrying extraneous conflictFiles
      { outcome: 'merged', subtaskId: 'sub_1', subtaskStatus: 'merged', worktreeCleaned: true },
      {
        outcome: 'merged',
        subtaskId: 'sub_1',
        subtaskStatus: 'merged',
        mergedCommit: 'abc',
        worktreeCleaned: true,
        conflictFiles: ['a.ts'],
      },
      // wrong subtaskStatus
      {
        outcome: 'merged',
        subtaskId: 'sub_1',
        subtaskStatus: 'merge_conflict',
        mergedCommit: 'abc',
        worktreeCleaned: true,
      },
      // allow_paths_violation missing message or empty outOfScopePaths
      {
        outcome: 'allow_paths_violation',
        subtaskId: 'sub_1',
        subtaskStatus: 'merge_conflict',
        outOfScopePaths: ['SPEC.md'],
      },
      {
        outcome: 'allow_paths_violation',
        subtaskId: 'sub_1',
        subtaskStatus: 'merge_conflict',
        outOfScopePaths: [],
        message: 'Out of scope',
      },
      // merge_conflict missing conflictDetails
      {
        outcome: 'merge_conflict',
        subtaskId: 'sub_1',
        subtaskStatus: 'merge_conflict',
        conflictFiles: ['a.ts'],
      },
      // scheduled_changes with extraneous keepChanges or missing turnDirective
      {
        outcome: 'scheduled_changes',
        subtaskId: 'sub_1',
        subtaskStatus: 'changes_requested',
        keepChanges: true,
        turnDirective: 'end_turn_and_await_wakeup',
      },
      {
        outcome: 'scheduled_changes',
        subtaskId: 'sub_1',
        subtaskStatus: 'changes_requested',
      },
      // scheduled_reassign missing keepChanges
      {
        outcome: 'scheduled_reassign',
        subtaskId: 'sub_1',
        subtaskStatus: 'changes_requested',
        turnDirective: 'end_turn_and_await_wakeup',
      },
    ];
    for (const badOut of invalidReviewOutputs) {
      assert.equal(
        ReviewSubtaskOutputSchema.safeParse(badOut).success,
        false,
        `Expected ReviewSubtaskOutputSchema to reject: ${JSON.stringify(badOut)}`,
      );
    }

    // validateFinalDeliveryReadiness
    const notReady = validateFinalDeliveryReadiness([
      { id: 'sub_1', optional: false, status: 'merged' },
      { id: 'sub_2', optional: false, status: 'awaiting_review' },
    ]);
    assert.equal(notReady.ok, false);
    if (!notReady.ok) {
      assert.deepEqual(notReady.unmergedRequiredSubtaskIds, ['sub_2']);
    }

    const readyWithOptionalCancelled = validateFinalDeliveryReadiness([
      { id: 'sub_1', optional: false, status: 'merged' },
      { id: 'sub_opt', optional: true, status: 'cancelled' },
    ]);
    assert.equal(readyWithOptionalCancelled.ok, true);

    const readyWithRequiredCancelled = validateFinalDeliveryReadiness([
      { id: 'b1_keep', optional: false, status: 'merged' },
      { id: 'b1_drop', optional: false, status: 'cancelled' },
    ]);
    assert.equal(readyWithRequiredCancelled.ok, true);

    const readyWithOptionalMergedAndRequiredCancelled = validateFinalDeliveryReadiness([
      { id: 'sub_opt_merged', optional: true, status: 'merged' },
      { id: 'sub_req_cancelled', optional: false, status: 'cancelled' },
    ]);
    assert.equal(readyWithOptionalMergedAndRequiredCancelled.ok, true);

    const notReadyAllCancelled = validateFinalDeliveryReadiness([
      { id: 'sub_1', optional: false, status: 'cancelled' },
      { id: 'sub_2', optional: true, status: 'cancelled' },
    ]);
    assert.equal(notReadyAllCancelled.ok, false);

    const notReadyZeroMerged = validateFinalDeliveryReadiness([
      { id: 'sub_1', optional: false, status: 'cancelled' },
      { id: 'sub_2', optional: true, status: 'failed' },
    ]);
    assert.equal(notReadyZeroMerged.ok, false);

    const notReadyZeroSubtasks = validateFinalDeliveryReadiness([]);
    assert.equal(notReadyZeroSubtasks.ok, false);

    const notReadyCancelledPlusFailedRequired = validateFinalDeliveryReadiness([
      { id: 'sub_1', optional: false, status: 'merged' },
      { id: 'sub_2', optional: false, status: 'cancelled' },
      { id: 'sub_3', optional: false, status: 'failed' },
    ]);
    assert.equal(notReadyCancelledPlusFailedRequired.ok, false);
    if (!notReadyCancelledPlusFailedRequired.ok) {
      assert.deepEqual(notReadyCancelledPlusFailedRequired.unmergedRequiredSubtaskIds, ['sub_3']);
    }

    assert.equal(
      SubmitFinalDeliveryInputSchema.parse({
        summary: 'All milestones merged cleanly.',
        verificationNotes: 'pnpm -r test passed.',
      }).summary,
      'All milestones merged cleanly.',
    );
    assert.equal(
      SubmitFinalDeliveryOutputSchema.parse({
        planId: 'plan_1',
        status: 'ready_to_merge',
        integrationBranch: 'integration/plan_1',
        targetBranch: 'main',
        mergedSubtaskIds: ['sub_1'],
        totalChangedFiles: 12,
        turnDirective: 'delivery_submitted',
      }).status,
      'ready_to_merge',
    );
  });

  it('validates approve_tool MCP input & output schemas and aliases', () => {
    const inp = ApproveToolInputSchema.parse({
      tool_name: 'Bash',
      input: { command: 'ls' },
      tool_use_id: 'tu_1',
    });
    assert.deepEqual(ApproveToolMcpInputSchema.parse(inp), inp);

    const allowNative = ApproveToolMcpOutputSchema.parse({
      behavior: 'allow',
      updatedInput: { command: 'ls -la' },
    });
    assert.equal(allowNative.behavior, 'allow');

    const allowExtended = ApproveToolOutputSchema.parse({
      behavior: 'allow',
      decision: 'allow_session',
      updatedInput: { command: 'ls' },
    });
    assert.equal(allowExtended.behavior, 'allow');

    const denyOut = ApproveToolOutputSchema.parse({
      behavior: 'deny',
      decision: 'deny',
      message: 'Command denied by user policy.',
    });
    assert.equal(denyOut.behavior, 'deny');

    // Invalid ApproveToolOutputSchema branch combinations rejected
    for (const badApprove of [
      { behavior: 'allow', decision: 'deny' },
      { behavior: 'allow', message: 'Not allowed on allow branch' },
      { behavior: 'deny' },
      { behavior: 'deny', message: '   ' },
      { behavior: 'deny', decision: 'allow_once', message: 'Contradictory' },
      { behavior: 'deny', message: 'Denied', updatedInput: { command: 'ls' } },
    ]) {
      assert.equal(
        ApproveToolOutputSchema.safeParse(badApprove).success,
        false,
        `Expected ApproveToolOutputSchema to reject: ${JSON.stringify(badApprove)}`,
      );
    }
  });

  it('validates delegate_subtask input & output schemas', () => {
    const parsedInput = DelegateSubtaskInputSchema.parse({
      title: 'Fix Windows process cleanup',
      prompt: 'Call stopWin32ProcessTree on timeout.',
      assigneeRosterId: 'preset_backend_executor',
      allowPaths: ['packages/daemon/src/planner/'],
      verifyCommand: 'pnpm --filter @agent-delegate/daemon test',
      parentContextSummary: 'Discussed in #main-planner.',
    });
    assert.deepEqual(parsedInput.allowPaths, ['packages/daemon/src/planner']);
    assert.equal(parsedInput.isolationPreference, 'worktree');

    const parsedMinimal = DelegateSubtaskInputSchema.parse({
      title: 'Quick audit',
      prompt: 'Check diff',
      assigneeRosterId: 'preset_code_reviewer',
      isolationPreference: 'local',
    });
    assert.deepEqual(parsedMinimal.allowPaths, []);
    assert.equal(parsedMinimal.isolationPreference, 'local');

    assert.equal(
      DelegateSubtaskInputSchema.safeParse({
        title: 'Too long context',
        prompt: 'Do work',
        assigneeRosterId: 'preset_backend_executor',
        parentContextSummary: 'x'.repeat(4001),
      }).success,
      false,
    );
    assert.equal(
      DelegateSubtaskInputSchema.safeParse({
        title: 'Bad allowPath',
        prompt: 'Do work',
        assigneeRosterId: 'preset_backend_executor',
        allowPaths: ['../escape'],
      }).success,
      false,
    );

    const parsedOut = DelegateSubtaskOutputSchema.parse({
      delegationId: 'del_1',
      subtaskId: 'sub_1',
      status: 'awaiting_review',
      assigneeRosterId: 'preset_backend_executor',
      isolationUsed: 'worktree',
      summary: 'Implemented fix and verified tests.',
      worktreePath: 'D:\\state\\worktrees\\sub_1',
    });
    assert.equal(parsedOut.delegationId, 'del_1');
    assert.equal(parsedOut.isolationUsed, 'worktree');
  });
});
