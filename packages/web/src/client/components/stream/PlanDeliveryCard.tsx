import { AlertTriangle, CheckCircle2, Expand, RefreshCw } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import type { ExecutionPlan, PlanDetailResponse } from '@agent-delegate/shared';
import { getSharedApiClient } from '../../stores/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import {
  computeReviewTotals,
  countVerifyFailures,
  resolveFullMergeGate,
} from '../../lib/merge-gate.js';
import { useReviewStore } from '../../stores/review-store.js';

export interface PlanDeliveryCardProps {
  readonly plan: ExecutionPlan;
  readonly detail: PlanDetailResponse | undefined;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly onOpenReview: () => void;
  readonly onOpenSubtaskDrawer: (subtaskId: string) => void;
}

type CeremonyState = 'idle' | 'playing' | 'done' | 'static';

function prefersReducedMotion(): boolean {
  if (typeof globalThis.window === 'undefined' || typeof globalThis.window.matchMedia !== 'function') {
    return false;
  }
  return globalThis.window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function ceremonyFlagKey(planId: string): string {
  return `ad:ceremony:${planId}`;
}

/**
 * 交付仪式（07 §3.2）：子任务 chip 依次落位 + 计数滚动 + 勾选依次点亮，**只播一次**。
 * reduced-motion 下退化为静态（不播）；已播过（sessionStorage 记忆）直接静态。
 */
function useDeliveryCeremony(planId: string, armed: boolean): CeremonyState {
  const [state, setState] = useState<CeremonyState>(() => {
    if (!armed || prefersReducedMotion()) {
      return 'static';
    }
    try {
      if (globalThis.sessionStorage?.getItem(ceremonyFlagKey(planId)) === '1') {
        return 'done';
      }
    } catch {
      // 存储不可用：本次会话内只播一次（重挂载时 initializer 会再次读 flag）。
    }
    return 'idle';
  });

  // idle → playing（首帧起始态 → 错峰落位）。与 done 定时器分成两个 effect，
  // 否则 state 变化会触发 cleanup 取消 done 定时器（复核 P3-1）。
  useEffect(() => {
    if (state !== 'idle') {
      return;
    }
    try {
      globalThis.sessionStorage?.setItem(ceremonyFlagKey(planId), '1');
    } catch {
      // ignore
    }
    const raf = globalThis.requestAnimationFrame?.(() => setState('playing'));
    return () => {
      if (typeof raf === 'number') {
        globalThis.cancelAnimationFrame?.(raf);
      }
    };
  }, [state, planId]);

  // playing → done（仪式收尾；之后就是终态，不再重播）
  useEffect(() => {
    if (state !== 'playing') {
      return;
    }
    const timer = setTimeout(() => setState('done'), 1400);
    return () => clearTimeout(timer);
  }, [state]);

  return state;
}

/** 计数滚动：只在仪式播放期间从 0 滚到真实值；其余状态直接给真实值（不假装）。 */
function useRolledCount(target: number, state: CeremonyState): number {
  const [value, setValue] = useState(target);
  useEffect(() => {
    if (state !== 'playing') {
      setValue(target);
      return;
    }
    if (target <= 0) {
      setValue(0);
      return;
    }
    setValue(0);
    const steps = Math.min(target, 6);
    const interval = setInterval(() => {
      setValue((prev) => {
        const next = prev + Math.max(1, Math.ceil(target / steps));
        return next >= target ? target : next;
      });
    }, 70);
    return () => clearInterval(interval);
  }, [target, state]);
  return value;
}

/** 线程交付卡（07 §4 S2）：证据三件套 + 失败行动 + gate + 全宽审阅 + 合入…；交付三态回执。 */
export function PlanDeliveryCard({
  plan,
  detail,
  workspaceId,
  channelId,
  onOpenReview,
  onOpenSubtaskDrawer,
}: PlanDeliveryCardProps): ReactElement {
  const prepare = useReviewStore((s) => s.prepare);
  const diff = useReviewStore((s) => s.diff);
  const decisions = useReviewStore((s) => s.decisions);
  const readiness = useReviewStore((s) => s.readiness);
  const readinessKnown = useReviewStore((s) => s.readinessKnown);
  const bulkAccepted = useReviewStore((s) => s.bulkAccepted);
  const bulkAck = useReviewStore((s) => s.bulkAck);
  const forceMerge = useReviewStore((s) => s.forceMerge);
  const applying = useReviewStore((s) => s.applying);
  const setForceMerge = useReviewStore((s) => s.setForceMerge);
  const openMergeDialog = useReviewStore((s) => s.openMergeDialog);
  const openDropDialog = useReviewStore((s) => s.openDropDialog);
  const refreshReadiness = useReviewStore((s) => s.refreshReadiness);
  const lastMergeResult = useReviewStore((s) => s.lastMergeResult);

  const conflictInFlightRef = useRef(false);
  const retryingSubtaskRef = useRef<Set<string>>(new Set());
  const [askingConflict, setAskingConflict] = useState(false);
  const [conflictActionError, setConflictActionError] = useState<string | null>(null);
  const [retryingSubtaskId, setRetryingSubtaskId] = useState<string | null>(null);

  useEffect(() => {
    void prepare(plan.id, workspaceId, channelId);
  }, [plan.id, workspaceId, channelId, prepare]);

  const totals = useMemo(() => computeReviewTotals(diff?.files ?? [], decisions), [diff, decisions]);
  const subtasks = detail?.subtasks ?? [];
  const runs = detail?.runs ?? [];
  const verifyFailedCount = useMemo(() => countVerifyFailures(subtasks, runs), [subtasks, runs]);
  const doneCount = subtasks.filter((s) => s.status === 'merged').length;
  // C6：只在「待你验收」时播；已合入/已取消的历史交付卡不播仪式
  const ceremony = useDeliveryCeremony(plan.id, plan.status === 'ready_to_merge');
  const rolledDone = useRolledCount(doneCount, ceremony);

  const failedSubtasks = useMemo(() => {
    const out: { id: string; title: string }[] = [];
    for (const st of subtasks) {
      if (st.status === 'merged') continue;
      const stRuns = runs.filter((r) => r.subtaskId === st.id).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const latest = stRuns[stRuns.length - 1];
      if (latest !== undefined && latest.verifyExitCode !== null && latest.verifyExitCode !== 0) {
        out.push({ id: st.id, title: st.title });
      }
    }
    return out;
  }, [subtasks, runs]);

  const conflictFiles = readiness?.conflictFiles ?? [];
  const gate = resolveFullMergeGate({
    delivery: plan.status === 'merged' ? 'merged' : plan.status === 'cancelled' ? 'dropped' : 'pending',
    planStatus: plan.status,
    readinessKnown,
    conflictCheckSupported: readiness?.conflictCheckSupported ?? false,
    conflictFiles,
    ...(readiness?.mainAhead !== undefined ? { mainAhead: readiness.mainAhead } : {}),
    totals,
    verifyFailedCount,
    forceMerge,
    bulkAccepted,
    bulkAck,
    truncated: diff?.truncated === true,
  });

  // 交付三态回执
  if (plan.status === 'merged') {
    return (
      <div className="delivery-receipt delivery-receipt--merged" role="status">
        <CheckCircle2 size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="mono">main ← {plan.integrationBranch ?? 'integration'}</span>
        <span>
          · 已合入 main{lastMergeResult && lastMergeResult.skippedHunkCount > 0 ? ` · 跳过 ${lastMergeResult.skippedHunkCount} 个被拒 hunk` : ''} · merge commit
          {lastMergeResult ? ` ${lastMergeResult.mergedCommit.slice(0, 7)}` : ''}
        </span>
      </div>
    );
  }
  if (plan.status === 'cancelled') {
    return (
      <div className="delivery-receipt delivery-receipt--dropped" role="status">
        <span className="mono">{plan.integrationBranch ?? 'integration'} 已删除</span>
        <span>· 改动已丢弃 · main 未被改动</span>
        <span className="muted">· 不可恢复（除非让 agent 重做）</span>
      </div>
    );
  }

  async function askAgentResolveConflict(): Promise<void> {
    if (conflictInFlightRef.current || askingConflict) {
      return;
    }
    conflictInFlightRef.current = true;
    setAskingConflict(true);
    setConflictActionError(null);
    try {
      await getSharedApiClient().postMessage(channelId, {
        content: `集成工作树与 main 有冲突（${conflictFiles.join('、') || '未知文件'}）。请解决冲突后重新提交交付。`,
      });
    } catch (err) {
      setConflictActionError(err instanceof Error ? err.message : '发送解冲突请求失败，请重试。');
    } finally {
      conflictInFlightRef.current = false;
      setAskingConflict(false);
    }
  }

  // 证据行只写结果，不重复「验证」二字（完整句式见 merge-gate.verifySummaryLabel，收件箱卡在用）。
  const verifyRan = subtasks.some((st) =>
    runs.some((r) => r.subtaskId === st.id && r.verifyExitCode !== null),
  );
  const verifyValue =
    verifyFailedCount > 0
      ? `${verifyFailedCount} 个子任务失败`
      : subtasks.length === 0
        ? '无命令'
        : verifyRan
          ? '通过'
          : '未运行';

  return (
    <section
      id="plan-delivery-card"
      className="delivery-card"
      aria-label={`交付验收：${plan.title}`}
      data-ceremony={ceremony}
      data-ceremony-plays={ceremony === 'static' ? '0' : '1'}
    >
      <div className="delivery-head">
        <span className="mark mark--attend" aria-label="需要你" />
        <span className="delivery-title">{plan.title}</span>
        <span className="chip chip--attend">待你验收</span>
        <span className="delivery-totals">
          {diff !== null ? (
            <>
              <span className="diff-stat-add">+{totals.add}</span>
              <span className="diff-stat-del">-{totals.del}</span>
            </>
          ) : (
            <span className="muted">证据读取中…</span>
          )}
        </span>
        <button
          type="button"
          id="btn-delivery-refresh-readiness"
          className="btn btn-sm btn-ghost"
          title="刷新冲突检测"
          aria-label="刷新冲突检测"
          onClick={() => { void refreshReadiness(); }}
        >
          <RefreshCw size={13} strokeWidth={1.6} />
        </button>
      </div>

      <div className="delivery-evidence">
        <span className="delivery-evidence-item">
          <b>改动</b> {diff !== null ? `+${totals.add} −${totals.del}` : '读取中…'}
        </span>
        <span className="delivery-evidence-item"><b>子任务</b> {doneCount}/{subtasks.length} 完成</span>
        <span className="delivery-evidence-item"><b>验证</b> {verifyValue}</span>
      </div>

      {subtasks.length > 0 ? (
        <div className="delivery-ceremony" aria-label="本次交付的子任务">
          {subtasks.map((st, index) => {
            const done = st.status === 'merged';
            // 只有「需要你」的状态才用琥珀（07 §3.1）；排队/运行中/暂停等是中性
            const needsYou =
              st.status === 'failed' ||
              st.status === 'merge_conflict' ||
              st.status === 'changes_requested' ||
              st.status === 'awaiting_review';
            return (
              <button
                key={st.id}
                type="button"
                className="delivery-subtask-chip"
                style={{ ['--ceremony-index' as string]: index }}
                data-status={done ? 'done' : needsYou ? 'attention' : 'neutral'}
                onClick={() => onOpenSubtaskDrawer(st.id)}
                title="打开子任务抽屉（暂停 / 续跑 / 换人）"
              >
                <span className="delivery-subtask-check" aria-hidden="true">
                  {done ? (
                    <CheckCircle2 size={13} strokeWidth={1.6} />
                  ) : needsYou ? (
                    <AlertTriangle size={13} strokeWidth={1.6} />
                  ) : (
                    <span className="delivery-subtask-dot" />
                  )}
                </span>
                <span className="delivery-subtask-title">{st.title}</span>
              </button>
            );
          })}
          <span className="delivery-ceremony-count mono">
            {rolledDone}/{subtasks.length}
          </span>
        </div>
      ) : null}

      {failedSubtasks.length > 0 ? (
        <div className="delivery-fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{verifyFailedCount} 个子任务验证失败</span>
          <span className="delivery-fail-actions">
            <label className="delivery-check muted">
              <input id="delivery-override-verify" type="checkbox" checked={forceMerge} onChange={(e) => setForceMerge(e.target.checked)} />
              我知道测试没过，仍要合入
            </label>
          </span>
        </div>
      ) : null}
      {failedSubtasks.map((st) => (
        <div className="delivery-fail-subrow" key={st.id}>
          <span className="delivery-fail-subtitle">{st.title}</span>
          <span className="delivery-fail-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={retryingSubtaskId === st.id}
              onClick={() => {
                if (retryingSubtaskRef.current.has(st.id) || retryingSubtaskId === st.id) {
                  return;
                }
                retryingSubtaskRef.current.add(st.id);
                setRetryingSubtaskId(st.id);
                setConflictActionError(null);
                void usePlanStore
                  .getState()
                  .continueSubtask(st.id)
                  .catch((err) => {
                    setConflictActionError(
                      err instanceof Error ? err.message : `重跑子任务「${st.title}」失败，请重试。`,
                    );
                  })
                  .finally(() => {
                    retryingSubtaskRef.current.delete(st.id);
                    setRetryingSubtaskId((prev) => (prev === st.id ? null : prev));
                  });
              }}
            >
              {retryingSubtaskId === st.id ? '重跑中…' : '重跑验证'}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => onOpenSubtaskDrawer(st.id)}>换人</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => onOpenSubtaskDrawer(st.id)}>看终端</button>
          </span>
        </div>
      ))}

      {conflictFiles.length > 0 ? (
        <div className="delivery-fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>
            与 main 有冲突（{conflictFiles.join('、')}）
            {readiness?.mainAhead !== undefined && readiness.mainAhead > 0
              ? `，main 已前进 ${readiness.mainAhead} 个 commit`
              : ''}
          </span>
          <span className="delivery-fail-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={askingConflict}
              onClick={() => { void askAgentResolveConflict(); }}
            >
              {askingConflict ? '发送中…' : '让 agent 解冲突'}
            </button>
            <button type="button" className="btn btn-sm" onClick={onOpenReview}>看冲突</button>
            <button type="button" className="btn btn-sm btn-danger" onClick={openDropDialog}>放弃这次交付</button>
          </span>
        </div>
      ) : null}

      {conflictActionError !== null ? (
        <div className="fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{conflictActionError}</span>
        </div>
      ) : null}

      <div className="delivery-foot">
        <button
          type="button"
          id="btn-delivery-review"
          className={`btn${gate.canMerge ? '' : ' btn--verify'}`}
          onClick={onOpenReview}
        >
          <Expand size={14} strokeWidth={1.6} />
          <span>全宽审阅</span>
        </button>
        <button
          type="button"
          id="btn-delivery-merge"
          className={`btn${gate.canMerge ? ' btn--verify' : ''}`}
          disabled={!gate.canMerge || applying}
          title={gate.canMerge ? undefined : gate.reason ?? undefined}
          onClick={openMergeDialog}
        >
          合入到 main
        </button>
        <span className="gate-why">{gate.canMerge ? '' : `不能合入：${gate.reason}`}</span>
      </div>

      <div className="delivery-note muted">
        合入 = 在 main 上生成 1 个 merge commit。<b>合入前</b>可按 hunk 接受/拒绝（部分合入）；<b>合入后</b>只能整批 <span className="mono">git revert -m 1</span>，不能单独撤掉某个子任务。
      </div>
    </section>
  );
}