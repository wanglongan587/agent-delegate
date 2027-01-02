// M2 收件箱与在场 · 纯推导断言（07 §4 S1 / §5.2 / §5.5 / §6 / §11.1 #9 / #12 / #14）。
// 只测「真实状态 → 用户看到的卡」这条推导链：不查数据源形状，查推导结果。
// 裁决落点（M2-WORKNOTES §5）：D1=A 无「计划需修订」；D2=A 无进展由持久化事件推导；
// D3=A 越界已放行只对 pi；D4=A 「为什么被拦」只在可计算时出现。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
  Subtask,
  SubtaskRun,
} from '@agent-delegate/contracts';
import { INBOX_KINDS, INBOX_KIND_SPECS, INBOX_PROMISES } from './inbox-kinds.js';
import {
  deriveBrief,
  deriveInbox,
  isStalled,
  STALLED_THRESHOLD_MS,
  type ActiveRunFact,
  type InboxModelInput,
} from './inbox-model.js';

const NOW = '2026-05-01T12:00:00.000Z';
const MIN = 60_000;

function isoMinus(minutes: number): string {
  return new Date(Date.parse(NOW) - minutes * MIN).toISOString();
}

function makeChannel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: 'ch_1',
    workspaceId: 'ws_1',
    title: '登录跳转修复',
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    createdAt: isoMinus(600),
    updatedAt: isoMinus(10),
    type: 'planner',
    plannerAgentId: 'agent_planner',
    activePlanId: null,
    ...overrides,
  } as Channel;
}

function makePlan(overrides: Partial<ExecutionPlan> = {}): ExecutionPlan {
  return {
    id: 'plan_1',
    workspaceId: 'ws_1',
    plannerChannelId: 'ch_1',
    requirementCardId: null,
    plannerAgentId: 'agent_planner',
    title: '归一化重构',
    summary: '把行尾归一化收敛到 parser。',
    status: 'awaiting_approval',
    targetBranch: null,
    baseRef: null,
    baselineMode: null,
    dirtySnapshotCommit: null,
    integrationBranch: null,
    integrationWorktreePath: null,
    deliverySummary: null,
    verificationNotes: null,
    approvedAt: null,
    mergedAt: null,
    createdAt: isoMinus(30),
    updatedAt: isoMinus(5),
    ...overrides,
  } as ExecutionPlan;
}

function makeSubtask(overrides: Partial<Subtask> = {}): Subtask {
  return {
    id: 'st_1',
    planId: 'plan_1',
    title: '改 a.ts',
    prompt: '改 a',
    dependsOn: [],
    assigneeRosterId: 'agent_worker',
    ephemeralSpec: null,
    allowPaths: ['src/a.ts'],
    verifyCommand: 'node -e "process.exit(0)"',
    optional: false,
    status: 'pending',
    baseCommit: null,
    subtaskBranch: null,
    subtaskWorktreePath: null,
    cliSessionId: null,
    sandboxPath: null,
    latestSummary: null,
    latestReviewFeedback: null,
    mergedCommit: null,
    createdAt: isoMinus(30),
    updatedAt: isoMinus(30),
    ...overrides,
  } as Subtask;
}

function makeRun(overrides: Partial<SubtaskRun> = {}): SubtaskRun {
  return {
    id: 'run_1',
    subtaskId: 'st_1',
    processRunId: null,
    attemptNumber: 1,
    adapterId: 'codex',
    cliSessionId: null,
    status: 'completed',
    summary: null,
    verifyExitCode: 0,
    verifyOutputTail: null,
    outOfScopePaths: [],
    reviewerFeedback: null,
    failureReason: null,
    errorMessage: null,
    startedAt: isoMinus(40),
    finishedAt: isoMinus(20),
    ...overrides,
  } as SubtaskRun;
}

function makeDetail(
  plan: ExecutionPlan,
  subtasks: readonly Subtask[],
  runs: readonly SubtaskRun[],
): PlanDetailResponse {
  return {
    plan,
    subtasks: [...subtasks],
    runs: [...runs],
    integrationWorktree: null,
    subtaskWorktrees: [],
  };
}

function makePerm(overrides: Partial<PermissionRequestRecord> = {}): PermissionRequestRecord {
  return {
    requestId: 'req_1',
    runId: 'driver_1',
    sessionId: 'sess_1',
    adapterId: 'claude-code',
    workspaceId: 'ws_1',
    channelId: 'ch_1',
    subtaskId: 'st_1',
    agentId: 'agent_worker',
    toolName: 'Bash',
    category: 'bash',
    description: '执行 git push origin main',
    targetPaths: ['src/other.ts'],
    command: 'git push origin main',
    status: 'pending',
    decision: null,
    createdAt: isoMinus(3),
    resolvedAt: null,
    ...overrides,
  } as PermissionRequestRecord;
}

function makeAgent(overrides: Partial<RosterAgent> = {}): RosterAgent {
  return {
    id: 'agent_worker',
    displayName: 'Codex 执行者',
    avatar: null,
    monogram: 'CX',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: '',
    adapterId: 'codex',
    model: null,
    reasoningEffort: null,
    personaPrompt: '',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: false,
    enabled: true,
    createdAt: isoMinus(1000),
    updatedAt: isoMinus(1000),
    ...overrides,
  } as RosterAgent;
}

function makeFile(
  path: string,
  add: number,
  del: number,
  hunkKey = `legacy-${path}-0`,
): DiffFileEntry {
  return {
    filePath: path,
    status: 'modified',
    oldPath: null,
    additions: add,
    deletions: del,
    isBinary: false,
    tooLarge: false,
    skippedReason: null,
    hunks: [
      {
        hunkKey,
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        header: '@@ -1,1 +1,1 @@',
        decision: null,
        lines: [
          ...Array.from({ length: del }, () => ({
            kind: 'remove' as const,
            oldLineNo: 1,
            newLineNo: null,
            content: 'old',
          })),
          ...Array.from({ length: add }, () => ({
            kind: 'add' as const,
            oldLineNo: null,
            newLineNo: 1,
            content: 'new',
          })),
        ],
      },
    ],
    fileDecision: null,
  };
}

function makeReview(overrides: Partial<PlanReviewStateResponse> = {}): PlanReviewStateResponse {
  return {
    planId: 'plan_1',
    decisions: [],
    bulkAccepted: false,
    mergeReadiness: {
      mainAhead: 0,
      conflictFiles: [],
      conflictCheckSupported: true,
      checkedAt: isoMinus(1),
    },
    ...overrides,
  };
}

function makeActiveRun(overrides: Partial<ActiveRunFact> = {}): ActiveRunFact {
  return {
    runId: 'driver_1',
    channelId: 'ch_1',
    adapterId: 'codex',
    status: 'running',
    startedAt: isoMinus(10),
    lastOutputAt: isoMinus(1),
    planId: 'plan_1',
    subtaskId: 'st_1',
    lastToolCategory: 'edit',
    lastToolTarget: 'src/a.ts',
    ...overrides,
  };
}

