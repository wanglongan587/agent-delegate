import {
  type CreatePlanPrResponse,
  type DiffFileStatus,
  type ExecutionPlanStatus,
  MERGE_STRATEGIES,
  type MergePlanResponse,
  type MergeStrategy,
  type SubtaskStatus,
} from '@agent-delegate/shared';
import { DiffFile, DiffModeEnum, DiffView, getLang } from '@git-diff-view/react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileDiff,
  GitMerge,
  GitPullRequest,
  RefreshCw,
} from 'lucide-react';
import {
  Component,
  type ErrorInfo,
  type FormEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import {
  appendWorkspaceMemoryConclusion,
  formatPlanMergeMemoryMarkdown,
  formatPlanPrMemoryMarkdown,
} from '../../lib/workspace-memory.js';
import { useAppStore } from '../../stores/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { Badge, Button, EmptyState } from '../ui/index.js';

export interface TotalDiffTabProps {
  readonly filterSubtaskId?: string | null;
  readonly onFilterSubtaskChange?: (subtaskId: string | null) => void;
}

interface ParsedFileDiff {
  readonly key: string;
  readonly fileName: string;
  readonly diffFile: DiffFile | null;
  readonly rawPatch: string;
}

interface DiffBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

interface DiffBoundaryState {
  readonly hasError: boolean;
}

class DiffViewErrorBoundary extends Component<DiffBoundaryProps, DiffBoundaryState> {
  override state: DiffBoundaryState = { hasError: false };

  static getDerivedStateFromError(): DiffBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Fallback UI renders raw patch safely when DiffView fails on unusual patch text.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function splitUnifiedDiffPatches(unifiedDiff: string): string[] {
  const normalized = unifiedDiff.replace(/\r\n/g, '\n').trim();
  if (normalized.length === 0) {
    return [];
  }
  const lines = normalized.split('\n');
  const chunks: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (line.startsWith('diff --git ') && current.length > 0) {
      chunks.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    chunks.push(current.join('\n'));
  }
  return chunks;
}

function extractPatchFileNames(patch: string): {
  readonly oldName: string;
  readonly newName: string;
  readonly displayName: string;
} {
  let oldName = '';
  let newName = '';
  const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/m.exec(patch);
  if (gitHeader !== null) {
    oldName = gitHeader[1] ?? '';
    newName = gitHeader[2] ?? '';
  }
  const minusMatch = /^--- (?:a\/)?(.+)$/m.exec(patch);
  if (minusMatch?.[1] && minusMatch[1] !== '/dev/null') {
    oldName = minusMatch[1].trim();
  }
  const plusMatch = /^\+\+\+ (?:b\/)?(.+)$/m.exec(patch);
  if (plusMatch?.[1] && plusMatch[1] !== '/dev/null') {
    newName = plusMatch[1].trim();
  }
  const displayName = newName || oldName || 'patch.diff';
  return {
    oldName: oldName || displayName,
    newName: newName || displayName,
    displayName,
  };
}

function buildParsedFileDiffs(
  unifiedDiff: string,
  theme: 'dark' | 'light',
): readonly ParsedFileDiff[] {
  const chunks = splitUnifiedDiffPatches(unifiedDiff);
  return chunks.map((patch, index) => {
    const { oldName, newName, displayName } = extractPatchFileNames(patch);
    const hasHunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(patch);
    const isBinary = /^Binary files .* differ$/m.test(patch);

    if (!hasHunk || isBinary) {
      return {
        key: `${index}-${displayName}`,
        fileName: displayName,
        diffFile: null,
        rawPatch: patch,
      };
    }

    const lang = getLang(displayName) || 'plaintext';
    try {
      const df = new DiffFile(oldName, '', newName, '', [patch], lang, lang);
      df.initTheme(theme);
      df.initRaw();
      df.buildSplitDiffLines();
      df.buildUnifiedDiffLines();
      if (df.splitLineLength === 0 && df.unifiedLineLength === 0) {
        return {
          key: `${index}-${displayName}`,
          fileName: displayName,
          diffFile: null,
          rawPatch: patch,
        };
      }
      return {
        key: `${index}-${displayName}`,
        fileName: displayName,
        diffFile: df,
        rawPatch: patch,
      };
    } catch {
      return {
        key: `${index}-${displayName}`,
        fileName: displayName,
        diffFile: null,
        rawPatch: patch,
      };
    }
  });
}

function formatPlanStatus(status: ExecutionPlanStatus): string {
  switch (status) {
    case 'draft':
      return '草稿';
    case 'awaiting_approval':
      return '待审批';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'ready_to_merge':
      return '待合入';
    case 'merged':
      return '已合入';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

function formatSubtaskStatus(status: SubtaskStatus): string {
  switch (status) {
    case 'pending':
      return '等待依赖';
    case 'ready':
      return '就绪';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'awaiting_review':
      return '待验收';
    case 'changes_requested':
      return '待修订';
    case 'merge_conflict':
      return '合并冲突';
    case 'rate_limited':
      return '限流等待';
    case 'merged':
      return '已合入';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

function formatMergeStrategy(strategy: MergeStrategy): string {
  switch (strategy) {
    case 'squash':
      return '压缩合并 (squash)';
    case 'merge_commit':
      return '合并提交 (merge_commit)';
    case 'ff_only':
      return '仅快进 (ff_only)';
  }
}

function formatDiffFileStatus(status: DiffFileStatus): string {
  switch (status) {
    case 'added':
      return '新增';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '重命名';
    case 'copied':
      return '复制';
    case 'unknown':
      return '未知';
  }
}

export function TotalDiffTab({
  filterSubtaskId,
  onFilterSubtaskChange,
}: TotalDiffTabProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const theme = useAppStore((s) => s.theme);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const loadWorkspaceMemory = useAppStore((s) => s.loadWorkspaceMemory);
  const saveWorkspaceMemory = useAppStore((s) => s.saveWorkspaceMemory);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const planDiffsByKey = usePlanStore((s) => s.planDiffsByKey);
  const mergeConflictsByPlanId = usePlanStore((s) => s.mergeConflictsByPlanId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);

  const loadPlanDiff = usePlanStore((s) => s.loadPlanDiff);
  const mergePlan = usePlanStore((s) => s.mergePlan);
  const createPlanPr = usePlanStore((s) => s.createPlanPr);

  const workspacePlans =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];
  const effectivePlanId = selectedPlanId ?? workspacePlans[0]?.id ?? null;
  const detail = effectivePlanId !== null ? planDetailsById[effectivePlanId] : undefined;
  const plan =
    detail?.plan ?? workspacePlans.find((p) => p.id === effectivePlanId) ?? null;

  const [localFilterSubtaskId, setLocalFilterSubtaskId] = useState<string>('');
  const [diffMode, setDiffMode] = useState<DiffModeEnum>(DiffModeEnum.Unified);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  const [mergeStrategy, setMergeStrategy] = useState<MergeStrategy>('merge_commit');
  const [mergeMessage, setMergeMessage] = useState('');
  const [cleanupAfterMerge, setCleanupAfterMerge] = useState(true);
  const [saveMemoryOnMerge, setSaveMemoryOnMerge] = useState(false);
  const [mergeResult, setMergeResult] = useState<MergePlanResponse | null>(null);

  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prBaseBranch, setPrBaseBranch] = useState('');
  const [prRemote, setPrRemote] = useState('origin');
  const [prDraft, setPrDraft] = useState(false);
  const [cleanupAfterPr, setCleanupAfterPr] = useState(false);
  const [saveMemoryOnPr, setSaveMemoryOnPr] = useState(false);
  const [prResult, setPrResult] = useState<CreatePlanPrResponse | null>(null);
  const [acceptanceError, setAcceptanceError] = useState<string | null>(null);

  useEffect(() => {
    if (filterSubtaskId !== undefined) {
      setLocalFilterSubtaskId(filterSubtaskId ?? '');
    }
  }, [filterSubtaskId]);

  useEffect(() => {
    if (plan !== null) {
      setPrTitle(plan.title);
      setPrBody(plan.deliverySummary ?? plan.summary);
      setPrBaseBranch(plan.targetBranch ?? '');
      setCleanupAfterPr(false);
      setSaveMemoryOnMerge(false);
      setSaveMemoryOnPr(false);
      setMergeResult(null);
      setPrResult(null);
      setAcceptanceError(null);
    }
  }, [plan?.id]);

  const activeSubtaskFilter = localFilterSubtaskId.length > 0 ? localFilterSubtaskId : undefined;
  const isPostGc =
    plan !== null &&
    (plan.status === 'merged' ||
      plan.status === 'cancelled' ||
      detail?.integrationWorktree?.status === 'cleaned' ||
      (plan.approvedAt !== null &&
        (plan.integrationWorktreePath === null || plan.integrationBranch === null)));

  const diffKey =
    plan !== null
      ? activeSubtaskFilter !== undefined
        ? `${plan.id}:${activeSubtaskFilter}`
        : plan.id
      : '';
  const currentDiff = diffKey.length > 0 ? planDiffsByKey[diffKey] : undefined;

  async function refreshDiff(targetPlanId: string, subtaskId?: string): Promise<void> {
    setLoadingDiff(true);
    setDiffError(null);
    try {
      await loadPlanDiff(targetPlanId, subtaskId !== undefined ? { subtaskId } : undefined);
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : '加载计划 Diff 失败。');
    } finally {
      setLoadingDiff(false);
    }
  }

  useEffect(() => {
    if (plan === null || isPostGc) {
      return;
    }
    void refreshDiff(plan.id, activeSubtaskFilter);
  }, [plan?.id, activeSubtaskFilter, isPostGc]);

  const parsedFiles = useMemo(() => {
    if (currentDiff === undefined || !currentDiff.unifiedDiff) {
      return [];
    }
    return buildParsedFileDiffs(currentDiff.unifiedDiff, theme);
  }, [currentDiff, theme]);

  if (plan === null) {
    return (
      <div className="workbench-body workbench-empty-pad">
        <EmptyState
          icon={<FileDiff size={26} />}
          title="暂无可查看的计划 Diff"
          description="选择一个执行计划即可查看集成总览 Diff，并执行合入主分支或创建 PR。"
        />
      </div>
    );
  }

  const conflicts = mergeConflictsByPlanId[plan.id] ?? [];
  const conflictSubtasks = (detail?.subtasks ?? []).filter((st) => st.status === 'merge_conflict');
  const dirtySnapshotCommit =
    currentDiff?.dirtySnapshotCommit ??
    plan.dirtySnapshotCommit ??
    detail?.integrationWorktree?.dirtySnapshotCommit ??
    null;

  async function handleMergeSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (plan === null) return;
    setAcceptanceError(null);
    try {
      const res = await mergePlan(plan.id, {
        strategy: mergeStrategy,
        ...(mergeMessage.trim().length > 0 ? { commitMessage: mergeMessage.trim() } : {}),
        cleanupWorktrees: cleanupAfterMerge,
      });
      setMergeResult(res);
      pushNotification(
        'success',
        '计划已合入',
        `已将“${plan.title}”合入 ${res.targetBranch}（${res.mergedCommit.slice(0, 7)}）。`,
      );
      if (saveMemoryOnMerge && selectedWorkspaceId !== null) {
        try {
          await appendWorkspaceMemoryConclusion({
            workspaceId: selectedWorkspaceId,
            sectionMarkdown: formatPlanMergeMemoryMarkdown({
              plan: res.plan,
              targetBranch: res.targetBranch,
              mergedCommit: res.mergedCommit,
              mergeMessage,
            }),
            loadWorkspaceMemory,
            saveWorkspaceMemory,
          });
        } catch (memErr) {
          pushNotification(
            'warning',
            '工作空间记忆保存失败',
            memErr instanceof Error
              ? memErr.message
              : '无法将合入结论保存至工作空间记忆。',
          );
        }
      }
    } catch (err) {
      setAcceptanceError(err instanceof Error ? err.message : '合入主分支失败。');
    }
  }

  async function handleCreatePrSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (plan === null) return;
    setAcceptanceError(null);
    try {
      const res = await createPlanPr(plan.id, {
        ...(prTitle.trim().length > 0 ? { title: prTitle.trim() } : {}),
        ...(prBody.trim().length > 0 ? { body: prBody.trim() } : {}),
        ...(prBaseBranch.trim().length > 0 ? { baseBranch: prBaseBranch.trim() } : {}),
        remote: prRemote.trim() || 'origin',
        draft: prDraft,
        cleanupWorktrees: cleanupAfterPr,
      });
      setPrResult(res);
      pushNotification('success', 'PR 已创建', res.prUrl ?? res.headBranch);
      if (saveMemoryOnPr && selectedWorkspaceId !== null) {
        try {
          await appendWorkspaceMemoryConclusion({
            workspaceId: selectedWorkspaceId,
            sectionMarkdown: formatPlanPrMemoryMarkdown({
              plan: res.plan,
              baseBranch: res.baseBranch,
              headBranch: res.headBranch,
              prUrl: res.prUrl,
              prNumber: res.prNumber,
              prTitle,
              prBody,
            }),
            loadWorkspaceMemory,
            saveWorkspaceMemory,
          });
        } catch (memErr) {
          pushNotification(
            'warning',
            '工作空间记忆保存失败',
            memErr instanceof Error
              ? memErr.message
              : '无法将 PR 结论保存至工作空间记忆。',
          );
        }
      }
    } catch (err) {
      setAcceptanceError(err instanceof Error ? err.message : '创建 PR 失败。');
    }
  }

  const resolvedPrUrl = prResult?.prUrl ?? plan.prUrl ?? null;
  const resolvedPrNumber = prResult?.prNumber ?? plan.prNumber ?? null;

  const prResultCard =
    prResult !== null || resolvedPrUrl !== null ? (
      <div className="subtask-card success" aria-label="Pull Request 链接">
        <div className="row-between">
          <div className="row-sm">
            <GitPullRequest size={14} className="text-success" />
            <strong className="text-sm">PR 已创建</strong>
          </div>
          {resolvedPrNumber !== null ? (
            <Badge variant="success">#{resolvedPrNumber}</Badge>
          ) : null}
        </div>
        <div className="text-sm row-wrap">
          {resolvedPrUrl !== null && isSafeHttpUrl(resolvedPrUrl) ? (
            <a
              href={resolvedPrUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="row-xs text-accent font-medium"
            >
              <span>{resolvedPrUrl}</span>
              <ExternalLink size={12} />
            </a>
          ) : (
            <span className="mono">
              {resolvedPrUrl ??
                (prResult !== null ? `${prResult.headBranch} -> ${prResult.baseBranch}` : '')}
            </span>
          )}
          {resolvedPrNumber !== null ? ` (#${resolvedPrNumber})` : ''}
        </div>
        {prResult?.commandRan ? <div className="form-hint mono">{prResult.commandRan}</div> : null}
      </div>
    ) : null;

  return (
    <div className="workbench-body workbench-body-scroll">
      {/* Header & Filter Bar */}
      <div className="workbench-panel-header">
        <div className="row-between-wrap">
          <div className="row-wrap">
            <strong className="text-base">{plan.title}</strong>
            <Badge
              variant={
                plan.status === 'merged' || plan.status === 'ready_to_merge' ? 'success' : 'info'
              }
            >
              {formatPlanStatus(plan.status)}
            </Badge>
            {dirtySnapshotCommit !== null ? (
              <Badge variant="warning" className="mono">
                脏工作区快照: {dirtySnapshotCommit.slice(0, 7)}
              </Badge>
            ) : null}
          </div>

          {!isPostGc ? (
            <div className="row-sm">
              <button
                type="button"
                className={`tab-pill${diffMode === DiffModeEnum.Unified ? ' active' : ''}`}
                onClick={() => setDiffMode(DiffModeEnum.Unified)}
              >
                单栏对比
              </button>
              <button
                type="button"
                className={`tab-pill${diffMode === DiffModeEnum.SplitGitHub ? ' active' : ''}`}
                onClick={() => setDiffMode(DiffModeEnum.SplitGitHub)}
              >
                双栏对比
              </button>
            </div>
          ) : null}
        </div>

        {plan.status === 'ready_to_merge' && !isPostGc ? (
          <div className="status-banner success" role="status">
            <div className="row-sm">
              <CheckCircle2 size={14} className="text-success shrink-0" />
              <span className="text-sm">
                所有必选子任务已合流通过校验，审阅下方总 Diff 后即可一键合入主分支或创建 PR。
              </span>
            </div>
          </div>
        ) : null}

        {!isPostGc ? (
          <div className="row-md">
            <select
              aria-label="按子任务筛选 Diff"
              className="select select-compact flex-1"
              value={localFilterSubtaskId}
              onChange={(e) => {
                const next = e.target.value;
                setLocalFilterSubtaskId(next);
                onFilterSubtaskChange?.(next.length > 0 ? next : null);
              }}
            >
              <option value="">全部子任务（集成总览 Diff）</option>
              {(detail?.subtasks ?? []).map((st) => (
                <option key={st.id} value={st.id}>
                  子任务：{st.title}（{formatSubtaskStatus(st.status)}）
                </option>
              ))}
            </select>
            <Button
              size="sm"
              loading={loadingDiff}
              onClick={() => {
                void refreshDiff(plan.id, activeSubtaskFilter);
              }}
            >
              <RefreshCw size={12} />
              <span>刷新</span>
            </Button>
          </div>
        ) : null}
      </div>

      {/* Conflict Banner */}
      {conflicts.length > 0 || conflictSubtasks.length > 0 ? (
        <div role="alert" className="surface-card danger conflict-banner-wrap">
          <div className="row-sm font-semibold text-danger">
            <AlertTriangle size={15} />
            <span>检测到合并冲突</span>
          </div>
          {conflicts.map((conflict, idx) => (
            <div key={`${conflict.subtaskId}-${idx}`} className="stack-xs text-sm">
              <div>
                子任务 <code className="mono">{conflict.subtaskId}</code>（{conflict.subtaskBranch}{' '}
                → {conflict.integrationBranch}）
              </div>
              <div className="row-wrap">
                {conflict.conflictFiles.map((file) => (
                  <Badge key={file} variant="danger" className="mono badge-wrap">
                    {file}
                  </Badge>
                ))}
              </div>
            </div>
          ))}
          {conflicts.length === 0 &&
            conflictSubtasks.map((st) => (
              <div key={st.id} className="text-sm">
                子任务 <strong>{st.title}</strong> 当前处于「合并冲突」状态。
              </div>
            ))}
        </div>
      ) : null}

      {/* Post-GC / Post-Merge Summary Guard */}
      {isPostGc ? (
        <div className="workbench-empty-pad stack-md">
          <div className="subtask-card success" aria-label="清理后计划摘要">
            <div className="row-sm">
              <CheckCircle2 size={16} className="text-success" />
              <strong>
                {plan.status === 'merged'
                  ? '计划已合入且 Worktree 已清理'
                  : plan.status === 'cancelled'
                    ? '计划已取消且 Worktree 已清理'
                    : '集成 Worktree 已清理（GC 后摘要）'}
              </strong>
            </div>
            <div className="text-sm text-secondary">
              Worktree 清理后将不再查询集成 Diff，以下展示已持久化的计划元数据摘要。
            </div>
            <div className="row-wrap">
              {plan.targetBranch ? (
                <Badge className="mono badge-wrap">目标分支: {plan.targetBranch}</Badge>
              ) : null}
              {plan.integrationBranch ? (
                <Badge className="mono badge-wrap">集成分支: {plan.integrationBranch}</Badge>
              ) : null}
              {plan.mergedAt ? (
                <Badge variant="success" title={formatFullTimestamp(plan.mergedAt)}>
                  合入时间: {formatRelativeTime(plan.mergedAt)}
                </Badge>
              ) : null}
              {detail?.integrationWorktree?.cleanedAt ? (
                <Badge title={formatFullTimestamp(detail.integrationWorktree.cleanedAt)}>
                  清理时间: {formatRelativeTime(detail.integrationWorktree.cleanedAt)}
                </Badge>
              ) : null}
            </div>
            {plan.deliverySummary ? (
              <div className="text-sm">
                <strong>交付摘要：</strong> {plan.deliverySummary}
              </div>
            ) : null}
            {plan.verificationNotes ? (
              <div className="text-sm">
                <strong>校验说明：</strong> {plan.verificationNotes}
              </div>
            ) : null}
          </div>

          {mergeResult !== null ? (
            <div className="subtask-card">
              <strong className="text-sm">合入结果</strong>
              <div className="mono text-sm">
                提交: {mergeResult.mergedCommit} → {mergeResult.targetBranch}
              </div>
            </div>
          ) : null}

          {prResultCard}
        </div>
      ) : (
        <div className="diff-viewer-wrap">
          {diffError !== null ? (
            <div role="alert" className="form-error">
              {diffError}
            </div>
          ) : null}

          {currentDiff !== undefined ? (
            <div className="stack-md">
              {/* Diff File Stats */}
              <div className="row-wrap">
                <Badge className="mono badge-wrap">
                  {currentDiff.baseRef}..{currentDiff.headRef}
                </Badge>
                <Badge>{currentDiff.files.length} 个变更文件</Badge>
                {currentDiff.truncated ? <Badge variant="warning">已截断</Badge> : null}
              </div>

              {currentDiff.files.length > 0 ? (
                <div className="stack-xs">
                  {currentDiff.files.map((file) => (
                    <div key={file.path} className="diff-file-stat-row">
                      <span className="mono break-anywhere">{file.path}</span>
                      <div className="row-xs shrink-0">
                        <Badge>{formatDiffFileStatus(file.status)}</Badge>
                        <Badge variant="success">+{file.additions}</Badge>
                        <Badge variant="danger">-{file.deletions}</Badge>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {/* Rendered @git-diff-view/react Diffs or Safe Fallback */}
              {parsedFiles.length === 0 ? (
                currentDiff.unifiedDiff && currentDiff.unifiedDiff.trim().length > 0 ? (
                  <pre className="mono subtask-card code-pre-inline">{currentDiff.unifiedDiff}</pre>
                ) : (
                  <EmptyState
                    icon={<FileDiff size={22} />}
                    title="暂无代码变更"
                    description={
                      currentDiff.files.length > 0
                        ? '仅统计视图：未返回详细 Unified Diff 内容。'
                        : '当前筛选范围内暂无代码差异记录。'
                    }
                  />
                )
              ) : (
                parsedFiles.map((item) => (
                  <div key={item.key} className="diff-file-card">
                    <div className="mono diff-file-card-header">{item.fileName}</div>
                    {item.diffFile !== null ? (
                      <DiffViewErrorBoundary
                        fallback={<pre className="mono diff-raw-patch">{item.rawPatch}</pre>}
                      >
                        <DiffView
                          diffFile={item.diffFile}
                          diffViewTheme={theme}
                          diffViewMode={diffMode}
                          diffViewWrap
                        />
                      </DiffViewErrorBoundary>
                    ) : (
                      <pre className="mono diff-raw-patch">{item.rawPatch}</pre>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="form-hint">正在加载 Diff...</div>
          )}
        </div>
      )}

      {/* Acceptance Controls: Merge Plan & Create PR */}
      {!isPostGc ? (
        <div className="workbench-panel-footer">
          {acceptanceError !== null ? (
            <div role="alert" className="form-error">
              {acceptanceError}
            </div>
          ) : null}

          {prResultCard}

          <form
            onSubmit={(e) => {
              void handleMergeSubmit(e);
            }}
            className="stack-md"
          >
            <div className="row-between">
              <strong className="text-sm">合入主分支</strong>
              {plan.status !== 'ready_to_merge' ? (
                <Badge variant="warning">等待进入「待合入」状态</Badge>
              ) : null}
            </div>
            <div className="grid-strategy-msg">
              <select
                aria-label="合并策略"
                className="select"
                value={mergeStrategy}
                onChange={(e) => setMergeStrategy(e.target.value as MergeStrategy)}
              >
                {MERGE_STRATEGIES.map((s) => (
                  <option key={s} value={s}>
                    {formatMergeStrategy(s)}
                  </option>
                ))}
              </select>
              <input
                aria-label="合并提交说明"
                className="input"
                placeholder="可选：填写合并提交说明..."
                value={mergeMessage}
                onChange={(e) => setMergeMessage(e.target.value)}
              />
            </div>
            <div className="row-between-wrap">
              <div className="stack-xs">
                <label className="checkbox-label-xs">
                  <input
                    type="checkbox"
                    checked={cleanupAfterMerge}
                    onChange={(e) => setCleanupAfterMerge(e.target.checked)}
                  />
                  <span>合入后自动清理计划 Worktree</span>
                </label>
                <label className="checkbox-label-xs">
                  <input
                    type="checkbox"
                    aria-label="合入后将本次结论沉淀至工作空间记忆"
                    checked={saveMemoryOnMerge}
                    onChange={(e) => setSaveMemoryOnMerge(e.target.checked)}
                  />
                  <span>将本次结论沉淀至工作空间记忆</span>
                </label>
              </div>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={mutatingPlan}
                disabled={plan.status !== 'ready_to_merge'}
              >
                <GitMerge size={12} />
                <span>合入主分支</span>
              </Button>
            </div>
          </form>

          <form
            onSubmit={(e) => {
              void handleCreatePrSubmit(e);
            }}
            className="stack-md section-divider"
          >
            <strong className="text-sm">创建 Pull Request</strong>
            <input
              aria-label="PR 标题"
              className="input"
              placeholder="PR 标题"
              value={prTitle}
              onChange={(e) => setPrTitle(e.target.value)}
            />
            <textarea
              aria-label="PR 描述"
              className="textarea textarea-composer"
              placeholder="填写 PR 描述..."
              value={prBody}
              onChange={(e) => setPrBody(e.target.value)}
            />
            <div className="grid-branch-remote">
              <input
                aria-label="PR 目标分支"
                className="input mono"
                placeholder="目标分支（例如 main）"
                value={prBaseBranch}
                onChange={(e) => setPrBaseBranch(e.target.value)}
              />
              <input
                aria-label="PR 远程仓库"
                className="input mono"
                placeholder="origin"
                value={prRemote}
                onChange={(e) => setPrRemote(e.target.value)}
              />
            </div>
            <div className="row-between-wrap">
              <div className="stack-xs">
                <div className="row-wrap">
                  <label className="checkbox-label-xs">
                    <input
                      type="checkbox"
                      checked={prDraft}
                      onChange={(e) => setPrDraft(e.target.checked)}
                    />
                    <span>草稿 PR</span>
                  </label>
                  <label className="checkbox-label-xs">
                    <input
                      type="checkbox"
                      checked={cleanupAfterPr}
                      onChange={(e) => setCleanupAfterPr(e.target.checked)}
                    />
                    <span>创建 PR 后自动清理计划 Worktree</span>
                  </label>
                </div>
                <label className="checkbox-label-xs">
                  <input
                    type="checkbox"
                    aria-label="创建 PR 后将本次结论沉淀至工作空间记忆"
                    checked={saveMemoryOnPr}
                    onChange={(e) => setSaveMemoryOnPr(e.target.checked)}
                  />
                  <span>将本次结论沉淀至工作空间记忆</span>
                </label>
              </div>
              <Button
                type="submit"
                size="sm"
                loading={mutatingPlan}
                disabled={plan.status !== 'ready_to_merge'}
              >
                <GitPullRequest size={12} />
                <span>创建 PR</span>
              </Button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
