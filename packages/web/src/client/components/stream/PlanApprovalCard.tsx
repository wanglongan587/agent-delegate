import type { ExecutionPlan, RosterAgent, Subtask } from '@agent-delegate/shared';
import { AlertTriangle, Expand, Pencil, Square } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../ui/index.js';
import { Badge } from '../ui/index.js';

export interface PlanApprovalCardProps {
  readonly plan: ExecutionPlan;
  readonly subtasks: readonly Subtask[];
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly autoApprovePlans: boolean;
  readonly isDirtyTreeConflict: boolean;
  readonly mutating: boolean;
  readonly onToggleAutoApprove: (enabled: boolean) => void;
  readonly onApprove: (planId: string, baselineMode?: 'clean_head' | 'dirty_snapshot') => void;
  readonly onRequestAdjust: (plan: ExecutionPlan) => void;
  readonly onCancel: (plan: ExecutionPlan) => void;
  readonly onClearDirtyConflict: () => void;
  readonly onInspectRight: (planId: string) => void;
}

export function PlanApprovalCard({
  plan,
  subtasks,
  rosterMap,
  autoApprovePlans,
  isDirtyTreeConflict,
  mutating,
  onToggleAutoApprove,
  onApprove,
  onRequestAdjust,
  onCancel,
  onClearDirtyConflict,
  onInspectRight,
}: PlanApprovalCardProps): ReactElement {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const dirtyAlertRef = useRef<HTMLDivElement | null>(null);
  const prevDirtyRef = useRef(false);

  useEffect(() => {
    setConfirmCancel(false);
  }, [plan.id]);

  useEffect(() => {
    if (isDirtyTreeConflict && !prevDirtyRef.current) {
      const el = dirtyAlertRef.current;
      if (el !== null && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    }
    prevDirtyRef.current = isDirtyTreeConflict;
  }, [isDirtyTreeConflict, plan.id]);

  const subtaskTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const st of subtasks) {
      map.set(st.id, st.title);
    }
    return map;
  }, [subtasks]);

  return (
    <section className="flat-section" aria-label={`执行计划审批：${plan.title}`}>
      <div className="flat-section-head">
        <div className="row-sm">
          <strong>执行计划：{plan.title}</strong>
          <Badge variant="warning">待批准</Badge>
        </div>
        <Button size="sm" variant="ghost" onClick={() => onInspectRight(plan.id)}>
          <Expand size={14} strokeWidth={1.5} />
          全宽审阅
        </Button>
      </div>

      <div className="secondary text-base">{plan.summary}</div>

      {subtasks.length > 0 ? (
        <div className="delegation-list">
          {subtasks.map((st) => {
            const assignee =
              st.assigneeRosterId !== null ? rosterMap.get(st.assigneeRosterId) : undefined;
            const mono =
              assignee?.monogram ??
              (assignee?.displayName ?? st.ephemeralSpec?.displayName ?? 'EX')
                .slice(0, 2)
                .toUpperCase();
            return (
              <div key={st.id} className="delegation-row">
                <div className="delegation-row-main">
                  <span className="monogram monogram--specialist monogram--sm">{mono}</span>
                  <span className="delegation-row-title">{st.title}</span>
                </div>
                <div className="delegation-row-meta">
                  {st.dependsOn.length > 0 ? (
                    <span>
                      依赖:{' '}
                      {st.dependsOn.map((d) => subtaskTitleMap.get(d) ?? d).join(', ')}
                    </span>
                  ) : null}
                  {st.allowPaths.length > 0 ? (
                    <span className="mono">{st.allowPaths.join('、')}</span>
                  ) : null}
                  <span>
                    {assignee?.displayName ?? st.ephemeralSpec?.displayName ?? '执行者'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="inbox-note">
        批准后将创建隔离工作树并按上述分工与允许路径派工；取消会回收工作树，main 不会被改动。
      </div>

      <label className="checkbox-label text-xs">
        <input
          className="matrix-check"
          type="checkbox"
          checked={autoApprovePlans}
          disabled={mutating}
          onChange={(e) => onToggleAutoApprove(e.target.checked)}
        />
        <span>本会话后续计划自动批准执行</span>
      </label>

      {isDirtyTreeConflict ? (
        <div ref={dirtyAlertRef} role="alert" className="surface-card warning">
          <div className="row-sm font-semibold">
            <AlertTriangle size={14} strokeWidth={1.5} />
            <span>工作区存在未提交改动（DIRTY_WORKING_TREE）</span>
          </div>
          <div className="secondary text-xs">
            请选择从纯净 HEAD 基线（<code>clean_head</code>）创建集成工作树，或将当前未提交改动捕获为隔离快照基线（<code>dirty_snapshot</code>）。
          </div>
          <div className="row-wrap">
            <Button
              size="sm"
              loading={mutating}
              onClick={() => onApprove(plan.id, 'clean_head')}
            >
              使用纯净 HEAD 基线
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={mutating}
              onClick={() => onApprove(plan.id, 'dirty_snapshot')}
            >
              使用当前改动快照基线
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={mutating}
              onClick={onClearDirtyConflict}
            >
              取消
            </Button>
          </div>
        </div>
      ) : (
        <div className="row-between-wrap">
          <div className="row-sm">
            {confirmCancel ? (
              <>
                <span className="text-danger text-xs font-semibold">确认取消？</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={mutating}
                  onClick={() => setConfirmCancel(false)}
                >
                  保留
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  loading={mutating}
                  onClick={() => onCancel(plan)}
                >
                  确认取消
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="danger"
                disabled={mutating}
                onClick={() => setConfirmCancel(true)}
              >
                <Square size={14} strokeWidth={1.5} />
                <span>取消计划</span>
              </Button>
            )}
            <Button
              size="sm"
              disabled={mutating}
              onClick={() => onRequestAdjust(plan)}
            >
              <Pencil size={14} strokeWidth={1.5} />
              <span>要求调整</span>
            </Button>
          </div>

          <Button
            variant="primary"
            loading={mutating}
            onClick={() => onApprove(plan.id)}
          >
            批准执行计划
          </Button>
        </div>
      )}
    </section>
  );
}
