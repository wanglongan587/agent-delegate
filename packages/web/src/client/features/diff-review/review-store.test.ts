import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { decodeHunkId, type ExecutionPlan } from '@agent-delegate/contracts';
import { ApiClient, ApiClientError } from '../../shared/api/api-client.js';
import { clearInFlightDiffRequests } from '../../shared/lib/diff-adapter.js';
import { setSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useReviewStore } from './model.js';
import { resolveFullMergeGate } from '../../shared/lib/merge-gate.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const planId = 'plan_o2';
const workspaceId = 'ws_o2';
const hunkKey = 'legacy-src/o2.ts-0';
const hunkKey2 = 'legacy-src/other.ts-0';

const plan: ExecutionPlan = {
  id: planId,
  workspaceId,
  plannerChannelId: 'ch_o2',
  requirementCardId: null,
  plannerAgentId: 'ag_o2',
  title: 'O-2 review refresh',
  summary: 'refresh totals + gate after hunk decision',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_o2',
  integrationWorktreePath: '/tmp/wt/plan_o2',
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-17T00:00:00.000Z',
  mergedAt: null,
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
};

const planDetail = {
  plan,
  subtasks: [],
  runs: [],
  integrationWorktree: null,
  subtaskWorktrees: [],
};

const planDiff = {
  planId,
  subtaskId: null,
  baseRef: 'HEAD',
  headRef: 'integration/plan_o2',
  dirtySnapshotCommit: null,
  files: [{ path: 'src/o2.ts', status: 'added', additions: 2, deletions: 0, previousPath: null }],
  unifiedDiff: [
    'diff --git a/src/o2.ts b/src/o2.ts',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/src/o2.ts',
    '@@ -0,0 +1,2 @@',
    '+export const a = 1;',
    '+export const b = 2;',
  ].join('\n'),
  truncated: false,
};

// 双 hunk（两文件各一个）fixture：用于并发乐观决定 / 批量接受的多 hunk 场景。
const planDiffTwoFiles = {
  ...planDiff,
  files: [
    { path: 'src/o2.ts', status: 'added', additions: 2, deletions: 0, previousPath: null },
    { path: 'src/other.ts', status: 'added', additions: 1, deletions: 0, previousPath: null },
  ],
  unifiedDiff: [
    'diff --git a/src/o2.ts b/src/o2.ts',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/src/o2.ts',
    '@@ -0,0 +1,2 @@',
    '+export const a = 1;',
    '+export const b = 2;',
    'diff --git a/src/other.ts b/src/other.ts',
    'new file mode 100644',
    'index 0000000..2222222',
    '--- /dev/null',
    '+++ b/src/other.ts',
    '@@ -0,0 +1,1 @@',
    '+export const c = 3;',
  ].join('\n'),
};

const readiness = {
  mainAhead: 0,
  conflictFiles: [],
  conflictCheckSupported: true,
  checkedAt: '2026-12-17T00:00:00.000Z',
};

const reviewState = (server: Harness) => ({
  planId,
  decisions: Object.entries(server.decisions).map(([k, decision]) => ({
    hunkKey: k,
    decision,
    updatedAt: '2026-12-17T00:00:00.000Z',
  })),
  bulkAccepted: false,
  mergeReadiness: server.readiness,
});

interface Harness {
  decisions: Record<string, 'accepted' | 'rejected'>;
  setHunkDecisionBody: { hunkKey: string; decision: 'accepted' | 'rejected' | null };
  // 服务端冲突检测态：可置 null（尚未完成），任一决定写回后变为已知（readiness）。
  readiness: unknown;
}

function makeServer(init?: { readonly readiness?: unknown }): Harness {
  return {
    decisions: {},
    setHunkDecisionBody: { hunkKey: '', decision: null },
    readiness: init?.readiness !== undefined ? init.readiness : readiness,
  };
}

interface ApiOpts {
  failNextDecision?: boolean;
  holdDecision?: () => Promise<void>;
  /** 按 hunkKey 失败（模拟单个 hunk 写回失败）。 */
  failKeys?: ReadonlySet<string>;
  /** 按 hunkKey 挂起决定写回，便于制造「在途期间并发写入」的确定时序。 */
  holdDecisionFor?: (key: string) => Promise<void> | undefined;
  diff?: typeof planDiff;
  /** 挂起审阅态拉取；快照在请求到达时已捕获，hold 期间的写回不反映（模拟陈旧快照）。 */
  holdReview?: () => Promise<void>;
  /** 第 N 次（含）之前的 review 请求不挂起，之后挂起。 */
  holdReviewAfterCount?: number;
  onReviewRequest?: (count: number) => void;
}

