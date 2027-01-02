import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  DiffFileEntry,
  ExecutionPlan,
  PlanDetailResponse,
  PlanReviewStateResponse,
  Subtask,
  SubtaskRun,
  WorkspaceLesson,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import {
  deriveBrief,
  deriveBroMorningBrief,
  EMPTY_INBOX_MODEL,
} from '../../shared/lib/inbox-model.js';
import { AwayLandingBanner } from './AwayLandingBanner.js';
import { useInboxStore } from './inbox-store.js';
import { WorkspaceLessonsSection } from '../../features/roster-library/WorkspaceLessonsSection.js';
import { createTestDaemonClient } from '../../shared/api/test-daemon-client.js';
import { setSharedApiClient, useAppStore } from '../../shared/state/app-store.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function renderEl(el: ReactElement) {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1200, height: 800 });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'Node',
    'MouseEvent',
    'Event',
  ] as const;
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
    container: container as unknown as HTMLElement,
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

const ISO = '2026-12-30T10:00:00.000Z';
const mkPlan = (id: string, status: ExecutionPlan['status']) =>
  ({
    id,
    workspaceId: 'ws_1',
    plannerChannelId: `ch_${id}`,
    title: `Plan ${id}`,
    status,
    verificationEvidence: null,
  }) as unknown as ExecutionPlan;
const mkSub = (id: string, status: Subtask['status'] = 'merged') =>
  ({ id, verifyCommand: 'pnpm test', status, latestReviewFeedback: null }) as unknown as Subtask;
const mkRun = (id: string, subtaskId: string) =>
  ({
    id,
    subtaskId,
    attemptNumber: 1,
    status: 'completed',
    verifyExitCode: 0,
    startedAt: ISO,
  }) as unknown as SubtaskRun;
const mkDiff = (filePath: string, additions: number, deletions = 0) =>
  ({ filePath, additions, deletions, hunks: [] }) as unknown as DiffFileEntry;
const mkLesson = (id: string, title: string) =>
  ({
    id,
    workspaceId: 'ws_1',
    title,
    distinctDays: ['2026-12-27', '2026-12-28', '2026-12-29'],
    observationCount: 3,
    status: 'promotion_ready',
  }) as unknown as WorkspaceLesson;

