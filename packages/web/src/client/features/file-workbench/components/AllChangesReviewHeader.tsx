import type {
  DiffScope,
  ExecutionPlan,
  PlanDetailResponse,
  ScopedDiffResponse,
  Workspace,
  WorktreeSnapshot,
} from '@agent-delegate/contracts';
import {
  Check,
  ChevronDown,
  Expand,
  ExternalLink,
  History,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { ReactElement } from 'react';
import type { ExternalEditorId } from '../../../shared/api/desktop-bridge.js';
import type { ReviewTotals } from '../../../shared/lib/merge-gate.js';
import type { WorkspaceVocab } from '../../../shared/lib/vocab.js';
import type { DiffViewMode } from '../../../shared/state/types.js';
import { Button, Popover } from '../../../shared/ui/index.js';

interface AllChangesReviewBarProps {
  readonly workspace: Workspace | null;
  readonly vocab: WorkspaceVocab;
  readonly scopedDiff: ScopedDiffResponse | undefined;
  readonly activeDiffScope: DiffScope;
  readonly activeSubtaskId: string | null;
  readonly activeSubtaskTitle: string | null;
  readonly activeSnapshotId: string | null;
  readonly activeSnapshot: WorktreeSnapshot | null;
  readonly worktreeSnapshots: readonly WorktreeSnapshot[];
  readonly subtasks: PlanDetailResponse['subtasks'];
  readonly availableRoleCodes: readonly string[];
  readonly rosterRoleNamesByCode: ReadonlyMap<string, string> | undefined;
  readonly hasActivePlan: boolean;
  readonly isPlanReviewMode: boolean;
  readonly isCompactSidebar: boolean;
  readonly planReviewReadOnly: boolean;
  readonly reviewBindsActivePlan: boolean;
  readonly reviewDataReady: boolean;
  readonly reviewDataFailed: boolean;
  readonly reviewBulkAccepting: boolean;
  readonly reviewApplying: boolean;
  readonly planReviewTotals: ReviewTotals | null;
  readonly rawTotalAdd: number;
  readonly rawTotalDel: number;
  readonly totalAdd: number;
  readonly totalDel: number;
  readonly totalsBasis: 'raw' | 'review' | 'review-excluding-rejected';
  readonly scopeRouteText: string;
  readonly scopeReadOnlyLabel: string;
  readonly filesCount: number;
  readonly diffViewMode: DiffViewMode;
  readonly loadingDiff: boolean;
  readonly diffError: string | null;
  readonly diffFileFilter: string;
  readonly editorMenuOpen: boolean;
  readonly isTauriEnv: boolean;
  readonly isWorktreeChannel: boolean;
  readonly canMergeWorktree: boolean;
  readonly canDiscardWorktree: boolean;
  readonly applyingWorktree: boolean;
  readonly discardingWorktree: boolean;
  readonly mutatingPlan: boolean;
  readonly revertUndoToast: {
    readonly filePath: string;
    readonly hunkKey: string;
    readonly label: string;
  } | null;
  readonly pendingMarkKey: string | null;
  readonly activePlan: ExecutionPlan | null;
  readonly setEditorMenuOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  readonly setDiffFileFilter: (val: string) => void;
  readonly onChangeDiffScope: (scope: DiffScope) => void;
  readonly onSelectSubtaskFilter?: (subtaskId: string | null) => void;
  readonly onSelectSnapshot?: (snapshotId: string | null) => void;
  readonly onRequestRestoreSnapshot?: (snapshot: WorktreeSnapshot) => void;
  readonly onEnterFullReview?: (focusFilePath?: string) => void;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onRetryLoadDiff: () => void;
  readonly onOpenWorkspaceEditor: (editor: ExternalEditorId) => void;
  readonly onMergeWorktree: () => void;
  readonly onDiscardWorktree: () => void;
  readonly onAcceptAllPending: () => void;
  readonly onUndoRevertToast?: () => void;
  readonly onDismissRevertToast?: () => void;
}

export function AllChangesReviewHeader(props: AllChangesReviewBarProps): ReactElement {
  const {
    workspace,
    vocab,
    scopedDiff,
    activeDiffScope,
    activeSubtaskId,
    activeSubtaskTitle,
    activeSnapshotId,
    activeSnapshot,
    worktreeSnapshots,
    subtasks,
    availableRoleCodes,
    rosterRoleNamesByCode,
    hasActivePlan,
    isPlanReviewMode,
    isCompactSidebar,
    planReviewReadOnly,
    reviewBindsActivePlan,
    reviewDataReady,
    reviewDataFailed,
    reviewBulkAccepting,
    reviewApplying,
    planReviewTotals,
    rawTotalAdd,
    rawTotalDel,
    totalAdd,
    totalDel,
    totalsBasis,
    scopeRouteText,
    scopeReadOnlyLabel,
    filesCount,
    diffViewMode,
    loadingDiff,
    diffError,
    diffFileFilter,
    editorMenuOpen,
    isTauriEnv,
    isWorktreeChannel,
    canMergeWorktree,
    canDiscardWorktree,
    applyingWorktree,
    discardingWorktree,
    mutatingPlan,
    revertUndoToast,
    pendingMarkKey,
    setEditorMenuOpen,
    setDiffFileFilter,
    onChangeDiffScope,
    onSelectSubtaskFilter,
    onSelectSnapshot,
    onRequestRestoreSnapshot,
    onEnterFullReview,
    onChangeDiffViewMode,
    onRetryLoadDiff,
    onOpenWorkspaceEditor,
    onMergeWorktree,
    onDiscardWorktree,
    onAcceptAllPending,
    onUndoRevertToast,
    onDismissRevertToast,
  } = props;

  return (
    <>
      <div className="wb-review-bar">
        <div className="wb-review-bar__left">
          <span className="wb-review-bar__title" title={`${vocab.paneTitle} · ${scopeRouteText}`}>
            {vocab.paneTitle}
          </span>
          <label className="wb-scope-label muted text-xs" htmlFor="wb-scope-select">
            作用域
          </label>
          <select
            id="wb-scope-select"
            className="select select-compact wb-scope-select"
            aria-label="变更作用域"
            value={activeDiffScope}
            onChange={(ev) => onChangeDiffScope(ev.target.value as DiffScope)}
          >
            {hasActivePlan ? <option value="all_plan">计划总计</option> : null}
            <option value="working_tree">所有更改</option>
            <option value="last_turn">上一轮更改</option>
            {availableRoleCodes.map((code) => {
              const roleName = rosterRoleNamesByCode?.get(code);
              return (
                <option key={code} value={`role:${code}`}>
                  {vocab.scopeRolePrefix}
                  {code}
                  {roleName ? `（${roleName}）` : ''}
                </option>
              );
            })}
          </select>

          {hasActivePlan && subtasks.length > 0 && onSelectSubtaskFilter !== undefined ? (
            <select
              className="select select-compact wb-subtask-select"
              aria-label="按子任务筛选"
              value={activeSubtaskId ?? ''}
              onChange={(ev) => {
                const val = ev.target.value;
                onSelectSubtaskFilter(val.length > 0 ? val : null);
              }}
            >
              <option value="">全部子任务</option>
              {subtasks.map((st) => (
                <option key={st.id} value={st.id}>
                  子任务：{st.title}
                </option>
              ))}
            </select>
          ) : null}

          {!hasActivePlan && worktreeSnapshots.length > 0 && onSelectSnapshot !== undefined ? (
            <select
              className="select select-compact wb-snapshot-select"
              aria-label="查看工作树快照"
              value={activeSnapshotId ?? ''}
              onChange={(ev) => {
                const val = ev.target.value;
                onSelectSnapshot(val.length > 0 ? val : null);
              }}
            >
              <option value="">当前工作区</option>
              {worktreeSnapshots.map((snap) => (
                <option key={snap.id} value={snap.id}>
                  快照：{snap.branchName ?? snap.id.slice(0, 8)}
                </option>
              ))}
            </select>
          ) : null}

          <span className="wb-review-bar__route mono" title={scopeRouteText}>
            {scopeRouteText}
          </span>

          {diffError !== null && scopedDiff === undefined ? (
            <span className="text-danger mono text-xs">加载异常</span>
          ) : loadingDiff && scopedDiff === undefined ? (
            <span className="muted mono text-xs">加载中…</span>
          ) : (
            <span
              id="review-totals"
              className="wb-review-bar__stat mono"
              data-totals-basis={totalsBasis}
              title={
                isPlanReviewMode && planReviewTotals !== null
                  ? planReviewTotals.rejected > 0
                    ? `当前审阅口径（已排除 ${planReviewTotals.rejected} 处拒绝）；原始总量 +${rawTotalAdd} -${rawTotalDel}`
                    : `当前审阅口径（${planReviewTotals.accepted} 接受 · ${planReviewTotals.pending} 未看）`
                  : `${scopeRouteText}（+${totalAdd} -${totalDel}）`
              }
              aria-label={`共 ${filesCount} 个改动文件`}
            >
              <span>{filesCount} 个改动文件</span>
              <span className="diff-stat-add">+{totalAdd}</span>
              <span className="diff-stat-del">-{totalDel}</span>
            </span>
          )}
          {isPlanReviewMode && planReviewTotals !== null ? (
            <span id="review-decision-counts" className="muted mono text-xs nowrap">
              {planReviewTotals.accepted} 接受 · {planReviewTotals.rejected} 拒绝 ·{' '}
              {planReviewTotals.pending} 未看
            </span>
          ) : null}
        </div>

        <div className="wb-review-bar__right" style={{ position: 'relative' }}>
          <div className="segmented" role="group" aria-label="对比视图模式">
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={diffViewMode === 'unified'}
              onClick={() => onChangeDiffViewMode('unified')}
            >
              {vocab.viewUnified}
            </button>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={diffViewMode === 'split'}
              onClick={() => onChangeDiffViewMode('split')}
            >
              {vocab.viewSplit}
            </button>
          </div>

          {workspace !== null && workspace.kind !== 'virtual' && isTauriEnv ? (
            <Popover
              open={editorMenuOpen}
              align="end"
              side="bottom"
              width={230}
              onOpenChange={setEditorMenuOpen}
              trigger={
                <Button
                  size="sm"
                  variant="ghost"
                  aria-haspopup="menu"
                  aria-expanded={editorMenuOpen}
                  aria-label="在外部编辑器中打开"
                  title="在外部编辑器中打开（非全宽审阅）"
                  onClick={() => setEditorMenuOpen((v) => !v)}
                >
                  <ExternalLink size={14} strokeWidth={1.5} />
                  <span>打开</span>
                  <ChevronDown size={14} strokeWidth={1.5} />
                </Button>
              }
            >
              <div className="wb-dropdown-menu" role="menu" aria-label="选择本地编辑器">
                <div className="pop-section-title">在本地编辑器中打开</div>
                {(
                  [
                    { id: 'agy', label: 'Google Antigravity' },
                    { id: 'cursor', label: 'Cursor IDE' },
                    { id: 'code', label: 'Visual Studio Code' },
                  ] as const
                ).map((ed) => (
                  <button
                    key={ed.id}
                    type="button"
                    className="pop-item"
                    role="menuitem"
                    onClick={() => onOpenWorkspaceEditor(ed.id)}
                  >
                    <span>{ed.label}</span>
                    <span className="muted mono text-xs">{ed.id}</span>
                  </button>
                ))}
              </div>
            </Popover>
          ) : null}

          {!isPlanReviewMode && !hasActivePlan && isWorktreeChannel && activeSnapshotId === null ? (
            <>
              <Button
                size="sm"
                variant="primary"
                disabled={!canMergeWorktree}
                loading={applyingWorktree || mutatingPlan}
                onClick={onMergeWorktree}
              >
                <Check size={14} strokeWidth={1.5} />
                <span>合入主分支</span>
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={!canDiscardWorktree}
                loading={discardingWorktree}
                onClick={onDiscardWorktree}
              >
                <Trash2 size={14} strokeWidth={1.5} />
                <span>丢弃变更</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      <div className="v6-ev-filter-bar">
        <div className="wb-diff-filter-box v6-ev-filter-box">
          <Search size={14} strokeWidth={1.6} className="muted shrink-0" aria-hidden="true" />
          <input
            type="text"
            className="wb-diff-filter-input"
            aria-label="筛选变更文件"
            placeholder="筛选文件…"
            value={diffFileFilter}
            onChange={(ev) => setDiffFileFilter(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.nativeEvent.isComposing || ev.keyCode === 229) {
                return;
              }
              if (ev.key === 'Escape' && diffFileFilter.length > 0) {
                ev.preventDefault();
                ev.stopPropagation();
                setDiffFileFilter('');
              }
            }}
          />
          {diffFileFilter.length > 0 ? (
            <button
              type="button"
              className="wb-icon-btn"
              aria-label="清空文件筛选"
              onClick={() => setDiffFileFilter('')}
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          ) : null}
        </div>
        <span className="v6-ev-head-spacer" />
        {isPlanReviewMode &&
        !isCompactSidebar &&
        !planReviewReadOnly &&
        reviewBindsActivePlan &&
        planReviewTotals !== null ? (
          <button
            type="button"
            id="btn-review-accept-all"
            className="btn btn--ghost btn--sm"
            disabled={
              !reviewDataReady ||
              planReviewTotals.pending === 0 ||
              reviewBulkAccepting ||
              reviewApplying ||
              activeSubtaskId !== null ||
              diffFileFilter.trim().length > 0
            }
            title={
              reviewDataFailed
                ? '审阅数据加载失败，请先重试加载'
                : !reviewDataReady
                  ? '审阅数据加载中，请稍候'
                  : activeSubtaskId !== null || diffFileFilter.trim().length > 0
                    ? '请先返回「计划总计」并清空文件筛选后再批量接受'
                    : planReviewTotals.pending === 0
                      ? '当前没有未审改动'
                      : '批量接受当前计划全部未审改动'
            }
            onClick={onAcceptAllPending}
          >
            {reviewBulkAccepting ? '批量接受中…' : '接受全部未审改动'}
          </button>
        ) : null}
      </div>

      {activeSubtaskId !== null ? (
        <div
          className="wb-subtask-scope-bar"
          role="region"
          aria-label="当前子任务变更范围"
          data-subtask-diff-id={activeSubtaskId}
        >
          <span className="wb-subtask-scope-bar__label">
            当前范围：子任务「{activeSubtaskTitle ?? activeSubtaskId}」变更
          </span>
          <div className="wb-subtask-scope-bar__actions">
            {diffError !== null ? (
              <button type="button" className="btn btn--ghost btn--sm" onClick={onRetryLoadDiff}>
                重试加载
              </button>
            ) : null}
            {onSelectSubtaskFilter !== undefined ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => onSelectSubtaskFilter(null)}
              >
                返回计划总计
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {activeSnapshotId !== null ? (
        <div
          className="wb-subtask-scope-bar"
          role="region"
          aria-label="当前快照变更范围"
          data-snapshot-diff-id={activeSnapshotId}
        >
          <span className="wb-subtask-scope-bar__label">
            当前范围：工作树快照「{activeSnapshot?.branchName ?? activeSnapshotId}」（只读差异预览）
          </span>
          <div className="wb-subtask-scope-bar__actions">
            {activeSnapshot !== null && onRequestRestoreSnapshot !== undefined ? (
              <button
                type="button"
                id="btn-open-snapshot-restore"
                className="btn btn--sm btn-danger"
                onClick={() => onRequestRestoreSnapshot(activeSnapshot)}
              >
                <History size={13} strokeWidth={1.6} />
                <span>恢复此快照…</span>
              </button>
            ) : null}
            {onSelectSnapshot !== undefined ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => onSelectSnapshot(null)}
              >
                返回当前工作区
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {!isPlanReviewMode &&
      activeSnapshotId === null &&
      activeSubtaskId === null &&
      filesCount > 0 ? (
        <div
          className="wb-subtask-scope-bar wb-workspace-scope-notice"
          role="status"
          data-testid="wb-workspace-scope-notice"
        >
          <span className="wb-subtask-scope-bar__label">
            当前显示工作区
            {activeDiffScope === 'working_tree'
              ? '全部未提交更改（不一定由本对话产生）'
              : `「${scopeReadOnlyLabel}」`}
            ；「还原」会直接修改本地磁盘文件，与计划审阅「拒绝」不同。
          </span>
          {onEnterFullReview !== undefined && isCompactSidebar ? (
            <div className="wb-subtask-scope-bar__actions">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-act="workspace-full-review"
                onClick={() => onEnterFullReview()}
              >
                <Expand size={13} strokeWidth={1.6} aria-hidden="true" />
                <span>全宽查看</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {hasActivePlan &&
      !isCompactSidebar &&
      activeDiffScope !== 'all_plan' &&
      activeSubtaskId === null ? (
        <div
          className="wb-subtask-scope-bar wb-scope-readonly-bar"
          role="status"
          aria-label="只读筛选作用域提示"
        >
          <span className="wb-subtask-scope-bar__label">
            当前范围「{scopeReadOnlyLabel}」仅用于只读筛选查看，已退出计划 hunk 审阅写态。
          </span>
          <div className="wb-subtask-scope-bar__actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => onChangeDiffScope('all_plan')}
            >
              返回计划总计
            </button>
          </div>
        </div>
      ) : null}

      {revertUndoToast !== null ? (
        <div className="wb-revert-toast" role="status">
          <span className="wb-revert-toast__text truncate">
            {revertUndoToast.label}：{revertUndoToast.filePath}
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-act="toast-undo-revert"
            disabled={pendingMarkKey !== null}
            onClick={onUndoRevertToast}
          >
            撤销还原
          </button>
          {onDismissRevertToast !== undefined ? (
            <button
              type="button"
              className="wb-icon-btn"
              aria-label="关闭还原提示"
              onClick={onDismissRevertToast}
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
