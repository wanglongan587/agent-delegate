import type {
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  PlanMergeReadiness,
  RequirementCard,
  RosterAgent,
  ScopedDiffResponse,
} from '@agent-delegate/shared';
import { GitBranch, Terminal } from 'lucide-react';
import type { ReactElement } from 'react';
import { planStatusWord } from '../../lib/status-dict.js';
import { verifySummaryLabel } from '../../lib/merge-gate.js';
import { PresenceMark } from '../ui/PresenceMark.js';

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

export interface EvidencePlanTabProps {
  readonly plan: ExecutionPlan | null;
  readonly detail: PlanDetailResponse | undefined;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly scopedDiff: ScopedDiffResponse | undefined;
  readonly readiness: PlanMergeReadiness | null;
  readonly onOpenSubtask: (subtaskId: string) => void;
}

export function EvidencePlanTab({
  plan,
  detail,
  rosterMap,
  scopedDiff,
  readiness,
  onOpenSubtask,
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

        {subtasks.length === 0 ? (
          <div className="v6-ev-empty">
            <div className="v6-ev-empty-title">正在准备子任务列表</div>
            <div>拆解完成后的子任务节点会显示在这里。</div>
          </div>
        ) : (
          subtasks.map((st) => {
            const agent = st.assigneeRosterId !== null ? rosterMap.get(st.assigneeRosterId) : undefined;
            const stRuns = runs
              .filter((r) => r.subtaskId === st.id)
              .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
            const latestRun = stRuns[stRuns.length - 1];
            const isFailed =
              st.status === 'failed' ||
              st.status === 'merge_conflict' ||
              (latestRun !== undefined &&
                latestRun.verifyExitCode !== null &&
                latestRun.verifyExitCode !== 0);
            const isRunning = st.status === 'running';
            const markState = isFailed ? 'attend' : isRunning ? 'run' : 'done';
            const dur =
              latestRun !== undefined
                ? formatRunDuration(latestRun.startedAt, latestRun.finishedAt)
                : '待派工';

            return (
              <button
                key={st.id}
                type="button"
                className="v6-dag-node"
                onClick={() => onOpenSubtask(st.id)}
              >
                <div className="v6-dag-node-top">
                  <PresenceMark state={markState} showDone />
                  <span className="desk-mono-badge v6-dag-mono">
                    {agentMonogram(agent, st.ephemeralSpec?.displayName ?? st.id)}
                  </span>
                  <span className="v6-dag-node-name truncate">{st.title}</span>
                </div>
                <div className="v6-dag-node-meta mono">
                  <span>
                    允许路径 {st.allowPaths.length > 0 ? st.allowPaths.join(' · ') : '未限定'}
                  </span>
                  {st.verifyCommand ? <span>验收 {st.verifyCommand}</span> : null}
                  <span>耗时 {dur}</span>
                  {isFailed ? (
                    <span className="v6-text-del">
                      {latestRun?.verifyExitCode !== null && latestRun?.verifyExitCode !== undefined
                        ? `exit ${latestRun.verifyExitCode}`
                        : '验证失败'}
                    </span>
                  ) : null}
                </div>
              </button>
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
            <span className="diffnum mono">
              <span className="diff-stat-add">+{totalAdd}</span>{' '}
              <span className="diff-stat-del">−{totalDel}</span>
            </span>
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
        </div>

        <div className="v6-dag-join" aria-hidden="true" />
        <div className="v6-dag-tier">
          <span>交付</span>
        </div>

        <div className="v6-dag-node v6-dag-node--main">
          <div className="v6-dag-node-top">
            <PresenceMark
              state={plan.status === 'ready_to_merge' ? 'attend' : 'done'}
              showDone
            />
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
        </div>
      </div>
    </div>
  );
}

export interface EvidenceTerminalTabProps {
  readonly detail: PlanDetailResponse | undefined;
  readonly messages: readonly Message[];
}

interface TerminalEntry {
  readonly id: string;
  readonly cmd: string;
  readonly exitCode: number | null;
  readonly output: string;
}

export function EvidenceTerminalTab({ detail, messages }: EvidenceTerminalTabProps): ReactElement {
  const entries: TerminalEntry[] = [];

  if (detail !== undefined) {
    const subtaskById = new Map(detail.subtasks.map((s) => [s.id, s]));
    for (const run of detail.runs) {
      const st = subtaskById.get(run.subtaskId);
      if (st?.verifyCommand || run.verifyOutputTail || run.verifyExitCode !== null) {
        entries.push({
          id: `run:${run.id}`,
          cmd: st?.verifyCommand ?? `验证 · ${st?.title ?? run.subtaskId}`,
          exitCode: run.verifyExitCode,
          output: run.verifyOutputTail ?? run.errorMessage ?? '',
        });
      }
    }
  }

  // Also surface recent bash/shell tool invocations from channel messages
  for (let i = messages.length - 1; i >= 0 && entries.length < 12; i -= 1) {
    const msg = messages[i]!;
    for (const item of msg.metadata.timeline ?? []) {
      if (item.kind === 'tool_call' && item.category === 'bash') {
        entries.push({
          id: `tool:${msg.id}:${item.toolCallId}`,
          cmd: item.command ?? item.summary ?? item.toolName,
          exitCode: item.isError ? 1 : 0,
          output: item.outputPreview ?? '',
        });
      }
    }
  }

  if (entries.length === 0) {
    return (
      <div className="v6-ev-body">
        <div className="v6-ev-empty">
          <div className="v6-ev-empty-title">还没有终端验证记录</div>
          <div>子任务验收命令与终端执行输出会实时记录在这里。</div>
        </div>
      </div>
    );
  }

  return (
    <div className="v6-ev-body">
      {entries.map((entry) => (
        <div key={entry.id} className="v6-term">
          <div className="v6-term-head">
            <Terminal size={14} strokeWidth={1.6} className="shrink-0 muted" aria-hidden="true" />
            <span className="v6-term-cmd mono truncate" title={entry.cmd}>
              $ {entry.cmd}
            </span>
            {entry.exitCode !== null ? (
              <span
                className={`chip mono${entry.exitCode === 0 ? ' chip--add' : ' chip--del'}`}
              >
                exit {entry.exitCode}
              </span>
            ) : null}
          </div>
          {entry.output.trim().length > 0 ? (
            <pre className="v6-term-out mono">{entry.output}</pre>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export interface EvidenceArtifactsTabProps {
  readonly isRoom: boolean;
  readonly cards: readonly RequirementCard[];
  readonly plan: ExecutionPlan | null;
  readonly detail: PlanDetailResponse | undefined;
}

export function EvidenceArtifactsTab({
  isRoom,
  cards,
  plan,
  detail,
}: EvidenceArtifactsTabProps): ReactElement {
  const latestCard = cards.length > 0 ? cards[cards.length - 1]! : null;

  if (isRoom) {
    return (
      <div className="v6-ev-body">
        {latestCard !== null ? (
          <div className="v6-artifact">
            <div className="v6-artifact-title">需求卡：{latestCard.title}</div>
            <div className="v6-artifact-desc">{latestCard.backgroundGoal}</div>
            {latestCard.unresolved.length > 0 ? (
              <div className="v6-artifact-desc">
                未决：{latestCard.unresolved.join('；')}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="v6-artifact">
            <div className="v6-artifact-title">需求卡（未生成）</div>
            <div className="v6-artifact-desc">
              点顶部「收敛提炼」后，这里会出现可转交的需求卡。本轮圆桌不产生 diff。
            </div>
          </div>
        )}
      </div>
    );
  }

  const verifySummary =
    detail !== undefined ? verifySummaryLabel(detail.subtasks, detail.runs) : null;

  return (
    <div className="v6-ev-body">
      {latestCard !== null ? (
        <div className="v6-artifact">
          <div className="v6-artifact-title">需求卡：{latestCard.title}</div>
          <div className="v6-artifact-desc">{latestCard.backgroundGoal}</div>
        </div>
      ) : (
        <div className="v6-artifact">
          <div className="v6-artifact-title">需求卡</div>
          <div className="v6-artifact-desc">来自圆桌的交接单（转交后出现在对应规划频道）。</div>
        </div>
      )}
      {plan !== null ? (
        <div className="v6-artifact">
          <div className="v6-artifact-title">验证记录</div>
          <div className="v6-artifact-desc">
            {plan.verificationNotes ?? verifySummary ?? '验收运行完成后会在这里汇总验证结果。'}
          </div>
        </div>
      ) : null}
    </div>
  );
}
