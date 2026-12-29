import type { ExecutionPlanStatus, RosterAgent, Subtask } from '@agent-delegate/contracts';
import { RefreshCw } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { adapterDisplayName } from '../../../shared/lib/engine-availability.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import { usePlanStore } from '../model.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';
import { subtaskRunStatusWord, subtaskStatusWord } from '../../../shared/lib/status-dict.js';
import { getScrollBehavior } from '../../../shared/lib/motion.js';
import type { SubtaskDrawerFocusIntent } from '../../../shared/state/types.js';
import { Badge, Button, Drawer } from '../../../shared/ui/index.js';

interface SubtaskDetailDrawerProps {
  readonly open: boolean;
  readonly subtaskId: string | null;
  readonly planId: string | null;
  readonly focusIntent?: SubtaskDrawerFocusIntent;
  readonly focusNonce?: number;
  readonly onClose: () => void;
}

/**
 * 抽屉里的可变操作必须与后端状态机一致：终端/不可变计划状态不再渲染「可点但必然 409」的按钮，
 * 而是禁用并给出明确原因（日志与详情仍可查看）。
 */
function subtaskPlanBlockReason(
  planStatus: ExecutionPlanStatus | null,
  action: 'continue' | 'reassign' | 'pause',
): string | null {
  if (planStatus === null) {
    return null;
  }
  if (planStatus === 'merged') {
    return '计划已合入，子任务不可再变更。';
  }
  if (planStatus === 'cancelled') {
    return '计划已取消，子任务不可再变更。';
  }
  if (planStatus === 'failed') {
    return '计划已失败结束，子任务不可再变更。';
  }
  if (planStatus === 'draft') {
    return '计划尚未批准执行，暂不可变更子任务。';
  }
  if (action === 'continue' && (planStatus === 'paused' || planStatus === 'awaiting_approval')) {
    return planStatus === 'paused'
      ? '计划已暂停，请先恢复计划后再继续执行。'
      : '计划尚未批准执行，暂不可继续子任务。';
  }
  if (action === 'pause' && planStatus !== 'running' && planStatus !== 'paused') {
    return '当前计划状态下不可暂停子任务。';
  }
  return null;
}

function subtaskStatusVariant(
  status: Subtask['status'],
): 'default' | 'success' | 'warning' | 'danger' | 'info' {
  switch (status) {
    case 'merged':
      return 'success';
    case 'running':
      return 'info';
    case 'paused':
    case 'awaiting_review':
    case 'changes_requested':
    case 'rate_limited':
    case 'blocked_escalated':
      return 'warning';
    case 'failed':
    case 'merge_conflict':
    case 'cancelled':
      return 'danger';
    default:
      return 'default';
  }
}

