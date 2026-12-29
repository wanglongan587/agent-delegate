import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EXECUTION_PLAN_STATUSES,
  PROCESS_RUN_STATUSES,
  SUBTASK_RUN_STATUSES,
  SUBTASK_STATUSES,
} from '@agent-delegate/contracts';
import {
  STATUS_DICT,
  planStatusWord,
  runStatusWord,
  subtaskRunStatusWord,
  subtaskStatusWord,
} from './status-dict.js';
import { resolvePlanMergeGate } from './diff-scope.js';

describe('status dictionary (07 §5.5 / §8.2 #8 · M0 状态中文化)', () => {
  it('keeps the prototype STATUS dictionary verbatim as the single source', () => {
    assert.deepEqual(Object.keys(STATUS_DICT), [
      'running',
      'done',
      'needs_you',
      'await_approval',
      'ready_to_merge',
      'merged',
      'failed',
      'conflict',
      'stalled',
      'revising',
    ]);
    assert.equal(STATUS_DICT.ready_to_merge.word, '待你验收');
    assert.equal(STATUS_DICT.ready_to_merge.todo, '看过改动才能合入');
    assert.equal(STATUS_DICT.merged.word, '已合入');
    assert.equal(STATUS_DICT.await_approval.word, '待你批准');
    assert.equal(STATUS_DICT.failed.word, '验证失败');
    assert.equal(STATUS_DICT.conflict.word, '有冲突');
    assert.equal(STATUS_DICT.stalled.word, '无进展');
    assert.equal(STATUS_DICT.revising.word, '计划需修订');
  });

  it('maps every plan status to Chinese (no raw enum may reach the DOM)', () => {
    for (const status of EXECUTION_PLAN_STATUSES) {
      const word = planStatusWord(status);
      assert.ok(word.length > 0, status);
      assert.ok(!/[a-z_]/i.test(word), `${status} -> ${word}`);
    }
    assert.equal(planStatusWord('ready_to_merge'), '待你验收');
    assert.equal(planStatusWord('awaiting_approval'), '待你批准');
    assert.equal(planStatusWord('merged'), '已合入');
    assert.equal(planStatusWord('running'), '进行中');
    assert.equal(planStatusWord('failed'), '验证失败');
  });

  it('maps every subtask status to Chinese', () => {
    for (const status of SUBTASK_STATUSES) {
      const word = subtaskStatusWord(status);
      assert.ok(word.length > 0, status);
      assert.ok(!/[a-z_]/i.test(word), `${status} -> ${word}`);
    }
    assert.equal(subtaskStatusWord('merge_conflict'), '有冲突');
    assert.equal(subtaskStatusWord('merged'), '已完成');
    assert.equal(subtaskStatusWord('rate_limited'), '限流等待');
    assert.ok((SUBTASK_STATUSES as readonly string[]).includes('blocked_escalated'));
    assert.equal(
      subtaskStatusWord('blocked_escalated' as (typeof SUBTASK_STATUSES)[number]),
      '已阻塞上报',
    );
  });

  it('maps every process run status to Chinese', () => {
    for (const status of PROCESS_RUN_STATUSES) {
      const word = runStatusWord(status);
      assert.ok(word.length > 0, status);
      assert.ok(!/[a-z_]/i.test(word), `${status} -> ${word}`);
    }
    assert.equal(runStatusWord('timed_out'), '已超时');
  });

  it('maps every subtask run status to Chinese', () => {
    for (const status of SUBTASK_RUN_STATUSES) {
      const word = subtaskRunStatusWord(status);
      assert.ok(word.length > 0, status);
      assert.ok(!/[a-z_]/i.test(word), `${status} -> ${word}`);
    }
    assert.equal(subtaskRunStatusWord('aborted'), '已中止');
  });
});

describe('plan merge gate (07 §5.3 的 M0 最小子集：计划状态 gate)', () => {
  it('opens only at ready_to_merge with actual file changes', () => {
    assert.deepEqual(resolvePlanMergeGate('ready_to_merge', 2), { canMerge: true, reason: null });
    assert.equal(resolvePlanMergeGate('ready_to_merge', 0).canMerge, false);
  });

  it('closes with an honest reason for every other plan status', () => {
    const cases = [
      'draft',
      'awaiting_approval',
      'running',
      'paused',
      'merged',
      'failed',
      'cancelled',
    ] as const;
    for (const status of cases) {
      const gate = resolvePlanMergeGate(status, 3);
      assert.equal(gate.canMerge, false, status);
      assert.ok(gate.reason !== null && gate.reason.length > 0, status);
      // main 是分支名（设计措辞「合入 main」），其余不得出现英文标识符
      assert.ok(
        !/[a-z_]/i.test((gate.reason ?? '').replace(/\bmain\b/g, '')),
        `${status} reason must be Chinese`,
      );
    }
    assert.equal(resolvePlanMergeGate('merged', 3).reason, '已合入 main');
  });

  it('keeps legacy behavior for channels without a plan', () => {
    assert.deepEqual(resolvePlanMergeGate(null, 1), { canMerge: true, reason: null });
    assert.equal(resolvePlanMergeGate(null, 0).canMerge, false);
  });
});
