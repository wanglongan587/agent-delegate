import {
  type CreatePlanPrResponse,
  MERGE_STRATEGIES,
  type MergePlanResponse,
  type MergeStrategy,
} from '@agent-delegate/shared';
import { DiffFile, DiffModeEnum, DiffView, getLang } from '@git-diff-view/react';
import {
  AlertTriangle,
  CheckCircle2,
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

export function TotalDiffTab({
  filterSubtaskId,
  onFilterSubtaskChange,
}: TotalDiffTabProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const theme = useAppStore((s) => s.theme);
  const pushNotification = useAppStore((s) => s.pushNotification);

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
  const [mergeResult, setMergeResult] = useState<MergePlanResponse | null>(null);

  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prBaseBranch, setPrBaseBranch] = useState('');
  const [prRemote, setPrRemote] = useState('origin');
  const [prDraft, setPrDraft] = useState(false);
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
      detail?.integrationWorktree?.status === 'cleaned');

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
      setDiffError(err instanceof Error ? err.message : 'Failed to load plan diff.');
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
      <div className="workbench-body" style={{ padding: 16 }}>
        <EmptyState
          icon={<FileDiff size={26} />}
          title="No Plan Diff Available"
          description="Select an Execution Plan to inspect integration diffs and merge or create a PR."
        />
      </div>
    );
  }

  const conflicts = mergeConflictsByPlanId[plan.id] ?? [];
  const conflictSubtasks = (detail?.subtasks ?? []).filter((st) => st.status === 'merge_conflict');
  const dirtySnapshotCommit =
    currentDiff?.dirtySnapshotCommit ?? plan.dirtySnapshotCommit ?? detail?.integrationWorktree?.dirtySnapshotCommit ?? null;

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
        'Plan Merged',
        `Merged ${plan.title} into ${res.targetBranch} (${res.mergedCommit.slice(0, 7)}).`,
      );
    } catch (err) {
      setAcceptanceError(err instanceof Error ? err.message : 'Failed to merge plan.');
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
      });
      setPrResult(res);
      pushNotification('success', 'Pull Request Created', res.prUrl ?? res.headBranch);
    } catch (err) {
      setAcceptanceError(err instanceof Error ? err.message : 'Failed to create pull request.');
    }
  }

  return (
    <div className="workbench-body" style={{ overflowY: 'auto' }}>
      {/* Header & Filter Bar */}
      <div
        style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-elevated)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13 }}>{plan.title}</strong>
            <Badge variant={plan.status === 'merged' || plan.status === 'ready_to_merge' ? 'success' : 'info'}>
              {plan.status}
            </Badge>
            {dirtySnapshotCommit !== null ? (
              <Badge variant="warning" className="mono">
                dirty_snapshot: {dirtySnapshotCommit.slice(0, 7)}
              </Badge>
            ) : null}
          </div>

          {!isPostGc ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className={`tab-pill${diffMode === DiffModeEnum.Unified ? ' active' : ''}`}
                onClick={() => setDiffMode(DiffModeEnum.Unified)}
              >
                Unified
              </button>
              <button
                type="button"
                className={`tab-pill${diffMode === DiffModeEnum.SplitGitHub ? ' active' : ''}`}
                onClick={() => setDiffMode(DiffModeEnum.SplitGitHub)}
              >
                Split
              </button>
            </div>
          ) : null}
        </div>

        {!isPostGc ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <select
              aria-label="Diff subtask filter"
              className="select"
              style={{ flex: 1, padding: '4px 8px' }}
              value={localFilterSubtaskId}
              onChange={(e) => {
                const next = e.target.value;
                setLocalFilterSubtaskId(next);
                onFilterSubtaskChange?.(next.length > 0 ? next : null);
              }}
            >
              <option value="">All Integration Diff</option>
              {(detail?.subtasks ?? []).map((st) => (
                <option key={st.id} value={st.id}>
                  Subtask: {st.title} ({st.status})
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
              <span>Refresh</span>
            </Button>
          </div>
        ) : null}
      </div>

      {/* Conflict Banner */}
      {conflicts.length > 0 || conflictSubtasks.length > 0 ? (
        <div
          role="alert"
          style={{
            margin: 12,
            padding: 10,
            borderRadius: 'var(--radius-md)',
            border: '1px solid rgba(248, 113, 113, 0.45)',
            background: 'var(--status-danger-bg)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, color: 'var(--status-danger)' }}>
            <AlertTriangle size={15} />
            <span>Merge Conflict Detected</span>
          </div>
          {conflicts.map((conflict, idx) => (
            <div key={`${conflict.subtaskId}-${idx}`} style={{ fontSize: 12 }}>
              <div>
                Subtask <code className="mono">{conflict.subtaskId}</code> ({conflict.subtaskBranch} →{' '}
                {conflict.integrationBranch})
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                {conflict.conflictFiles.map((file) => (
                  <Badge key={file} variant="danger" className="mono">
                    {file}
                  </Badge>
                ))}
              </div>
            </div>
          ))}
          {conflicts.length === 0 &&
            conflictSubtasks.map((st) => (
              <div key={st.id} style={{ fontSize: 12 }}>
                Subtask <strong>{st.title}</strong> is in <code>merge_conflict</code> state.
              </div>
            ))}
        </div>
      ) : null}

      {/* Post-GC / Post-Merge Summary Guard */}
      {isPostGc ? (
        <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            className="subtask-card"
            aria-label="Post-merge summary"
            style={{ borderColor: 'rgba(52, 211, 153, 0.35)' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={16} style={{ color: 'var(--status-success)' }} />
              <strong>
                {plan.status === 'merged'
                  ? 'Plan Merged & Worktrees Cleaned'
                  : plan.status === 'cancelled'
                    ? 'Plan Cancelled & Worktrees Cleaned'
                    : 'Integration Worktree Cleaned (Post-GC)'}
              </strong>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              Integration worktree diffs are no longer queried after cleanup. Summary below reflects
              persisted plan metadata.
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {plan.targetBranch ? <Badge className="mono">target: {plan.targetBranch}</Badge> : null}
              {plan.integrationBranch ? (
                <Badge className="mono">integration: {plan.integrationBranch}</Badge>
              ) : null}
              {plan.mergedAt ? <Badge variant="success">mergedAt: {plan.mergedAt}</Badge> : null}
              {detail?.integrationWorktree?.cleanedAt ? (
                <Badge>cleanedAt: {detail.integrationWorktree.cleanedAt}</Badge>
              ) : null}
            </div>
            {plan.deliverySummary ? (
              <div style={{ fontSize: 12 }}>
                <strong>Delivery Summary:</strong> {plan.deliverySummary}
              </div>
            ) : null}
            {plan.verificationNotes ? (
              <div style={{ fontSize: 12 }}>
                <strong>Verification Notes:</strong> {plan.verificationNotes}
              </div>
            ) : null}
          </div>

          {mergeResult !== null ? (
            <div className="subtask-card">
              <strong style={{ fontSize: 12 }}>Merge Output</strong>
              <div className="mono" style={{ fontSize: 12 }}>
                Commit: {mergeResult.mergedCommit} → {mergeResult.targetBranch}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="diff-viewer-wrap">
          {diffError !== null ? (
            <div role="alert" className="form-error" style={{ marginBottom: 10 }}>
              {diffError}
            </div>
          ) : null}

          {currentDiff !== undefined ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {/* Diff File Stats */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <Badge className="mono">
                  {currentDiff.baseRef}..{currentDiff.headRef}
                </Badge>
                <Badge>{currentDiff.files.length} file(s)</Badge>
                {currentDiff.truncated ? <Badge variant="warning">Truncated</Badge> : null}
              </div>

              {currentDiff.files.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {currentDiff.files.map((file) => (
                    <div
                      key={file.path}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '4px 8px',
                        borderRadius: 'var(--radius-sm)',
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                        fontSize: 12,
                      }}
                    >
                      <span className="mono">{file.path}</span>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <Badge>{file.status}</Badge>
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
                  <pre className="mono subtask-card" style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap' }}>
                    {currentDiff.unifiedDiff}
                  </pre>
                ) : (
                  <EmptyState
                    icon={<FileDiff size={22} />}
                    title="No Code Changes"
                    description={
                      currentDiff.files.length > 0
                        ? 'Stat-only view: no unified diff hunks returned.'
                        : 'No diff changes recorded in this scope yet.'
                    }
                  />
                )
              ) : (
                parsedFiles.map((item) => (
                  <div
                    key={item.key}
                    style={{
                      border: '1px solid var(--border-default)',
                      borderRadius: 'var(--radius-md)',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      className="mono"
                      style={{
                        padding: '6px 10px',
                        background: 'var(--bg-elevated)',
                        borderBottom: '1px solid var(--border-subtle)',
                        fontSize: 12,
                        fontWeight: 600,
                      }}
                    >
                      {item.fileName}
                    </div>
                    {item.diffFile !== null ? (
                      <DiffViewErrorBoundary
                        fallback={
                          <pre className="mono" style={{ margin: 0, padding: 10, fontSize: 11, whiteSpace: 'pre-wrap' }}>
                            {item.rawPatch}
                          </pre>
                        }
                      >
                        <DiffView
                          diffFile={item.diffFile}
                          diffViewTheme={theme}
                          diffViewMode={diffMode}
                          diffViewWrap
                        />
                      </DiffViewErrorBoundary>
                    ) : (
                      <pre className="mono" style={{ margin: 0, padding: 10, fontSize: 11, whiteSpace: 'pre-wrap' }}>
                        {item.rawPatch}
                      </pre>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="form-hint">Loading diff...</div>
          )}
        </div>
      )}

      {/* Acceptance Controls: Merge Plan & Create PR */}
      {!isPostGc ? (
        <div
          style={{
            padding: 12,
            borderTop: '1px solid var(--border-subtle)',
            background: 'var(--bg-elevated)',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          {acceptanceError !== null ? (
            <div role="alert" className="form-error">
              {acceptanceError}
            </div>
          ) : null}

          {prResult !== null ? (
            <div className="subtask-card" style={{ borderColor: 'rgba(52, 211, 153, 0.4)' }}>
              <strong style={{ fontSize: 12 }}>Pull Request Created</strong>
              <div style={{ fontSize: 12 }}>
                {prResult.prUrl !== null && isSafeHttpUrl(prResult.prUrl) ? (
                  <a href={prResult.prUrl} target="_blank" rel="noopener noreferrer">
                    {prResult.prUrl}
                  </a>
                ) : (
                  <span className="mono">{prResult.prUrl ?? `${prResult.headBranch} -> ${prResult.baseBranch}`}</span>
                )}
                {prResult.prNumber !== null ? ` (#${prResult.prNumber})` : ''}
              </div>
              <div className="form-hint mono">{prResult.commandRan}</div>
            </div>
          ) : null}

          <form
            onSubmit={(e) => {
              void handleMergeSubmit(e);
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <strong style={{ fontSize: 12 }}>Merge Plan to Target Branch</strong>
              {plan.status !== 'ready_to_merge' ? (
                <Badge variant="warning">Awaiting ready_to_merge</Badge>
              ) : null}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: 6 }}>
              <select
                aria-label="Merge strategy"
                className="select"
                value={mergeStrategy}
                onChange={(e) => setMergeStrategy(e.target.value as MergeStrategy)}
              >
                {MERGE_STRATEGIES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <input
                aria-label="Merge commit message"
                className="input"
                placeholder="Optional merge commit message..."
                value={mergeMessage}
                onChange={(e) => setMergeMessage(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                <input
                  type="checkbox"
                  checked={cleanupAfterMerge}
                  onChange={(e) => setCleanupAfterMerge(e.target.checked)}
                />
                <span>Cleanup worktrees after merge</span>
              </label>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={mutatingPlan}
                disabled={plan.status !== 'ready_to_merge'}
              >
                <GitMerge size={12} />
                <span>Merge Plan</span>
              </Button>
            </div>
          </form>

          <form
            onSubmit={(e) => {
              void handleCreatePrSubmit(e);
            }}
            style={{
              paddingTop: 10,
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <strong style={{ fontSize: 12 }}>Create Pull Request</strong>
            <input
              aria-label="PR title"
              className="input"
              placeholder="PR title"
              value={prTitle}
              onChange={(e) => setPrTitle(e.target.value)}
            />
            <textarea
              aria-label="PR body"
              className="textarea"
              style={{ minHeight: 54 }}
              placeholder="PR description..."
              value={prBody}
              onChange={(e) => setPrBody(e.target.value)}
            />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: 6 }}>
              <input
                aria-label="PR base branch"
                className="input mono"
                placeholder="Base branch (e.g. main)"
                value={prBaseBranch}
                onChange={(e) => setPrBaseBranch(e.target.value)}
              />
              <input
                aria-label="PR remote"
                className="input mono"
                placeholder="origin"
                value={prRemote}
                onChange={(e) => setPrRemote(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                <input
                  type="checkbox"
                  checked={prDraft}
                  onChange={(e) => setPrDraft(e.target.checked)}
                />
                <span>Draft PR</span>
              </label>
              <Button
                type="submit"
                size="sm"
                loading={mutatingPlan}
                disabled={plan.status !== 'ready_to_merge'}
              >
                <GitPullRequest size={12} />
                <span>Create PR</span>
              </Button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
