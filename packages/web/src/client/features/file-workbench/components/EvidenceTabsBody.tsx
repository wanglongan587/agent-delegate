import type {
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  PlanMergeReadiness,
  RequirementCard,
  RosterAgent,
  ScopedDiffResponse,
} from '@agent-delegate/contracts';
import { Check, ChevronDown, Copy, GitBranch, RotateCcw, Terminal } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { planStatusWord, subtaskStatusWord } from '../../../shared/lib/status-dict.js';
import { verifySummaryLabel } from '../../../shared/lib/merge-gate.js';
import type { RunStreamBuffer } from '../../../shared/state/types.js';
import { PresenceMark } from '../../../shared/ui/PresenceMark.js';
import { HonestEvidenceBundlePanel } from './HonestEvidenceBundlePanel.js';

export type EvidenceTabId = 'plan' | 'changes' | 'files' | 'terminal' | 'artifacts';

function agentMonogram(agent: RosterAgent | undefined, fallback: string): string {
  if (agent?.monogram) {
    return agent.monogram.toUpperCase();
  }
  const clean = (agent?.displayName ?? fallback).trim();
  return clean.slice(0, 2).toUpperCase() || 'AG';
}

function formatRunDuration(startedAt: string, finishedAt: string | null): string {
  const start = Date.parse(startedAt);
  const end = finishedAt !== null ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return '—';
  }
  const sec = Math.floor((end - start) / 1000);
  if (sec < 60) {
    return `${sec}s`;
  }
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${String(rem).padStart(2, '0')}s`;
}

interface EvidencePlanTabProps {
  readonly plan: ExecutionPlan | null;
  readonly detail: PlanDetailResponse | undefined;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly scopedDiff: ScopedDiffResponse | undefined;
  readonly readiness: PlanMergeReadiness | null;
  readonly onOpenSubtask: (subtaskId: string) => void;
  readonly onViewSubtaskDiff?: (subtaskId: string) => void;
  readonly onJumpToChanges?: () => void;
  readonly onEnterFullReview?: () => void;
}

export function EvidencePlanTab({
  plan,
  detail,
  rosterMap,
  scopedDiff,
  readiness,
  onOpenSubtask,
  onViewSubtaskDiff,
  onJumpToChanges,
  onEnterFullReview,
}: EvidencePlanTabProps): ReactElement {
  if (plan === null) {
    return (
      <div className="v6-ev-body">
        <div className="v6-ev-empty">
          <div className="v6-ev-empty-title">这个线程还没有计划</div>
          <div>计划会显示每个子任务的负责人、允许路径、验收命令与依赖。</div>
        </div>
      </div>
    );
  }

  const subtasks = detail?.subtasks ?? [];
  const runs = detail?.runs ?? [];
  const subtaskTitleById = new Map(subtasks.map((s) => [s.id, s.title]));
  const totalAdd = scopedDiff?.totalAdditions ?? 0;
  const totalDel = scopedDiff?.totalDeletions ?? 0;
  const targetBranch = plan.targetBranch ?? 'main';
  const mergedCount = subtasks.filter((s) => s.status === 'merged').length;
  const conflictFiles = readiness?.conflictFiles ?? [];

  return (
    <div className="v6-ev-body">
      <div className="v6-dag" aria-label="执行计划依赖图">
        <div className="v6-dag-tier">
          <span>并行子任务 · 各自独立 worktree</span>
        </div>

        {detail === undefined ? (
          <div className="v6-ev-empty" role="status">
            <div className="v6-ev-empty-title">正在加载计划详情…</div>
            <div>拆解后的子任务节点、允许路径与验收状态会显示在这里。</div>
          </div>
        ) : subtasks.length === 0 ? (
          <div className="v6-ev-empty">
            <div className="v6-ev-empty-title">正在准备子任务列表</div>
            <div>拆解完成后的子任务节点会显示在这里。</div>
          </div>
        ) : (
          subtasks.map((st) => {
            const agent =
              st.assigneeRosterId !== null ? rosterMap.get(st.assigneeRosterId) : undefined;
            const stRuns = runs
              .filter((r) => r.subtaskId === st.id)
              .sort((a, b) => a.attemptNumber - b.attemptNumber || a.id.localeCompare(b.id));
            const latestRun = stRuns[stRuns.length - 1];
            const isFailed =
              st.status === 'failed' ||
              st.status === 'merge_conflict' ||
              st.status === 'blocked_escalated' ||
              (latestRun !== undefined &&
                (latestRun.status === 'failed' ||
                  (latestRun.verifyExitCode !== null && latestRun.verifyExitCode !== 0)));
            const isRunning = st.status === 'running';
            const markState = isFailed ? 'attend' : isRunning ? 'run' : 'done';
            const dur =
              latestRun !== undefined
                ? formatRunDuration(latestRun.startedAt, latestRun.finishedAt)
                : '待派工';
            const depLabels = st.dependsOn.map((depId) => subtaskTitleById.get(depId) ?? depId);
            const failureNote = latestRun?.errorMessage ?? st.latestReviewFeedback ?? null;

            return (
              <div key={st.id} className="v6-dag-node-card">
                <button type="button" className="v6-dag-node" onClick={() => onOpenSubtask(st.id)}>
                  <div className="v6-dag-node-top">
                    <PresenceMark state={markState} showDone />
                    <span className="desk-mono-badge v6-dag-mono">
                      {agentMonogram(agent, st.ephemeralSpec?.displayName ?? st.id)}
                    </span>
                    <span className="v6-dag-node-name truncate">{st.title}</span>
                    <span className="v6-dag-spacer" />
                    <span
                      className={`chip${isFailed ? ' chip--del' : st.status === 'merged' ? ' chip--add' : ''}`}
                    >
                      {subtaskStatusWord(st.status)}
                    </span>
                  </div>
                  <div className="v6-dag-node-meta mono">
                    <span>
                      负责人 {agent?.displayName ?? st.ephemeralSpec?.displayName ?? '未指派'} ·
                      耗时 {dur}
                    </span>
                    <span>
                      允许路径 {st.allowPaths.length > 0 ? st.allowPaths.join(' · ') : '未限定'}
                    </span>
                    {depLabels.length > 0 ? <span>依赖 {depLabels.join('、')}</span> : null}
                    {st.verifyCommand ? <span>验收 {st.verifyCommand}</span> : null}
                    {isFailed ? (
                      <span className="v6-text-del">
                        {latestRun?.verifyExitCode !== null &&
                        latestRun?.verifyExitCode !== undefined
                          ? `exit ${latestRun.verifyExitCode}`
                          : '验证或执行失败'}
                        {failureNote ? ` · ${failureNote}` : ''}
                      </span>
                    ) : null}
                  </div>
                </button>
                {onViewSubtaskDiff !== undefined ? (
                  <div className="v6-dag-node-actions">
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => onOpenSubtask(st.id)}
                    >
                      详情与日志
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => onViewSubtaskDiff(st.id)}
                    >
                      看变更
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })
        )}

        <div className="v6-dag-join" aria-hidden="true" />
        <div className="v6-dag-tier">
          <span>汇流 · 集成工作树</span>
        </div>

        <div className="v6-dag-node v6-dag-node--merge">
          <div className="v6-dag-node-top">
            <PresenceMark state={plan.status === 'running' ? 'run' : 'done'} showDone />
            <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
            <span className="v6-dag-node-name mono truncate">
              {plan.integrationBranch ?? `integration/${plan.id}`}
            </span>
            <span className="v6-dag-spacer" />
            {scopedDiff !== undefined ? (
              <span className="diffnum mono">
                <span className="diff-stat-add">+{totalAdd}</span>{' '}
                <span className="diff-stat-del">−{totalDel}</span>
              </span>
            ) : (
              <span className="muted mono text-xs">变更统计待加载</span>
            )}
          </div>
          <div className="v6-dag-node-meta mono">
            <span>
              {mergedCount}/{subtasks.length} 个子任务已汇流
            </span>
            {conflictFiles.length > 0 ? (
              <span className="v6-text-del">
                与 {targetBranch} 冲突（{conflictFiles.join('、')}）
                {readiness && readiness.mainAhead > 0
                  ? `，${targetBranch} 已前进 ${readiness.mainAhead} 个提交`
                  : ''}
              </span>
            ) : readiness?.conflictCheckSupported ? (
              <span>冲突检查通过</span>
            ) : null}
          </div>
          {onJumpToChanges !== undefined ? (
            <div className="v6-dag-node-actions">
              <button type="button" className="btn btn--ghost btn--sm" onClick={onJumpToChanges}>
                查看计划变更
              </button>
            </div>
          ) : null}
        </div>

        <div className="v6-dag-join" aria-hidden="true" />
        <div className="v6-dag-tier">
          <span>交付</span>
        </div>

        <div className="v6-dag-node v6-dag-node--main">
          <div className="v6-dag-node-top">
            <PresenceMark state={plan.status === 'ready_to_merge' ? 'attend' : 'done'} showDone />
            <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
            <span className="v6-dag-node-name mono">{targetBranch}</span>
            <span className="v6-dag-spacer" />
            <span
              className={`chip${
                plan.status === 'merged'
                  ? ' chip--add'
                  : plan.status === 'ready_to_merge'
                    ? ' chip--attend'
                    : ''
              }`}
            >
              {planStatusWord(plan.status)}
            </span>
          </div>
          {plan.status === 'ready_to_merge' && onEnterFullReview !== undefined ? (
            <div className="v6-dag-node-actions">
              <button type="button" className="btn btn--verify btn--sm" onClick={onEnterFullReview}>
                全宽审阅并交付
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

interface EvidenceTerminalTabProps {
  readonly detail: PlanDetailResponse | undefined;
  readonly messages: readonly Message[];
  readonly liveStreams?: readonly RunStreamBuffer[];
}

interface TerminalEntry {
  readonly id: string;
  readonly source: string;
  readonly cmd: string;
  readonly exitCode: number | null;
  readonly statusLabel: string | null;
  readonly statusTone: 'add' | 'del' | 'neutral';
  readonly output: string;
  readonly uncollectedOutput: boolean;
  readonly defaultOpen: boolean;
}

function parseExitCode(output: string | undefined): number | null {
  if (!output) {
    return null;
  }
  const match = /\[exit\s+(-?\d+)\]/i.exec(output);
  if (match?.[1] === undefined) {
    return null;
  }
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : null;
}

function TerminalEntryCard({ entry }: { readonly entry: TerminalEntry }): ReactElement {
  const [open, setOpen] = useState(entry.defaultOpen);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  function handleCopy(): void {
    const text = entry.uncollectedOutput ? entry.cmd : `$ ${entry.cmd}\n${entry.output}`;
    if (
      typeof globalThis.navigator !== 'undefined' &&
      globalThis.navigator.clipboard !== undefined &&
      typeof globalThis.navigator.clipboard.writeText === 'function'
    ) {
      void globalThis.navigator.clipboard.writeText(text).then(
        () => {
          setCopyState('copied');
          if (timerRef.current !== null) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => setCopyState('idle'), 1800);
        },
        () => {
          setCopyState('failed');
          if (timerRef.current !== null) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => setCopyState('idle'), 1800);
        },
      );
    } else {
      setCopyState('failed');
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopyState('idle'), 1800);
    }
  }

  return (
    <div className="v6-term" data-term-id={entry.id}>
      <div className="v6-term-head">
        <button
          type="button"
          className="v6-term-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronDown
            size={13}
            strokeWidth={1.6}
            className="shrink-0 muted"
            style={open ? undefined : { transform: 'rotate(-90deg)' }}
            aria-hidden="true"
          />
          <Terminal size={14} strokeWidth={1.6} className="shrink-0 muted" aria-hidden="true" />
          <span className="v6-term-cmd mono truncate" title={entry.cmd}>
            $ {entry.cmd}
          </span>
        </button>
        <span className="v6-term-meta">
          <span className="muted text-xs">{entry.source}</span>
          {entry.statusLabel !== null ? (
            <span
              className={`chip mono${
                entry.statusTone === 'add'
                  ? ' chip--add'
                  : entry.statusTone === 'del'
                    ? ' chip--del'
                    : ''
              }`}
            >
              {entry.statusLabel}
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn--ghost btn--sm v6-term-copy"
            aria-label={copyState === 'copied' ? '已复制命令输出' : '复制命令与输出'}
            onClick={handleCopy}
          >
            {copyState === 'copied' ? <Check size={12} /> : <Copy size={12} />}
            <span>
              {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '失败' : '复制'}
            </span>
          </button>
        </span>
      </div>
      {open ? (
        <pre
          className={`v6-term-out v6-term-out--bounded mono${entry.uncollectedOutput ? ' muted' : ''}`}
        >
          {entry.output}
        </pre>
      ) : null}
    </div>
  );
}

export function EvidenceTerminalTab({
  detail,
  messages,
  liveStreams = [],
}: EvidenceTerminalTabProps): ReactElement {
  const entries: TerminalEntry[] = [];

  // Surface live running/recent bash tool calls truthfully
  for (const stream of liveStreams) {
    for (const tc of stream.toolCalls) {
      if (tc.category !== 'bash') continue;
      const rawCmd =
        typeof tc.input === 'object' && tc.input !== null && 'command' in tc.input
          ? String((tc.input as Record<string, unknown>)['command'] ?? '').trim()
          : tc.toolName;
      const rawOut = (tc.outputDelta || (typeof tc.output === 'string' ? tc.output : '')).trim();
      const exitCode = parseExitCode(rawOut);
      entries.push({
        id: `live:${stream.runId}:${tc.toolCallId}`,
        source: '实时运行',
        cmd: rawCmd || 'bash',
        exitCode,
        statusLabel:
          tc.status === 'running'
            ? '运行中'
            : exitCode !== null
              ? `exit ${exitCode}`
              : tc.isError
                ? '失败（退出码未采集）'
                : '已结束（退出码未采集）',
        statusTone:
          tc.status === 'running'
            ? 'neutral'
            : exitCode === 0
              ? 'add'
              : exitCode !== null || tc.isError
                ? 'del'
                : 'neutral',
        output: rawOut.length > 0 ? rawOut : '未采集到命令输出',
        uncollectedOutput: rawOut.length === 0,
        defaultOpen: tc.status === 'running' || tc.isError,
      });
    }
  }

  if (detail !== undefined) {
    const subtaskById = new Map(detail.subtasks.map((s) => [s.id, s]));
    const runsBySubtaskId = new Set<string>();
    const orderedRuns = [...detail.runs].sort(
      (a, b) => a.attemptNumber - b.attemptNumber || a.id.localeCompare(b.id),
    );
    for (const run of orderedRuns) {
      runsBySubtaskId.add(run.subtaskId);
      const st = subtaskById.get(run.subtaskId);
      if (
        st?.verifyCommand ||
        run.verifyOutputTail ||
        run.verifyExitCode !== null ||
        run.errorMessage
      ) {
        const rawOut = (run.verifyOutputTail ?? run.errorMessage ?? '').trim();
        const isPendingRun = run.status === 'running';
        entries.push({
          id: `run:${run.id}`,
          source: `计划验证 · ${st?.title ?? run.subtaskId}`,
          cmd: st?.verifyCommand ?? `验证 · ${st?.title ?? run.subtaskId}`,
          exitCode: run.verifyExitCode,
          statusLabel:
            run.verifyExitCode !== null
              ? `exit ${run.verifyExitCode}`
              : isPendingRun
                ? '运行中'
                : '退出码未采集',
          statusTone:
            run.verifyExitCode === 0
              ? 'add'
              : run.verifyExitCode !== null || run.status === 'failed'
                ? 'del'
                : 'neutral',
          output:
            rawOut.length > 0
              ? (run.verifyOutputTail ?? run.errorMessage ?? '')
              : '未采集到命令输出',
          uncollectedOutput: rawOut.length === 0,
          defaultOpen: true,
        });
      }
    }

    // Surface configured verifyCommand on subtasks that have not run yet (honest unexecuted state)
    for (const st of detail.subtasks) {
      if (st.verifyCommand && !runsBySubtaskId.has(st.id)) {
        entries.push({
          id: `subtask-pending:${st.id}`,
          source: `计划验证 · ${st.title}`,
          cmd: st.verifyCommand,
          exitCode: null,
          statusLabel: '尚未执行',
          statusTone: 'neutral',
          output: '该命令尚未运行，无执行输出。',
          uncollectedOutput: true,
          defaultOpen: false,
        });
      }
    }
  }

  // Also surface real bash/shell tool invocations from channel messages (never fabricate exit codes)
  for (let i = messages.length - 1; i >= 0 && entries.length < 16; i -= 1) {
    const msg = messages[i]!;
    for (const item of msg.metadata.timeline ?? []) {
      if (item.kind === 'tool_call' && item.category === 'bash') {
        const cmdText = (item.command ?? item.summary ?? '').trim();
        if (cmdText.length === 0) {
          continue;
        }
        const rawOut = (item.outputPreview ?? '').trim();
        const exitCode = parseExitCode(rawOut);
        entries.push({
          id: `tool:${msg.id}:${item.toolCallId}`,
          source: '对话终端',
          cmd: cmdText,
          exitCode,
          statusLabel:
            exitCode !== null
              ? `exit ${exitCode}`
              : item.isError
                ? '失败（退出码未采集）'
                : '已结束（退出码未采集）',
          statusTone:
            exitCode === 0 ? 'add' : exitCode !== null || item.isError ? 'del' : 'neutral',
          output: rawOut.length > 0 ? (item.outputPreview ?? '') : '未采集到命令输出',
          uncollectedOutput: rawOut.length === 0,
          defaultOpen: true,
        });
      }
    }
  }

  if (entries.length === 0) {
    return (
      <div className="v6-ev-body">
        <div className="v6-ev-empty">
          <div className="v6-ev-empty-title">还没有终端验证记录</div>
          <div>子任务验收命令与终端执行记录会按真实来源展示在这里（当前未采集或尚未执行）。</div>
        </div>
      </div>
    );
  }

  return (
    <div className="v6-ev-body">
      {entries.map((entry) => (
        <TerminalEntryCard key={entry.id} entry={entry} />
      ))}
    </div>
  );
}

function RequirementCardArtifactDetails({
  card,
}: {
  readonly card: RequirementCard;
}): ReactElement {
  return (
    <>
      <div className="v6-artifact-title">需求卡：{card.title}</div>
      <div className="v6-artifact-desc">{card.backgroundGoal}</div>
      <div className="v6-artifact-desc">
        已敲定决策：
        {card.agreedDecisions.length > 0 ? card.agreedDecisions.join('；') : '本轮未能从对话中确定'}
      </div>
      <div className="v6-artifact-desc">
        排除范围：
        {card.excludedScope.length > 0 ? card.excludedScope.join('；') : '本轮未能从对话中确定'}
      </div>
      {card.relatedCodePaths.length > 0 ? (
        <div className="v6-artifact-desc mono">相关路径：{card.relatedCodePaths.join(' · ')}</div>
      ) : null}
      {card.unresolved.length > 0 ? (
        <div className="v6-artifact-desc">未决：{card.unresolved.join('；')}</div>
      ) : null}
    </>
  );
}

interface EvidenceArtifactsTabProps {
  readonly isRoom: boolean;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly cards: readonly RequirementCard[];
  readonly cardsLoading?: boolean;
  readonly cardsError?: string | null;
  readonly canCreateCard?: boolean;
  readonly creatingCard?: boolean;
  readonly onRetryLoadCards?: () => void;
  readonly onCreateCard?: () => void;
  readonly onOpenTargetChannel?: (channelId: string) => void;
  readonly plan: ExecutionPlan | null;
  readonly detail: PlanDetailResponse | undefined;
}

export function EvidenceArtifactsTab({
  isRoom,
  workspaceId,
  channelId,
  cards,
  cardsLoading = false,
  cardsError = null,
  canCreateCard = true,
  creatingCard = false,
  onRetryLoadCards,
  onCreateCard,
  onOpenTargetChannel,
  plan,
  detail,
}: EvidenceArtifactsTabProps): ReactElement {
  // Isolate cards strictly by (workspaceId, channelId, planId)
  const scopedCards = cards.filter((c) => {
    if (workspaceId !== null && c.workspaceId !== workspaceId) {
      return false;
    }
    if (isRoom) {
      return channelId !== null && c.sourceGroupRoomId === channelId;
    }
    if (channelId === null) {
      return false;
    }
    return (
      c.targetPlannerChannelId === channelId ||
      (plan?.requirementCardId !== null &&
        plan?.requirementCardId !== undefined &&
        c.id === plan.requirementCardId)
    );
  });
  const boundCard =
    !isRoom && plan?.requirementCardId !== null && plan?.requirementCardId !== undefined
      ? (scopedCards.find((c) => c.id === plan.requirementCardId) ?? null)
      : null;
  const latestCard =
    boundCard ?? (scopedCards.length > 0 ? scopedCards[scopedCards.length - 1]! : null);

  if (isRoom) {
    return (
      <div className="v6-ev-body">
        {cardsLoading && latestCard === null ? (
          <div className="v6-artifact" role="status">
            <div className="v6-artifact-title">需求卡（加载中）</div>
            <div className="v6-artifact-desc">正在读取本圆桌的需求卡…</div>
          </div>
        ) : cardsError !== null && latestCard === null ? (
          <div className="v6-artifact" role="alert">
            <div className="v6-artifact-title">需求卡读取失败</div>
            <div className="v6-artifact-desc">{cardsError}</div>
            {onRetryLoadCards !== undefined ? (
              <div>
                <button type="button" className="btn btn--ghost btn--sm" onClick={onRetryLoadCards}>
                  <RotateCcw size={13} strokeWidth={1.6} aria-hidden="true" />
                  <span>重试</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : latestCard !== null ? (
          <div className="v6-artifact">
            <RequirementCardArtifactDetails card={latestCard} />
            {latestCard.status === 'handed_off' ? (
              <div className="v6-artifact-desc muted">已转交至规划频道执行。</div>
            ) : null}
            {latestCard.status === 'handed_off' &&
            latestCard.targetPlannerChannelId !== null &&
            onOpenTargetChannel !== undefined ? (
              <div>
                <button
                  type="button"
                  id="ev-room-open-target"
                  className="btn btn--ghost btn--sm"
                  onClick={() => onOpenTargetChannel(latestCard.targetPlannerChannelId!)}
                >
                  打开转交后的频道
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="v6-artifact">
            <div className="v6-artifact-title">需求卡（未生成）</div>
            <div className="v6-artifact-desc">
              点「收敛提炼」后，这里会出现可转交的需求卡。本轮圆桌不产生 diff。
            </div>
            {onCreateCard !== undefined ? (
              <div>
                <button
                  type="button"
                  id="ev-room-req-create"
                  className="btn btn--secondary btn--sm"
                  disabled={creatingCard || !canCreateCard}
                  title={
                    !canCreateCard
                      ? '请先发送至少一条用户讨论消息后再提炼需求卡'
                      : '从本房间讨论提炼结构化需求卡'
                  }
                  onClick={onCreateCard}
                >
                  {creatingCard ? '正在提炼…' : '收敛提炼'}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </div>
    );
  }

  const verifySummary =
    detail !== undefined ? verifySummaryLabel(detail.subtasks, detail.runs) : null;

  return (
    <div className="v6-ev-body">
      {cardsLoading && latestCard === null ? (
        <div className="v6-artifact" role="status">
          <div className="v6-artifact-title">需求卡（加载中）</div>
          <div className="v6-artifact-desc">正在读取本频道的交接需求卡…</div>
        </div>
      ) : cardsError !== null && latestCard === null ? (
        <div className="v6-artifact" role="alert">
          <div className="v6-artifact-title">需求卡读取失败</div>
          <div className="v6-artifact-desc">{cardsError}</div>
          {onRetryLoadCards !== undefined ? (
            <div>
              <button type="button" className="btn btn--ghost btn--sm" onClick={onRetryLoadCards}>
                <RotateCcw size={13} strokeWidth={1.6} aria-hidden="true" />
                <span>重试</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : latestCard !== null ? (
        <div className="v6-artifact">
          <RequirementCardArtifactDetails card={latestCard} />
        </div>
      ) : (
        <div className="v6-artifact">
          <div className="v6-artifact-title">需求卡（未生成）</div>
          <div className="v6-artifact-desc">
            来源：圆桌讨论提炼并转交到本频道的交接单。当前频道尚无关联需求卡；如需先多角色对齐方案，可新开圆桌并在收敛后转交规划。
          </div>
        </div>
      )}
      {plan !== null ? (
        <>
          <HonestEvidenceBundlePanel plan={plan} detail={detail} latestCard={latestCard} />
          <div className="v6-artifact">
            <div className="v6-artifact-title">验证记录 · {plan.title}</div>
            <div className="v6-artifact-desc">
              {detail === undefined
                ? '正在加载计划验证记录…'
                : (plan.verificationNotes ??
                  verifySummary ??
                  '验收运行完成后会在这里汇总验证结果。')}
            </div>
          </div>
        </>
      ) : (
        <div className="v6-artifact">
          <div className="v6-artifact-title">验证记录（未绑定计划）</div>
          <div className="v6-artifact-desc">
            来源：执行计划中各子任务的验证命令与退出码。在对话中发起规划并批准执行后，验证结果会实时汇总到这里。
          </div>
        </div>
      )}
    </div>
  );
}
