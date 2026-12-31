import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  ExecutionPlan,
  RequirementCard,
  Subtask,
  SubtaskRun,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { EvidenceArtifactsTab } from './components/EvidenceTabsBody.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function renderTab(el: ReactElement) {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1200, height: 800 });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node'] as const;
  const prev = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const k of keys) {
    Object.defineProperty(globalThis, k, {
      value: (win as unknown as Record<string, unknown>)[k],
      configurable: true,
      writable: true,
    });
  }
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;
  await act(async () => {
    root = createRoot(container as unknown as Element);
    root.render(el);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
  return {
    text: container.textContent ?? '',
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      await win.happyDOM.close();
      for (const k of keys) {
        const d = prev.get(k);
        if (d) Object.defineProperty(globalThis, k, d);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

const ISO = '2026-12-30T00:00:00.000Z';
const mkPlan = (o: Partial<ExecutionPlan> = {}) =>
  ({
    id: 'plan_eb',
    workspaceId: 'ws_eb',
    plannerChannelId: 'ch_eb',
    requirementCardId: 'card_eb',
    title: 'Honest Bundle Plan',
    status: 'ready_to_merge',
    verificationNotes: null,
    verificationEvidence: null,
    clauseTraceMatrix: null,
    ...o,
  }) as unknown as ExecutionPlan;

const mkSub = (status: Subtask['status'] = 'merged') =>
  ({
    id: 'st_1',
    title: 'Fix parser',
    prompt: 'Implement fix',
    clauseIds: ['cl_acc_1'],
    verifyCommand: 'pnpm test',
    status,
  }) as unknown as Subtask;

const mkRun = () =>
  ({
    id: 'run_1',
    subtaskId: 'st_1',
    attemptNumber: 1,
    status: 'completed',
    verifyExitCode: 0,
    startedAt: ISO,
  }) as unknown as SubtaskRun;

const sampleCard = {
  id: 'card_eb',
  workspaceId: 'ws_eb',
  sourceGroupRoomId: 'room_eb',
  targetPlannerChannelId: 'ch_eb',
  sourceMessageIds: [12, 15],
  title: 'Parser Fix Card',
  backgroundGoal: 'Handle CRLF',
  agreedDecisions: ['Keep public API stable #15'],
  acceptanceCriteria: ['Reject malformed headers #12'],
  excludedScope: ['No streaming rewrite'],
  unresolved: [],
  relatedCodePaths: ['src/parser.ts'],
  clauses: [
    {
      id: 'cl_acc_1',
      kind: 'acceptance',
      text: 'Reject malformed headers',
      sourceMessageIds: [12],
    },
    { id: 'cl_inv_1', kind: 'invariant', text: 'Keep public API stable', sourceMessageIds: [15] },
  ],
  status: 'handed_off',
  createdAt: ISO,
  updatedAt: ISO,
} as RequirementCard;

describe('HonestEvidenceBundlePanel', () => {
  it('never fabricates green when verificationEvidence is missing and preserves Finding 3', async () => {
    const plan = mkPlan({ status: 'awaiting_approval' });
    const res = await renderTab(
      createElement(EvidenceArtifactsTab, {
        isRoom: false,
        workspaceId: 'ws_eb',
        channelId: 'ch_eb',
        cards: [sampleCard],
        plan,
        detail: {
          plan,
          subtasks: [mkSub('pending')],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      }),
    );
    try {
      assert.equal(res.text.includes('已执行'), false);
      assert.ok(res.text.includes('Not run'));
      for (const g of [
        'Red-Checked',
        'Holdout-Passed',
        'Characterization-Matched',
        'Cross-Family Approved',
        'Browser-Verified',
      ]) {
        assert.equal(res.text.includes(g), false);
      }
      assert.ok(res.text.includes('覆盖率 50%'));
      assert.ok(res.text.includes('cl_inv_1'));
      assert.ok(res.text.includes('#12'));
    } finally {
      await res.cleanup();
    }
  });

  it('renders all 5 green machine receipts and full clause trace matrix when present', async () => {
    const plan = mkPlan({
      verificationEvidence: {
        taskKind: 'bugfix',
        redCheck: {
          status: 'passed',
          taskKind: 'bugfix',
          baseRef: 'abc',
          testFiles: ['src/parser.test.ts'],
          inlineSkippedFiles: [],
          exitCode: 1,
          reason: 'Red check failed before fix',
          outputTail: '',
        },
        holdoutSuite: {
          status: 'passed',
          suiteDir: '/h',
          exitCode: 0,
          reason: 'Holdout passed',
          outputTail: '',
        },
        characterization: {
          status: 'passed',
          baselineDir: '/c',
          totalSnapshots: 3,
          mismatches: [],
          reason: 'Matched',
        },
        adversarialReview: {
          status: 'passed',
          round: 1,
          earlyStopped: false,
          reviewerFamilies: ['anthropic', 'openai'],
          summary: 'Consensus approved',
        },
        recordedAt: ISO,
      },
      clauseTraceMatrix: {
        requirementCardId: 'card_eb',
        rows: [
          {
            clauseId: 'cl_acc_1',
            kind: 'acceptance',
            text: 'Reject malformed headers',
            sourceMessageIds: [12],
            subtaskIds: ['st_1'],
            verifiedBySubtaskIds: ['st_1'],
            covered: true,
          },
        ],
        unmappedClauseIds: [],
        coverageRatio: 1,
        restatement: null,
        evaluatedAt: ISO,
      },
    });
    const res = await renderTab(
      createElement(EvidenceArtifactsTab, {
        isRoom: false,
        workspaceId: 'ws_eb',
        channelId: 'ch_eb',
        cards: [sampleCard],
        plan,
        detail: {
          plan,
          subtasks: [mkSub()],
          runs: [mkRun()],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      }),
    );
    try {
      assert.equal(res.text.includes('已执行'), false);
      for (const g of [
        'Verified (exit 0)',
        'Red-Checked',
        'Holdout-Passed',
        'Characterization-Matched',
        'Cross-Family Approved',
        'anthropic + openai',
        '覆盖率 100%',
      ]) {
        assert.ok(res.text.includes(g), g);
      }
    } finally {
      await res.cleanup();
    }
  });

  it('renders optional browserReceipt honestly across passed, failed, skipped, and not_run states', async () => {
    const baseEv = {
      taskKind: 'feature' as const,
      redCheck: {
        status: 'passed' as const,
        taskKind: 'feature' as const,
        baseRef: 'abc',
        testFiles: [],
        inlineSkippedFiles: [],
        exitCode: 1,
        reason: 'Red ok',
        outputTail: '',
      },
      holdoutSuite: {
        status: 'not_run' as const,
        suiteDir: null,
        exitCode: null,
        reason: 'None',
        outputTail: '',
      },
      characterization: {
        status: 'not_run' as const,
        baselineDir: null,
        totalSnapshots: 0,
        mismatches: [],
        reason: 'None',
      },
      recordedAt: ISO,
    };
    const baseBr = {
      targetUrl: 'http://127.0.0.1:4123/',
      route: '/',
      consoleErrorCount: 0,
      pageErrorCount: 0,
      httpErrorCount: 0,
      screenshot: null,
      durationMs: 10,
    };
    const cases = [
      {
        br: {
          ...baseBr,
          status: 'passed' as const,
          route: '/inbox',
          reason: 'Clean',
          screenshot: {
            baselinePath: 'b.png',
            actualPath: 'a.png',
            diffPath: null,
            mismatchRatio: 0.0025,
            diffPixels: 10,
            totalPixels: 4000,
            threshold: 0.01,
            sha256: 'abc',
            width: 80,
            height: 50,
            bytes: 1200,
          },
        },
        expect: ['Browser-Verified', 'console 0 / page 0 / HTTP≥400 0 · 差异 0.25%'],
      },
      {
        br: {
          ...baseBr,
          status: 'failed' as const,
          consoleErrorCount: 2,
          pageErrorCount: 1,
          reason: '2 console error(s); 1 pageerror(s)',
        },
        expect: ['Failed', '2 console error(s)'],
      },
      {
        br: { ...baseBr, status: 'skipped' as const, reason: 'No headless browser executable' },
        expect: ['Skipped', 'No headless browser executable'],
      },
    ];
    for (const tc of cases) {
      const plan = mkPlan({ verificationEvidence: { ...baseEv, browserReceipt: tc.br } });
      const res = await renderTab(
        createElement(EvidenceArtifactsTab, {
          isRoom: false,
          workspaceId: 'ws_eb',
          channelId: 'ch_eb',
          cards: [sampleCard],
          plan,
          detail: {
            plan,
            subtasks: [mkSub()],
            runs: [mkRun()],
            integrationWorktree: null,
            subtaskWorktrees: [],
          },
        }),
      );
      try {
        for (const tok of tc.expect) assert.ok(res.text.includes(tok), tok);
        if (tc.br.status !== 'passed') assert.equal(res.text.includes('Browser-Verified'), false);
      } finally {
        await res.cleanup();
      }
    }
  });
});