function baseInput(overrides: Partial<InboxModelInput> = {}): InboxModelInput {
  return {
    now: NOW,
    workspaces: [{ id: 'ws_1', name: 'repo', kind: 'git' }],
    channels: [makeChannel()],
    plans: [],
    planDetails: {},
    reviewByPlanId: {},
    diffFilesByPlanId: {},
    permissions: [],
    rosterAgents: [
      makeAgent(),
      makeAgent({ id: 'agent_planner', displayName: 'Main Planner', adapterId: 'claude-code' }),
    ],
    activeRuns: [],
    dismissed: [],
    ...overrides,
  };
}

describe('收件箱 kind 注册表（承诺枚举 === kind 集合）', () => {
  it('恰好 6 个 kind，且承诺与 kind 一一对应', () => {
    assert.deepEqual(
      [...INBOX_KINDS],
      ['permission', 'plan', 'delivery', 'conflict', 'stalled', 'escape'],
    );
    assert.equal(INBOX_PROMISES.length, INBOX_KINDS.length);
    assert.deepEqual(
      INBOX_PROMISES.map((p) => p.kind),
      [...INBOX_KINDS],
    );
    const texts = new Set(INBOX_PROMISES.map((p) => p.text));
    assert.equal(texts.size, INBOX_KINDS.length, '承诺文案不得重复');
    for (const kind of INBOX_KINDS) {
      assert.equal(INBOX_KIND_SPECS[kind].kind, kind);
      assert.ok(INBOX_PROMISES.find((p) => p.kind === kind)?.text.length ?? 0 > 0);
    }
  });

  it('「能不能不管」：权限/计划/交付/冲突阻塞；无进展/越界已放行可先不管', () => {
    assert.equal(INBOX_KIND_SPECS.permission.blocking, true);
    assert.equal(INBOX_KIND_SPECS.plan.blocking, true);
    assert.equal(INBOX_KIND_SPECS.delivery.blocking, true);
    assert.equal(INBOX_KIND_SPECS.conflict.blocking, true);
    assert.equal(INBOX_KIND_SPECS.stalled.blocking, false);
    assert.equal(INBOX_KIND_SPECS.escape.blocking, false);
  });

  it('阻塞卡排序：权限 > 计划 > 交付 > 冲突（07 §4 S1）', () => {
    const blocking = INBOX_KINDS.filter((k) => INBOX_KIND_SPECS[k].blocking);
    assert.deepEqual([...blocking], ['permission', 'plan', 'delivery', 'conflict']);
    const orders = blocking.map((k) => INBOX_KIND_SPECS[k].order);
    assert.deepEqual(
      orders,
      [...orders].sort((a, b) => a - b),
    );
  });

  it('D1=A：注册表里没有「计划需修订」（后端无契约，不画假入口）', () => {
    assert.equal((INBOX_KINDS as readonly string[]).includes('revising'), false);
  });
});

describe('权限卡（就地可完成；为什么被拦只在可计算时出现）', () => {
  const detail = makeDetail(
    makePlan({ status: 'running', approvedAt: isoMinus(25) }),
    [makeSubtask()],
    [],
  );

  it('目标路径全部在允许路径之外 → 给出可计算的派生原因', () => {
    const model = deriveInbox(
      baseInput({
        plans: [detail.plan],
        planDetails: { plan_1: detail },
        permissions: [makePerm()],
      }),
    );
    const card = model.cards.find((c) => c.kind === 'permission');
    assert.ok(card && card.kind === 'permission');
    assert.equal(card.blocking, true);
    assert.equal(card.blockedReason, '目标路径不在本子任务的允许路径内');
    assert.deepEqual([...card.allowPaths!], ['src/a.ts']);
    assert.equal(card.planStatusWord, '进行中');
    assert.equal(model.blocking.length, 1);
  });

  it('目标路径部分在允许路径内 → 不编造原因', () => {
    const model = deriveInbox(
      baseInput({
        plans: [detail.plan],
        planDetails: { plan_1: detail },
        permissions: [makePerm({ targetPaths: ['src/a.ts', 'src/other.ts'] })],
      }),
    );
    const card = model.cards.find((c) => c.kind === 'permission');
    assert.ok(card && card.kind === 'permission');
    assert.equal(card.blockedReason, null);
  });

  it('没有目标路径 / 查不到子任务允许路径 → 不写原因行', () => {
    const noPaths = deriveInbox(
      baseInput({
        plans: [detail.plan],
        planDetails: { plan_1: detail },
        permissions: [makePerm({ targetPaths: [] })],
      }),
    );
    const cardA = noPaths.cards.find((c) => c.kind === 'permission');
    assert.ok(cardA && cardA.kind === 'permission');
    assert.equal(cardA.blockedReason, null);

    const noDetail = deriveInbox(
      baseInput({ permissions: [makePerm({ subtaskId: 'st_unknown' })] }),
    );
    const cardB = noDetail.cards.find((c) => c.kind === 'permission');
    assert.ok(cardB && cardB.kind === 'permission');
    assert.equal(cardB.blockedReason, null);
    assert.equal(cardB.allowPaths, null);
  });

  it('已解决的权限请求不上收件箱', () => {
    const model = deriveInbox(
      baseInput({
        permissions: [
          makePerm({ status: 'approved', decision: 'allow_once', resolvedAt: isoMinus(1) }),
        ],
      }),
    );
    assert.equal(model.cards.filter((c) => c.kind === 'permission').length, 0);
  });
});

