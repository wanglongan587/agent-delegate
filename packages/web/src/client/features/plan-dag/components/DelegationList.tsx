import type { ExecutionPlan, RosterAgent, Subtask, SubtaskRun } from '@agent-delegate/contracts';
import { Pause, Play, ScrollText } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { shortModelLabel } from '../../../shared/lib/composer-parser.js';
import { sortSubtaskRunsAsc } from '../../../shared/lib/merge-gate.js';
import { subtaskStatusWord } from '../../../shared/lib/status-dict.js';
import { derivePlanExecutionSpine } from '../../../shared/lib/stream-model.js';
import type { SubtaskActionKind } from '../model.js';
import { Button, ExecutionSpine } from '../../../shared/ui/index.js';

interface DelegationListProps {
  readonly plan: ExecutionPlan;
  readonly subtasks: readonly Subtask[];
  readonly runs?: readonly SubtaskRun[];
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly selectedSubtaskId?: string | null;
  readonly defaultExpanded?: boolean;
  readonly potetoMode?: boolean;
  readonly hasPendingPermission?: boolean;
  readonly pendingSubtaskActionById?: Readonly<Record<string, SubtaskActionKind>>;
  readonly subtaskActionErrorById?: Readonly<Record<string, string | null>>;
  readonly onPauseSubtask: (subtaskId: string) => void | Promise<void>;
  readonly onContinueSubtask: (subtaskId: string) => void | Promise<void>;
  readonly onFocusSubtaskDiff: (subtaskId: string) => void;
  readonly onOpenSubtaskDrawer: (subtaskId: string) => void;
}

function subtaskStatusDot(status: Subtask['status']): string {
  switch (status) {
    case 'merged':
      return 'status-dot--ok';
    case 'running':
      return 'status-dot--run status-dot--pulse';
    case 'pending':
    case 'ready':
      return 'status-dot--idle';
    case 'paused':
    case 'awaiting_review':
    case 'changes_requested':
    case 'rate_limited':
    case 'blocked_escalated':
      return 'status-dot--warn';
    case 'failed':
    case 'merge_conflict':
    case 'cancelled':
      return 'status-dot--err';
  }
}

