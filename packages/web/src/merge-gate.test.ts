import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DiffFileEntry } from '@agent-delegate/shared';
import {
  computeReviewTotals,
  countVerifyFailures,
  fileDecisionState,
  hunkDecisionState,
  resolveFullMergeGate,
  type MergeGateInput,
} from './client/lib/merge-gate.js';

function makeFile(path: string, hunkCount: number, addPer: number, delPer: number): DiffFileEntry {
  return {
    filePath: path,
    status: 'modified',
    oldPath: null,
    additions: addPer * hunkCount,
    deletions: delPer * hunkCount,
    isBinary: false,
    tooLarge: false,
    skippedReason: null,
    hunks: Array.from({ length: hunkCount }, (_, i) => ({
      hunkKey: `legacy-${path}-${i}`,
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      header: `@@ -1,1 +1,1 @@`,
      lines: [
        ...Array.from({ length: addPer }, () => ({ kind: 'add' as const, oldLineNo: null, newLineNo: 1, content: 'x' })),
        ...Array.from({ length: delPer }, () => ({ kind: 'remove' as const, oldLineNo: 1, newLineNo: null, content: 'y' })),
      ],
      decision: null,
    })),
    fileDecision: null,
  };
}

const baseGate: MergeGateInput = {
  delivery: 'pending',
  planStatus: 'ready_to_merge',
  readinessKnown: true,
  conflictCheckSupported: true,
  conflictFiles: [],
  totals: { add: 3, del: 1, accepted: 3, rejected: 0, pending: 0, all: 3 },
  verifyFailedCount: 0,
  forceMerge: false,
  bulkAccepted: false,
  bulkAck: false,
};