describe('计划卡 / 交付卡 / 冲突卡', () => {
  it('待批准计划 → 计划卡（含子任务负责人 / 允许路径 / 验收命令）', () => {
    const plan = makePlan();
    const detail = makeDetail(plan, [makeSubtask()], []);
    const model = deriveInbox(baseInput({ plans: [plan], planDetails: { plan_1: detail } }));
    const card = model.cards.find((c) => c.kind === 'plan');
    assert.ok(card && card.kind === 'plan');
    assert.equal(card.steps.length, 1);
    assert.equal(card.steps[0]!.agentLabel, 'Codex 执行者');
    assert.deepEqual([...card.steps[0]!.allowPaths], ['src/a.ts']);
    assert.equal(card.steps[0]!.verifyCommand, 'node -e "process.exit(0)"');
  });

  it('计划卡不承诺尚未实现的重叠检测', () => {
    const plan = makePlan();
    const model = deriveInbox(
      baseInput({ plans: [plan], planDetails: { plan_1: makeDetail(plan, [makeSubtask()], []) } }),
    );
    const card = model.cards.find((c) => c.kind === 'plan');
    assert.ok(card && card.kind === 'plan');
    assert.equal(JSON.stringify(card).includes('不重叠'), false);
    assert.equal(JSON.stringify(card).includes('已校验'), false);
  });

  it('待你验收 → 交付卡；改动规模与 computeReviewTotals 同源（被拒 hunk 不计入）', () => {
    const plan = makePlan({
      status: 'ready_to_merge',
      approvedAt: isoMinus(60),
      integrationBranch: 'integration/plan_1',
    });
    const detail = makeDetail(
      plan,
      [makeSubtask({ status: 'merged' }), makeSubtask({ id: 'st_2', status: 'merged' })],
      [makeRun(), makeRun({ id: 'run_2', subtaskId: 'st_2' })],
    );
    const model = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        diffFilesByPlanId: {
          plan_1: [makeFile('src/a.ts', 3, 1), makeFile('src/b.ts', 2, 2, 'legacy-src/b.ts-0')],
        },
        reviewByPlanId: {
          plan_1: makeReview({
            decisions: [
              { hunkKey: 'legacy-src/b.ts-0', decision: 'rejected', updatedAt: isoMinus(2) },
            ],
          }),
        },
      }),
    );
    const card = model.cards.find((c) => c.kind === 'delivery');
    assert.ok(card && card.kind === 'delivery');
    assert.equal(card.totals.add, 3);
    assert.equal(card.totals.del, 1);
    assert.equal(card.totals.rejected, 1);
    assert.equal(card.subtaskDone, 2);
    assert.equal(card.subtaskTotal, 2);
    assert.equal(card.verifyFailedCount, 0);
  });

  it('交付卡「本次共叫你 N 次」是真实计数（批准 1 + 权限 + 本次验收 1）', () => {
    const plan = makePlan({ status: 'ready_to_merge', approvedAt: isoMinus(60) });
    const detail = makeDetail(plan, [makeSubtask({ status: 'merged' })], [makeRun()]);
    const model = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        diffFilesByPlanId: { plan_1: [makeFile('src/a.ts', 1, 0)] },
        reviewByPlanId: { plan_1: makeReview() },
        permissions: [
          makePerm({
            requestId: 'req_a',
            status: 'approved',
            decision: 'allow_once',
            resolvedAt: isoMinus(30),
          }),
          makePerm({
            requestId: 'req_b',
            status: 'denied',
            decision: 'deny',
            resolvedAt: isoMinus(29),
          }),
          makePerm({
            requestId: 'req_c',
            subtaskId: 'st_other',
            status: 'approved',
            decision: 'allow_once',
            resolvedAt: isoMinus(28),
          }),
        ],
      }),
    );
    const card = model.cards.find((c) => c.kind === 'delivery');
    assert.ok(card && card.kind === 'delivery');
    assert.equal(card.calledCount, 4);
  });

  it('冲突卡只在 mergeReadiness 真的报出冲突文件时出现', () => {
    const plan = makePlan({
      status: 'ready_to_merge',
      approvedAt: isoMinus(60),
      integrationBranch: 'integration/plan_1',
    });
    const detail = makeDetail(plan, [makeSubtask({ status: 'merged' })], [makeRun()]);
    const withConflict = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        diffFilesByPlanId: { plan_1: [makeFile('src/a.ts', 1, 0)] },
        reviewByPlanId: {
          plan_1: makeReview({
            mergeReadiness: {
              mainAhead: 3,
              conflictFiles: ['src/a.ts'],
              conflictCheckSupported: true,
              checkedAt: isoMinus(1),
            },
          }),
        },
      }),
    );
    const conflict = withConflict.cards.find((c) => c.kind === 'conflict');
    assert.ok(conflict && conflict.kind === 'conflict');
    assert.equal(conflict.mainAhead, 3);
    assert.deepEqual([...conflict.conflictFiles], ['src/a.ts']);

    const unsupported = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        diffFilesByPlanId: { plan_1: [makeFile('src/a.ts', 1, 0)] },
        reviewByPlanId: {
          plan_1: makeReview({
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: [],
              conflictCheckSupported: false,
              checkedAt: isoMinus(1),
            },
          }),
        },
      }),
    );
    assert.equal(unsupported.cards.filter((c) => c.kind === 'conflict').length, 0);

    const unknown = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        diffFilesByPlanId: { plan_1: [makeFile('src/a.ts', 1, 0)] },
        reviewByPlanId: { plan_1: makeReview({ mergeReadiness: null }) },
      }),
    );
    assert.equal(unknown.cards.filter((c) => c.kind === 'conflict').length, 0);
  });

  it('已合入 / 已取消 / 草稿计划不上收件箱', () => {
    for (const status of ['merged', 'cancelled', 'draft'] as const) {
      const plan = makePlan({ status });
      const model = deriveInbox(
        baseInput({ plans: [plan], planDetails: { plan_1: makeDetail(plan, [], []) } }),
      );
      assert.equal(model.cards.length, 0, `status=${status} 不应产生卡`);
    }
  });
});

describe('无进展（真实推导，20 分钟阈值）', () => {
  it('阈值边界：19 分钟不算、20 分钟算、21 分钟算', () => {
    assert.equal(STALLED_THRESHOLD_MS, 20 * MIN);
    assert.equal(isStalled(makeActiveRun({ lastOutputAt: isoMinus(19) }), NOW), false);
    assert.equal(isStalled(makeActiveRun({ lastOutputAt: isoMinus(20) }), NOW), true);
    assert.equal(isStalled(makeActiveRun({ lastOutputAt: isoMinus(21) }), NOW), true);
  });

  it('最近输出时间未知 → 不判无进展（不猜）', () => {
    assert.equal(isStalled(makeActiveRun({ lastOutputAt: null }), NOW), false);
  });

  it('无进展卡进「可以先不管」，且带真实空闲分钟数', () => {
    const model = deriveInbox(
      baseInput({ activeRuns: [makeActiveRun({ lastOutputAt: isoMinus(35) })] }),
    );
    const card = model.cards.find((c) => c.kind === 'stalled');
    assert.ok(card && card.kind === 'stalled');
    assert.equal(card.blocking, false);
    assert.equal(card.idleMinutes, 35);
    assert.equal(
      model.later.some((c) => c.kind === 'stalled'),
      true,
    );
    assert.equal(model.blocking.length, 0);
  });

  it('终态 run 不进「正在跑」也不产生无进展卡', () => {
    const model = deriveInbox(
      baseInput({
        activeRuns: [makeActiveRun({ status: 'completed', lastOutputAt: isoMinus(90) })],
      }),
    );
    assert.equal(model.running.length, 0);
    assert.equal(model.cards.length, 0);
  });

  it('「正在跑」是单行条数据：进行时一句话只复述派生事实', () => {
    const runningPlan = makePlan({ status: 'running', approvedAt: isoMinus(60) });
    const model = deriveInbox(
      baseInput({
        plans: [runningPlan],
        planDetails: { plan_1: makeDetail(runningPlan, [makeSubtask({ status: 'running' })], []) },
        activeRuns: [makeActiveRun()],
      }),
    );
    assert.equal(model.running.length, 1);
    const row = model.running[0]!;
    assert.equal(row.verb, '正在编辑 src/a.ts');
    assert.equal(row.threadTitle, '登录跳转修复');
    assert.equal(row.agentLabel, 'Codex 执行者');
    assert.equal(row.stalled, false);
    assert.ok(row.elapsedMs >= 10 * MIN - 1000);
  });

  it('子任务详情未读到时不得把执行者写成规划者（只说能验证的引擎名）', () => {
    const model = deriveInbox(
      baseInput({ activeRuns: [makeActiveRun({ subtaskId: 'st_unknown' })] }),
    );
    assert.equal(model.running[0]!.agentLabel, 'Codex');
  });

  it('没有工具事件时只说「正在启动回合」，不编造动作', () => {
    const model = deriveInbox(
      baseInput({ activeRuns: [makeActiveRun({ lastToolCategory: null, lastToolTarget: null })] }),
    );
    assert.equal(model.running[0]!.verb, '正在启动回合');
  });

  it('无进展行的进行时一句话如实写「已 N 分钟没有输出」', () => {
    const model = deriveInbox(
      baseInput({ activeRuns: [makeActiveRun({ lastOutputAt: isoMinus(42) })] }),
    );
    assert.equal(model.running[0]!.verb, '已 42 分钟没有输出');
    assert.equal(model.running[0]!.stalled, true);
  });
});

