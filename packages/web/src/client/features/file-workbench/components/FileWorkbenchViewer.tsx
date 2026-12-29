import { AlertTriangle, RotateCcw, ScrollText } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import {
  type ExternalEditorId,
  isTauriDesktop,
  openExternalEditor,
} from '../../../shared/api/desktop-bridge.js';
import { isValidScopedDiffPayload } from '../../../shared/lib/diff-adapter.js';
import {
  computeReviewTotals,
  countVerifyFailures,
  resolveFullMergeGate,
} from '../../../shared/lib/merge-gate.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import { Button } from '../../../shared/ui/index.js';
import { usePlanStore } from '../../plan-dag/model.js';
import { useReviewStore } from '../../diff-review/model.js';
import { AllChangesDiffFilesList } from './AllChangesDiffFilesList.js';
import { AllChangesReviewHeader } from './AllChangesReviewHeader.js';
import { type FileWorkbenchViewerProps, normalizePath } from './file-viewer-helpers.js';
import { PlanReviewFooter } from './PlanReviewFooter.js';
import { QuickFilePickerPopover } from './QuickFilePickerPopover.js';
import { SingleFileViewerPane } from './SingleFileViewerPane.js';

export function FileWorkbenchViewer({
  workspace,
  channelId,
  vocab,
  activeTab,
  forceEmptyQuickOpen,
  isCompactSidebar = false,
  onEnterFullReview,
  recentFiles,
  knownFiles,
  knownTopLevelDirs,
  scopedDiff,
  activeDiffScope,
  activeSubtaskId = null,
  activeSubtaskTitle = null,
  activeSnapshotId = null,
  worktreeSnapshots = [],
  diffViewMode,
  focusedDiffFilePath,
  loadingDiff,
  diffError,
  hasActivePlan,
  planDiffNotice,
  mergeGateReason,
  onOpenSystemLog,
  pendingMarkKey,
  activePlanDetail,
  activePlan: activePlanProp = null,
  activePlanId = null,
  availableRoleCodes = [],
  rosterRoleNamesByCode,
  revertUndoToast = null,
  isWorktreeChannel,
  canMergeWorktree,
  canDiscardWorktree,
  applyingWorktree,
  discardingWorktree,
  mutatingPlan,
  onChangeDiffScope,
  onSelectSubtaskFilter,
  onSelectSnapshot,
  onRequestRestoreSnapshot,
  onOpenDiffFile,
  onOpenAllChanges,
  onFocusOutlineFile,
  onReturnToPlanReview,
  onUndoRevertToast,
  onDismissRevertToast,
  onChangeDiffViewMode,
  onRetryLoadDiff,
  onRevertFile,
  onUndoFile,
  onRevertHunk,
  onUndoHunk,
  onMergeWorktree,
  onDiscardWorktree,
  onOpenFilePath,
  onNotify,
}: FileWorkbenchViewerProps): ReactElement {
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [diffFileFilter, setDiffFileFilter] = useState('');
  const diffFileRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const isTauriEnv = isTauriDesktop();

  useEffect(() => {
    if (diffPaneCollapsed) {
      setEditorMenuOpen(false);
    }
  }, [diffPaneCollapsed]);

  useEffect(() => {
    setEditorMenuOpen(false);
  }, [workspace?.id, channelId, activeDiffScope]);

  const loadPlanDetail = usePlanStore((s) => s.loadPlanDetail);
  const planReceipts = usePlanStore((s) => s.deliveryReceiptsByPlanId);
  const worktreeCleanedByPlanId = usePlanStore((s) => s.worktreeCleanedByPlanId);

  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewWorkspaceId = useReviewStore((s) => s.workspaceId);
  const reviewChannelId = useReviewStore((s) => s.channelId);
  const reviewDecisions = useReviewStore((s) => s.decisions);
  const reviewReadiness = useReviewStore((s) => s.readiness);
  const reviewReadinessKnown = useReviewStore((s) => s.readinessKnown);
  const reviewBulkAccepted = useReviewStore((s) => s.bulkAccepted);
  const reviewBulkAck = useReviewStore((s) => s.bulkAck);
  const reviewDecisionFingerprint = useReviewStore((s) => s.decisionFingerprint);
  const reviewBulkAckFingerprint = useReviewStore((s) => s.bulkAckFingerprint);
  const reviewForceMerge = useReviewStore((s) => s.forceMerge);
  const reviewForceMergeReason = useReviewStore((s) => s.forceMergeReason);
  const reviewHighRiskFuse = useReviewStore((s) => s.highRiskFuse);
  const reviewHighRiskFuseAck = useReviewStore((s) => s.highRiskFuseAck);
  const reviewHighRiskFuseAckFingerprint = useReviewStore((s) => s.highRiskFuseAckFingerprint);
  const reviewCommentsByFile = useReviewStore((s) => s.commentsByFile);
  const reviewApplying = useReviewStore((s) => s.applying);
  const reviewBulkAccepting = useReviewStore((s) => s.bulkAccepting);
  const reviewPendingHunkKeys = useReviewStore((s) => s.pendingHunkKeys);
  const reviewDeliveryState = useReviewStore((s) => s.delivery);
  const reviewLoadStatus = useReviewStore((s) => s.loadStatus);
  const reviewLoading = useReviewStore((s) => s.loading);
  const reviewLastMergeResult = useReviewStore((s) => s.lastMergeResult);
  const reviewError = useReviewStore((s) => s.error);
  const reviewPrepare = useReviewStore((s) => s.prepare);
  const reviewLoad = useReviewStore((s) => s.loadReview);
  const reviewSetHunkDecision = useReviewStore((s) => s.setHunkDecision);
  const reviewAcceptAllPending = useReviewStore((s) => s.acceptAllPending);
  const reviewSetBulkAck = useReviewStore((s) => s.setBulkAck);
  const reviewSetForceMerge = useReviewStore((s) => s.setForceMerge);
  const reviewSetForceMergeReason = useReviewStore((s) => s.setForceMergeReason);
  const reviewSetHighRiskFuseAck = useReviewStore((s) => s.setHighRiskFuseAck);
  const reviewAddComment = useReviewStore((s) => s.addComment);
  const reviewOpenMergeDialog = useReviewStore((s) => s.openMergeDialog);
  const reviewOpenDropDialog = useReviewStore((s) => s.openDropDialog);

  const isPlanReviewMode =
    hasActivePlan &&
    activePlanId !== null &&
    activeDiffScope === 'all_plan' &&
    activeSubtaskId === null;
  const reviewBindsActivePlan =
    activePlanId !== null &&
    reviewPlanId === activePlanId &&
    reviewWorkspaceId === workspace?.id &&
    reviewChannelId !== null &&
    reviewChannelId === channelId;
  const reviewDataReady =
    reviewBindsActivePlan &&
    reviewLoadStatus === 'loaded' &&
    !reviewLoading &&
    activePlanDetail !== undefined;
  const reviewDataFailed = reviewBindsActivePlan && reviewLoadStatus === 'error' && !reviewLoading;
  const reviewDataLoading =
    isPlanReviewMode &&
    (!reviewBindsActivePlan ||
      reviewLoading ||
      reviewLoadStatus === 'loading' ||
      reviewLoadStatus === 'idle') &&
    !reviewDataFailed;

  useEffect(() => {
    if (!isPlanReviewMode || activePlanId === null || workspace === null) {
      return;
    }
    if (
      reviewPlanId !== activePlanId ||
      reviewWorkspaceId !== workspace.id ||
      reviewChannelId !== channelId
    ) {
      void reviewPrepare(activePlanId, workspace.id, channelId);
    }
  }, [
    isPlanReviewMode,
    activePlanId,
    workspace,
    channelId,
    reviewPlanId,
    reviewWorkspaceId,
    reviewChannelId,
    reviewPrepare,
  ]);

  const needsPlanDetail = hasActivePlan && activePlanDetail === undefined && activePlanId !== null;
  useEffect(() => {
    if (!needsPlanDetail || activePlanId === null) return;
    void loadPlanDetail(activePlanId).catch(() => {});
  }, [needsPlanDetail, activePlanId, loadPlanDetail]);

  const files = scopedDiff?.files ?? [];
  const totalDiffLines = useMemo(
    () => files.reduce((sum, f) => sum + f.hunks.reduce((hs, h) => hs + h.lines.length, 0), 0),
    [files],
  );
  const activeReviewDecisions = isPlanReviewMode && reviewBindsActivePlan ? reviewDecisions : {};
  const planReviewTotals = useMemo(
    () => (isPlanReviewMode ? computeReviewTotals(files, activeReviewDecisions) : null),
    [isPlanReviewMode, files, activeReviewDecisions],
  );
  const rawTotalAdd = scopedDiff?.totalAdditions ?? 0;
  const rawTotalDel = scopedDiff?.totalDeletions ?? 0;
  const totalAdd = planReviewTotals !== null ? planReviewTotals.add : rawTotalAdd;
  const totalDel = planReviewTotals !== null ? planReviewTotals.del : rawTotalDel;
  const totalsBasis =
    isPlanReviewMode && planReviewTotals !== null
      ? planReviewTotals.rejected > 0
        ? 'review-excluding-rejected'
        : 'review'
      : 'raw';
  const effectiveTargetPath = scopedDiff?.targetPath ?? workspace?.repoPath ?? null;
  const normalizedFocusedPath =
    focusedDiffFilePath !== null ? normalizePath(focusedDiffFilePath) : null;

  const trimmedFileFilter = diffFileFilter.trim().toLowerCase();
  const visibleFiles = useMemo(() => {
    if (trimmedFileFilter.length === 0) {
      return files;
    }
    return files.filter((f) => f.filePath.toLowerCase().includes(trimmedFileFilter));
  }, [files, trimmedFileFilter]);

  useEffect(() => {
    if (activeTab?.kind === 'file' || normalizedFocusedPath === null) {
      return;
    }
    const targetEl = diffFileRefs.current.get(normalizedFocusedPath);
    if (targetEl !== undefined && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeTab?.kind, normalizedFocusedPath, visibleFiles]);

  const isReadOnlyDiffScope =
    activeSubtaskId !== null ||
    activeSnapshotId !== null ||
    (hasActivePlan && activeDiffScope === 'all_plan');
  const canWriteWorkspaceDiff =
    workspace !== null &&
    workspace.kind !== 'virtual' &&
    activeSnapshotId === null &&
    activeSubtaskId === null &&
    !hasActivePlan;

  const activePlan = activePlanDetail?.plan ?? activePlanProp ?? null;
  const planReviewReadOnly =
    activePlan?.status !== 'ready_to_merge' ||
    !isValidScopedDiffPayload(scopedDiff) ||
    files.length === 0;
  const planDelivery =
    activePlan?.status === 'merged'
      ? 'merged'
      : activePlan?.status === 'cancelled'
        ? 'dropped'
        : reviewBindsActivePlan
          ? reviewDeliveryState
          : 'pending';
  const isCompactPlanSidebar = isCompactSidebar && isPlanReviewMode;
  const verifyFailedCount = useMemo(
    () =>
      activePlanDetail !== undefined
        ? countVerifyFailures(activePlanDetail.subtasks, activePlanDetail.runs)
        : 0,
    [activePlanDetail],
  );
  const reviewPendingWriteCount = reviewBindsActivePlan
    ? Object.keys(reviewPendingHunkKeys).length + (reviewBulkAccepting ? 1 : 0)
    : 0;
  const planMergeGate = useMemo(() => {
    if (!isPlanReviewMode || planReviewTotals === null) {
      return null;
    }
    const samePlan = reviewBindsActivePlan;
    return resolveFullMergeGate({
      delivery: planDelivery,
      planStatus: activePlan?.status ?? null,
      readinessKnown: samePlan ? reviewReadinessKnown : false,
      conflictCheckSupported: samePlan ? (reviewReadiness?.conflictCheckSupported ?? false) : false,
      conflictFiles: samePlan ? (reviewReadiness?.conflictFiles ?? []) : [],
      ...(samePlan && reviewReadiness?.mainAhead !== undefined
        ? { mainAhead: reviewReadiness.mainAhead }
        : {}),
      totals: planReviewTotals,
      verifyFailedCount,
      forceMerge: samePlan ? reviewForceMerge : false,
      forceMergeReason: samePlan ? reviewForceMergeReason : '',
      requireForceMergeReason: true,
      bulkAccepted: samePlan ? reviewBulkAccepted : false,
      bulkAck: samePlan ? reviewBulkAck : false,
      decisionFingerprint: samePlan ? reviewDecisionFingerprint : null,
      bulkAckFingerprint: samePlan ? reviewBulkAckFingerprint : null,
      highRiskFuseTriggered: samePlan ? reviewHighRiskFuse?.triggered === true : false,
      highRiskFuseSignedOff: samePlan
        ? reviewHighRiskFuse?.triggered === true &&
          reviewHighRiskFuseAck &&
          reviewHighRiskFuseAckFingerprint === reviewHighRiskFuse.fingerprint
        : false,
      truncated: scopedDiff?.truncated === true,
      pendingWriteCount: reviewPendingWriteCount,
      baselineMode: activePlan?.baselineMode ?? null,
      dirtySnapshotCommit: activePlan?.dirtySnapshotCommit ?? null,
      targetBranch: activePlan?.targetBranch ?? null,
    });
  }, [
    isPlanReviewMode,
    planReviewTotals,
    reviewBindsActivePlan,
    planDelivery,
    activePlan?.status,
    activePlan?.baselineMode,
    activePlan?.dirtySnapshotCommit,
    activePlan?.targetBranch,
    reviewReadinessKnown,
    reviewReadiness,
    verifyFailedCount,
    reviewForceMerge,
    reviewForceMergeReason,
    reviewHighRiskFuse,
    reviewHighRiskFuseAck,
    reviewHighRiskFuseAckFingerprint,
    reviewBulkAccepted,
    reviewBulkAck,
    reviewDecisionFingerprint,
    reviewBulkAckFingerprint,
    scopedDiff?.truncated,
    reviewPendingWriteCount,
  ]);

  if (activeTab === null && forceEmptyQuickOpen) {
    return (
      <div className="wb-empty-quick-open">
        <div className="wb-empty-quick-open-inner">
          <div className="wb-empty-quick-open-head">
            <strong>快速打开文件</strong>
            <span className="muted text-xs">输入文件名检索，或展开文件树点击任意文件预览</span>
          </div>
          <QuickFilePickerPopover
            workspaceId={workspace?.id ?? null}
            channelId={channelId}
            workspaceKind={workspace?.kind ?? null}
            recentFiles={recentFiles}
            inline={true}
            onSelectFile={(p) => onOpenFilePath(p, 'quick_open')}
          />
        </div>
      </div>
    );
  }

  if (activeTab !== null && activeTab.kind === 'file' && workspace !== null) {
    const normTabPath = normalizePath(activeTab.path);
    const matchedDiff = files.find((f) => normalizePath(f.filePath) === normTabPath);
    return (
      <SingleFileViewerPane
        key={`${workspace.id}:${channelId ?? ''}:${activeTab.id}`}
        tab={activeTab}
        workspace={workspace}
        channelId={channelId}
        vocab={vocab}
        diffEntry={matchedDiff}
        activeDiffScope={activeDiffScope}
        loadingDiff={loadingDiff}
        diffViewMode={diffViewMode}
        pendingMarkKey={pendingMarkKey}
        readOnlyDiffActions={isReadOnlyDiffScope}
        canWriteWorkspaceDiff={canWriteWorkspaceDiff}
        hasActivePlan={hasActivePlan}
        knownFiles={knownFiles}
        knownTopLevelDirs={knownTopLevelDirs}
        onChangeDiffViewMode={onChangeDiffViewMode}
        onOpenAllChanges={onOpenAllChanges}
        onReturnToPlanReview={onReturnToPlanReview}
        onRevertFile={onRevertFile}
        onUndoFile={onUndoFile}
        onRevertHunk={onRevertHunk}
        onUndoHunk={onUndoHunk}
        onOpenFilePath={onOpenFilePath}
        onNotify={onNotify}
      />
    );
  }

  async function handleOpenWorkspaceEditor(editor: ExternalEditorId): Promise<void> {
    setEditorMenuOpen(false);
    if (!isTauriEnv) {
      onNotify(
        'warning',
        '无法唤起编辑器',
        '浏览器模式不支持直接唤起本地编辑器，请在桌面客户端中使用。',
      );
      return;
    }
    if (!effectiveTargetPath) {
      onNotify('warning', '无法唤起编辑器', '当前目录没有可打开的本地路径。');
      return;
    }
    try {
      await openExternalEditor(editor, effectiveTargetPath);
      onNotify('info', '已唤起外部编辑器', `正在用 ${editor} 打开 ${effectiveTargetPath}`);
    } catch (err) {
      const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
      if (msg.startsWith('TARGET_NOT_FOUND:')) {
        onNotify('warning', '目标文件不存在', '目标文件不存在或已被移动，请刷新工作台后重试。');
      } else {
        onNotify(
          'warning',
          '唤起编辑器失败',
          msg.length > 0 ? msg : '请确认对应编辑器已安装并在 PATH 中。',
        );
      }
    }
  }

  const subtasks = activePlanDetail?.subtasks ?? [];
  const activeSnapshot =
    activeSnapshotId !== null
      ? (worktreeSnapshots.find((s) => s.id === activeSnapshotId) ?? null)
      : null;

  const scopeRouteText = (() => {
    const targetBranch =
      scopedDiff?.targetBranch ?? activePlan?.targetBranch ?? workspace?.defaultBranch ?? 'main';
    if (activeSubtaskId !== null) {
      return `子任务 · ${activeSubtaskTitle ?? activeSubtaskId} → ${targetBranch}`;
    }
    if (activeSnapshot !== null) {
      const snapName = activeSnapshot.branchName ?? activeSnapshot.id.slice(0, 8);
      return `快照 ${snapName} → ${targetBranch}`;
    }
    if (hasActivePlan && activeDiffScope === 'all_plan') {
      const srcBranch = activePlan?.integrationBranch ?? 'integration';
      return `${srcBranch} → ${targetBranch}`;
    }
    if (typeof activeDiffScope === 'string' && activeDiffScope.startsWith('role:')) {
      const code = activeDiffScope.slice('role:'.length);
      return `${vocab.scopeRolePrefix}${code} → ${targetBranch}`;
    }
    if (isWorktreeChannel) {
      return `worktree → ${targetBranch}`;
    }
    return workspace?.name ?? vocab.paneTitle;
  })();

  const scopeReadOnlyLabel =
    activeDiffScope === 'working_tree'
      ? '所有更改'
      : activeDiffScope === 'last_turn'
        ? '上一轮更改'
        : typeof activeDiffScope === 'string' && activeDiffScope.startsWith('role:')
          ? `${vocab.scopeRolePrefix}${activeDiffScope.slice('role:'.length)}`
          : activeDiffScope;

  const showPlanLoadingPlaceholder =
    hasActivePlan &&
    activeDiffScope === 'all_plan' &&
    activeSubtaskId === null &&
    scopedDiff === undefined &&
    diffError === null &&
    planDiffNotice === null;

  return (
    <div
      className={`wb-all-changes-pane${isCompactPlanSidebar ? ' v6-ev-compact' : ' v6-ev-full'}`}
      data-diff-scope={
        activeSubtaskId !== null
          ? 'subtask'
          : activeSnapshotId !== null
            ? 'snapshot'
            : activeDiffScope
      }
      data-subtask-id={activeSubtaskId ?? undefined}
      data-snapshot-id={activeSnapshotId ?? undefined}
    >
      <AllChangesReviewHeader
        workspace={workspace}
        vocab={vocab}
        scopedDiff={scopedDiff}
        activeDiffScope={activeDiffScope}
        activeSubtaskId={activeSubtaskId}
        activeSubtaskTitle={activeSubtaskTitle}
        activeSnapshotId={activeSnapshotId}
        activeSnapshot={activeSnapshot}
        worktreeSnapshots={worktreeSnapshots}
        subtasks={subtasks}
        availableRoleCodes={availableRoleCodes}
        rosterRoleNamesByCode={rosterRoleNamesByCode}
        hasActivePlan={hasActivePlan}
        isPlanReviewMode={isPlanReviewMode}
        isCompactSidebar={isCompactSidebar}
        planReviewReadOnly={planReviewReadOnly}
        reviewBindsActivePlan={reviewBindsActivePlan}
        reviewDataReady={reviewDataReady}
        reviewDataFailed={reviewDataFailed}
        reviewBulkAccepting={reviewBulkAccepting}
        reviewApplying={reviewApplying}
        planReviewTotals={planReviewTotals}
        rawTotalAdd={rawTotalAdd}
        rawTotalDel={rawTotalDel}
        totalAdd={totalAdd}
        totalDel={totalDel}
        totalsBasis={totalsBasis}
        scopeRouteText={scopeRouteText}
        scopeReadOnlyLabel={scopeReadOnlyLabel}
        filesCount={files.length}
        diffViewMode={diffViewMode}
        loadingDiff={loadingDiff}
        diffError={diffError}
        diffFileFilter={diffFileFilter}
        editorMenuOpen={editorMenuOpen}
        isTauriEnv={isTauriEnv}
        isWorktreeChannel={isWorktreeChannel}
        canMergeWorktree={canMergeWorktree}
        canDiscardWorktree={canDiscardWorktree}
        applyingWorktree={applyingWorktree}
        discardingWorktree={discardingWorktree}
        mutatingPlan={mutatingPlan}
        revertUndoToast={revertUndoToast}
        pendingMarkKey={pendingMarkKey}
        activePlan={activePlan}
        setEditorMenuOpen={setEditorMenuOpen}
        setDiffFileFilter={setDiffFileFilter}
        onChangeDiffScope={onChangeDiffScope}
        onSelectSubtaskFilter={onSelectSubtaskFilter}
        onSelectSnapshot={onSelectSnapshot}
        onRequestRestoreSnapshot={onRequestRestoreSnapshot}
        onEnterFullReview={onEnterFullReview}
        onChangeDiffViewMode={onChangeDiffViewMode}
        onRetryLoadDiff={onRetryLoadDiff}
        onOpenWorkspaceEditor={(ed) => void handleOpenWorkspaceEditor(ed)}
        onMergeWorktree={onMergeWorktree}
        onDiscardWorktree={onDiscardWorktree}
        onAcceptAllPending={() => void reviewAcceptAllPending().catch(() => {})}
        onUndoRevertToast={onUndoRevertToast}
        onDismissRevertToast={onDismissRevertToast}
      />

      <div
        className={`diff-body scroller-xy${activeSubtaskId !== null ? ' wb-subtask-diff-panel' : ''}`}
      >
        {mergeGateReason !== null && !hasActivePlan ? (
          <div className="merge-gate-reason" role="status">
            不能合入：{mergeGateReason}
          </div>
        ) : null}
        {planDiffNotice !== null ? (
          <div className="status-banner info" role="status">
            <span className="row-sm text-sm">{planDiffNotice}</span>
          </div>
        ) : null}

        {isPlanReviewMode &&
        reviewBindsActivePlan &&
        reviewReadiness !== null &&
        reviewReadiness.conflictCheckSupported &&
        reviewReadiness.conflictFiles.length > 0 ? (
          <div className="form-error" role="alert" id="summary-conflict">
            <AlertTriangle size={14} strokeWidth={1.6} />
            <span>
              与 main 有冲突（{reviewReadiness.conflictFiles.join('、')}）
              {reviewReadiness.mainAhead > 0
                ? `，main 已前进 ${reviewReadiness.mainAhead} 个提交`
                : ''}
            </span>
          </div>
        ) : null}

        {isPlanReviewMode && reviewDataLoading ? (
          <div className="status-banner info" role="status" data-testid="review-loading-banner">
            <span className="row-sm text-sm">正在加载审阅数据…</span>
          </div>
        ) : null}

        {isPlanReviewMode && reviewBindsActivePlan && reviewError !== null ? (
          <div className="form-error row-between" role="alert" data-testid="review-error-banner">
            <span className="row-sm min-w-0">
              <AlertTriangle size={14} strokeWidth={1.5} />
              <span>审阅数据加载失败：{reviewError}</span>
            </span>
            <Button
              size="sm"
              variant="ghost"
              data-act="review-retry-load"
              onClick={() => void reviewLoad()}
            >
              <RotateCcw size={14} strokeWidth={1.5} />
              <span>重试加载审阅数据</span>
            </Button>
          </div>
        ) : null}

        {diffError !== null ? (
          <div className="form-error row-between" role="alert">
            <span className="row-sm min-w-0">
              <AlertTriangle size={14} strokeWidth={1.5} />
              <span>{diffError}</span>
            </span>
            <Button size="sm" variant="ghost" loading={loadingDiff} onClick={onRetryLoadDiff}>
              <RotateCcw size={14} strokeWidth={1.5} />
              <span>重试</span>
            </Button>
            <Button size="sm" variant="ghost" onClick={onOpenSystemLog}>
              <ScrollText size={14} strokeWidth={1.5} />
              <span>查看日志</span>
            </Button>
          </div>
        ) : null}

        {scopedDiff?.truncated ? (
          <div className="status-banner warning" role="status">
            <span className="row-sm text-sm">
              <AlertTriangle size={14} strokeWidth={1.5} />
              <span>变更内容较多，已按总预算截断部分行，可按需展开或查看单个文件。</span>
            </span>
          </div>
        ) : null}

        {showPlanLoadingPlaceholder ? (
          <div className="diff-empty-state" role="status">
            {loadingDiff ? '正在加载计划变更…' : '正在准备计划摘要…'}
          </div>
        ) : loadingDiff && scopedDiff === undefined && diffError === null ? (
          <div className="diff-empty-state" role="status">
            {activeSubtaskId !== null
              ? `正在加载子任务「${activeSubtaskTitle ?? activeSubtaskId}」的变更…`
              : '正在加载代码变更…'}
          </div>
        ) : files.length === 0 ? (
          diffError !== null ? null : (
            <div className="diff-empty-state">
              {planDiffNotice ??
                (activeSubtaskId !== null
                  ? `这里会显示子任务「${activeSubtaskTitle ?? activeSubtaskId}」产生的文件改动；当前还没有检测到差异，可返回计划总计或查看任务详情。`
                  : hasActivePlan
                    ? '这里会列出这个计划触碰的每个文件；计划还没有产生文件改动。'
                    : '这个线程还没有计划，也没有改动。')}
            </div>
          )
        ) : visibleFiles.length === 0 ? (
          <div className="diff-empty-state">
            <span>
              没有匹配「{diffFileFilter.trim()}」的改动文件；换个路径关键词，或清空筛选查看全部。
            </span>
            <Button size="sm" variant="ghost" onClick={() => setDiffFileFilter('')}>
              清空筛选
            </Button>
          </div>
        ) : (
          <AllChangesDiffFilesList
            visibleFiles={visibleFiles}
            vocab={vocab}
            diffViewMode={diffViewMode}
            normalizedFocusedPath={normalizedFocusedPath}
            pendingMarkKey={pendingMarkKey}
            totalDiffLines={totalDiffLines}
            isCompactSidebar={isCompactSidebar}
            isCompactPlanSidebar={isCompactPlanSidebar}
            isPlanReviewMode={isPlanReviewMode}
            isReadOnlyDiffScope={isReadOnlyDiffScope}
            canWriteWorkspaceDiff={canWriteWorkspaceDiff}
            planReviewReadOnly={planReviewReadOnly}
            channelId={channelId}
            activePlan={activePlan}
            planDelivery={planDelivery}
            activeReviewDecisions={activeReviewDecisions}
            reviewBindsActivePlan={reviewBindsActivePlan}
            reviewPendingHunkKeys={reviewPendingHunkKeys}
            reviewCommentsByFile={reviewCommentsByFile}
            diffFileRefs={diffFileRefs}
            onFocusOutlineFile={onFocusOutlineFile}
            onEnterFullReview={onEnterFullReview}
            onOpenDiffFile={onOpenDiffFile}
            onSetHunkDecision={(hunkKey, decision) => {
              void reviewSetHunkDecision(hunkKey, decision).catch(() => {});
            }}
            onAddComment={(fp, text) => reviewAddComment(fp, text)}
            onRevertFile={onRevertFile}
            onUndoFile={onUndoFile}
            onRevertHunk={onRevertHunk}
            onUndoHunk={onUndoHunk}
          />
        )}
      </div>

      {isPlanReviewMode && !isCompactSidebar && planMergeGate !== null ? (
        <PlanReviewFooter
          activePlan={activePlan}
          activePlanId={activePlanId}
          activePlanDetail={activePlanDetail}
          planDelivery={planDelivery}
          planMergeGate={planMergeGate}
          planReceipts={planReceipts}
          worktreeCleanedByPlanId={worktreeCleanedByPlanId}
          reviewBindsActivePlan={reviewBindsActivePlan}
          reviewLastMergeResult={reviewLastMergeResult}
          reviewApplying={reviewApplying}
          reviewDataReady={reviewDataReady}
          reviewDataFailed={reviewDataFailed}
          reviewError={reviewError}
          reviewForceMerge={reviewForceMerge}
          reviewForceMergeReason={reviewForceMergeReason}
          reviewHighRiskFuse={reviewHighRiskFuse}
          reviewHighRiskFuseAck={reviewHighRiskFuseAck}
          reviewHighRiskFuseAckFingerprint={reviewHighRiskFuseAckFingerprint}
          reviewBulkAccepted={reviewBulkAccepted}
          reviewBulkAck={reviewBulkAck}
          reviewDecisionFingerprint={reviewDecisionFingerprint}
          reviewBulkAckFingerprint={reviewBulkAckFingerprint}
          reviewPendingWriteCount={reviewPendingWriteCount}
          verifyFailedCount={verifyFailedCount}
          onOpenMergeDialog={reviewOpenMergeDialog}
          onOpenDropDialog={reviewOpenDropDialog}
          onSetForceMerge={reviewSetForceMerge}
          onSetForceMergeReason={reviewSetForceMergeReason}
          onSetHighRiskFuseAck={reviewSetHighRiskFuseAck}
          onSetBulkAck={reviewSetBulkAck}
        />
      ) : null}
    </div>
  );
}