describe('M1 merge-gate (07 §5.3 / §4 S3)', () => {
  it('hunk/file state derives from real decisions, not raw data', () => {
    const f = makeFile('src/a.ts', 2, 1, 1);
    assert.equal(hunkDecisionState('legacy-src/a.ts-0', {}), 'pending');
    assert.equal(fileDecisionState(f, {}), 'pending');
    const d1 = { 'legacy-src/a.ts-0': 'accepted' as const };
    assert.equal(fileDecisionState(f, d1), 'partial');
    assert.equal(hunkDecisionState('legacy-src/a.ts-1', d1), 'pending');
    const d2 = { ...d1, 'legacy-src/a.ts-1': 'rejected' as const };
    assert.equal(fileDecisionState(f, d2), 'partial');
    const dAll = { 'legacy-src/a.ts-0': 'accepted' as const, 'legacy-src/a.ts-1': 'accepted' as const };
    assert.equal(fileDecisionState(f, dAll), 'accepted');
    const dRej = { 'legacy-src/a.ts-0': 'rejected' as const, 'legacy-src/a.ts-1': 'rejected' as const };
    assert.equal(fileDecisionState(f, dRej), 'rejected');
  });

  it('totals exclude rejected hunks (数字同源)', () => {
    const files = [makeFile('src/a.ts', 2, 2, 1), makeFile('src/b.ts', 1, 1, 0)];
    // all: a(2 hunks × +2/-1) + b(1 hunk × +1/-0) = +5/-2, 3 hunks
    const t0 = computeReviewTotals(files, {});
    assert.deepEqual(t0, { add: 5, del: 2, accepted: 0, rejected: 0, pending: 3, all: 3 });
    const t1 = computeReviewTotals(files, { 'legacy-src/a.ts-1': 'rejected' });
    assert.deepEqual(t1, { add: 3, del: 1, accepted: 0, rejected: 1, pending: 2, all: 3 });
    const t2 = computeReviewTotals(files, {
      'legacy-src/a.ts-0': 'accepted',
      'legacy-src/a.ts-1': 'rejected',
      'legacy-src/b.ts-0': 'accepted',
    });
    assert.deepEqual(t2, { add: 3, del: 1, accepted: 2, rejected: 1, pending: 0, all: 3 });
  });

  it('gate passes only when all five gates satisfied', () => {
    assert.equal(resolveFullMergeGate(baseGate).canMerge, true);
  });

  it('gate 1: delivery merged/dropped blocks', () => {
    assert.equal(resolveFullMergeGate({ ...baseGate, delivery: 'merged' }).reason, '已合入 main');
    assert.equal(resolveFullMergeGate({ ...baseGate, delivery: 'dropped' }).reason, '已放弃这次交付');
  });

  it('gate 2: plan status blocks with honest reason', () => {
    assert.equal(resolveFullMergeGate({ ...baseGate, planStatus: 'running' }).canMerge, false);
    assert.equal(resolveFullMergeGate({ ...baseGate, planStatus: 'awaiting_approval' }).reason, '计划待你批准');
    assert.equal(resolveFullMergeGate({ ...baseGate, planStatus: 'failed' }).canMerge, false);
  });

  it('gate 3: conflict blocks; unknown/unsupported readiness never claims no-conflict', () => {
    // M5 ②（07 §11.1 #6）：gate 原因带上冲突文件与 main 前进数，与收件箱 / 证据台同源。
    assert.equal(
      resolveFullMergeGate({ ...baseGate, conflictFiles: ['src/a.ts'] }).reason,
      '与 main 有冲突（src/a.ts），先解冲突',
    );
    assert.equal(
      resolveFullMergeGate({ ...baseGate, conflictFiles: ['src/a.ts'], mainAhead: 2 }).reason,
      '与 main 有冲突（src/a.ts），main 已前进 2 个 commit，先解冲突',
    );
    assert.equal(resolveFullMergeGate({ ...baseGate, readinessKnown: false }).canMerge, false);
    assert.equal(resolveFullMergeGate({ ...baseGate, conflictCheckSupported: false }).canMerge, false);
    // 反向：冲突解决后放行
    assert.equal(resolveFullMergeGate({ ...baseGate, conflictFiles: [] }).canMerge, true);
  });

  it('gate 4: pending hunks block; all decided passes', () => {
    const pending = { ...baseGate, totals: { ...baseGate.totals, pending: 2, accepted: 1 } };
    assert.match(resolveFullMergeGate(pending).reason ?? '', /2 个 hunk 未决定/);
    assert.equal(resolveFullMergeGate(baseGate).canMerge, true);
  });

  it('gate 5: verify failure blocks unless override; bulk accept needs ack', () => {
    const fail = { ...baseGate, verifyFailedCount: 1 };
    assert.match(resolveFullMergeGate(fail).reason ?? '', /1 个子任务验证失败/);
    assert.equal(resolveFullMergeGate({ ...fail, forceMerge: true }).canMerge, true);
    const bulk = { ...baseGate, bulkAccepted: true };
    assert.match(resolveFullMergeGate(bulk).reason ?? '', /批量接受/);
    assert.equal(resolveFullMergeGate({ ...bulk, bulkAck: true }).canMerge, true);
  });

  it('empty plan diff blocks merge', () => {
    const empty = { ...baseGate, totals: { add: 0, del: 0, accepted: 0, rejected: 0, pending: 0, all: 0 } };
    assert.equal(resolveFullMergeGate(empty).reason, '计划没有文件改动');
  });

  it('truncated diff blocks merge (P2-5 honest completeness)', () => {
    assert.equal(resolveFullMergeGate({ ...baseGate, truncated: true }).reason, '变更内容被截断，无法完整审阅');
    assert.equal(resolveFullMergeGate({ ...baseGate, truncated: false }).canMerge, true);
  });

  it('countVerifyFailures: latest failed run on non-merged subtask counts', () => {
    const subtasks = [
      { id: 'st_ok', status: 'merged' },
      { id: 'st_fail', status: 'cancelled' },
      { id: 'st_fixed', status: 'failed' },
    ];
    const runs = [
      { subtaskId: 'st_ok', verifyExitCode: 0, startedAt: '2026-01-01T00:00:00Z' },
      { subtaskId: 'st_fail', verifyExitCode: 1, startedAt: '2026-01-01T00:00:00Z' },
      { subtaskId: 'st_fixed', verifyExitCode: 1, startedAt: '2026-01-01T00:00:00Z' },
      { subtaskId: 'st_fixed', verifyExitCode: 0, startedAt: '2026-01-02T00:00:00Z' },
    ];
    // st_fail(cancelled, exit1) counts; st_fixed latest exit0 does not
    assert.equal(countVerifyFailures(subtasks, runs), 1);
  });
});