export function SubtaskDetailDrawer({
  open,
  subtaskId,
  planId,
  focusIntent = 'default',
  focusNonce = 0,
  onClose,
}: SubtaskDetailDrawerProps): ReactElement | null {
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const setFocusedDiffFilePath = useAppStore((s) => s.setFocusedDiffFilePath);

  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const subtaskLogsById = usePlanStore((s) => s.subtaskLogsById);
  const loadSubtaskLogs = usePlanStore((s) => s.loadSubtaskLogs);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);
  const reassignSubtask = usePlanStore((s) => s.reassignSubtask);
  const openFileTab = useWorkbenchStore((s) => s.openFileTab);

  const [loadingLogs, setLoadingLogs] = useState(false);
  const [followUpPrompt, setFollowUpPrompt] = useState('');
  const [reassignAgentId, setReassignAgentId] = useState('');
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [techDetailsOpen, setTechDetailsOpen] = useState(false);
  const activeSubtaskIdRef = useRef<string | null>(subtaskId);
  const logReqGenRef = useRef(0);
  const handledFocusNonceRef = useRef<string | null>(null);
  const reassignSelectRef = useRef<HTMLSelectElement | null>(null);
  const reassignSectionRef = useRef<HTMLElement | null>(null);
  const terminalSectionRef = useRef<HTMLElement | null>(null);
  const verifyOutputRef = useRef<HTMLPreElement | null>(null);
  const logsOutputRef = useRef<HTMLPreElement | null>(null);
  activeSubtaskIdRef.current = subtaskId;

  const matchedEntry = useMemo(() => {
    if (subtaskId === null) {
      return null;
    }
    if (planId !== null) {
      const detail = planDetailsById[planId];
      const found = detail?.subtasks.find((s) => s.id === subtaskId);
      if (found !== undefined && detail !== undefined) {
        return { subtask: found, plan: detail.plan };
      }
    }
    for (const detail of Object.values(planDetailsById)) {
      const found = detail.subtasks.find((s) => s.id === subtaskId);
      if (found !== undefined) {
        return { subtask: found, plan: detail.plan };
      }
    }
    return null;
  }, [planDetailsById, planId, subtaskId]);

  const subtask = matchedEntry?.subtask ?? null;
  const matchedPlan = matchedEntry?.plan ?? null;
  const planStatus = matchedPlan?.status ?? null;
  const continueBlockedReason = subtaskPlanBlockReason(planStatus, 'continue');
  const reassignBlockedReason = subtaskPlanBlockReason(planStatus, 'reassign');
  const pauseBlockedReason = subtaskPlanBlockReason(planStatus, 'pause');
  const canContinueSubtask = continueBlockedReason === null;
  const canReassignSubtask = reassignBlockedReason === null;
  const canPauseSubtask = pauseBlockedReason === null;
  const planReadOnlyNotice =
    planStatus === 'merged' ||
    planStatus === 'cancelled' ||
    planStatus === 'failed' ||
    planStatus === 'draft'
      ? reassignBlockedReason
      : null;

  const assignee: RosterAgent | undefined = useMemo(() => {
    if (subtask?.assigneeRosterId == null) {
      return undefined;
    }
    return rosterAgents.find((a) => a.id === subtask.assigneeRosterId);
  }, [rosterAgents, subtask?.assigneeRosterId]);

  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);
  const defaultFallbackAgentId = enabledAgents[0]?.id ?? '';
  const logs = subtaskId !== null ? subtaskLogsById[subtaskId] : undefined;

  useEffect(() => {
    if (!open) {
      handledFocusNonceRef.current = null;
      setTechDetailsOpen(false);
      return;
    }
    setError(null);
    setFollowUpPrompt('');
    setReassignAgentId(subtask?.assigneeRosterId ?? defaultFallbackAgentId);
    setTechDetailsOpen(focusIntent === 'terminal');
  }, [
    open,
    subtask?.id,
    subtask?.assigneeRosterId,
    defaultFallbackAgentId,
    focusIntent,
    focusNonce,
  ]);

  useEffect(() => {
    if (!open || subtask === null || focusIntent === 'default') {
      return;
    }
    if (focusIntent === 'terminal' && (loadingLogs || !techDetailsOpen)) {
      return;
    }
    const logsState = logs === undefined ? 'e' : logs.verifyOutputTail ? 'v' : 'o';
    const token = `${subtask.id}:${focusIntent}:${focusNonce}:${logsState}:${loadingLogs ? 'l' : 'd'}`;
    if (handledFocusNonceRef.current === token) {
      return;
    }
    const target =
      focusIntent === 'reassign'
        ? reassignSelectRef.current && !reassignSelectRef.current.disabled
          ? reassignSelectRef.current
          : reassignSectionRef.current
        : (verifyOutputRef.current ?? logsOutputRef.current ?? terminalSectionRef.current);
    if (target === null) {
      return;
    }
    const applyFocus = (): void => {
      handledFocusNonceRef.current = token;
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });
      }
      if (typeof target.focus === 'function') {
        target.focus({ preventScroll: true });
      }
    };
    if (typeof globalThis.requestAnimationFrame === 'function') {
      const id = globalThis.requestAnimationFrame(applyFocus);
      return () => globalThis.cancelAnimationFrame?.(id);
    }
    const timer = setTimeout(applyFocus, 0);
    return () => clearTimeout(timer);
  }, [open, subtask, focusIntent, focusNonce, loadingLogs, logs, techDetailsOpen]);

  useEffect(() => {
    if (!open || subtaskId === null) {
      return;
    }
    const targetSubtaskId = subtaskId;
    const gen = ++logReqGenRef.current;
    setError(null);
    setLoadingLogs(true);
    void loadSubtaskLogs(targetSubtaskId, { tailLines: 200 })
      .catch((err) => {
        if (logReqGenRef.current === gen && activeSubtaskIdRef.current === targetSubtaskId) {
          setError(err instanceof Error ? err.message : '加载子任务日志失败。');
        }
      })
      .finally(() => {
        if (logReqGenRef.current === gen && activeSubtaskIdRef.current === targetSubtaskId) {
          setLoadingLogs(false);
        }
      });
  }, [open, subtaskId, subtask?.id, subtask?.status, loadSubtaskLogs]);

  async function handlePauseSubtask(): Promise<void> {
    if (subtask === null || mutating || !canPauseSubtask) {
      return;
    }
    const targetId = subtask.id;
    const targetTitle = subtask.title;
    setMutating(true);
    setError(null);
    try {
      await pauseSubtask(targetId);
      if (activeSubtaskIdRef.current === targetId) {
        pushNotification('info', '子任务已暂停', `已暂停子任务「${targetTitle}」。`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '暂停子任务失败。';
      if (activeSubtaskIdRef.current === targetId) {
        setError(message);
      }
      pushNotification('error', '暂停子任务失败', message);
    } finally {
      setMutating(false);
    }
  }

  async function handleContinueSubtask(): Promise<void> {
    if (subtask === null || mutating || !canContinueSubtask) {
      return;
    }
    const targetId = subtask.id;
    const targetTitle = subtask.title;
    setMutating(true);
    setError(null);
    try {
      await continueSubtask(targetId);
      if (activeSubtaskIdRef.current === targetId) {
        pushNotification('success', '子任务已继续执行', `已恢复子任务「${targetTitle}」。`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '继续执行子任务失败。';
      if (activeSubtaskIdRef.current === targetId) {
        setError(message);
      }
      pushNotification('error', '继续执行子任务失败', message);
    } finally {
      setMutating(false);
    }
  }

  async function handleRefreshLogs(): Promise<void> {
    if (subtaskId === null) {
      return;
    }
    const targetSubtaskId = subtaskId;
    const gen = ++logReqGenRef.current;
    setLoadingLogs(true);
    setError(null);
    try {
      await loadSubtaskLogs(targetSubtaskId, { tailLines: 200 });
    } catch (err) {
      if (logReqGenRef.current === gen && activeSubtaskIdRef.current === targetSubtaskId) {
        setError(err instanceof Error ? err.message : '刷新子任务日志失败。');
      }
    } finally {
      if (logReqGenRef.current === gen && activeSubtaskIdRef.current === targetSubtaskId) {
        setLoadingLogs(false);
      }
    }
  }

  async function handleContinueWithPrompt(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (subtask === null || mutating || !canContinueSubtask || followUpPrompt.trim().length === 0) {
      return;
    }
    const targetId = subtask.id;
    const targetTitle = subtask.title;
    setMutating(true);
    setError(null);
    try {
      const trimmed = followUpPrompt.trim();
      await continueSubtask(targetId, { prompt: trimmed, feedback: trimmed });
      if (activeSubtaskIdRef.current === targetId) {
        setFollowUpPrompt('');
      }
      pushNotification('success', '已下发续跑指令', `子任务「${targetTitle}」已继续执行。`);
    } catch (err) {
      if (activeSubtaskIdRef.current === targetId) {
        setError(err instanceof Error ? err.message : '续跑子任务失败。');
      }
    } finally {
      setMutating(false);
    }
  }

  async function handleReassign(): Promise<void> {
    if (
      subtask === null ||
      mutating ||
      !canReassignSubtask ||
      reassignAgentId.trim().length === 0
    ) {
      return;
    }
    const targetId = subtask.id;
    const targetTitle = subtask.title;
    setMutating(true);
    setError(null);
    try {
      await reassignSubtask(targetId, { assigneeRosterId: reassignAgentId });
      pushNotification('success', '已改派执行角色', `子任务「${targetTitle}」已重新指派。`);
    } catch (err) {
      if (activeSubtaskIdRef.current === targetId) {
        setError(err instanceof Error ? err.message : '改派角色失败。');
      }
    } finally {
      setMutating(false);
    }
  }

  const effectiveAdapterId =
    assignee?.adapterId ?? subtask?.ephemeralSpec?.adapterId ?? logs?.run?.adapterId;
  const adapterDoctor = effectiveAdapterId
    ? doctorReport?.adapters.find((a) => a.adapterId === effectiveAdapterId)
    : undefined;
  const nonInteractiveEscape =
    (logs?.run?.outOfScopePaths.length ?? 0) > 0 &&
    adapterDoctor?.capabilities?.interactiveApproval === false;

  function handleOpenOutOfScopeFile(filePath: string): void {
    if (subtask === null) {
      return;
    }
    setFocusedDiffFilePath(filePath);
    const channelId = matchedPlan?.plannerChannelId ?? '__default__';
    const wsId = matchedPlan?.workspaceId ?? selectedWorkspaceId ?? undefined;
    const wsRepoPath =
      wsId !== undefined ? (workspaces.find((w) => w.id === wsId)?.repoPath ?? null) : null;
    openFileTab({
      channelId,
      ...(wsId !== undefined ? { workspaceId: wsId } : {}),
      path: filePath,
      intent: 'diff',
      source: 'chat',
      pin: true,
      effectiveRoot: subtask.subtaskWorktreePath ?? wsRepoPath,
      subtaskId: subtask.id,
      ...(logs?.run?.id ? { runId: logs.run.id } : {}),
    });
  }

  return (
    <Drawer
      open={open && subtask !== null}
      onClose={onClose}
      title={subtask?.title ?? '子任务详情'}
      subtitle={
        subtask
          ? `${assignee?.displayName ?? subtask.ephemeralSpec?.displayName ?? '执行者'}${
              effectiveAdapterId ? ` · ${adapterDisplayName(effectiveAdapterId)}` : ''
            }`
          : undefined
      }
      width={620}
    >
      {subtask === null ? null : (
        <div className="stack-lg">
          {error !== null ? (
            <div role="alert" className="form-error">
              {error}
            </div>
          ) : null}

          {planReadOnlyNotice !== null ? (
            <div className="muted text-xs" role="status">
              {planReadOnlyNotice}当前仅可查看日志与详情。
            </div>
          ) : null}

          <div className="row-between-wrap">
            <div className="row-sm">
              <Badge variant={subtaskStatusVariant(subtask.status)}>
                {subtaskStatusWord(subtask.status)}
              </Badge>
              {assignee ? (
                <Badge adapterId={assignee.adapterId}>
                  {adapterDisplayName(assignee.adapterId)}
                </Badge>
              ) : null}
            </div>
            <div className="row-xs">
              {subtask.status === 'running' ? (
                <Button
                  size="sm"
                  disabled={mutating || !canPauseSubtask}
                  title={pauseBlockedReason ?? undefined}
                  onClick={() => {
                    void handlePauseSubtask();
                  }}
                >
                  暂停子任务
                </Button>
              ) : subtask.status === 'paused' ||
                subtask.status === 'failed' ||
                subtask.status === 'rate_limited' ||
                subtask.status === 'blocked_escalated' ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={mutating || !canContinueSubtask}
                  title={continueBlockedReason ?? undefined}
                  onClick={() => {
                    void handleContinueSubtask();
                  }}
                >
                  继续执行
                </Button>
              ) : null}
              <Button
                size="sm"
                loading={loadingLogs}
                onClick={() => {
                  void handleRefreshLogs();
                }}
              >
                <RefreshCw size={14} strokeWidth={1.5} />
                <span>刷新日志</span>
              </Button>
            </div>
          </div>

          <section className="stack-sm">
            <div className="form-label">任务说明与隔离范围</div>
            <div className="surface-card text-base">
              <div>{subtask.prompt}</div>
              <div className="muted text-xs">
                允许路径：{subtask.allowPaths.length > 0 ? subtask.allowPaths.join(', ') : '未限制'}
              </div>
              {subtask.latestSummary ? (
                <div className="secondary text-xs">最新摘要：{subtask.latestSummary}</div>
              ) : null}
              {subtask.latestReviewFeedback ? (
                <div className="text-warning text-xs">审阅意见：{subtask.latestReviewFeedback}</div>
              ) : null}
            </div>
          </section>

          <section
            ref={reassignSectionRef}
            tabIndex={-1}
            className="stack-sm"
            data-testid="subtask-reassign-section"
          >
            <div className="form-label">改派执行角色</div>
            <div className="grid-input-action">
              <select
                ref={reassignSelectRef}
                aria-label="改派执行角色"
                className="select"
                value={reassignAgentId}
                disabled={mutating || !canReassignSubtask}
                onChange={(e) => setReassignAgentId(e.target.value)}
              >
                {enabledAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.displayName}（{adapterDisplayName(agent.adapterId)}）
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                disabled={mutating || reassignAgentId.length === 0 || !canReassignSubtask}
                title={reassignBlockedReason ?? undefined}
                onClick={() => {
                  void handleReassign();
                }}
              >
                改派角色
              </Button>
            </div>
            {planReadOnlyNotice === null && reassignBlockedReason !== null ? (
              <div className="muted text-xs" role="status">
                {reassignBlockedReason}
              </div>
            ) : null}
          </section>

          <form
            className="stack-sm"
            onSubmit={(e) => {
              void handleContinueWithPrompt(e);
            }}
          >
            <label htmlFor="subtask-followup-input" className="form-label">
              追加反馈或续跑指令
            </label>
            <textarea
              id="subtask-followup-input"
              className="textarea"
              placeholder="输入补充说明后点击「下发并续跑」…"
              value={followUpPrompt}
              disabled={mutating || !canContinueSubtask}
              onChange={(e) => setFollowUpPrompt(e.target.value)}
            />
            {planReadOnlyNotice === null && continueBlockedReason !== null ? (
              <div className="muted text-xs" role="status">
                {continueBlockedReason}
              </div>
            ) : null}
            <div className="row-end">
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={mutating}
                disabled={followUpPrompt.trim().length === 0 || !canContinueSubtask}
                title={continueBlockedReason ?? undefined}
              >
                下发并续跑
              </Button>
            </div>
          </form>

          <section
            ref={terminalSectionRef}
            tabIndex={-1}
            className="stack-sm"
            data-testid="subtask-terminal-section"
          >
            <div className="row-between">
              <span className="form-label">运行状态与日志</span>
              {logs?.run ? (
                <span className="muted text-xs">
                  第 {logs.run.attemptNumber} 次尝试 · {subtaskRunStatusWord(logs.run.status)}
                  {logs.run.verifyExitCode !== null ? ` · 退出码 ${logs.run.verifyExitCode}` : ''}
                </span>
              ) : null}
            </div>

            {logs === undefined ? (
              <div className="muted text-xs">
                {loadingLogs
                  ? '正在读取日志…'
                  : '这里会出现这个子任务的运行日志（工具输出、验证命令与退出码）。现在还没有记录：续跑或重跑验证后就会有。'}
              </div>
            ) : (
              <div className="stack-sm">
                {logs.run && logs.run.outOfScopePaths.length > 0 ? (
                  <div className="form-error text-xs stack-xs">
                    <div>
                      {nonInteractiveEscape
                        ? `越界已放行（${adapterDisplayName(effectiveAdapterId!)} 不支持运行中挂起，事后已拦截且未合入主分支）：`
                        : '越界路径：'}
                      {logs.run.outOfScopePaths.join(', ')}
                    </div>
                    <div className="row-wrap">
                      {logs.run.outOfScopePaths.map((p) => (
                        <Button
                          key={p}
                          size="sm"
                          variant="ghost"
                          onClick={() => handleOpenOutOfScopeFile(p)}
                        >
                          查看变更：{p}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            <details
              key={`${subtask.id}:${focusIntent}:${focusNonce}`}
              className="subtask-tech-details"
              open={techDetailsOpen}
              onToggle={(ev) => {
                if (open) {
                  setTechDetailsOpen(ev.currentTarget.open);
                }
              }}
            >
              <summary className="text-xs secondary">技术详情与原始日志</summary>
              <div className="stack-sm" style={{ marginTop: '8px' }}>
                <div className="muted mono text-xs">任务标识：{subtask.id}</div>
                <div className="muted mono text-xs">
                  工作目录：{subtask.subtaskWorktreePath ?? '原地工作目录'}
                  {subtask.subtaskBranch ? ` (${subtask.subtaskBranch})` : ''}
                </div>
                {subtask.verifyCommand ? (
                  <div className="muted mono text-xs">校验命令：{subtask.verifyCommand}</div>
                ) : null}
                {logs?.verifyOutputTail ? (
                  <div>
                    <div className="muted mono text-xs" style={{ marginBottom: '4px' }}>
                      verify 输出
                    </div>
                    <pre
                      ref={verifyOutputRef}
                      tabIndex={-1}
                      data-testid="subtask-verify-output"
                      className="code-block"
                    >
                      {logs.verifyOutputTail}
                    </pre>
                  </div>
                ) : null}
                {logs !== undefined
                  ? (() => {
                      const entries = Array.isArray(logs.entries) ? logs.entries : [];
                      const stderrEntries = entries.filter((e) => e.stream === 'stderr');
                      if (stderrEntries.length === 0) {
                        return null;
                      }
                      return (
                        <div>
                          <div className="muted mono text-xs" style={{ marginBottom: '4px' }}>
                            stderr
                          </div>
                          <pre className="code-block">
                            {stderrEntries.map((e) => e.text).join('\n')}
                          </pre>
                        </div>
                      );
                    })()
                  : null}
                {logs !== undefined
                  ? (() => {
                      const entries = Array.isArray(logs.entries) ? logs.entries : [];
                      return (
                        <div>
                          <div className="muted mono text-xs" style={{ marginBottom: '4px' }}>
                            标准事件与输出流（{entries.length} 条）
                          </div>
                          <pre
                            ref={logsOutputRef}
                            tabIndex={-1}
                            data-testid="subtask-logs-output"
                            className="code-block"
                          >
                            {entries.length > 0
                              ? entries
                                  .filter((e) => e.stream !== 'stderr')
                                  .map((e) => `[${e.stream}] ${e.text}`)
                                  .join('\n') || '（仅包含 stderr 输出）'
                              : '（这次运行没有标准输出；stderr 里可能有内容）'}
                          </pre>
                        </div>
                      );
                    })()
                  : null}
              </div>
            </details>
          </section>
        </div>
      )}
    </Drawer>
  );
}