export function DelegationList({
  plan,
  subtasks,
  runs = [],
  rosterMap,
  selectedSubtaskId = null,
  defaultExpanded,
  potetoMode = false,
  hasPendingPermission = false,
  pendingSubtaskActionById = {},
  subtaskActionErrorById = {},
  onPauseSubtask,
  onContinueSubtask,
  onFocusSubtaskDiff,
  onOpenSubtaskDrawer,
}: DelegationListProps): ReactElement | null {
  const needsAttention =
    hasPendingPermission ||
    subtasks.some((st) =>
      ['failed', 'merge_conflict', 'blocked_escalated', 'paused'].includes(st.status),
    );
  const hasAttentionOrActive =
    needsAttention ||
    (!potetoMode &&
      subtasks.some((st) =>
        ['running', 'awaiting_review', 'changes_requested', 'rate_limited'].includes(st.status),
      ));
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded ?? hasAttentionOrActive);
  const manualOverrideRef = useRef(false);
  const prevNeedsAttentionRef = useRef(needsAttention);

  useEffect(() => {
    manualOverrideRef.current = false;
    prevNeedsAttentionRef.current = needsAttention;
    if (defaultExpanded !== undefined) setExpanded(defaultExpanded);
  }, [plan.id, defaultExpanded]);
  useEffect(() => {
    if (
      !manualOverrideRef.current &&
      defaultExpanded === undefined &&
      potetoMode &&
      needsAttention &&
      !prevNeedsAttentionRef.current
    ) {
      setExpanded(true);
    }
    prevNeedsAttentionRef.current = needsAttention;
  }, [defaultExpanded, potetoMode, needsAttention]);

  if (subtasks.length === 0) {
    return null;
  }

  const spine = derivePlanExecutionSpine(plan, subtasks);
  const latestRunBySubtask = new Map<string, SubtaskRun>();
  for (const run of sortSubtaskRunsAsc(runs)) {
    latestRunBySubtask.set(run.subtaskId, run);
  }
  const subtaskById = new Map<string, Subtask>();
  for (const st of subtasks) {
    subtaskById.set(st.id, st);
  }

  return (
    <section
      className="delegation-spine-section"
      aria-label={`子任务委派进度：${plan.title}`}
      data-plan-id={plan.id}
      data-poteto-mode={potetoMode ? 'true' : undefined}
    >
      <ExecutionSpine
        status={spine.status}
        headline={spine.headline}
        subtaskStats={spine.subtaskStats}
        expanded={expanded}
        onToggle={() => {
          manualOverrideRef.current = true;
          setExpanded((prev) => !prev);
        }}
      />

      {!expanded && spine.attentionSubtasks.length > 0 ? (
        <div
          className="delegation-folded-attention"
          role="region"
          aria-label={`${plan.title} 待处理子任务摘要`}
        >
          {spine.attentionSubtasks.map((item) => {
            const sub = subtaskById.get(item.id);
            const latestRun = latestRunBySubtask.get(item.id);
            const pendingAction = pendingSubtaskActionById[item.id];
            const actionError = subtaskActionErrorById[item.id] ?? null;
            const reason =
              item.kind === 'failed'
                ? (latestRun?.errorMessage ?? sub?.verifyCommand ?? null)
                : (latestRun?.reviewerFeedback ?? null);
            const canContinue =
              item.status === 'paused' ||
              item.status === 'failed' ||
              item.status === 'rate_limited' ||
              item.status === 'blocked_escalated';
            return (
              <div
                key={item.id}
                className="delegation-folded-attention__row"
                data-attention-subtask-id={item.id}
              >
                <div className="delegation-folded-attention__copy">
                  <span
                    className={`status-dot ${subtaskStatusDot(item.status)}`}
                    aria-hidden="true"
                  />
                  <span className="delegation-folded-attention__title">{item.title}</span>
                  <span className="delegation-row-status">{item.statusWord}</span>
                  {reason ? <span className="muted truncate">· {reason}</span> : null}
                </div>
                <div className="delegation-folded-attention__actions">
                  {canContinue ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={pendingAction === 'continue'}
                      disabled={pendingAction !== undefined}
                      onClick={() => {
                        void onContinueSubtask(item.id);
                      }}
                    >
                      <Play size={14} strokeWidth={1.5} />
                      <span>{pendingAction === 'continue' ? '续跑中…' : '续跑'}</span>
                    </Button>
                  ) : null}
                  <Button size="sm" variant="ghost" onClick={() => onFocusSubtaskDiff(item.id)}>
                    变更
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => onOpenSubtaskDrawer(item.id)}>
                    详情
                  </Button>
                </div>
                {actionError !== null ? (
                  <div className="delegation-row-error" role="alert">
                    <span>{actionError}</span>
                    {canContinue ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pendingAction !== undefined}
                        onClick={() => {
                          void onContinueSubtask(item.id);
                        }}
                      >
                        重试
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {expanded ? (
        <div className="delegation-list" role="region" aria-label={`${plan.title} 子任务详情`}>
          {subtasks.map((sub) => {
            const assignee =
              sub.assigneeRosterId !== null ? rosterMap.get(sub.assigneeRosterId) : undefined;
            const assigneeName =
              assignee?.displayName ?? sub.ephemeralSpec?.displayName ?? '执行者';
            const modelLabel = shortModelLabel(assignee?.model ?? sub.ephemeralSpec?.model);
            const isFocused = selectedSubtaskId === sub.id;
            const latestRun = latestRunBySubtask.get(sub.id);
            const failureNote =
              sub.status === 'failed' || sub.status === 'merge_conflict'
                ? (latestRun?.errorMessage ?? sub.verifyCommand ?? '点击查看日志并处理')
                : null;
            const pendingAction = pendingSubtaskActionById[sub.id];
            const actionError = subtaskActionErrorById[sub.id] ?? null;

            return (
              <div
                key={sub.id}
                className={`delegation-row${isFocused ? ' is-focused' : ''}${
                  sub.status === 'failed' || sub.status === 'merge_conflict' ? ' is-failed' : ''
                }`}
                data-subtask-id={sub.id}
                title={[assigneeName, sub.subtaskWorktreePath, sub.verifyCommand]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <button
                  type="button"
                  className="delegation-row-main"
                  onClick={() => onOpenSubtaskDrawer(sub.id)}
                >
                  <span
                    className={`status-dot ${subtaskStatusDot(sub.status)}`}
                    aria-hidden="true"
                  />
                  <span className="delegation-row-copy">
                    <span className="delegation-row-title">{sub.title}</span>
                    <span className="delegation-row-sub muted">
                      {assigneeName}
                      {modelLabel ? ` · ${modelLabel}` : ''}
                      {failureNote ? ` · ${failureNote}` : ''}
                    </span>
                  </span>
                </button>

                <div className="delegation-row-meta">
                  <span className="delegation-row-status">{subtaskStatusWord(sub.status)}</span>
                  {sub.status === 'running' ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={pendingAction === 'pause'}
                      disabled={pendingAction !== undefined}
                      onClick={() => {
                        void onPauseSubtask(sub.id);
                      }}
                    >
                      <Pause size={14} strokeWidth={1.5} />
                      <span>{pendingAction === 'pause' ? '暂停中…' : '暂停'}</span>
                    </Button>
                  ) : sub.status === 'paused' ||
                    sub.status === 'failed' ||
                    sub.status === 'rate_limited' ||
                    sub.status === 'blocked_escalated' ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={pendingAction === 'continue'}
                      disabled={pendingAction !== undefined}
                      onClick={() => {
                        void onContinueSubtask(sub.id);
                      }}
                    >
                      <Play size={14} strokeWidth={1.5} />
                      <span>{pendingAction === 'continue' ? '续跑中…' : '续跑'}</span>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    title="查看日志、追问或改派执行者"
                    onClick={() => onOpenSubtaskDrawer(sub.id)}
                  >
                    <ScrollText size={14} strokeWidth={1.5} />
                    <span>详情</span>
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => onFocusSubtaskDiff(sub.id)}>
                    变更
                  </Button>
                </div>

                {actionError !== null ? (
                  <div className="delegation-row-error" role="alert">
                    <span>{actionError}</span>
                    {sub.status === 'running' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pendingAction !== undefined}
                        onClick={() => {
                          void onPauseSubtask(sub.id);
                        }}
                      >
                        重试暂停
                      </Button>
                    ) : sub.status === 'paused' ||
                      sub.status === 'failed' ||
                      sub.status === 'rate_limited' ||
                      sub.status === 'blocked_escalated' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={pendingAction !== undefined}
                        onClick={() => {
                          void onContinueSubtask(sub.id);
                        }}
                      >
                        重试续跑
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