function makeApi(server: Harness, opts?: ApiOpts): ApiClient {
  let reviewCount = 0;
  return new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_o2',
    fetchImpl: async (url, init) => {
      if (url.includes(`/api/plans/${planId}/diff`)) {
        return makeJsonResponse(200, opts?.diff ?? planDiff);
      }
      if (url.includes(`/api/plans/${planId}/review`)) {
        reviewCount += 1;
        const snapshot = reviewState(server);
        opts?.onReviewRequest?.(reviewCount);
        if (opts?.holdReview !== undefined && reviewCount > (opts.holdReviewAfterCount ?? 0)) {
          await opts.holdReview();
        }
        return makeJsonResponse(200, snapshot);
      }
      if (url.includes('/hunks/') && url.endsWith('/decision')) {
        const start = url.indexOf('/hunks/') + '/hunks/'.length;
        const key = decodeHunkId(url.slice(start, url.indexOf('/decision', start)));
        const holdForKey = opts?.holdDecisionFor?.(key);
        if (holdForKey !== undefined) {
          await holdForKey;
        } else if (opts?.holdDecision !== undefined) {
          await opts.holdDecision();
        }
        if (opts?.failNextDecision === true || opts?.failKeys?.has(key) === true) {
          return makeJsonResponse(500, {
            code: 'WRITE_FAILED',
            message: 'hunk decision write failed',
          });
        }
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const decision = body.decision as 'accepted' | 'rejected' | null;
        if (decision === null) delete server.decisions[key];
        else server.decisions[key] = decision;
        // 写回成功后服务端完成冲突前置检测。
        server.readiness = readiness;
        server.setHunkDecisionBody = { hunkKey: key, decision };
        return makeJsonResponse(200, {
          planId,
          hunkKey: key,
          decision,
          decisions: Object.entries(server.decisions).map(([k, d]) => ({
            hunkKey: k,
            decision: d,
            updatedAt: '2026-12-17T00:00:00.000Z',
          })),
        });
      }
      if (url.endsWith(`/api/plans/${planId}`)) {
        return makeJsonResponse(200, planDetail);
      }
      return makeJsonResponse(200, {});
    },
  });
}

async function loadReview(): Promise<void> {
  await useReviewStore.getState().prepare(planId, workspaceId, null);
}

function mergeGate() {
  const s = useReviewStore.getState();
  return resolveFullMergeGate({
    delivery: s.delivery,
    planStatus: plan.status,
    readinessKnown: s.readinessKnown,
    conflictCheckSupported: s.readiness?.conflictCheckSupported ?? false,
    conflictFiles: s.readiness?.conflictFiles ?? [],
    totals: s.totals(),
    verifyFailedCount: 0,
    forceMerge: false,
    bulkAccepted: s.bulkAccepted,
    bulkAck: s.bulkAck,
    truncated: s.diff?.truncated === true,
  });
}

function reset(): void {
  clearInFlightDiffRequests();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
}

afterEach(() => {
  reset();
});

