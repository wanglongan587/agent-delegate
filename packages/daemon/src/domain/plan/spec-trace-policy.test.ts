import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as C from '@agent-delegate/contracts';
import * as P from './spec-trace-policy.js';

const TS = '2026-12-30T00:00:00.000Z';
const card = (inv: string[], acc: string[], exc: string[]) =>
  ({
    id: 'c1',
    sourceMessageIds: [1, 3],
    agreedDecisions: inv,
    acceptanceCriteria: acc,
    excludedScope: exc,
  }) as unknown as C.RequirementCard;
const sub = (id: string, title: string, o: Partial<C.Subtask> = {}) =>
  ({
    id,
    title,
    prompt: '',
    clauseIds: [],
    verifyCommand: null,
    status: 'pending',
    ...o,
  }) as unknown as C.Subtask;
const run = (
  subtaskId: string,
  attemptNumber: number,
  verifyExitCode: number,
  status: C.SubtaskRun['status'],
) => ({ subtaskId, attemptNumber, verifyExitCode, status }) as unknown as C.SubtaskRun;
const fmt = (l: C.RequirementClause[]) =>
  l.map((c) => `${c.id}|${c.kind}|${c.sourceMessageIds}`).join(';');
const ev = (c: C.RequirementCard | null, subtasks: C.Subtask[] = [], runs: C.SubtaskRun[] = []) =>
  P.evaluateClauseTraceMatrix({ card: c, subtasks, runs, evaluatedAt: TS });
const dec = (decisionKey: string, title: string, o: Partial<C.DeliberateDecision> = {}) =>
  ({
    decisionKey,
    title,
    rationale: '',
    rejectedAlternatives: [],
    sourceMessageIds: [],
    status: 'active',
    ...o,
  }) as unknown as C.DeliberateDecision;

