import type {
  ClauseTraceMatrix,
  ExecutionPlan,
  RequirementCard,
  RosterAgent,
  Subtask,
} from '@agent-delegate/contracts';
import { AlertTriangle, Pencil, Square } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { planStatusWord, STATUS_DICT } from '../../../shared/lib/status-dict.js';
import { Button } from '../../../shared/ui/index.js';

interface PlanApprovalCardProps {
  readonly plan: ExecutionPlan;
  readonly subtasks: readonly Subtask[];
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly requirementCard?: RequirementCard | null;
  readonly clauseTrace?: ClauseTraceMatrix | null;
  readonly autoApprovePlans: boolean;
  readonly autoApproveSaving?: boolean;
  readonly autoApproveError?: string | null;
  readonly isDirtyTreeConflict: boolean;
  readonly mutating: boolean;
  readonly readOnly?: boolean;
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
  requirementCard = null,
  clauseTrace = null,
  autoApprovePlans,
  autoApproveSaving = false,
  autoApproveError = null,
  isDirtyTreeConflict,
  mutating,
  readOnly = false,
  onToggleAutoApprove,
  onApprove,
  onRequestAdjust,
  onCancel,
  onClearDirtyConflict,
}: PlanApprovalCardProps): ReactElement {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const dirtyAlertRef = useRef<HTMLDivElement | null>(null);
  const prevDirtyRef = useRef(false);

  const isReadOnly = readOnly || plan.status !== 'awaiting_approval';

  useEffect(() => {
    setConfirmCancel(false);
  }, [plan.id, isReadOnly]);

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

  const restatement = useMemo(() => {
    const rs = clauseTrace?.restatement ?? null;
    const inv = rs?.coreInvariants ?? requirementCard?.agreedDecisions ?? [];
    const exc = rs?.excludedScope ?? requirementCard?.excludedScope ?? [];
    const src =
      clauseTrace?.rows.filter((r) => r.kind === 'acceptance') ??
      requirementCard?.clauses?.filter((c) => c.kind === 'acceptance');
    const acc = src?.length
      ? src.map((x) => [x.text, x.sourceMessageIds] as const)
      : (rs?.acceptanceCriteria ?? requirementCard?.acceptanceCriteria ?? []).map(
          (t) => [t, requirementCard?.sourceMessageIds ?? []] as const,
        );
    const plain = (xs: readonly string[]) => xs.map((t) => [t, [] as number[]] as const);
    const groups = (
      [
        ['核心不变量', '', plain(inv)],
        ['验收条款', '', acc],
        ['明确删除 / 不做范围', ' plan-restatement-excluded', plain(exc)],
      ] as const
    ).filter(([, , items]) => items.length > 0);
    if (!groups.length) return null;
    const cmds = [...new Set(subtasks.map((s) => s.verifyCommand?.trim() ?? '').filter(Boolean))];
    return {
      groups,
      oracle: rs?.mechanicalOracle ?? (cmds.join(' && ') || '人工复核 + 现有测试套件'),
    };
  }, [clauseTrace, requirementCard, subtasks]);

  const statusBadge = (() => {
    if (!isReadOnly) {
      return <span className="chip chip--attend">{STATUS_DICT.await_approval!.word}</span>;
    }
    if (plan.status === 'cancelled') {
      return <span className="chip">{planStatusWord(plan.status)}</span>;
    }
    if (plan.status === 'failed') {
      return <span className="chip chip--del">{planStatusWord(plan.status)}</span>;
    }
    return <span className="chip chip--add">已批准</span>;
  })();

  const adapterMonogram = (adapterId?: string | null): string | null => {
    switch (adapterId) {
      case 'claude-code':
        return 'CC';
      case 'codex':
        return 'CX';
      case 'opencode':
        return 'OC';
      case 'pi':
        return 'PI';
      case 'antigravity':
        return 'AG';
      default:
        return null;
    }
  };

  return (
    <section
      className={`flat-section plan-approval-card${isReadOnly ? ' is-readonly' : ''}`}
      data-plan-id={plan.id}
      data-plan-status={plan.status}
      aria-label={isReadOnly ? `执行计划记录：${plan.title}` : `执行计划审批：${plan.title}`}
    >
      <div className="flat-section-head">
        <strong>执行计划：{plan.title}</strong>
        <div className="row-sm">{statusBadge}</div>
      </div>

      <div className="secondary text-base">{plan.summary}</div>

      {restatement ? (
        <div
          className="flat-section plan-restatement-card"
          role="region"
          aria-label="开工前契约复述与删改确认"
        >
          <div className="flat-section-head">
            <strong>开工前契约复述与删改确认</strong>
            {requirementCard ? (
              <span className="muted text-xs">{requirementCard.title}</span>
            ) : null}
          </div>
          {restatement.groups.map(([label, cls, items]) => (
            <div key={label} className={cls.trim() || undefined}>
              <strong>{label}</strong>
              <ul className="plan-restatement-list">
                {items.map(([text, ids], idx) => {
                  const uniqueIds = ids.filter(
                    (id) =>
                      !new RegExp(`(?:^|[\\s(\\[（【])#${id}(?=$|[\\s)\\]）】.,;，。；])`).test(
                        text,
                      ),
                  );
                  return (
                    <li key={`${label}-${idx}`}>
                      {text}
                      {uniqueIds.length > 0 ? (
                        <span className="plan-restatement-refs">
                          {uniqueIds.map((id) => `#${id}`).join(' ')}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          <div className="row-sm">
            <strong>机械验收真值 (Oracle)：</strong>
            <code className="mono">{restatement.oracle}</code>
          </div>
        </div>
      ) : null}

      {subtasks.length > 0 ? (
        <div className={isReadOnly ? 'plan-approval-subtasks' : 'delegation-list'}>
          {subtasks.map((st) => {
            const assignee =
              st.assigneeRosterId !== null ? rosterMap.get(st.assigneeRosterId) : undefined;
            const mono =
              assignee?.monogram ??
              adapterMonogram(st.ephemeralSpec?.adapterId) ??
              (assignee?.displayName ?? st.ephemeralSpec?.displayName ?? 'EX')
                .slice(0, 2)
                .toUpperCase();
            const explicitAssigneeName =
              assignee?.displayName ?? st.ephemeralSpec?.displayName ?? null;
            return (
              <div
                key={st.id}
                className={isReadOnly ? 'plan-approval-subtask-row' : 'delegation-row'}
              >
                <div className="delegation-row-main">
                  <span className="monogram monogram--specialist monogram--sm">{mono}</span>
                  <span className="delegation-row-title">{st.title}</span>
                </div>
                <div className="delegation-row-meta">
                  {st.dependsOn.length > 0 ? (
                    <span>
                      依赖: {st.dependsOn.map((d) => subtaskTitleMap.get(d) ?? d).join(', ')}
                    </span>
                  ) : null}
                  {st.allowPaths.length > 0 ? (
                    <span className="mono">{st.allowPaths.join(' · ')}</span>
                  ) : null}
                  {explicitAssigneeName !== null && st.allowPaths.length === 0 ? (
                    <span>{explicitAssigneeName}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {isReadOnly ? (
        <div className="plan-approval-readonly-foot muted">
          {plan.status === 'cancelled'
            ? '已取消 · 未合入主分支'
            : plan.status === 'failed'
              ? '执行失败 · 查看子任务日志或重试'
              : plan.status === 'merged'
                ? '已批准 · 已完成合入'
                : '已批准 · 子任务已派工'}
        </div>
      ) : (
        <>
          <div className="inbox-note">
            批准后将创建隔离工作树并按上述分工与允许路径派工；取消会回收工作树，main 不会被改动。
          </div>

          <label
            className="checkbox-label"
            title="开启后，仅在本对话线程内自动批准后续新提出的执行计划；可随时取消勾选。"
          >
            <input
              className="matrix-check"
              type="checkbox"
              checked={autoApprovePlans}
              disabled={mutating || autoApproveSaving}
              onChange={(e) => onToggleAutoApprove(e.target.checked)}
            />
            <span>本会话后续计划自动批准执行</span>
          </label>
          {autoApproveError ? (
            <div role="alert" className="fail-line">
              {autoApproveError}
            </div>
          ) : null}

          {isDirtyTreeConflict ? (
            <div ref={dirtyAlertRef} role="alert" className="surface-card warning">
              <div className="row-sm font-semibold">
                <AlertTriangle size={14} strokeWidth={1.5} />
                <span>工作区存在未提交改动</span>
              </div>
              <div className="secondary text-xs">
                请选择从「纯净提交基线」（仅包含已提交
                HEAD，隔离更干净）创建工作树，或将当前未提交改动捕获为「当前改动快照基线」（主工作区保持不动）。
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
            <div className="plan-approval-actions row-wrap">
              <Button
                size="sm"
                variant="primary"
                loading={mutating}
                onClick={() => onApprove(plan.id)}
              >
                批准执行计划
              </Button>
              <Button size="sm" disabled={mutating} onClick={() => onRequestAdjust(plan)}>
                <Pencil size={14} strokeWidth={1.5} />
                <span>要求调整</span>
              </Button>
              {confirmCancel ? (
                <div
                  className="plan-cancel-confirm row-wrap"
                  role="group"
                  aria-label="确认取消执行计划"
                >
                  <span className="text-danger text-xs">取消后将回收工作树，main 不受影响。</span>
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
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="danger"
                  className="plan-cancel-trigger"
                  disabled={mutating}
                  onClick={() => setConfirmCancel(true)}
                >
                  <Square size={14} strokeWidth={1.5} />
                  <span>取消计划</span>
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