describe('review-store setHunkDecision (O-2/CU-10 immediate refresh)', () => {
  it('updates decisions + totals immediately, and flips the merge gate without reload', async () => {
    const server = makeServer();
    setSharedApiClient(makeApi(server));
    await loadReview();

    assert.deepEqual(useReviewStore.getState().totals(), {
      add: 2,
      del: 0,
      accepted: 0,
      rejected: 0,
      pending: 1,
      all: 1,
    });
    assert.equal(mergeGate().canMerge, false);
    assert.match(mergeGate().reason ?? '', /还有 1 个 hunk 未决定/);

    await useReviewStore.getState().setHunkDecision(hunkKey, 'accepted');

    assert.equal(server.setHunkDecisionBody.decision, 'accepted');
    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'accepted' });
    assert.deepEqual(useReviewStore.getState().totals(), {
      add: 2,
      del: 0,
      accepted: 1,
      rejected: 0,
      pending: 0,
      all: 1,
    });
    assert.equal(mergeGate().canMerge, true, 'merge gate must unlock immediately after the accept');
    assert.equal(mergeGate().reason, null);
  });

  it('applies the decision optimistically before the network round-trip resolves', async () => {
    const server = makeServer();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    setSharedApiClient(makeApi(server, { holdDecision: () => gate }));
    await loadReview();

    let settled = false;
    const pending = useReviewStore
      .getState()
      .setHunkDecision(hunkKey, 'accepted')
      .finally(() => {
        settled = true;
      });

    // 让乐观 set 先落地（不等待网络往返）。
    await new Promise<void>((r) => setTimeout(r, 0));
    assert.equal(settled, false);
    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'accepted' });
    assert.equal(useReviewStore.getState().totals().pending, 0);

    release();
    await pending;
    assert.equal(settled, true);
    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'accepted' });
  });

  it('rolls back the optimistic decision and surfaces the error on failure', async () => {
    const server = makeServer();
    setSharedApiClient(makeApi(server, { failNextDecision: true }));
    await loadReview();

    await assert.rejects(
      () => useReviewStore.getState().setHunkDecision(hunkKey, 'accepted'),
      ApiClientError,
    );

    // 回滚到提交前（未决定），门禁保持「还有 1 个 hunk 未决定」。
    assert.deepEqual(useReviewStore.getState().decisions, {});
    assert.equal(useReviewStore.getState().totals().pending, 1);
    assert.equal(mergeGate().canMerge, false);
    assert.match(useReviewStore.getState().error ?? '', /hunk decision write failed/);
  });
});

