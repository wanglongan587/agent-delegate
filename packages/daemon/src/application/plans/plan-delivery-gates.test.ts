import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ExecutionPlan, PlanDiffResponse, Subtask } from '@agent-delegate/contracts';
import type { PlanServiceContext } from './plan-service-helpers.js';
import {
  enforceDeliveryGates,
  integrationTestsVerified,
  resolveIntegrationVerifyCommand,
} from './plan-delivery-gates.js';

it('refuses a merge or PR when a new head supersedes the independent review', async () => {
  const plan = {
    id: 'plan',
    workspaceId: 'ws',
    integrationBranch: 'integration',
    targetBranch: 'main',
    verificationEvidence: { adversarialReview: { reviewedHead: 'reviewed' } },
  } as ExecutionPlan;
  const diff: PlanDiffResponse = {
    planId: 'plan',
    subtaskId: null,
    baseRef: 'base',
    headRef: 'reviewed',
    dirtySnapshotCommit: null,
    files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 1, previousPath: null }],
    unifiedDiff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
    truncated: false,
  };
  for (const stage of ['pre_merge', 'pre_pr'] as const) {
    for (const observed of ['other', 'reviewed']) {
      const ctx = {
        worktreeManager: {
          resolvePlanRefOrHead: async () => observed,
          runGit: async () => ({ ok: true, stdout: 'main-head' }),
        },
      } as unknown as PlanServiceContext;
      await assert.rejects(
        enforceDeliveryGates(
          ctx,
          stage,
          plan,
          'repo',
          { ...diff, headRef: observed === 'reviewed' ? 'new' : 'reviewed' },
          [],
          {
            expectedIntegrationHeadSha: observed,
            expectedTargetHeadSha: 'main-head',
          },
        ),
        /独立复核后文件版本已变化/,
      );
    }
  }
});
it('requires terminal test results from every joined integration verification command', () => {
  const tasks = ['pnpm test', 'pytest', 'pytest'].map(
    (verifyCommand) => ({ status: 'merged', verifyCommand }) as Subtask,
  );
  const command = resolveIntegrationVerifyCommand(undefined, tasks);
  assert.equal(command, 'pnpm test && pytest');
  assert.equal(integrationTestsVerified(command!), true);
  assert.equal(integrationTestsVerified('pnpm test && pytest || true'), false);
  assert.equal(integrationTestsVerified('echo "ok && pnpm test && echo done"'), false);
  assert.equal(integrationTestsVerified('echo ok'), false);
});
