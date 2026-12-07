import type { ExecutionPlan, RosterAgent, Subtask, SubtaskRun } from '@agent-delegate/shared';
import { FileText, GitBranch, Pause, Play } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button } from '../ui/index.js';

export interface DelegationListProps {
  readonly plan: ExecutionPlan;
  readonly subtasks: readonly Subtask[];
  readonly runs?: readonly SubtaskRun[];
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly isOffice?: boolean;
  readonly selectedSubtaskId?: string | null;
  readonly onPauseSubtask: (subtaskId: string) => void;
  readonly onContinueSubtask: (subtaskId: string) => void;
  readonly onFocusSubtaskDiff: (subtaskId: string) => void;
  readonly onOpenSubtaskDrawer: (subtaskId: string) => void;
}

function subtaskStatusDot(status: Subtask['status']): string {
  switch (status) {
    case 'merged':
      return 'status-dot--ok';
    case 'running':
      return 'status-dot--run status-dot--pulse';
    case 'paused':
    case 'pending':
    case 'ready':
    case 'awaiting_review':
    case 'changes_requested':
    case 'rate_limited':
      return 'status-dot--warn';
    case 'failed':
    case 'merge_conflict':
    case 'cancelled':
      return 'status-dot--err';
  }
}

function subtaskStageLabel(status: Subtask['status']): string {
  switch (status) {
    case 'pending':
      return '等待依赖';
    case 'ready':
      return '排队就绪';
    case 'running':
      return '执行中';
    case 'awaiting_review':
      return '待审阅';
    case 'changes_requested':
      return '需返工';
    case 'merge_conflict':
      return '合并冲突';
    case 'merged':
      return '已完成';
    case 'paused':
      return '已暂停';
    case 'rate_limited':
      return '限流等待';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

function shortModelName(rawModel: string | null | undefined): string | null {
  if (!rawModel) {
    return null;
  }
  return rawModel.replace(/^claude-/, '').replace(/^[^/]+\//, '');
}

export function DelegationList({
  plan,
  subtasks,
  rosterMap,
  isOffice = false,
  selectedSubtaskId = null,
  onPauseSubtask,
  onContinueSubtask,
  onFocusSubtaskDiff,
  onOpenSubtaskDrawer,
}: DelegationListProps): ReactElement | null {
  if (subtasks.length === 0) {
    return null;
  }

  const doneCount = subtasks.filter((st) => st.status === 'merged').length;
  const tierLabel = plan.summary.startsWith('[tier1]') ? 'tier1' : 'tier2';

  return (
    <section className="flat-section" aria-label={`子任务委派进度：${plan.title}`}>
      <div className="flat-section-head">
        <div className="flex-row">
          {isOffice ? <FileText size={14} strokeWidth={1.5} /> : <GitBranch size={14} strokeWidth={1.5} />}
          <strong>{plan.title}</strong>
          <span className="meta-dot muted mono text-xs">{tierLabel}</span>
        </div>
        <span className="muted mono text-xs">
          {doneCount} / {subtasks.length} 已完成
        </span>
      </div>

      <div className="delegation-list">
        {subtasks.map((sub) => {
          const assignee =
            sub.assigneeRosterId !== null ? rosterMap.get(sub.assigneeRosterId) : undefined;
          const mono =
            assignee?.monogram ??
            (assignee?.displayName ?? sub.ephemeralSpec?.displayName ?? 'EX')
              .slice(0, 2)
              .toUpperCase();
          const modelLabel = shortModelName(assignee?.model ?? sub.ephemeralSpec?.model);
          const isFocused = selectedSubtaskId === sub.id;

          return (
            <div
              key={sub.id}
              className="delegation-row"
              style={isFocused ? { background: 'var(--accent-soft)' } : undefined}
              title={[sub.subtaskWorktreePath, sub.verifyCommand].filter(Boolean).join(' · ')}
            >
              <button
                type="button"
                className="delegation-row-main"
                style={{ textAlign: 'left' }}
                onClick={() => onOpenSubtaskDrawer(sub.id)}
              >
                <span className={`status-dot ${subtaskStatusDot(sub.status)}`} aria-hidden="true" />
                <span className="monogram monogram--specialist monogram--sm">{mono}</span>
                <span className="delegation-row-title">{sub.title}</span>
              </button>

              <div className="delegation-row-meta">
                {modelLabel ? <span className="mono hide-compact">{modelLabel}</span> : null}
                <span>{subtaskStageLabel(sub.status)}</span>
                {sub.status === 'running' ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onPauseSubtask(sub.id)}
                  >
                    <Pause size={14} strokeWidth={1.5} />
                    <span>暂停</span>
                  </Button>
                ) : sub.status === 'paused' ||
                  sub.status === 'failed' ||
                  sub.status === 'rate_limited' ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onContinueSubtask(sub.id)}
                  >
                    <Play size={14} strokeWidth={1.5} />
                    <span>续跑</span>
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onFocusSubtaskDiff(sub.id)}
                >
                  {isOffice ? '修订' : 'Diff'}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
