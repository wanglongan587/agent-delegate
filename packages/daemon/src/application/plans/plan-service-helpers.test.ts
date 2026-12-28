import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ExecutionPlan, Subtask, Workspace } from '@agent-delegate/contracts';
import { createFakeLocalFs } from '@agent-delegate/test-kit';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  assertPlanWorktreesAvailable,
  buildIntegrationWorktree,
  buildSubtaskWorktrees,
  parsePlanEntityId,
  requirePlan,
  requireSubtask,
  requireWorkspace,
  rethrowWorktreeError,
} from './plan-service-helpers.js';

const NOW = '2026-12-28T00:00:00.000Z';

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'ws_1',
    name: 'Repo',
    kind: 'git',
    repoPath: path.resolve('repo'),
    defaultBranch: 'main',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: null,
    linkedRepoDocPaths: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makePlan(overrides: Partial<ExecutionPlan> = {}): ExecutionPlan {
  return {
    id: 'plan_1',
    workspaceId: 'ws_1',
    plannerChannelId: 'ch_1',
    requirementCardId: null,
    plannerAgentId: 'ag_planner',
    title: 'Plan',
    summary: 'Summary',
    status: 'running',
    targetBranch: 'main',
    baseRef: 'main',
    baselineMode: 'clean_head',
    dirtySnapshotCommit: null,
    integrationBranch: 'ad/plan-1',
    integrationWorktreePath: path.resolve('wt-int'),
    deliverySummary: null,
    verificationNotes: null,
    approvedAt: NOW,
    mergedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSubtask(overrides: Partial<Subtask> = {}): Subtask {
  return {
    id: 'st_1',
    planId: 'plan_1',
    title: 'Subtask',
    prompt: 'Do work',
    dependsOn: [],
    assigneeRosterId: 'ag_1',
    ephemeralSpec: null,
    allowPaths: ['src/**'],
    verifyCommand: null,
    optional: false,
    status: 'running',
    baseCommit: 'abc1234',
    subtaskBranch: 'ad/st-1',
    subtaskWorktreePath: path.resolve('wt-st-1'),
    cliSessionId: null,
    sandboxPath: null,
    latestSummary: null,
    latestReviewFeedback: null,
    mergedCommit: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('application/plans/plan-service-helpers', () => {
  it('rethrows WorktreeManagerError as DaemonServiceError and passes through unknown errors', () => {
    const wtErr = new WorktreeManagerError(409, 'MERGE_CONFLICT', 'conflict', { file: 'a.ts' });
    assert.throws(
      () => rethrowWorktreeError(wtErr),
      (err: unknown) =>
        err instanceof DaemonServiceError &&
        err.statusCode === 409 &&
        err.code === 'MERGE_CONFLICT' &&
        (err.details as { file: string }).file === 'a.ts',
    );
    const plain = new Error('raw');
    assert.throws(
      () => rethrowWorktreeError(plain),
      (err) => err === plain,
    );
  });

  it('validates plan worktree availability, entity IDs, and repository lookups', () => {
    assertPlanWorktreesAvailable(makePlan());
    assertPlanWorktreesAvailable(
      makePlan({ baseRef: null, approvedAt: null, integrationBranch: null }),
    );
    assert.throws(
      () => assertPlanWorktreesAvailable(makePlan({ integrationWorktreePath: null })),
      (err: unknown) => err instanceof DaemonServiceError && err.code === 'WORKTREE_CLEANED',
    );

    assert.equal(parsePlanEntityId('plan_1', 'plan'), 'plan_1');
    assert.throws(
      () => parsePlanEntityId('../bad', 'plan'),
      (err: unknown) => err instanceof DaemonServiceError && err.code === 'INVALID_ID',
    );

    const ctx = {
      executionPlansRepo: { findById: (id: string) => (id === 'plan_1' ? makePlan() : null) },
      subtasksRepo: { findById: (id: string) => (id === 'st_1' ? makeSubtask() : null) },
      workspacesRepo: { findById: (id: string) => (id === 'ws_1' ? makeWorkspace() : null) },
    } as never;

    assert.equal(requirePlan(ctx, 'plan_1').id, 'plan_1');
    assert.throws(() => requirePlan(ctx, 'plan_x'), { code: 'PLAN_NOT_FOUND' });
    assert.equal(requireSubtask(ctx, 'st_1').id, 'st_1');
    assert.throws(() => requireSubtask(ctx, 'st_x'), { code: 'SUBTASK_NOT_FOUND' });
    assert.equal(requireWorkspace(ctx, 'ws_1').id, 'ws_1');
    assert.throws(() => requireWorkspace(ctx, 'ws_x'), { code: 'WORKSPACE_NOT_FOUND' });
  });

  it('derives integration and subtask worktree statuses purely from FakeLocalFs', () => {
    const fake = createFakeLocalFs();
    const ws = makeWorkspace();
    const intPath = path.resolve('wt-int');
    const stPath = path.resolve('wt-st-1');

    assert.equal(
      buildIntegrationWorktree(makePlan(), makeWorkspace({ repoPath: null }), fake),
      null,
    );
    assert.equal(
      buildIntegrationWorktree(makePlan({ integrationWorktreePath: null }), ws, fake),
      null,
    );

    assert.equal(buildIntegrationWorktree(makePlan(), ws, fake)?.status, 'cleaned');
    assert.equal(buildIntegrationWorktree(makePlan(), ws, fake)?.cleanedAt, NOW);
    fake.addDir(intPath);
    assert.equal(buildIntegrationWorktree(makePlan(), ws, fake)?.status, 'active');
    assert.equal(buildIntegrationWorktree(makePlan(), ws, fake)?.cleanedAt, null);
    assert.equal(
      buildIntegrationWorktree(makePlan({ status: 'merged', mergedAt: NOW }), ws, fake)?.status,
      'merged',
    );
    assert.equal(
      buildIntegrationWorktree(makePlan({ status: 'failed' }), ws, fake)?.status,
      'failed',
    );

    assert.deepEqual(
      buildSubtaskWorktrees(makePlan({ integrationBranch: null }), [makeSubtask()], fake),
      [],
    );
    assert.deepEqual(
      buildSubtaskWorktrees(makePlan(), [makeSubtask({ baseCommit: null })], fake),
      [],
    );
    assert.equal(buildSubtaskWorktrees(makePlan(), [makeSubtask()], fake)[0]?.status, 'cleaned');
    assert.equal(buildSubtaskWorktrees(makePlan(), [makeSubtask()], fake)[0]?.cleanedAt, NOW);

    fake.addDir(stPath);
    assert.equal(
      buildSubtaskWorktrees(makePlan(), [makeSubtask({ status: 'running' })], fake)[0]?.status,
      'active',
    );
    assert.equal(
      buildSubtaskWorktrees(makePlan(), [makeSubtask({ status: 'merge_conflict' })], fake)[0]
        ?.status,
      'conflict',
    );
    assert.equal(
      buildSubtaskWorktrees(makePlan(), [makeSubtask({ status: 'merged' })], fake)[0]?.status,
      'merged',
    );
    assert.equal(
      buildSubtaskWorktrees(makePlan(), [makeSubtask({ status: 'failed' })], fake)[0]?.status,
      'failed',
    );
    assert.equal(buildSubtaskWorktrees(makePlan(), [makeSubtask()], fake)[0]?.cleanedAt, null);
  });
});
