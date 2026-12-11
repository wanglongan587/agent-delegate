import type { RosterAgent, Subtask } from '@agent-delegate/shared';
import { RefreshCw } from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { subtaskRunStatusWord, subtaskStatusWord } from '../../lib/status-dict.js';
import { Badge, Button, Drawer } from '../ui/index.js';

export interface SubtaskDetailDrawerProps {
  readonly open: boolean;
  readonly subtaskId: string | null;
  readonly planId: string | null;
  readonly onClose: () => void;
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
  onClose,
}: SubtaskDetailDrawerProps): ReactElement | null {
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const subtaskLogsById = usePlanStore((s) => s.subtaskLogsById);
  const loadSubtaskLogs = usePlanStore((s) => s.loadSubtaskLogs);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);
  const reassignSubtask = usePlanStore((s) => s.reassignSubtask);

  const [loadingLogs, setLoadingLogs] = useState(false);
  const [followUpPrompt, setFollowUpPrompt] = useState('');
  const [reassignAgentId, setReassignAgentId] = useState('');
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const subtask = useMemo(() => {
    if (subtaskId === null) {
      return null;
    }
    if (planId !== null) {
      const found = planDetailsById[planId]?.subtasks.find((s) => s.id === subtaskId);
      if (found !== undefined) {
        return found;
      }
    }
    for (const detail of Object.values(planDetailsById)) {
      const found = detail.subtasks.find((s) => s.id === subtaskId);
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  }, [planDetailsById, planId, subtaskId]);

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
      return;
    }
    setFollowUpPrompt('');
    setReassignAgentId(subtask?.assigneeRosterId ?? defaultFallbackAgentId);
  }, [open, subtask?.id, subtask?.assigneeRosterId, defaultFallbackAgentId]);

  useEffect(() => {
    if (!open || subtaskId === null) {
      return;
    }
    setError(null);
    setLoadingLogs(true);
    void loadSubtaskLogs(subtaskId, { tailLines: 200 })
      .catch((err) => {
        setError(err instanceof Error ? err.message : '加载子任务日志失败。');
      })
      .finally(() => {
        setLoadingLogs(false);
      });
  }, [open, subtaskId, subtask?.id, subtask?.status, loadSubtaskLogs]);

  async function handlePauseSubtask(): Promise<void> {
    if (subtask === null) {
      return;
    }
    setMutating(true);
    setError(null);
    try {
      await pauseSubtask(subtask.id);
      pushNotification('info', '子任务已暂停', `已暂停子任务「${subtask.title}」。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '暂停子任务失败。';
      setError(message);
      pushNotification('error', '暂停子任务失败', message);
    } finally {
      setMutating(false);
    }
  }

  async function handleContinueSubtask(): Promise<void> {
    if (subtask === null) {
      return;
    }
    setMutating(true);
    setError(null);
    try {
      await continueSubtask(subtask.id);
      pushNotification('success', '子任务已继续执行', `已恢复子任务「${subtask.title}」。`);
    } catch (err) {
      const message = err instanceof Error ? err.message : '继续执行子任务失败。';
      setError(message);
      pushNotification('error', '继续执行子任务失败', message);
    } finally {
      setMutating(false);
    }
  }

  async function handleRefreshLogs(): Promise<void> {
    if (subtaskId === null) {
      return;
    }
    setLoadingLogs(true);
    setError(null);
    try {
      await loadSubtaskLogs(subtaskId, { tailLines: 200 });
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新子任务日志失败。');
    } finally {
      setLoadingLogs(false);
    }
  }

  async function handleContinueWithPrompt(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (subtask === null || followUpPrompt.trim().length === 0) {
      return;
    }
    setMutating(true);
    setError(null);
    try {
      const trimmed = followUpPrompt.trim();
      await continueSubtask(subtask.id, { prompt: trimmed, feedback: trimmed });
      setFollowUpPrompt('');
      pushNotification('success', '已下发续跑指令', `子任务「${subtask.title}」已继续执行。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '续跑子任务失败。');
    } finally {
      setMutating(false);
    }
  }

  async function handleReassign(): Promise<void> {
    if (subtask === null || reassignAgentId.trim().length === 0) {
      return;
    }
    setMutating(true);
    setError(null);
    try {
      await reassignSubtask(subtask.id, { assigneeRosterId: reassignAgentId });
      pushNotification('success', '已改派执行角色', `子任务「${subtask.title}」已重新指派。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '改派角色失败。');
    } finally {
      setMutating(false);
    }
  }

  return (
    <Drawer
      open={open && subtask !== null}
      onClose={onClose}
      title={subtask?.title ?? '子任务详情'}
      subtitle={
        subtask
          ? `${assignee?.displayName ?? subtask.ephemeralSpec?.displayName ?? '执行者'} · ${subtask.id}`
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

          <div className="row-between-wrap">
            <div className="row-sm">
              <Badge variant={subtaskStatusVariant(subtask.status)}>{subtaskStatusWord(subtask.status)}</Badge>
              {assignee ? <Badge adapterId={assignee.adapterId}>{assignee.adapterId}</Badge> : null}
            </div>
            <div className="row-xs">
              {subtask.status === 'running' ? (
                <Button
                  size="sm"
                  disabled={mutating}
                  onClick={() => {
                    void handlePauseSubtask();
                  }}
                >
                  暂停子任务
                </Button>
              ) : subtask.status === 'paused' ||
                subtask.status === 'failed' ||
                subtask.status === 'rate_limited' ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={mutating}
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
              <div className="muted mono text-xs">
                工作目录：{subtask.subtaskWorktreePath ?? '原地工作目录'}
                {subtask.subtaskBranch ? ` (${subtask.subtaskBranch})` : ''}
              </div>
              <div className="muted mono text-xs">
                允许路径：{subtask.allowPaths.length > 0 ? subtask.allowPaths.join(', ') : '未限制'}
              </div>
              {subtask.verifyCommand ? (
                <div className="muted mono text-xs">校验命令：{subtask.verifyCommand}</div>
              ) : null}
              {subtask.latestSummary ? (
                <div className="secondary text-xs">最新摘要：{subtask.latestSummary}</div>
              ) : null}
              {subtask.latestReviewFeedback ? (
                <div className="text-warning text-xs">审阅意见：{subtask.latestReviewFeedback}</div>
              ) : null}
            </div>
          </section>

          <section className="stack-sm">
            <div className="form-label">改派执行角色</div>
            <div className="grid-input-action">
              <select
                aria-label="改派执行角色"
                className="select"
                value={reassignAgentId}
                disabled={mutating}
                onChange={(e) => setReassignAgentId(e.target.value)}
              >
                {enabledAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.displayName} ({agent.adapterId})
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                disabled={mutating || reassignAgentId.length === 0}
                onClick={() => {
                  void handleReassign();
                }}
              >
                改派角色
              </Button>
            </div>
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
              disabled={mutating}
              onChange={(e) => setFollowUpPrompt(e.target.value)}
            />
            <div className="row-end">
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={mutating}
                disabled={followUpPrompt.trim().length === 0}
              >
                下发并续跑
              </Button>
            </div>
          </form>

          <section className="stack-sm">
            <div className="row-between">
              <span className="form-label">运行日志尾部</span>
              {logs?.run ? (
                <span className="muted mono text-xs">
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
                  <div className="form-error text-xs">
                    越界路径：{logs.run.outOfScopePaths.join(', ')}
                  </div>
                ) : null}
                {logs.verifyOutputTail ? (
                  <div>
                    <div className="muted mono text-xs" style={{ marginBottom: '4px' }}>
                      verify 输出
                    </div>
                    <pre className="code-block">{logs.verifyOutputTail}</pre>
                  </div>
                ) : null}
                {(() => {
                  const stderrEntries = logs.entries.filter((e) => e.stream === 'stderr');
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
                })()}
                <div>
                  <div className="muted mono text-xs" style={{ marginBottom: '4px' }}>
                    标准事件与输出流（{logs.entries.length} 条）
                  </div>
                  <pre className="code-block">
                    {logs.entries.length > 0
                      ? logs.entries
                          .filter((e) => e.stream !== 'stderr')
                          .map((e) => `[${e.stream}] ${e.text}`)
                          .join('\n') || '（仅包含 stderr 输出）'
                      : '（这次运行没有标准输出；stderr 里可能有内容）'}
                  </pre>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </Drawer>
  );
}