describe('越界已放行（只对 pi；D3=A）', () => {
  const plan = makePlan({ status: 'running', approvedAt: isoMinus(60) });
  const subtask = makeSubtask({ status: 'failed', assigneeRosterId: 'agent_pi' });
  const detail = makeDetail(
    plan,
    [subtask],
    [
      makeRun({
        adapterId: 'pi',
        status: 'failed',
        outOfScopePaths: ['src/session.ts'],
        errorMessage: 'Out-of-scope edits detected: src/session.ts',
      }),
    ],
  );

  it('pi 越界（且确知 pi 不能挂起）→ 「可以先不管」卡，如实写明已判失败且未合入', () => {
    const model = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        rosterAgents: [makeAgent({ id: 'agent_pi', displayName: 'Pi 执行者', adapterId: 'pi' })],
        // M5 ⑥：只有确知该引擎不能挂起才说「已放行」（doctor capabilities.interactiveApproval）
        interactiveApprovalByAdapter: { pi: false, codex: true },
      }),
    );
    const card = model.cards.find((c) => c.kind === 'escape');
    assert.ok(card && card.kind === 'escape');
    assert.equal(card.blocking, false);
    assert.deepEqual([...card.paths], ['src/session.ts']);
    assert.equal(card.subtaskTitle, '改 a.ts');
    assert.equal(
      JSON.stringify(card).includes('只能在验收时'),
      false,
      '不得沿用与事实不符的旧文案',
    );
  });

  it('非 pi 引擎的越界不产生该卡（不声称「没有问你」）', () => {
    const codexDetail = makeDetail(
      plan,
      [subtask],
      [makeRun({ adapterId: 'codex', status: 'failed', outOfScopePaths: ['src/session.ts'] })],
    );
    const model = deriveInbox(baseInput({ plans: [plan], planDetails: { plan_1: codexDetail } }));
    assert.equal(model.cards.filter((c) => c.kind === 'escape').length, 0);
  });

  it('pi 无越界路径 → 无卡', () => {
    const clean = makeDetail(plan, [subtask], [makeRun({ adapterId: 'pi', status: 'completed' })]);
    const model = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: clean },
        interactiveApprovalByAdapter: { pi: false },
      }),
    );
    assert.equal(model.cards.filter((c) => c.kind === 'escape').length, 0);
  });

  it('M5 ⑥：pi **能挂起**（interactiveApproval=true）→ 不上「已放行」卡（前提被 pi-RPC 推翻）', () => {
    const model = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        interactiveApprovalByAdapter: { pi: true },
      }),
    );
    assert.equal(
      model.cards.filter((c) => c.kind === 'escape').length,
      0,
      '引擎能挂起时不得声称「越界已放行（引擎不能挂起）」',
    );
  });

  it('M5 ⑥：doctor 未加载（能力未知）→ 不上「已放行」卡（不说假话）', () => {
    const model = deriveInbox(baseInput({ plans: [plan], planDetails: { plan_1: detail } }));
    assert.equal(model.cards.filter((c) => c.kind === 'escape').length, 0);
  });
});

describe('在场三态（只有琥珀允许打断）', () => {
  it('有阻塞卡 → 需要你；只有运行 → 进行中；否则已完成', () => {
    const plan = makePlan();
    const model = deriveInbox(
      baseInput({
        channels: [
          makeChannel(),
          makeChannel({ id: 'ch_2', title: '另一个线程' }),
          makeChannel({ id: 'ch_3', title: '闲着的线程' }),
        ],
        plans: [plan],
        planDetails: { plan_1: makeDetail(plan, [makeSubtask()], []) },
        activeRuns: [makeActiveRun({ channelId: 'ch_2', planId: null, subtaskId: null })],
      }),
    );
    assert.equal(model.presenceByChannelId['ch_1'], 'attend');
    assert.equal(model.presenceByChannelId['ch_2'], 'run');
    assert.equal(model.presenceByChannelId['ch_3'], 'done');
  });

  it('选中项不得无条件显示进行中：没有活跃 run 的频道是已完成', () => {
    const model = deriveInbox(baseInput({ channels: [makeChannel()], activeRuns: [] }));
    assert.equal(model.presenceByChannelId['ch_1'], 'done');
  });

  it('可先不管的卡（无进展 / 越界已放行）不把线程染成琥珀', () => {
    const model = deriveInbox(
      baseInput({ activeRuns: [makeActiveRun({ lastOutputAt: isoMinus(40) })] }),
    );
    assert.equal(model.presenceByChannelId['ch_1'], 'run');
  });
});

describe('排序与忽略', () => {
  it('阻塞区按 kind 顺序，同 kind 按等待时间（先来先处理）', () => {
    const planA = makePlan({ id: 'plan_a', createdAt: isoMinus(50), updatedAt: isoMinus(50) });
    const planB = makePlan({
      id: 'plan_b',
      plannerChannelId: 'ch_2',
      createdAt: isoMinus(10),
      updatedAt: isoMinus(10),
    });
    const delivery = makePlan({
      id: 'plan_c',
      plannerChannelId: 'ch_3',
      status: 'ready_to_merge',
      approvedAt: isoMinus(60),
    });
    const model = deriveInbox(
      baseInput({
        channels: [makeChannel(), makeChannel({ id: 'ch_2' }), makeChannel({ id: 'ch_3' })],
        plans: [planB, delivery, planA],
        planDetails: {
          plan_a: makeDetail(planA, [makeSubtask({ planId: 'plan_a' })], []),
          plan_b: makeDetail(planB, [makeSubtask({ planId: 'plan_b' })], []),
          plan_c: makeDetail(
            delivery,
            [makeSubtask({ planId: 'plan_c', status: 'merged' })],
            [makeRun({ subtaskId: 'st_1' })],
          ),
        },
        diffFilesByPlanId: { plan_c: [makeFile('src/a.ts', 1, 0)] },
        reviewByPlanId: { plan_c: makeReview({ planId: 'plan_c' }) },
        permissions: [
          makePerm({
            requestId: 'req_x',
            channelId: 'ch_1',
            subtaskId: null,
            createdAt: isoMinus(2),
          }),
        ],
      }),
    );
    assert.deepEqual(
      model.blocking.map((c) => c.kind),
      ['permission', 'plan', 'plan', 'delivery'],
    );
    assert.deepEqual(
      model.blocking.filter((c) => c.kind === 'plan').map((c) => c.planId),
      ['plan_a', 'plan_b'],
    );
  });

  it('「稍后 / 知道了」忽略的卡不再出现', () => {
    const model = deriveInbox(
      baseInput({
        activeRuns: [makeActiveRun({ lastOutputAt: isoMinus(40) })],
        dismissed: ['stalled:driver_1'],
      }),
    );
    assert.equal(model.cards.length, 0);
  });
});

