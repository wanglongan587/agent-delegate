import type { ExecutionPlan, PlanDetailResponse, RosterAgent } from '@agent-delegate/shared';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Clock,
  ListChecks,
} from 'lucide-react';
import { type ReactElement, type RefObject, useEffect, useMemo, useState } from 'react';
import { countVerifyFailures, getLatestSubtaskRun } from '../../lib/merge-gate.js';
import { planStatusWord } from '../../lib/status-dict.js';
import { PresenceMark } from '../ui/PresenceMark.js';
import { formatThinkingDuration } from './TurnThinkingHeader.js';

export interface PlanDockProps {
  readonly plan: ExecutionPlan;
  readonly detail: PlanDetailResponse | undefined;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly streamContainerRef?: RefObject<HTMLDivElement | null>;
  readonly onOpenReview: () => void;
  readonly onOpenSubtask: (subtaskId: string) => void;
  readonly onJumpToDelivery?: () => void;
  readonly onJumpToTop?: () => void;
}

function monogramOf(agent: RosterAgent | undefined, fallback: string): string {
  if (agent?.monogram) {
    return agent.monogram;
  }
  const clean = (agent?.displayName ?? fallback).trim();
  return clean.slice(0, 2).toUpperCase() || 'AG';
}

/**
 * 线程底部可折叠计划停靠条（v6 Agent-Output / delivery.png）。
 * 默认折叠为一行摘要，不挤占正文阅读区；展开可快速检查每个子任务并点进详情抽屉。
 */
