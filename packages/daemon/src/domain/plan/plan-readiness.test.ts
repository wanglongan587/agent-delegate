import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EXECUTION_PLAN_STATUSES,
  SUBTASK_STATUSES,
  validateFinalDeliveryReadiness,
  type ExecutionPlanStatus,
  type SubtaskStatus,
} from '@agent-delegate/contracts';
import * as fc from 'fast-check';
import {
  isPlanNonTerminalActiveStatus,
  isPlanResolvedForDelivery,
  isPlanTerminalStatus,
  isSubtaskReadyByDeps,
  type SubtaskDeliveryNode,
} from './plan-readiness.js';

describe('domain/plan/plan-readiness', () => {
  describe('isSubtaskReadyByDeps (table-driven + mutant killers)', () => {
    it('returns true immediately when dependsOn is empty', () => {
      assert.equal(isSubtaskReadyByDeps({ dependsOn: [] }, new Map()), true);
    });

    it('returns false when dependsOn references a dangling/unknown subtask ID', () => {
      const byId = new Map<string, { optional: boolean; status: SubtaskStatus }>([
        ['dep_known', { optional: false, status: 'merged' }],
      ]);
      assert.equal(
        isSubtaskReadyByDeps({ dependsOn: ['dep_known', 'dep_missing'] }, byId),
        false,
      );
      assert.equal(isSubtaskReadyByDeps({ dependsOn: ['dep_missing'] }, new Map()), false);
    });

    for (const status of SUBTASK_STATUSES) {
      const expectedRequired = status === 'merged';
      it(`required dependency (optional=false) with status="${status}" -> ${expectedRequired}`, () => {
        const byId = new Map([['dep_1', { optional: false, status }]]);
        assert.equal(isSubtaskReadyByDeps({ dependsOn: ['dep_1'] }, byId), expectedRequired);
      });

      const expectedOptional =
        status === 'merged' || status === 'failed' || status === 'cancelled';
      it(`optional dependency (optional=true) with status="${status}" -> ${expectedOptional}`, () => {
        const byId = new Map([['dep_opt', { optional: true, status }]]);
        assert.equal(isSubtaskReadyByDeps({ dependsOn: ['dep_opt'] }, byId), expectedOptional);
      });
    }

    it('requires every dependency in a mixed multi-dependency list to satisfy its rule', () => {
      const byId = new Map<string, { optional: boolean; status: SubtaskStatus }>([
        ['req_merged', { optional: false, status: 'merged' }],
        ['opt_failed', { optional: true, status: 'failed' }],
        ['opt_cancelled', { optional: true, status: 'cancelled' }],
        ['opt_ready', { optional: true, status: 'ready' }],
        ['req_cancelled', { optional: false, status: 'cancelled' }],
      ]);

      assert.equal(
        isSubtaskReadyByDeps(
          { dependsOn: ['req_merged', 'opt_failed', 'opt_cancelled'] },
          byId,
        ),
        true,
      );
      assert.equal(
        isSubtaskReadyByDeps({ dependsOn: ['req_merged', 'opt_ready'] }, byId),
        false,
      );
      assert.equal(
        isSubtaskReadyByDeps({ dependsOn: ['req_merged', 'req_cancelled'] }, byId),
        false,
      );
    });

    it('satisfies fast-check conjunction invariant over arbitrary dependency maps', () => {
      const statusArb = fc.constantFrom(...SUBTASK_STATUSES);
      const depEntryArb = fc.record({
        id: fc.stringMatching(/^st_[a-z0-9]{1,5}$/),
        optional: fc.boolean(),
        status: statusArb,
      });

      fc.assert(
        fc.property(
          fc.uniqueArray(depEntryArb, { selector: (d) => d.id, maxLength: 10 }),
          fc.array(fc.stringMatching(/^st_[a-z0-9]{1,5}$/), { maxLength: 8 }),
          (nodes, dependsOn) => {
            const byId = new Map(nodes.map((n) => [n.id, n]));
            const actual = isSubtaskReadyByDeps({ dependsOn }, byId);
            const expected = dependsOn.every((id) => {
              const dep = byId.get(id);
              if (!dep) return false;
              return dep.optional
                ? dep.status === 'merged' || dep.status === 'failed' || dep.status === 'cancelled'
                : dep.status === 'merged';
            });
            assert.equal(actual, expected);
          },
        ),
        { numRuns: 200 },
      );
    });
  });

  describe('isPlanResolvedForDelivery (unified cancelled & optional terminal semantics)', () => {
    it('resolves contradiction: required subtask cancelled via update_plan_dag + merged peer is ready for delivery', () => {
      const subtasks: SubtaskDeliveryNode[] = [
        { id: 'st_merged', optional: false, status: 'merged' },
        { id: 'st_req_cancelled', optional: false, status: 'cancelled' },
      ];
      assert.equal(validateFinalDeliveryReadiness(subtasks).ok, true);
      assert.equal(isPlanResolvedForDelivery(subtasks), true);
    });

    it('rejects all-optional failed/cancelled plans when zero subtasks are merged', () => {
      const allOptionalFailedOrCancelled: SubtaskDeliveryNode[] = [
        { id: 'opt_1', optional: true, status: 'failed' },
        { id: 'opt_2', optional: true, status: 'cancelled' },
      ];
      assert.equal(validateFinalDeliveryReadiness(allOptionalFailedOrCancelled).ok, false);
      assert.equal(isPlanResolvedForDelivery(allOptionalFailedOrCancelled), false);
      assert.equal(isPlanResolvedForDelivery([]), false);
    });

    it('waits while an optional subtask is still pending, ready, running, rate_limited, or merge_conflict', () => {
      for (const unsettled of [
        'pending',
        'ready',
        'running',
        'awaiting_review',
        'rate_limited',
        'merge_conflict',
      ] as const) {
        const subtasks: SubtaskDeliveryNode[] = [
          { id: 'req_1', optional: false, status: 'merged' },
          { id: 'opt_1', optional: true, status: unsettled },
        ];
        assert.equal(
          isPlanResolvedForDelivery(subtasks),
          false,
          `Expected false while optional subtask is "${unsettled}"`,
        );
      }

      for (const settledOpt of ['merged', 'failed', 'cancelled'] as const) {
        const subtasks: SubtaskDeliveryNode[] = [
          { id: 'req_1', optional: false, status: 'merged' },
          { id: 'opt_1', optional: true, status: settledOpt },
        ];
        assert.equal(
          isPlanResolvedForDelivery(subtasks),
          true,
          `Expected true once optional subtask settled as "${settledOpt}"`,
        );
      }
    });

    it('satisfies fast-check consistency invariant with validateFinalDeliveryReadiness', () => {
      const nodeArb = fc.record({
        id: fc.stringMatching(/^st_[a-z0-9]{1,6}$/),
        optional: fc.boolean(),
        status: fc.constantFrom(...SUBTASK_STATUSES),
      });

      fc.assert(
        fc.property(
          fc.uniqueArray(nodeArb, { selector: (n) => n.id, maxLength: 12 }),
          (subtasks) => {
            const resolved = isPlanResolvedForDelivery(subtasks);
            const mcpReady = validateFinalDeliveryReadiness(subtasks).ok;
            if (resolved) {
              assert.equal(
                mcpReady,
                true,
                'isPlanResolvedForDelivery=true must always satisfy validateFinalDeliveryReadiness',
              );
            }
            const everySettled =
              subtasks.length > 0 &&
              subtasks.some((s) => s.status === 'merged') &&
              subtasks.every(
                (s) =>
                  s.status === 'merged' ||
                  s.status === 'cancelled' ||
                  (s.optional && s.status === 'failed'),
              );
            assert.equal(resolved, everySettled);
          },
        ),
        { numRuns: 250 },
      );
    });
  });

  describe('isPlanTerminalStatus & isPlanNonTerminalActiveStatus', () => {
    const expectedClassification: Record<ExecutionPlanStatus, 'draft' | 'active' | 'terminal'> = {
      draft: 'draft',
      awaiting_approval: 'active',
      running: 'active',
      paused: 'active',
      ready_to_merge: 'active',
      merged: 'terminal',
      failed: 'terminal',
      cancelled: 'terminal',
    };

    for (const status of EXECUTION_PLAN_STATUSES) {
      it(`classifies PlanStatus "${status}" without overlap`, () => {
        const expected = expectedClassification[status];
        assert.equal(isPlanTerminalStatus(status), expected === 'terminal');
        assert.equal(isPlanNonTerminalActiveStatus(status), expected === 'active');
        assert.equal(
          isPlanTerminalStatus(status) && isPlanNonTerminalActiveStatus(status),
          false,
        );
      });
    }
  });
});