describe('简报（离开 ≥30 分钟且期间有产出）', () => {
  const deliveryPlan = makePlan({
    status: 'ready_to_merge',
    approvedAt: isoMinus(60),
    updatedAt: isoMinus(20),
  });
  const model = deriveInbox(
    baseInput({
      plans: [deliveryPlan],
      planDetails: {
        plan_1: makeDetail(deliveryPlan, [makeSubtask({ status: 'merged' })], [makeRun()]),
      },
      diffFilesByPlanId: { plan_1: [makeFile('src/a.ts', 1, 0)] },
      reviewByPlanId: { plan_1: makeReview() },
    }),
  );

  it('离开 29 分钟 → 不出现', () => {
    assert.equal(deriveBrief({ now: NOW, awaySince: isoMinus(29), model }), null);
  });

  it('离开 30 分钟且期间有交付 → 出现，且只说真实事实', () => {
    const brief = deriveBrief({ now: NOW, awaySince: isoMinus(30), model });
    assert.ok(brief);
    assert.equal(brief.awayMinutes, 30);
    assert.equal(brief.deliveredCount, 1);
    assert.equal(brief.waitingCount, 1);
    assert.equal(brief.stalledCount, 0);
    assert.ok(brief.lines.some((l) => l.kind === 'delivered'));
  });

  it('离开很久但期间没有任何产出 → 不出现', () => {
    const idle = deriveInbox(baseInput());
    assert.equal(deriveBrief({ now: NOW, awaySince: isoMinus(120), model: idle }), null);
  });
});

describe('独立复核修复（P2-2 / P2-4 / P3-1）', () => {
  const runningPlan = makePlan({ status: 'running', approvedAt: isoMinus(60) });
  const failedSubtask = makeSubtask({ status: 'failed', assigneeRosterId: 'agent_pi' });

  it('越界卡：续跑成功后不再声称「已判失败 / 未合入」', () => {
    const retried = makeDetail(
      runningPlan,
      [{ ...failedSubtask, status: 'merged' }],
      [
        makeRun({
          id: 'run_old',
          adapterId: 'pi',
          status: 'failed',
          outOfScopePaths: ['src/session.ts'],
          startedAt: isoMinus(60),
          finishedAt: isoMinus(55),
        }),
        makeRun({
          id: 'run_new',
          adapterId: 'pi',
          status: 'completed',
          startedAt: isoMinus(30),
          finishedAt: isoMinus(25),
        }),
      ],
    );
    const model = deriveInbox(
      baseInput({
        plans: [runningPlan],
        planDetails: { plan_1: retried },
        // M5 ⑥：确知 pi 不能挂起（否则这张卡本来就不该上屏，用例会变成恒真）
        interactiveApprovalByAdapter: { pi: false },
      }),
    );
    assert.equal(model.cards.filter((c) => c.kind === 'escape').length, 0);
  });

  it('越界卡：子任务已被取消时不上卡（不写与事实不符的失败结论）', () => {
    const cancelled = makeDetail(
      runningPlan,
      [{ ...failedSubtask, status: 'cancelled' }],
      [makeRun({ adapterId: 'pi', status: 'failed', outOfScopePaths: ['src/session.ts'] })],
    );
    const model = deriveInbox(
      baseInput({
        plans: [runningPlan],
        planDetails: { plan_1: cancelled },
        interactiveApprovalByAdapter: { pi: false },
      }),
    );
    assert.equal(model.cards.filter((c) => c.kind === 'escape').length, 0);
  });

  it('越界卡：仍是最新一次 run 且子任务仍失败时照常上卡', () => {
    const stillFailed = makeDetail(
      runningPlan,
      [failedSubtask],
      [makeRun({ adapterId: 'pi', status: 'failed', outOfScopePaths: ['src/session.ts'] })],
    );
    const model = deriveInbox(
      baseInput({
        plans: [runningPlan],
        planDetails: { plan_1: stillFailed },
        // M5 ⑥：确知 pi 不能挂起时这张卡才成立
        interactiveApprovalByAdapter: { pi: false },
      }),
    );
    assert.equal(model.cards.filter((c) => c.kind === 'escape').length, 1);
  });

  it('交付卡：没跑过验证命令时不写「验证通过」', () => {
    const plan = makePlan({ status: 'ready_to_merge', approvedAt: isoMinus(60) });
    const detail = makeDetail(
      plan,
      [makeSubtask({ status: 'merged' })],
      [makeRun({ verifyExitCode: null })],
    );
    const model = deriveInbox(
      baseInput({
        plans: [plan],
        planDetails: { plan_1: detail },
        diffFilesByPlanId: { plan_1: [makeFile('src/a.ts', 1, 0)] },
        reviewByPlanId: { plan_1: makeReview() },
      }),
    );
    const card = model.cards.find((c) => c.kind === 'delivery');
    assert.ok(card && card.kind === 'delivery');
    assert.equal(card.verifyLabel, '尚未运行验证命令');
  });

  it('权限卡：工作区内绝对路径可还原为仓库相对路径 → 给出派生原因', () => {
    const detail = makeDetail(runningPlan, [makeSubtask()], []);
    const model = deriveInbox(
      baseInput({
        repoPathByWorkspaceId: { ws_1: 'D:\\repo\\project' },
        plans: [runningPlan],
        planDetails: { plan_1: detail },
        permissions: [makePerm({ targetPaths: ['D:\\repo\\project\\src\\other.ts'] })],
      }),
    );
    const card = model.cards.find((c) => c.kind === 'permission');
    assert.ok(card && card.kind === 'permission');
    assert.equal(card.blockedReason, '目标路径不在本子任务的允许路径内');
  });

  it('权限卡：绝对路径且无法还原为仓库相对路径 → 不下结论', () => {
    const detail = makeDetail(runningPlan, [makeSubtask()], []);
    const model = deriveInbox(
      baseInput({
        plans: [runningPlan],
        planDetails: { plan_1: detail },
        permissions: [makePerm({ targetPaths: ['/etc/passwd'] })],
      }),
    );
    const card = model.cards.find((c) => c.kind === 'permission');
    assert.ok(card && card.kind === 'permission');
    assert.equal(card.blockedReason, null);
  });
});

