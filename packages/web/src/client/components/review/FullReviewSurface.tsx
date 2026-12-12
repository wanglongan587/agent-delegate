import { ArrowLeft, Search } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef } from 'react';
import {
  computeReviewTotals,
  countVerifyFailures,
  fileDecisionState,
  resolveFullMergeGate,
} from '../../lib/merge-gate.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import { planStatusWord } from '../../lib/status-dict.js';
import { ReviewFileBlock } from './ReviewFileBlock.js';

const FILE_STATE_SHORT = {
  accepted: '接受',
  rejected: '拒绝',
  partial: '部分',
  pending: '未看',
} as const;

export function FullReviewSurface(): ReactElement | null {
  const open = useReviewStore((s) => s.open);
  const planId = useReviewStore((s) => s.planId);
  const diff = useReviewStore((s) => s.diff);
  const decisions = useReviewStore((s) => s.decisions);
  const readiness = useReviewStore((s) => s.readiness);
  const readinessKnown = useReviewStore((s) => s.readinessKnown);
  const loading = useReviewStore((s) => s.loading);
  const error = useReviewStore((s) => s.error);
  const fileFilter = useReviewStore((s) => s.fileFilter);
  const viewMode = useReviewStore((s) => s.viewMode);
  const bulkAccepted = useReviewStore((s) => s.bulkAccepted);
  const bulkAck = useReviewStore((s) => s.bulkAck);
  const forceMerge = useReviewStore((s) => s.forceMerge);
  const commentsByFile = useReviewStore((s) => s.commentsByFile);
  const mergeDialogOpen = useReviewStore((s) => s.mergeDialogOpen);
  const dropDialogOpen = useReviewStore((s) => s.dropDialogOpen);
  const applying = useReviewStore((s) => s.applying);
  const reviewDelivery = useReviewStore((s) => s.delivery);
  const lastMergeResult = useReviewStore((s) => s.lastMergeResult);

  const closeReview = useReviewStore((s) => s.closeReview);
  const setFileFilter = useReviewStore((s) => s.setFileFilter);
  const setViewMode = useReviewStore((s) => s.setViewMode);
  const setHunkDecision = useReviewStore((s) => s.setHunkDecision);
  const acceptAllPending = useReviewStore((s) => s.acceptAllPending);
  const setBulkAck = useReviewStore((s) => s.setBulkAck);
  const setForceMerge = useReviewStore((s) => s.setForceMerge);
  const addComment = useReviewStore((s) => s.addComment);
  const openMergeDialog = useReviewStore((s) => s.openMergeDialog);
  const openDropDialog = useReviewStore((s) => s.openDropDialog);
  const loadReview = useReviewStore((s) => s.loadReview);

  const planDetailsById = usePlanStore((s) => s.planDetailsById);

  const fileRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const detail = planId !== null ? planDetailsById[planId] : undefined;
  const plan = detail?.plan;
  const delivery =
    plan?.status === 'merged' ? 'merged' : plan?.status === 'cancelled' ? 'dropped' : reviewDelivery;
  // P2-2：只有待验收计划可交互（hunk 决定/放弃）；待批准/执行中计划只读，状态词如实。
  const readOnly = plan?.status !== 'ready_to_merge';

  const totals = useMemo(() => computeReviewTotals(diff?.files ?? [], decisions), [diff, decisions]);
  const verifyFailedCount = useMemo(
    () => (detail !== undefined ? countVerifyFailures(detail.subtasks, detail.runs) : 0),
    [detail],
  );

  const gate = resolveFullMergeGate({
    delivery,
    planStatus: plan?.status ?? null,
    readinessKnown,
    conflictCheckSupported: readiness?.conflictCheckSupported ?? false,
    conflictFiles: readiness?.conflictFiles ?? [],
    ...(readiness?.mainAhead !== undefined ? { mainAhead: readiness.mainAhead } : {}),
    totals,
    verifyFailedCount,
    forceMerge,
    bulkAccepted,
    bulkAck,
    truncated: diff?.truncated === true,
  });

  const files = diff?.files ?? [];
  const filteredFiles = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    return q.length === 0 ? files : files.filter((f) => f.filePath.toLowerCase().includes(q));
  }, [files, fileFilter]);

  // Esc 退出（ dialogs 优先由各自 a11y 处理；这里仅处理 surface 级退出）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !mergeDialogOpen && !dropDialogOpen) {
        closeReview();
      }
    };
    globalThis.window?.addEventListener('keydown', onKey);
    return () => globalThis.window?.removeEventListener('keydown', onKey);
  }, [open, mergeDialogOpen, dropDialogOpen, closeReview]);

  if (!open) {
    return null;
  }

  const statusChip =
    plan?.status === 'merged'
      ? { label: '已合入', cls: 'chip chip--add' }
      : plan?.status === 'cancelled'
        ? { label: '已放弃', cls: 'chip chip--del' }
        : plan?.status === 'ready_to_merge'
          ? { label: '待你验收', cls: 'chip chip--attend' }
          : { label: planStatusWord(plan?.status ?? 'draft'), cls: 'chip' };

  function jumpToFile(path: string): void {
    const el = fileRefs.current.get(path);
    el?.scrollIntoView({ block: 'start' });
  }

  return (
    <aside id="review-full" className="review-full" aria-label="全宽审阅">
      <div className="review-head">
        <button type="button" id="btn-review-exit" className="btn btn-sm" onClick={closeReview}>
          <ArrowLeft size={14} strokeWidth={1.6} />
          <span>返回对话</span>
        </button>
        <strong className="review-title">{plan?.title ?? '执行计划'}</strong>
        <span className={statusChip.cls}>{statusChip.label}</span>
        <span className="review-head-spacer" />
        <span className="muted review-head-hint">全宽审阅 · 代码行不折行（横向滚动）</span>
        <button type="button" className="btn btn-sm btn-ghost" onClick={closeReview}>Esc</button>
      </div>

      <div className="review-scope">
        <span id="review-totals" className="review-totals">
          <span className="diff-stat-add">+{totals.add}</span>
          <span className="diff-stat-del">-{totals.del}</span>
        </span>
        <span className="muted">作用域</span>
        <span className="review-scope-label">计划总计</span>
        <span id="review-decision-counts" className="muted">
          {totals.accepted} 接受 · {totals.rejected} 拒绝 · {totals.pending} 未看
        </span>
        <span className="review-head-spacer" />
        <div className="segmented review-view-toggle" role="group" aria-label="视图">
          <button type="button" className="segmented-btn" data-mode="unified" aria-pressed={viewMode === 'unified'} onClick={() => setViewMode('unified')}>统一</button>
          <button type="button" className="segmented-btn" data-mode="split" aria-pressed={viewMode === 'split'} onClick={() => setViewMode('split')}>双栏</button>
        </div>
      </div>

      <div className="review-filter">
        <Search size={14} strokeWidth={1.6} aria-hidden="true" />
        <input
          id="review-file-filter"
          type="text"
          placeholder="筛选文件…"
          aria-label="筛选文件"
          value={fileFilter}
          onChange={(e) => setFileFilter(e.target.value)}
        />
        <span className="review-head-spacer" />
        {!readOnly ? (
          <button type="button" id="btn-review-accept-all" className="btn btn-sm btn-ghost" disabled={totals.pending === 0} onClick={() => { void acceptAllPending(); }}>
            未看的全部接受
          </button>
        ) : null}
      </div>

      {error !== null ? (
        <div className="form-error review-error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => { void loadReview(); }}>重试</button>
        </div>
      ) : null}

      {diff?.truncated === true ? (
        <div className="status-banner warning review-truncated" role="alert">
          变更内容较多，已按总预算截断部分行；无法完整审阅，暂不能合入。请缩小计划范围或查看单个文件。
        </div>
      ) : null}

      <div className="review-body">
        <nav className="review-outline" aria-label="文件大纲">
          {files.map((f) => {
            const st = fileDecisionState(f, decisions);
            const chipCls = st === 'accepted' ? 'chip chip--add' : st === 'rejected' ? 'chip chip--del' : 'chip';
            return (
              <button type="button" key={f.filePath} className="review-outline-item" data-path={f.filePath} onClick={() => jumpToFile(f.filePath)}>
                <span className="review-outline-name mono">{f.filePath.split('/').pop()}</span>
                <span className={chipCls}>{FILE_STATE_SHORT[st]}</span>
              </button>
            );
          })}
        </nav>

        <div className="review-files">
          {loading && diff === null ? (
            <div className="review-empty muted">正在加载计划变更…</div>
          ) : files.length === 0 ? (
            <div className="review-empty">
              <div className="review-empty-title">这个计划还没有产生文件改动</div>
              <div className="muted">
                这里会列出计划触碰的每个文件；等子任务改完文件后再回来看。
              </div>
            </div>
          ) : filteredFiles.length === 0 ? (
            <div className="review-empty">
              <div className="review-empty-title">没有匹配的文件</div>
              <div className="muted">
                这里会列出这个计划触碰的每个文件；当前筛选条件下没有匹配项。
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setFileFilter('')}>
                清除筛选
              </button>
            </div>
          ) : (
            filteredFiles.map((f) => (
              <div
                key={f.filePath}
                ref={(el) => {
                  if (el !== null) fileRefs.current.set(f.filePath, el);
                  else fileRefs.current.delete(f.filePath);
                }}
              >
                <ReviewFileBlock
                  file={f}
                  decisions={decisions}
                  viewMode={viewMode}
                  readOnly={readOnly}
                  comments={commentsByFile[f.filePath] ?? []}
                  onDecision={(key, decision) => { void setHunkDecision(key, decision); }}
                  onComment={(text) => { void addComment(f.filePath, text); }}
                />
              </div>
            ))
          )}
        </div>
      </div>

      <div className="review-foot">
        {delivery === 'merged' ? (
          <div className="review-foot-note muted">
            已合入 main（1 个 merge commit{lastMergeResult && lastMergeResult.skippedHunkCount > 0 ? ` · 跳过 ${lastMergeResult.skippedHunkCount} 个被拒 hunk` : ''}）。
            要撤销只能整批 <span className="mono">git revert -m 1</span>，不能单独撤掉某个子任务。
            {lastMergeResult?.retainedIntegrationWorktreePath ? '被拒 hunk 仍留在集成工作树。' : ''}
          </div>
        ) : delivery === 'dropped' ? (
          <div className="review-foot-note muted">这次交付已放弃，工作树已回收，main 未被改动。</div>
        ) : (
          <>
            <div className="review-foot-row">
              <button
                type="button"
                id="btn-review-merge"
                className={`btn${gate.canMerge ? ' btn--verify' : ''}`}
                disabled={!gate.canMerge || applying}
                title={gate.canMerge ? undefined : gate.reason ?? undefined}
                onClick={openMergeDialog}
              >
                合入 main…
              </button>
              <span id="review-gate-why" className="gate-why">{gate.canMerge ? '' : `不能合入：${gate.reason}`}</span>
              <span className="review-head-spacer" />
              {plan?.status === 'ready_to_merge' ? (
                <button type="button" id="btn-review-drop" className="btn btn-sm btn-danger" disabled={applying} onClick={openDropDialog}>
                  放弃这次交付
                </button>
              ) : null}
            </div>
            {verifyFailedCount > 0 ? (
              <label className="review-check muted">
                <input id="review-override-verify" type="checkbox" checked={forceMerge} onChange={(e) => setForceMerge(e.target.checked)} />
                我知道有 {verifyFailedCount} 个子任务验证失败，仍要合入
              </label>
            ) : null}
            {bulkAccepted ? (
              <label className="review-check muted">
                <input id="review-bulk-ack" type="checkbox" checked={bulkAck} onChange={(e) => setBulkAck(e.target.checked)} />
                有 hunk 是批量接受的，我没有逐个看过
              </label>
            ) : null}
            <div className="review-foot-note muted">
              合入 = 在 main 上生成 1 个 merge commit（保留子任务 commit）。<b>合入前</b>：按 hunk 接受/拒绝，只合入接受的部分；被拒绝的 hunk 仍留在工作树（不丢弃），下一轮可再处理。<b>合入后</b>：只能整批 <span className="mono">git revert -m 1</span>，不能单独撤掉某个子任务。
            </div>
          </>
        )}
      </div>
    </aside>
  );
}