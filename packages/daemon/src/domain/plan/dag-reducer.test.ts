import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeContinueSubtaskTargetStatus,
  computePausedSubtaskResumeTargets,
  computeReadySubtaskIds,
  countConsecutiveVerifyFailures,
  isTier1ExecutionPlan,
  MAX_AUTO_VERIFY_FAILURES,
  reduceSubtaskLifecycleOutcome,
  selectSchedulableSubtasks,
  type SubtaskDepStatusNode,
  TIER1_PLAN_SUMMARY_PREFIX,
} from './dag-reducer.js';

function node(
  id: string,
  status: SubtaskDepStatusNode['status'],
  dependsOn: readonly string[] = [],
  optional = false,
): SubtaskDepStatusNode {
  return { id, status, dependsOn: [...dependsOn], optional };
}

describe('domain/plan/dag-reducer', () => {
  it('identifies Tier-1 execution plans strictly by TIER1_PLAN_SUMMARY_PREFIX', () => {
    assert.equal(TIER1_PLAN_SUMMARY_PREFIX, '[tier1] ');
    assert.equal(MAX_AUTO_VERIFY_FAILURES, 5);
    assert.equal(isTier1ExecutionPlan({ summary: '[tier1] delegate quick fix' }), true);
    assert.equal(isTier1ExecutionPlan({ summary: ' [tier1] leading space' }), false);
    assert.equal(isTier1ExecutionPlan({ summary: '[tier2] multi-step plan' }), false);
  });

  it('computes ready subtask transitions only when plan is running and dependencies are satisfied', () => {
    const subtasks: SubtaskDepStatusNode[] = [
      node('s1', 'merged'),
      node('s2', 'cancelled', [], true),
      node('s3', 'pending', ['s1', 's2']),
      node('s4', 'pending', ['s3']),
      node('s5', 'ready', ['s1']),
    ];

    assert.deepEqual(computeReadySubtaskIds('paused', subtasks), []);
    assert.deepEqual(computeReadySubtaskIds('awaiting_approval', subtasks), []);
    // s3 transitions pending -> ready, s4 still depends on s3 (ready != merged) so s4 stays pending!
    assert.deepEqual(computeReadySubtaskIds('running', subtasks), ['s3']);
  });

  it('selects schedulable subtasks excluding active, starting, non-ready, and unsatisfied deps', () => {
    const subtasks: SubtaskDepStatusNode[] = [
      node('s_merged', 'merged'),
      node('s_ready_ok', 'ready', ['s_merged']),
      node('s_changes_ok', 'changes_requested', ['s_merged']),
      node('s_ready_active', 'ready', ['s_merged']),
      node('s_ready_starting', 'ready', ['s_merged']),
      node('s_ready_blocked', 'ready', ['s_pending']),
      node('s_pending', 'pending'),
    ];

    const selected = selectSchedulableSubtasks(
      subtasks,
      new Set(['s_ready_active']),
      new Set(['s_ready_starting']),
    );
    assert.deepEqual(
      selected.map((s) => s.id),
      ['s_ready_ok', 's_changes_ok'],
    );
  });

  it('computes paused resume targets and continue target status accurately', () => {
    const subtasks: SubtaskDepStatusNode[] = [
      node('dep_merged', 'merged'),
      node('dep_paused', 'paused', ['dep_merged']),
      node('child_paused', 'paused', ['dep_paused']),
      node('already_ready', 'ready'),
    ];

    assert.deepEqual(computePausedSubtaskResumeTargets(subtasks), [
      { subtaskId: 'dep_paused', targetStatus: 'ready' },
      { subtaskId: 'child_paused', targetStatus: 'pending' },
    ]);

    const readyNode = node('a', 'failed', ['dep_merged']);
    const blockedNode = node('b', 'failed', ['dep_paused']);
    assert.equal(computeContinueSubtaskTargetStatus(blockedNode, subtasks, true), 'pending');
    assert.equal(computeContinueSubtaskTargetStatus(readyNode, subtasks, false), 'ready');
    assert.equal(
      computeContinueSubtaskTargetStatus(readyNode, subtasks, true),
      'changes_requested',
    );
  });

  it('counts consecutive verify failures scanning backwards and stopping at passes or non-completed runs', () => {
    assert.equal(countConsecutiveVerifyFailures([], 'r_cur'), 1);
    assert.equal(
      countConsecutiveVerifyFailures(
        [
          { id: 'r1', status: 'completed', verifyExitCode: 0 },
          { id: 'r2', status: 'completed', verifyExitCode: 1 },
          { id: 'r3', status: 'completed', verifyExitCode: 2 },
          { id: 'r_cur', status: 'running', verifyExitCode: null },
        ],
        'r_cur',
      ),
      3,
    );
    // verifyExitCode: null or non-'completed' breaks the streak
    assert.equal(
      countConsecutiveVerifyFailures(
        [
          { id: 'r1', status: 'completed', verifyExitCode: 1 },
          { id: 'r2', status: 'failed', verifyExitCode: 1 },
          { id: 'r3', status: 'completed', verifyExitCode: 1 },
        ],
        'r_cur',
      ),
      2,
    );
    assert.equal(
      countConsecutiveVerifyFailures(
        [
          { id: 'r1', status: 'completed', verifyExitCode: 1 },
          { id: 'r2', status: 'completed', verifyExitCode: null },
        ],
        'r_cur',
      ),
      1,
    );
  });

  it('reduces all non-success driver completions, verify aborts, allowPaths violations, and consecutive verify failures', () => {
    // 1. rate_limited
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'failed',
        failureReason: 'rate_limited',
        errorMessage: null,
        controlAction: null,
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'rate_limited',
        runStatus: 'rate_limited',
        failureReason: 'rate_limited',
        errorMessage: 'Adapter hit rate limit.',
        suppressWakeup: false,
      },
    );
    assert.equal(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'failed',
        failureReason: 'rate_limited',
        errorMessage: '429 quota exceeded',
        controlAction: null,
      }).outcome === 'finalize_failure' &&
        (
          reduceSubtaskLifecycleOutcome({
            kind: 'completion_non_success',
            completionStatus: 'failed',
            failureReason: 'rate_limited',
            errorMessage: '429 quota exceeded',
            controlAction: null,
          }) as { errorMessage: string | null }
        ).errorMessage,
      '429 quota exceeded',
    );

    // 2. controlAction cancel / pause vs unprompted abort / stopped / timed_out / failed
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'failed',
        failureReason: null,
        errorMessage: 'killed',
        controlAction: 'cancel',
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'cancelled',
        runStatus: 'aborted',
        failureReason: 'aborted',
        errorMessage: 'killed',
        suppressWakeup: true,
      },
    );
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'failed',
        failureReason: null,
        errorMessage: 'paused',
        controlAction: 'pause',
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'paused',
        runStatus: 'aborted',
        failureReason: 'aborted',
        errorMessage: 'paused',
        suppressWakeup: true,
      },
    );
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'aborted',
        failureReason: null,
        errorMessage: 'driver aborted',
        controlAction: null,
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'failed',
        runStatus: 'aborted',
        failureReason: 'aborted',
        errorMessage: 'driver aborted',
        suppressWakeup: false,
      },
    );
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'stopped',
        failureReason: null,
        errorMessage: 'stopped',
        controlAction: null,
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'failed',
        runStatus: 'aborted',
        failureReason: 'aborted',
        errorMessage: 'stopped',
        suppressWakeup: false,
      },
    );
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'timed_out',
        failureReason: null,
        errorMessage: 'exceeded 120s',
        controlAction: null,
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'failed',
        runStatus: 'timed_out',
        failureReason: 'error',
        errorMessage: 'exceeded 120s',
        suppressWakeup: false,
      },
    );
    for (const [controlAction, subtaskStatus, runStatus, failureReason, suppressWakeup] of [
      [null, 'failed', 'timed_out', 'error', false],
      ['pause', 'paused', 'aborted', 'aborted', true],
    ] as const) {
      assert.deepEqual(
        reduceSubtaskLifecycleOutcome({
          kind: 'completion_non_success',
          completionStatus: 'aborted',
          failureReason: 'aborted',
          errorMessage: 'to',
          controlAction,
          timedOut: true,
        }),
        {
          outcome: 'finalize_failure',
          subtaskStatus,
          runStatus,
          failureReason,
          errorMessage: 'to',
          suppressWakeup,
        },
      );
    }
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'completion_non_success',
        completionStatus: 'failed',
        failureReason: null,
        errorMessage: 'crash',
        controlAction: null,
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'failed',
        runStatus: 'failed',
        failureReason: 'error',
        errorMessage: 'crash',
        suppressWakeup: false,
      },
    );

    // 3. verify_aborted
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({ kind: 'verify_aborted', controlAction: 'cancel' }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'cancelled',
        runStatus: 'aborted',
        failureReason: 'aborted',
        errorMessage: 'Verification aborted by user.',
        suppressWakeup: true,
      },
    );
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({ kind: 'verify_aborted', controlAction: 'pause' }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'paused',
        runStatus: 'aborted',
        failureReason: 'aborted',
        errorMessage: 'Verification aborted by user.',
        suppressWakeup: true,
      },
    );

    // 4. allowPaths failure
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'post_turn_evaluated',
        allowCheckOk: false,
        allowErrorMessage: 'Out-of-scope edits detected: secret.txt',
        verifyExitCode: 0,
        consecutiveVerifyFailures: 0,
      }),
      {
        outcome: 'finalize_failure',
        subtaskStatus: 'failed',
        runStatus: 'failed',
        failureReason: 'error',
        errorMessage: 'Out-of-scope edits detected: secret.txt',
        suppressWakeup: false,
      },
    );

    // 5. consecutive verify failures boundary: 4 (< 5) -> soft awaiting_review, 5 (>= 5) -> failed
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'post_turn_evaluated',
        allowCheckOk: true,
        allowErrorMessage: null,
        verifyExitCode: 1,
        consecutiveVerifyFailures: 4,
      }),
      {
        outcome: 'awaiting_review',
        subtaskStatus: 'awaiting_review',
        runStatus: 'completed',
        wakeupNoteKind: 'verify_failed_soft',
      },
    );
    const hardVerifyFail = reduceSubtaskLifecycleOutcome({
      kind: 'post_turn_evaluated',
      allowCheckOk: true,
      allowErrorMessage: null,
      verifyExitCode: 1,
      consecutiveVerifyFailures: 5,
    });
    assert.equal(hardVerifyFail.outcome, 'finalize_failure');
    if (hardVerifyFail.outcome === 'finalize_failure') {
      assert.equal(hardVerifyFail.subtaskStatus, 'failed');
      assert.equal(hardVerifyFail.runStatus, 'failed');
      assert.equal(hardVerifyFail.suppressWakeup, false);
      assert.match(
        hardVerifyFail.errorMessage ?? '',
        /5 consecutive times.*max auto-verify failures: 5/,
      );
    }

    // 6. clean pass (verifyExitCode === 0 or null)
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'post_turn_evaluated',
        allowCheckOk: true,
        allowErrorMessage: null,
        verifyExitCode: 0,
        consecutiveVerifyFailures: 0,
      }),
      {
        outcome: 'awaiting_review',
        subtaskStatus: 'awaiting_review',
        runStatus: 'completed',
        wakeupNoteKind: 'clean',
      },
    );
    assert.deepEqual(
      reduceSubtaskLifecycleOutcome({
        kind: 'post_turn_evaluated',
        allowCheckOk: true,
        allowErrorMessage: null,
        verifyExitCode: null,
        consecutiveVerifyFailures: 0,
      }),
      {
        outcome: 'awaiting_review',
        subtaskStatus: 'awaiting_review',
        runStatus: 'completed',
        wakeupNoteKind: 'clean',
      },
    );
  });
});