describe('review-store hardening edges (O-2/CU-10)', () => {
  it('refreshes totals + gate immediately on reject (rejected hunk excluded from +/-)', async () => {
    const server = makeServer();
    setSharedApiClient(makeApi(server));
    await loadReview();

    await useReviewStore.getState().setHunkDecision(hunkKey, 'rejected');

    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'rejected' });
    // 被拒 hunk 不计入将合入的 +/-，pending 归零，门禁不再卡在「未决定」。
    assert.deepEqual(useReviewStore.getState().totals(), {
      add: 0,
      del: 0,
      accepted: 0,
      rejected: 1,
      pending: 0,
      all: 1,
    });
    assert.deepEqual(mergeGate(), { canMerge: false, reason: '没有可合入的改动' });

    await useReviewStore.getState().setHunkDecision(hunkKey, 'accepted');
    assert.equal(mergeGate().canMerge, true);
  });

  it('stale in-flight loadReview cannot overwrite a fresher optimistic decision', async () => {
    const server = makeServer();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let reviewSeen!: () => void;
    const firstReview = new Promise<void>((r) => {
      reviewSeen = r;
    });
    setSharedApiClient(
      makeApi(server, {
        holdReview: () => gate,
        holdReviewAfterCount: 0,
        onReviewRequest: () => reviewSeen(),
      }),
    );
    const loading = useReviewStore.getState().prepare(planId, workspaceId, null);
    await firstReview;

    // loadReview 的 review fetch 挂起期间（快照为空决定），用户提交了更新鲜的决定。
    // viaBulk 跳过成功重拉，避免其排序干扰本用例。
    await useReviewStore.getState().setHunkDecision(hunkKey, 'accepted', true);
    release();
    await loading;

    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'accepted' });
    assert.equal(useReviewStore.getState().totals().pending, 0);
  });

  it('stale success re-fetch cannot overwrite a fresher concurrent optimistic decision', async () => {
    const server = makeServer();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let secondSeen!: () => void;
    const secondReview = new Promise<void>((r) => {
      secondSeen = r;
    });
    setSharedApiClient(
      makeApi(server, {
        diff: planDiffTwoFiles,
        holdReview: () => gate,
        holdReviewAfterCount: 1,
        onReviewRequest: (count) => {
          if (count === 2) secondSeen();
        },
      }),
    );
    await loadReview();

    // h1 写回成功后的审阅态重拉被挂起（快照只含 h1，无 h2）。
    const p1 = useReviewStore.getState().setHunkDecision(hunkKey, 'accepted');
    await secondReview;
    // 在途期间并发乐观写入 h2（版本号前进）。
    await useReviewStore.getState().setHunkDecision(hunkKey2, 'accepted', true);
    release();
    await p1;

    // epoch guard：h1 的陈旧重拉快照不得覆盖 h2 的更新鲜乐观决定。
    assert.deepEqual(useReviewStore.getState().decisions, {
      [hunkKey]: 'accepted',
      [hunkKey2]: 'accepted',
    });
    assert.equal(useReviewStore.getState().totals().pending, 0);
  });

  it('rollback restores only the failed hunk and keeps concurrent optimistic decisions', async () => {
    const server = makeServer();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    setSharedApiClient(
      makeApi(server, {
        diff: planDiffTwoFiles,
        failKeys: new Set([hunkKey]),
        holdDecisionFor: (key) => (key === hunkKey ? gate : undefined),
      }),
    );
    await loadReview();

    // h1 乐观决定已应用、写回挂起且将失败；期间 h2 并发乐观写入成功。
    const p1 = useReviewStore.getState().setHunkDecision(hunkKey, 'accepted');
    await useReviewStore.getState().setHunkDecision(hunkKey2, 'accepted', true);
    release();
    await assert.rejects(p1, ApiClientError);

    // 只回滚 h1（提交前未决定）；h2 的并发乐观决定必须保留。
    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey2]: 'accepted' });
    assert.equal(useReviewStore.getState().totals().pending, 1);
    assert.match(useReviewStore.getState().error ?? '', /hunk decision write failed/);
  });

  it('acceptAllPending syncs readiness after bulk writes finish', async () => {
    // 初始冲突检测尚未完成（readiness=null）。
    const server = makeServer({ readiness: null });
    setSharedApiClient(makeApi(server, { diff: planDiffTwoFiles }));
    await loadReview();
    assert.equal(useReviewStore.getState().readinessKnown, false);
    assert.equal(mergeGate().canMerge, false);

    await useReviewStore.getState().acceptAllPending();

    assert.deepEqual(useReviewStore.getState().decisions, {
      [hunkKey]: 'accepted',
      [hunkKey2]: 'accepted',
    });
    assert.equal(useReviewStore.getState().bulkAccepting, false);
    assert.equal(useReviewStore.getState().readinessKnown, true);
    assert.equal(mergeGate().canMerge, true);
  });

  it('confirmMerge forwards forceMergeReason, highRiskFuseAck and CAS Head SHAs', async () => {
    let mergeBody: unknown = null;
    const runs = [
      {
        id: 'r1',
        subtaskId: 's1',
        attemptNumber: 1,
        status: 'completed',
        verifyExitCode: 2,
        startedAt: '2026-12-17T00:00:00.000Z',
      },
    ];
    const subtasks = [{ id: 's1', status: 'merged' }];
    const fuse = {
      triggered: true,
      fingerprint: 'fp_123',
      hits: [{ category: 'ci_workflow', filePath: '.github/workflows/ci.yml', detail: 'CI' }],
      inspectedFilesCount: 1,
    };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_o2',
      fetchImpl: async (url, init) => {
        if (url.includes(`/api/plans/${planId}/diff`)) return makeJsonResponse(200, planDiff);
        if (url.includes(`/api/plans/${planId}/review`)) {
          return makeJsonResponse(200, {
            planId,
            decisions: [{ hunkKey, decision: 'accepted', updatedAt: '2026-12-17T00:00:00.000Z' }],
            bulkAccepted: false,
            mergeReadiness: {
              ...readiness,
              integrationHeadSha: 'sha_int_1',
              targetHeadSha: 'sha_tgt_1',
            },
            highRiskFuse: fuse,
          });
        }
        if (url.includes(`/api/plans/${planId}/merge`)) {
          mergeBody = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          return makeJsonResponse(200, {
            plan: { ...plan, status: 'merged' },
            mergedCommit: 'm1',
            skippedHunkCount: 0,
            cleanedWorktreePaths: [],
            retainedIntegrationWorktreePath: null,
          });
        }
        return makeJsonResponse(200, { ...planDetail, runs, subtasks });
      },
    });
    setSharedApiClient(api);
    usePlanStore.setState((s) => ({
      ...s,
      planDetailsById: {
        ...s.planDetailsById,
        [planId]: { ...planDetail, subtasks: subtasks as never, runs: runs as never },
      },
    }));
    await loadReview();
    useReviewStore.getState().setForceMerge(true);
    useReviewStore.getState().setForceMergeReason('Verified');
    useReviewStore.getState().setHighRiskFuseAck(true);
    await useReviewStore.getState().confirmMerge();
    assert.deepEqual(mergeBody, {
      strategy: 'merge_commit',
      cleanupWorktrees: true,
      expectedIntegrationHeadSha: 'sha_int_1',
      expectedTargetHeadSha: 'sha_tgt_1',
      forceMergeReason: 'Verified',
      highRiskFuseAck: true,
      highRiskFuseFingerprint: 'fp_123',
    });
  });
});
