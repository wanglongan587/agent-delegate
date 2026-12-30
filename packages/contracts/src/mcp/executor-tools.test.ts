import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as e from '../domain/enums.js';
import * as m from './index.js';

describe('Executor MCP Tools & PR-1B Contracts', () => {
  it('validates blocked_escalated enums and PR-1B schemas', () => {
    for (const s of [
      e.SUBTASK_STATUSES,
      e.MUTABLE_DAG_SUBTASK_STATUSES,
      e.CANCELLABLE_DAG_SUBTASK_STATUSES,
    ]) {
      assert.ok((s as readonly string[]).includes('blocked_escalated'));
    }
    assert.deepEqual(m.EXECUTOR_MCP_TOOL_NAMES, ['report_subtask_impediment', 'read_task_record']);
    assert.equal(m.ReadTaskRecordInputSchema.safeParse({ channelId: 'other' }).success, false);
    assert.equal(m.ReadTaskRecordInputSchema.safeParse({ messageId: 1 }).success, true);
    const impIn = { kind: 'missing_requirement', reason: 'Need', blockedPaths: ['a.ts'] };
    assert.equal(m.ReportSubtaskImpedimentInputSchema.parse(impIn).kind, 'missing_requirement');
    assert.equal(m.ReportSubtaskImpedimentInputSchema.safeParse({ reason: ' ' }).success, false);
    const impOut = {
      subtaskId: 's',
      planId: 'p',
      subtaskStatus: 'blocked_escalated',
      escalatedTo: 'inbox',
      permissionRequestId: 'pm',
      turnDirective: 'end_turn_and_await_resolution',
    };
    assert.equal(
      m.ReportSubtaskImpedimentOutputSchema.parse(impOut).subtaskStatus,
      'blocked_escalated',
    );
    assert.equal(
      m.InspectSubtaskInputSchema.parse({ subtaskId: 's', logOffsetLines: 9 }).logOffsetLines,
      9,
    );
    for (const k of ['logPath', 'logTotalLines', 'logHasMore'] as const)
      assert.ok(k in m.InspectSubtaskOutputSchema.shape);
    const deliv = { summary: 'D', verificationNotes: 'P', integrationVerifyCommand: 'pnpm check' };
    assert.equal(
      m.SubmitFinalDeliveryInputSchema.parse(deliv).integrationVerifyCommand,
      'pnpm check',
    );
  });
});