describe('spec-trace-policy', () => {
  it('extracts #msgId tags and builds deterministic clauses', () => {
    assert.deepEqual(P.extractClauseMessageIds('Hold [#12, #4, #12, #0]', [1, 2]), [12, 4]);
    assert.deepEqual(P.extractClauseMessageIds('Ref (#7) and #9', [1]), [7, 9]);
    assert.deepEqual(P.extractClauseMessageIds('No tag', [5, 5, -1, 0, 8]), [5, 8]);
    const c1 = P.buildRequirementClauses({
      acceptanceCriteria: ['Return 400 [#3]', ' '],
      agreedDecisions: ['Keep pure'],
      excludedScope: ['No CLI'],
      defaultMessageIds: [1, 2],
    });
    assert.equal(fmt(c1), 'cl_acc_1|acceptance|3;cl_inv_1|invariant|1,2;cl_exc_1|excluded|1,2');
    const c2 = P.buildRequirementClauses({
      agreedDecisions: [],
      excludedScope: [],
      defaultMessageIds: [6],
      clauses: [
        { id: 'cl_acc_1', kind: 'acceptance', text: 'A', sourceMessageIds: [] },
        { id: 'cl_acc_1', kind: 'invariant', text: 'B (#9)', sourceMessageIds: [] },
        { id: 'cl_exc_x', kind: 'excluded', text: ' ', sourceMessageIds: [] },
        { id: 'cl_exc_1', kind: 'excluded', text: 'C', sourceMessageIds: [4] },
      ],
    });
    assert.equal(fmt(c2), 'cl_acc_1|acceptance|6;cl_inv_1|invariant|9;cl_exc_1|excluded|4');
    const mkc = (id: string, text: string, m: number[]) =>
      ({ id, kind: 'acceptance', text, sourceMessageIds: m }) as const;
    const c3 = P.buildRequirementClauses({
      agreedDecisions: [],
      excludedScope: [],
      defaultMessageIds: [1],
      clauses: [mkc('cl_acc_2', 'D', [10]), mkc('', 'E', [11]), mkc('cl_acc_2', 'F', [12])],
    });
    assert.equal(fmt(c3), 'cl_acc_2|acceptance|10;cl_acc_1|acceptance|11;cl_acc_3|acceptance|12');
  });

  it('evaluates clause trace matrix across null, empty, matched, and unmapped cases', () => {
    assert.equal(ev(null), null);
    const empty = P.evaluateClauseTraceMatrix({ card: card([], [], []), subtasks: [], runs: [] });
    assert.ok(empty?.evaluatedAt && empty.coverageRatio === 1);
    assert.equal(empty.restatement?.mechanicalOracle, '人工复核 + 现有测试套件');
    assert.deepEqual(empty.restatement?.acceptanceCriteria, []);
    const m = ev(
      card(['Keep parser pure [#2]', 'abcd'], ['Return 400 [#3]'], ['No telemetry']),
      [
        sub('s1', 'Sub', {
          clauseIds: ['cl_acc_1'],
          status: 'merged',
          verifyCommand: ' pnpm test ',
        }),
        sub('s2', 'Keep parser pure', { status: 'awaiting_review', verifyCommand: '  ' }),
        sub('s3', 'abcd', { prompt: 'check', status: 'running', verifyCommand: 'pnpm lint' }),
        sub('s_norun', 'Sub', { prompt: 'cl_inv_2 check' }),
      ],
      [run('s2', 2, 0, 'completed'), run('s2', 1, 1, 'failed'), run('s3', 1, 0, 'failed')],
    );
    assert.equal(m?.coverageRatio, 1);
    assert.equal(m?.evaluatedAt, TS);
    assert.deepEqual(m?.unmappedClauseIds, []);
    assert.equal(
      m?.rows.map((r) => `${r.subtaskIds.join()}=>${r.verifiedBySubtaskIds.join()}`).join(';'),
      's1=>s1;s2=>s2;s3,s_norun=>',
    );
    assert.deepEqual(m?.restatement, {
      coreInvariants: ['Keep parser pure [#2]', 'abcd'],
      acceptanceCriteria: ['Return 400 [#3]'],
      excludedScope: ['No telemetry'],
      mechanicalOracle: 'pnpm test && pnpm lint',
    });
    const u = ev(card(['abc'], ['Handle timeout cleanly'], []), [
      sub('s4', 'abc', { prompt: 'Edit docs', clauseIds: ['cl_other'] }),
    ]);
    assert.equal(u?.coverageRatio, 0);
    assert.deepEqual(u?.unmappedClauseIds, ['cl_acc_1', 'cl_inv_1']);
    const acc10 = Array.from({ length: 10 }, (_, i) => `Unique Criterion ${i + 1}`);
    const b = ev(card([], acc10, []), [
      sub('st_10', 'S10', { prompt: 'Covers cl_acc_10 only & xcl_acc_1', status: 'merged' }),
      sub('st_2', 'CL_ACC_2', { prompt: 'cl_acc_2.done', status: 'merged' }),
    ]);
    assert.equal(b?.rows[0]?.covered, false);
    assert.deepEqual(b?.rows[0]?.subtaskIds, []);
    assert.deepEqual(b?.rows[0]?.verifiedBySubtaskIds, []);
    assert.deepEqual(b?.rows[1]?.subtaskIds, ['st_2']);
    assert.deepEqual(b?.rows[9]?.verifiedBySubtaskIds, ['st_10']);
    assert.equal(b?.unmappedClauseIds.includes('cl_acc_1'), true);
    assert.equal(b?.unmappedClauseIds.includes('cl_acc_10'), false);
  });

  it('formats active deliberate decisions block and decision keys', () => {
    assert.equal(P.formatDeliberateDecisionsPromptBlock(undefined), '');
    const d0 = dec('old', 'Old', { status: 'superseded' });
    assert.equal(P.formatDeliberateDecisionsPromptBlock([d0]), '');
    const d1 = dec('pure', 'Keep pure', {
      rationale: '  No I/O  ',
      rejectedAlternatives: ['Cache', 'Temp'],
      sourceMessageIds: [2, 5],
    });
    const block = P.formatDeliberateDecisionsPromptBlock([
      d0,
      d1,
      dec('min', 'Minimal', { rationale: '   ' }),
    ]);
    assert.deepEqual(block.split('\n'), [
      '### Deliberate Decisions (Do Not Reverse)',
      '- [pure] Keep pure | Rationale: No I/O | Excluded alternatives: Cache; Temp | Refs: #2, #5',
      '- [min] Minimal',
    ]);
    assert.equal(
      P.buildDeliberateDecisionKey('card_inv', ' Keep pure '),
      P.buildDeliberateDecisionKey('card_inv', 'Keep pure'),
    );
    assert.match(P.buildDeliberateDecisionKey('card_inv', 'Keep pure'), /^card_inv_[0-9a-f]{10}$/);
  });
});