describe('Wave B2 · 收件箱模型事实加固（M06-006 / M06-025 / M06-046 / M06-050 / M09-044）', () => {
  it('M06-006 & M06-025: 未知请求方不回退裸 agentId，权限卡保留 planTitle', () => {
    const runningPlan = makePlan({
      status: 'running',
      approvedAt: isoMinus(20),
      title: '支付模块重构',
    });
    const detail = makeDetail(runningPlan, [makeSubtask()], []);
    const model = deriveInbox(
      baseInput({
        plans: [runningPlan],
        planDetails: { plan_1: detail },
        permissions: [makePerm({ agentId: 'unknown_uuid_agent_999' })],
      }),
    );
    const card = model.cards.find((c) => c.kind === 'permission');
    assert.ok(card && card.kind === 'permission');
    assert.equal(card.agentLabel, null, '花名册未命中时不得暴露原始 agentId');
    assert.equal(card.planTitle, '支付模块重构');
    assert.equal(card.planStatusWord, '进行中');
  });

  it('M06-046 & M06-050 & M09-044: 越界卡带引擎可读名、运行行带 workspaceId、计划卡带 autoApprovePlans', () => {
    const awaitPlan = makePlan({ id: 'plan_await', status: 'awaiting_approval' });
    const runningPlan = makePlan({ id: 'plan_run', status: 'running', approvedAt: isoMinus(60) });
    const failedSubtask = makeSubtask({
      planId: 'plan_run',
      status: 'failed',
      assigneeRosterId: 'agent_pi',
    });
    const detailRun = makeDetail(
      runningPlan,
      [failedSubtask],
      [makeRun({ adapterId: 'pi', status: 'failed', outOfScopePaths: ['src/secret.ts'] })],
    );
    const model = deriveInbox(
      baseInput({
        channels: [makeChannel({ autoApprovePlans: true })],
        plans: [awaitPlan, runningPlan],
        planDetails: {
          plan_await: makeDetail(awaitPlan, [makeSubtask({ planId: 'plan_await' })], []),
          plan_run: detailRun,
        },
        rosterAgents: [makeAgent({ id: 'agent_pi', displayName: 'Pi 执行者', adapterId: 'pi' })],
        activeRuns: [makeActiveRun({ planId: 'plan_run' })],
        interactiveApprovalByAdapter: { pi: false },
      }),
    );
    const planCard = model.cards.find((c) => c.kind === 'plan');
    assert.ok(planCard && planCard.kind === 'plan');
    assert.equal(planCard.autoApprovePlans, true);

    const escapeCard = model.cards.find((c) => c.kind === 'escape');
    assert.ok(escapeCard && escapeCard.kind === 'escape');
    assert.equal(escapeCard.adapterLabel, 'Pi');

    assert.equal(model.running[0]?.workspaceId, 'ws_1');
  });
});