describe('/bro morning briefing', () => {
  it('collapses green subtasks and filters terminal plans from exceptions', () => {
    const green = mkPlan('green_done', 'merged');
    const cancelled = mkPlan('old_cancel', 'cancelled');
    const active = mkPlan('risk_active', 'ready_to_merge');
    const planDetails: Record<string, PlanDetailResponse> = {
      green_done: {
        plan: green,
        subtasks: [mkSub('s1'), mkSub('s2')],
        runs: [mkRun('r1', 's1'), mkRun('r2', 's2')],
        integrationWorktree: null,
        subtaskWorktrees: [],
      },
      old_cancel: {
        plan: cancelled,
        subtasks: [mkSub('s3', 'pending')],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: [],
      },
      risk_active: {
        plan: active,
        subtasks: [mkSub('s4', 'pending')],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: [],
      },
    };
    const mkRev = (
      planId: string,
      category: 'ci_workflow' | 'dependency_manifest',
    ): PlanReviewStateResponse => ({
      planId,
      decisions: [],
      bulkAccepted: false,
      mergeReadiness: null,
      highRiskFuse: {
        triggered: true,
        fingerprint: `fp_${planId}`,
        hits: [{ category, filePath: 'package.json', detail: 'hit' }],
        inspectedFilesCount: 1,
      },
    });
    const bro = deriveBroMorningBrief({
      plans: [green, cancelled, active],
      planDetails,
      reviewByPlanId: {
        old_cancel: mkRev('old_cancel', 'ci_workflow'),
        risk_active: mkRev('risk_active', 'dependency_manifest'),
      },
      diffFilesByPlanId: {
        old_cancel: [mkDiff('a.ts', 600)],
        risk_active: [mkDiff('b.ts', 450, 10)],
      },
      adversarialConflictPlanIds: ['risk_active', 'old_cancel'],
      lessonsByWorkspaceId: { ws_1: [mkLesson('les_1', 'Scrub GIT_DIR')] },
    });
    assert.ok(bro !== null);
    assert.equal(bro.collapsedGreenSubtaskCount, 2);
    assert.deepEqual(
      bro.highRiskFuses.map((x) => x.planId),
      ['risk_active'],
    );
    assert.deepEqual(
      bro.crossFamilyDisagreements.map((x) => x.planId),
      ['risk_active'],
    );
    assert.deepEqual(
      bro.highNetChurn.map((x) => ({ planId: x.planId, netChurn: x.netChurn })),
      [{ planId: 'risk_active', netChurn: 440 }],
    );
    assert.deepEqual(
      bro.notRunItems.map((x) => x.planId),
      ['risk_active'],
    );
    assert.equal(bro.seen3xLessons.length, 1);
    assert.equal(bro.seen3xLessons[0]?.distinctDaysCount, 3);
  });

  it('preserves <30m and idle null thresholds while surfacing bro after 30m away', () => {
    const awaySince = '2026-12-30T09:00:00.000Z';
    assert.equal(
      deriveBrief({ now: '2026-12-30T09:20:00.000Z', awaySince, model: EMPTY_INBOX_MODEL }),
      null,
    );
    assert.equal(
      deriveBrief({ now: '2026-12-30T09:40:00.000Z', awaySince, model: EMPTY_INBOX_MODEL }),
      null,
    );
    const brief = deriveBrief({
      now: '2026-12-30T09:40:00.000Z',
      awaySince,
      model: EMPTY_INBOX_MODEL,
      lessonsByWorkspaceId: { ws_1: [mkLesson('les_2', 'Keep wait timers refd')] },
    });
    assert.equal(brief?.bro?.seen3xLessons.length, 1);
  });

  it('renders /bro pills in AwayLandingBanner with Seen 3x action', async () => {
    useInboxStore.getState().reset();
    useInboxStore.setState({
      awayBannerOpen: true,
      brief: {
        awayMinutes: 45,
        deliveredCount: 0,
        waitingCount: 0,
        stalledCount: 0,
        lines: [],
        bro: {
          collapsedGreenSubtaskCount: 3,
          highRiskFuses: [],
          crossFamilyDisagreements: [],
          highNetChurn: [],
          notRunItems: [],
          seen3xLessons: [
            {
              lessonId: 'les_ui',
              workspaceId: 'ws_ui',
              title: 'Scrub GIT_DIR',
              distinctDaysCount: 3,
              observationCount: 3,
            },
          ],
        },
      },
    });
    const dom = await renderEl(createElement(AwayLandingBanner));
    try {
      assert.ok(dom.text.includes('已折叠 3 个全绿常规子任务'));
      assert.ok(dom.text.includes('Seen 3x (3天/3次)：Scrub GIT_DIR'));
      const openBtn = dom.container.querySelector('[data-act="bro-open-lessons"]');
      assert.ok(openBtn !== null);

      // UX-01: clicking 去规则页晋升 navigates directly to assets -> lessons tab
      await act(async () => {
        openBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }));
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      assert.equal(useAppStore.getState().activeView, 'assets');
      assert.equal(useAppStore.getState().assetsInitialTab, 'lessons');
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_ui');
    } finally {
      await dom.cleanup();
      useAppStore.getState().reset();
    }
  });

  it('UX-01: WorkspaceLessonsSection displays Seen 3x lessons and supports harden & dismiss actions', async () => {
    let currentStatus: WorkspaceLesson['status'] = 'promotion_ready';
    const baseLesson: WorkspaceLesson = {
      id: 'les_ux01',
      workspaceId: 'ws_ux01',
      patternKey: 'subtask_failure:missing_env_guard',
      title: 'Scrub GIT_DIR before nested git',
      category: 'git_safety',
      ruleSummary: '子进程执行 git 前必须清理 GIT_DIR/GIT_WORK_TREE',
      rootCause: '嵌套 git 命令继承了外层环境变量',
      suggestedCheckScript: 'node scripts/check-git-env.mjs',
      howToFix: '调用 scrubGitEnv(process.env)',
      distinctDays: ['2026-12-27', '2026-12-28', '2026-12-29'],
      observationCount: 4,
      status: currentStatus,
      samples: [],
      promotedAt: ISO,
      hardenedAt: null,
      createdAt: ISO,
      updatedAt: ISO,
    };
    const statusUpdates: string[] = [];
    const api = createTestDaemonClient({
      listWorkspaceLessons: async (workspaceId) => ({
        workspaceId,
        lessons: [{ ...baseLesson, status: currentStatus }],
        counts: {
          observed: 0,
          promotionReady: currentStatus === 'promotion_ready' ? 1 : 0,
          hardened: currentStatus === 'hardened' ? 1 : 0,
          dismissed: currentStatus === 'dismissed' ? 1 : 0,
        },
      }),
      updateWorkspaceLessonStatus: async (_wsId, lessonId, body) => {
        statusUpdates.push(`${lessonId}:${body.status}`);
        currentStatus = body.status;
        return { lesson: { ...baseLesson, status: currentStatus } };
      },
    });
    setSharedApiClient(api);
    const dom = await renderEl(createElement(WorkspaceLessonsSection, { workspaceId: 'ws_ux01' }));
    try {
      assert.match(dom.container.textContent ?? '', /Seen 3x 待晋升/);
      assert.match(dom.container.textContent ?? '', /跨 3 天 \/ 共 4 次/);
      assert.match(dom.container.textContent ?? '', /node scripts\/check-git-env\.mjs/);
      assert.match(dom.container.textContent ?? '', /scrubGitEnv/);

      const hardenBtn = dom.container.querySelector('[data-act="lesson-harden"]');
      assert.ok(hardenBtn !== null);
      await act(async () => {
        hardenBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }));
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      assert.deepEqual(statusUpdates, ['les_ux01:hardened']);
      assert.match(dom.container.textContent ?? '', /已硬化/);

      const reopenBtn = dom.container.querySelector('[data-act="lesson-reopen"]');
      assert.ok(reopenBtn !== null);
      await act(async () => {
        reopenBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }));
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      const dismissBtn = dom.container.querySelector('[data-act="lesson-dismiss"]');
      assert.ok(dismissBtn !== null);
      await act(async () => {
        dismissBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }));
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      assert.deepEqual(statusUpdates, [
        'les_ux01:hardened',
        'les_ux01:promotion_ready',
        'les_ux01:dismissed',
      ]);
      assert.match(dom.container.textContent ?? '', /已忽略/);
    } finally {
      await dom.cleanup();
      setSharedApiClient(null);
      useAppStore.getState().reset();
    }
  });
});