export function PlanDock({
  plan,
  detail,
  rosterMap,
  streamContainerRef,
  onOpenReview,
  onOpenSubtask,
  onJumpToDelivery,
  onJumpToTop,
}: PlanDockProps): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const [stepsMounted, setStepsMounted] = useState(false);
  const [jumpedToDelivery, setJumpedToDelivery] = useState(false);

  useEffect(() => {
    setExpanded(false);
    setStepsMounted(false);
    setJumpedToDelivery(false);
  }, [plan.id]);

  useEffect(() => {
    if (expanded) {
      setStepsMounted(true);
      return;
    }
    if (!stepsMounted) {
      return;
    }
    const timer = setTimeout(() => setStepsMounted(false), 200);
    return () => clearTimeout(timer);
  }, [expanded, stepsMounted]);

  // Sync「查看交付 / 回到分析」button dynamically with stream scroll position (Prototype syncJump)
  useEffect(() => {
    const sc = streamContainerRef?.current;
    if (sc === null || sc === undefined) {
      return;
    }
    const syncJump = (): void => {
      const delivery = sc.querySelector<HTMLElement>('.delivery-card, .delivery-receipt');
      if (delivery === null) {
        return;
      }
      const hasOverflow = sc.scrollHeight > sc.clientHeight + 1;
      if (!hasOverflow) {
        setJumpedToDelivery(false);
        return;
      }
      const offset = delivery.getBoundingClientRect().top - sc.getBoundingClientRect().top;
      const back = offset < sc.clientHeight / 2 || sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1;
      setJumpedToDelivery((prev) => (prev === back ? prev : back));
    };
    syncJump();
    sc.addEventListener('scroll', syncJump, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncJump);
    observer?.observe(sc);
    if (sc.firstElementChild) observer?.observe(sc.firstElementChild);
    return () => {
      observer?.disconnect();
      sc.removeEventListener('scroll', syncJump);
    };
  }, [streamContainerRef, plan.id, plan.status]);

  const subtasks = detail?.subtasks ?? [];
  const runs = detail?.runs ?? [];
  const doneCount = subtasks.filter((s) => s.status === 'merged').length;
  const verifyFailedCount = useMemo(
    () => countVerifyFailures(subtasks, runs),
    [subtasks, runs],
  );
  const hasDeliverySection =
    plan.status === 'ready_to_merge' ||
    plan.status === 'merged' ||
    (plan.status === 'cancelled' && plan.approvedAt !== null);

  function handleToggleJump(): void {
    if (jumpedToDelivery && onJumpToTop !== undefined) {
      onJumpToTop();
      setJumpedToDelivery(false);
    } else if (onJumpToDelivery !== undefined) {
      onJumpToDelivery();
      // scrollIntoView may do nothing when the target already fits.
      const sc = streamContainerRef?.current;
      setJumpedToDelivery(!sc || sc.scrollHeight > sc.clientHeight + 1);
    }
  }

  return (
    <section
      className="v6-plan-dock"
      data-plan-id={plan.id}
      data-plan-status={plan.status}
      aria-label={`当前执行计划：${plan.title}`}
    >
      <div className="v6-plan-dock-head">
        <ListChecks size={15} strokeWidth={1.6} className="muted shrink-0" aria-hidden="true" />
        <strong className="v6-plan-dock-title truncate" title={plan.title}>
          {plan.title}
        </strong>
        {subtasks.length > 0 ? (
          <span className="v6-plan-dock-stat mono">
            {doneCount}/{subtasks.length} 完成
          </span>
        ) : (
          <span className="v6-plan-dock-stat">{planStatusWord(plan.status)}</span>
        )}
        {verifyFailedCount > 0 ? (
          <span className="v6-plan-dock-fail mono">· {verifyFailedCount} 失败</span>
        ) : null}
        {subtasks.length > 0 && plan.status !== 'running' ? (
          <span className="v6-plan-dock-stat">· {planStatusWord(plan.status)}</span>
        ) : null}

        {hasDeliverySection && onJumpToDelivery !== undefined ? (
          <button
            type="button"
            className="v6-plan-dock-jump"
            data-back={jumpedToDelivery ? 'true' : undefined}
            onClick={handleToggleJump}
          >
            <span>{jumpedToDelivery ? '回到分析' : '查看交付'}</span>
            {jumpedToDelivery ? (
              <ChevronUp size={13} strokeWidth={1.7} aria-hidden="true" />
            ) : (
              <ChevronDown size={13} strokeWidth={1.7} aria-hidden="true" />
            )}
          </button>
        ) : null}

        <span className="v6-plan-dock-spacer" />

        {plan.status !== 'awaiting_approval' ? (
          <button
            type="button"
            className="v6-plan-dock-review"
            data-act="plan-dock-review"
            onClick={onOpenReview}
          >
            <span>全宽审阅</span>
          </button>
        ) : null}

        {subtasks.length > 0 ? (
          <button
            type="button"
            className="v6-plan-dock-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? '收起' : '展开'}
          </button>
        ) : null}
      </div>

      {subtasks.length > 0 ? (
        <div
          className="v6-fold"
          data-open={expanded ? 'true' : 'false'}
          aria-hidden={!expanded || undefined}
          inert={!expanded ? true : undefined}
        >
          <div className="v6-fold-inner">
            {stepsMounted ? (
              <div className="v6-plan-dock-steps" role="list">
                {subtasks.map((st) => {
                  const agent = st.assigneeRosterId ? rosterMap.get(st.assigneeRosterId) : undefined;
                  const latestRun = getLatestSubtaskRun(runs, st.id);
                  const runDurationMs =
                    latestRun?.finishedAt && latestRun.startedAt
                      ? Math.max(0, Date.parse(latestRun.finishedAt) - Date.parse(latestRun.startedAt))
                      : null;
                  const isFailed = st.status === 'failed' || st.status === 'merge_conflict';
                  const isRunning = st.status === 'running';
                  const isDone = st.status === 'merged';
                  const allowText = st.allowPaths.length > 0 ? st.allowPaths.join(' · ') : '未限定路径';
                  const metaText =
                    runDurationMs !== null && Number.isFinite(runDurationMs)
                      ? `${allowText} · ${formatThinkingDuration(runDurationMs, false)}`
                      : allowText;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      role="listitem"
                      tabIndex={expanded ? 0 : -1}
                      className="v6-plan-dock-step"
                      data-state={isDone ? 'done' : isFailed ? 'failed' : isRunning ? 'running' : 'pending'}
                      onClick={() => onOpenSubtask(st.id)}
                    >
                      <span className="v6-plan-dock-step-ic" aria-hidden="true">
                        {isDone ? (
                          <CheckCircle2 size={14} strokeWidth={1.7} className="text-success" />
                        ) : isFailed ? (
                          <CircleAlert size={14} strokeWidth={1.7} className="text-danger" />
                        ) : isRunning ? (
                          <PresenceMark state="run" />
                        ) : (
                          <Clock size={14} strokeWidth={1.6} className="muted" />
                        )}
                      </span>
                      <span className="desk-mono-badge v6-plan-dock-mono">
                        {monogramOf(agent, st.ephemeralSpec?.displayName ?? st.id)}
                      </span>
                      <span className="v6-plan-dock-step-title truncate">{st.title}</span>
                      <span className="v6-plan-dock-step-meta mono muted truncate">
                        {metaText}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