describe('R3/P1 · 权限卡计划归属防旁路（deriveInbox 实测）', () => {
  const foreignPlan = makePlan({
    id: 'p_foreign',
    workspaceId: 'ws_1',
    plannerChannelId: 'owner',
    title: 'SECRET',
    status: 'ready_to_merge',
    approvedAt: isoMinus(20),
  });
  const otherWsPlan = makePlan({
    id: 'p_ws2',
    workspaceId: 'ws_2',
    plannerChannelId: 'spoof',
    title: 'OTHER WS SECRET',
    status: 'ready_to_merge',
    approvedAt: isoMinus(20),
  });

  function getPermCard(model: ReturnType<typeof deriveInbox>, requestId: string) {
    const card = model.cards.find((c) => c.kind === 'permission' && c.requestId === requestId);
    assert.ok(card && card.kind === 'permission', `Expected permission card ${requestId}`);
    return card;
  }

  it('same-workspace foreign planner: activePlanId 指向其他频道计划时不得泄露 planId/planTitle/planStatusWord 或借用 workspaceId', () => {
    const ownerCh = makeChannel({
      id: 'owner',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: 'p_foreign',
    });
    const spoofCh = makeChannel({
      id: 'spoof',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: 'p_foreign',
    });

    const model = deriveInbox(
      baseInput({
        channels: [ownerCh, spoofCh],
        plans: [foreignPlan],
        permissions: [
          makePerm({
            requestId: 'req_spoof_ws1',
            workspaceId: 'ws_1',
            channelId: 'spoof',
            subtaskId: null,
          }),
          makePerm({
            requestId: 'req_spoof_nows',
            workspaceId: null as unknown as string,
            channelId: 'spoof',
            subtaskId: null,
          }),
        ],
      }),
    );

    const cardWithWs = getPermCard(model, 'req_spoof_ws1');
    assert.equal(cardWithWs.planId, null);
    assert.equal(cardWithWs.planTitle, null);
    assert.equal(cardWithWs.planStatusWord, null);
    assert.equal(cardWithWs.channelId, 'spoof');
    assert.equal(cardWithWs.workspaceId, 'ws_1');

    const cardNoWs = getPermCard(model, 'req_spoof_nows');
    assert.equal(cardNoWs.planId, null);
    assert.equal(cardNoWs.planTitle, null);
    assert.equal(cardNoWs.planStatusWord, null);
    assert.equal(cardNoWs.channelId, 'spoof');
    assert.equal(cardNoWs.workspaceId, null);
  });

  it('cross-workspace foreign plan: 即使 plannerChannelId 相同但 workspaceId 不同也必须拒绝', () => {
    const spoofCh = makeChannel({
      id: 'spoof',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: 'p_ws2',
    });
    const model = deriveInbox(
      baseInput({
        workspaces: [
          { id: 'ws_1', name: 'repo-1', kind: 'git' },
          { id: 'ws_2', name: 'repo-2', kind: 'git' },
        ],
        channels: [spoofCh],
        plans: [otherWsPlan],
        permissions: [
          makePerm({
            requestId: 'req_cross_ws',
            workspaceId: 'ws_1',
            channelId: 'spoof',
            subtaskId: null,
          }),
        ],
      }),
    );

    const card = getPermCard(model, 'req_cross_ws');
    assert.equal(card.planId, null);
    assert.equal(card.planTitle, null);
    assert.equal(card.planStatusWord, null);
    assert.equal(card.workspaceId, 'ws_1');
    assert.equal(card.channelId, 'spoof');
  });

  it('unknown activePlanId、unbound planner 与非 planner (group) 频道均输出 null 计划字段', () => {
    const unknownCh = makeChannel({
      id: 'ch_unknown',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: 'p_unknown',
    });
    const unboundCh = makeChannel({
      id: 'ch_unbound',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: null,
    });
    const groupCh = makeChannel({
      id: 'ch_group',
      workspaceId: 'ws_1',
      type: 'group',
      activePlanId: 'p_foreign',
    } as Partial<Channel>);

    const model = deriveInbox(
      baseInput({
        channels: [unknownCh, unboundCh, groupCh],
        plans: [foreignPlan],
        permissions: [
          makePerm({
            requestId: 'req_unknown',
            workspaceId: 'ws_1',
            channelId: 'ch_unknown',
            subtaskId: null,
          }),
          makePerm({
            requestId: 'req_unbound',
            workspaceId: 'ws_1',
            channelId: 'ch_unbound',
            subtaskId: null,
          }),
          makePerm({
            requestId: 'req_group',
            workspaceId: 'ws_1',
            channelId: 'ch_group',
            subtaskId: null,
          }),
        ],
      }),
    );

    for (const [reqId, chId] of [
      ['req_unknown', 'ch_unknown'],
      ['req_unbound', 'ch_unbound'],
      ['req_group', 'ch_group'],
    ] as const) {
      const card = getPermCard(model, reqId);
      assert.equal(card.planId, null, `${reqId} planId must be null`);
      assert.equal(card.planTitle, null, `${reqId} planTitle must be null`);
      assert.equal(card.planStatusWord, null, `${reqId} planStatusWord must be null`);
      assert.equal(card.workspaceId, 'ws_1');
      assert.equal(card.channelId, chId);
    }
  });

  it('legitimate owner 保持现有行为，且无 channelId 的合法 linked subtask 保留归属、跨归属 subtask 被拦截', () => {
    const ownerCh = makeChannel({
      id: 'owner',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: 'p_foreign',
    });
    const spoofCh = makeChannel({
      id: 'spoof',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: null,
    });
    const ownerSubtask = makeSubtask({
      id: 'st_owner',
      planId: 'p_foreign',
      allowPaths: ['src/owned.ts'],
    });
    const ownerDetail = makeDetail(foreignPlan, [ownerSubtask], []);

    const model = deriveInbox(
      baseInput({
        channels: [ownerCh, spoofCh],
        plans: [foreignPlan],
        planDetails: { p_foreign: ownerDetail },
        permissions: [
          makePerm({
            requestId: 'req_owner',
            workspaceId: 'ws_1',
            channelId: 'owner',
            subtaskId: null,
          }),
          makePerm({
            requestId: 'req_linked_no_ch',
            workspaceId: 'ws_1',
            channelId: null,
            subtaskId: 'st_owner',
          }),
          makePerm({
            requestId: 'req_linked_cross_ch',
            workspaceId: 'ws_1',
            channelId: 'spoof',
            subtaskId: 'st_owner',
          }),
          makePerm({
            requestId: 'req_linked_cross_ws',
            workspaceId: 'ws_2',
            channelId: null,
            subtaskId: 'st_owner',
          }),
        ],
      }),
    );

    const ownerCard = getPermCard(model, 'req_owner');
    assert.equal(ownerCard.planId, 'p_foreign');
    assert.equal(ownerCard.planTitle, 'SECRET');
    assert.equal(ownerCard.planStatusWord, '待你验收');

    const linkedNoChCard = getPermCard(model, 'req_linked_no_ch');
    assert.equal(linkedNoChCard.planId, 'p_foreign');
    assert.equal(linkedNoChCard.planTitle, 'SECRET');
    assert.equal(linkedNoChCard.planStatusWord, '待你验收');
    assert.equal(linkedNoChCard.workspaceId, 'ws_1');
    assert.equal(linkedNoChCard.channelId, 'owner');
    assert.deepEqual([...linkedNoChCard.allowPaths!], ['src/owned.ts']);

    const crossChCard = getPermCard(model, 'req_linked_cross_ch');
    assert.equal(crossChCard.planId, null);
    assert.equal(crossChCard.planTitle, null);
    assert.equal(crossChCard.planStatusWord, null);
    assert.equal(crossChCard.allowPaths, null);
    assert.equal(crossChCard.channelId, 'spoof');

    const crossWsCard = getPermCard(model, 'req_linked_cross_ws');
    assert.equal(crossWsCard.planId, null);
    assert.equal(crossWsCard.planTitle, null);
    assert.equal(crossWsCard.planStatusWord, null);
    assert.equal(crossWsCard.allowPaths, null);
    assert.equal(crossWsCard.workspaceId, 'ws_2');
    assert.equal(crossWsCard.channelId, null);
  });

  it('unknown channel + linked subtask 必须 fail-closed（空 channels 与未命中非空 channels 均返回 null 计划字段）', () => {
    const linkedPlan = makePlan({
      id: 'p_linked',
      workspaceId: 'ws1',
      plannerChannelId: 'unknown',
      title: 'SECRET-LINKED',
      status: 'ready_to_merge',
      approvedAt: isoMinus(20),
    });
    const linkedSubtask = makeSubtask({
      id: 'st',
      planId: 'p_linked',
      allowPaths: ['src/secret.ts'],
    });
    const linkedDetail = makeDetail(linkedPlan, [linkedSubtask], []);
    const perm = makePerm({
      requestId: 'req_unknown_linked',
      workspaceId: 'ws1',
      channelId: 'unknown',
      subtaskId: 'st',
    });

    const emptyChannelsModel = deriveInbox(
      baseInput({
        workspaces: [{ id: 'ws1', name: 'repo', kind: 'git' }],
        channels: [],
        plans: [linkedPlan],
        planDetails: { p_linked: linkedDetail },
        permissions: [perm],
      }),
    );
    const emptyCard = getPermCard(emptyChannelsModel, 'req_unknown_linked');
    assert.equal(emptyCard.planId, null);
    assert.equal(emptyCard.planTitle, null);
    assert.equal(emptyCard.planStatusWord, null);
    assert.equal(emptyCard.allowPaths, null);
    assert.equal(emptyCard.blockedReason, null);
    assert.equal(emptyCard.workspaceId, 'ws1');
    assert.equal(emptyCard.channelId, 'unknown');

    const nonEmptyChannelsModel = deriveInbox(
      baseInput({
        workspaces: [{ id: 'ws1', name: 'repo', kind: 'git' }],
        channels: [
          makeChannel({ id: 'other_ch', workspaceId: 'ws1', type: 'planner', activePlanId: null }),
        ],
        plans: [linkedPlan],
        planDetails: { p_linked: linkedDetail },
        permissions: [perm],
      }),
    );
    const nonEmptyCard = getPermCard(nonEmptyChannelsModel, 'req_unknown_linked');
    assert.equal(nonEmptyCard.planId, null);
    assert.equal(nonEmptyCard.planTitle, null);
    assert.equal(nonEmptyCard.planStatusWord, null);
    assert.equal(nonEmptyCard.allowPaths, null);
    assert.equal(nonEmptyCard.blockedReason, null);
    assert.equal(nonEmptyCard.workspaceId, 'ws1');
    assert.equal(nonEmptyCard.channelId, 'unknown');
  });

  it('linked subtask 归属闭环矩阵：合法 owner 与无 channelId 保留，group / 跨 channel / 跨 workspace 全部拒绝', () => {
    const ownerCh = makeChannel({
      id: 'owner',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: null,
    });
    const spoofCh = makeChannel({
      id: 'spoof',
      workspaceId: 'ws_1',
      type: 'planner',
      activePlanId: null,
    });
    const groupCh = makeChannel({
      id: 'ch_group',
      workspaceId: 'ws_1',
      type: 'group',
      activePlanId: null,
    } as Partial<Channel>);
    const ws2OwnerCh = makeChannel({
      id: 'ch_ws2_owner',
      workspaceId: 'ws_2',
      type: 'planner',
      activePlanId: null,
    });

    const ownerSubtask = makeSubtask({
      id: 'st_owner',
      planId: 'p_foreign',
      allowPaths: ['src/owned.ts'],
    });
    const groupPlan = makePlan({
      id: 'p_group',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_group',
      title: 'GROUP-SECRET',
      status: 'ready_to_merge',
      approvedAt: isoMinus(20),
    });
    const groupSubtask = makeSubtask({
      id: 'st_group',
      planId: 'p_group',
      allowPaths: ['src/group.ts'],
    });
    const ws2Subtask = makeSubtask({ id: 'st_ws2', planId: 'p_ws2', allowPaths: ['src/ws2.ts'] });
    const chWsMismatchPlan = makePlan({
      id: 'p_ws1_chws2',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_ws2_owner',
      title: 'CH-WS-MISMATCH',
      status: 'ready_to_merge',
      approvedAt: isoMinus(20),
    });
    const chWsMismatchSubtask = makeSubtask({
      id: 'st_ws1_chws2',
      planId: 'p_ws1_chws2',
      allowPaths: ['src/mismatch.ts'],
    });

    const model = deriveInbox(
      baseInput({
        workspaces: [
          { id: 'ws_1', name: 'repo-1', kind: 'git' },
          { id: 'ws_2', name: 'repo-2', kind: 'git' },
        ],
        channels: [ownerCh, spoofCh, groupCh, ws2OwnerCh],
        plans: [foreignPlan, groupPlan, otherWsPlan, chWsMismatchPlan],
        planDetails: {
          p_foreign: makeDetail(foreignPlan, [ownerSubtask], []),
          p_group: makeDetail(groupPlan, [groupSubtask], []),
          p_ws2: makeDetail(otherWsPlan, [ws2Subtask], []),
          p_ws1_chws2: makeDetail(chWsMismatchPlan, [chWsMismatchSubtask], []),
        },
        permissions: [
          makePerm({
            requestId: 'req_linked_known_owner',
            workspaceId: 'ws_1',
            channelId: 'owner',
            subtaskId: 'st_owner',
          }),
          makePerm({
            requestId: 'req_linked_null_ch_ws1',
            workspaceId: 'ws_1',
            channelId: null,
            subtaskId: 'st_owner',
          }),
          makePerm({
            requestId: 'req_linked_null_ch_nows',
            workspaceId: null as unknown as string,
            channelId: null,
            subtaskId: 'st_owner',
          }),
          makePerm({
            requestId: 'req_linked_group',
            workspaceId: 'ws_1',
            channelId: 'ch_group',
            subtaskId: 'st_group',
          }),
          makePerm({
            requestId: 'req_linked_foreign_ch',
            workspaceId: 'ws_1',
            channelId: 'spoof',
            subtaskId: 'st_owner',
          }),
          makePerm({
            requestId: 'req_linked_foreign_perm_ws',
            workspaceId: 'ws_2',
            channelId: 'owner',
            subtaskId: 'st_owner',
          }),
          makePerm({
            requestId: 'req_linked_foreign_plan_ws',
            workspaceId: 'ws_1',
            channelId: 'spoof',
            subtaskId: 'st_ws2',
          }),
          makePerm({
            requestId: 'req_linked_foreign_ch_ws',
            workspaceId: 'ws_1',
            channelId: 'ch_ws2_owner',
            subtaskId: 'st_ws1_chws2',
          }),
          makePerm({
            requestId: 'req_linked_null_ch_foreign_ws',
            workspaceId: 'ws_2',
            channelId: null,
            subtaskId: 'st_owner',
          }),
        ],
      }),
    );

    const knownOwner = getPermCard(model, 'req_linked_known_owner');
    assert.equal(knownOwner.planId, 'p_foreign');
    assert.equal(knownOwner.planTitle, 'SECRET');
    assert.equal(knownOwner.planStatusWord, '待你验收');
    assert.equal(knownOwner.workspaceId, 'ws_1');
    assert.equal(knownOwner.channelId, 'owner');
    assert.deepEqual([...knownOwner.allowPaths!], ['src/owned.ts']);

    for (const reqId of ['req_linked_null_ch_ws1', 'req_linked_null_ch_nows'] as const) {
      const card = getPermCard(model, reqId);
      assert.equal(card.planId, 'p_foreign', `${reqId} planId`);
      assert.equal(card.planTitle, 'SECRET', `${reqId} planTitle`);
      assert.equal(card.planStatusWord, '待你验收', `${reqId} planStatusWord`);
      assert.equal(card.workspaceId, 'ws_1', `${reqId} workspaceId`);
      assert.equal(card.channelId, 'owner', `${reqId} channelId`);
      assert.deepEqual([...card.allowPaths!], ['src/owned.ts'], `${reqId} allowPaths`);
    }

    for (const [reqId, expectedWs, expectedCh] of [
      ['req_linked_group', 'ws_1', 'ch_group'],
      ['req_linked_foreign_ch', 'ws_1', 'spoof'],
      ['req_linked_foreign_perm_ws', 'ws_2', 'owner'],
      ['req_linked_foreign_plan_ws', 'ws_1', 'spoof'],
      ['req_linked_foreign_ch_ws', 'ws_1', 'ch_ws2_owner'],
      ['req_linked_null_ch_foreign_ws', 'ws_2', null],
    ] as const) {
      const card = getPermCard(model, reqId);
      assert.equal(card.planId, null, `${reqId} planId must be null`);
      assert.equal(card.planTitle, null, `${reqId} planTitle must be null`);
      assert.equal(card.planStatusWord, null, `${reqId} planStatusWord must be null`);
      assert.equal(card.allowPaths, null, `${reqId} allowPaths must be null`);
      assert.equal(card.workspaceId, expectedWs, `${reqId} workspaceId`);
      assert.equal(card.channelId, expectedCh, `${reqId} channelId`);
    }
  });

  it('BUG-02: links high_risk_diff_fuse permissions via fuse_<planId> even when channel.activePlanId differs', () => {
    const fusePlan = makePlan({
      id: 'plan_fuse_42',
      title: '敏感环境改动',
      status: 'ready_to_merge',
    });
    const model = deriveInbox(
      baseInput({
        channels: [makeChannel({ id: 'ch_1', activePlanId: null })],
        plans: [fusePlan],
        permissions: [
          makePerm({
            requestId: 'req_fuse_42',
            runId: 'fuse_plan_fuse_42',
            channelId: 'ch_1',
            subtaskId: null,
            toolName: 'high_risk_diff_fuse',
            description: '[fp123] High-risk diff fuse: env_file:.env.production',
            targetPaths: ['.env.production'],
          }),
        ],
      }),
    );
    const fuseCard = model.blocking.find(
      (c) => c.kind === 'permission' && c.requestId === 'req_fuse_42',
    );
    assert.ok(fuseCard !== undefined && fuseCard.kind === 'permission');
    assert.equal(fuseCard.planId, 'plan_fuse_42');
    assert.equal(fuseCard.planTitle, '敏感环境改动');
    assert.equal(fuseCard.toolName, 'high_risk_diff_fuse');
  });
});
