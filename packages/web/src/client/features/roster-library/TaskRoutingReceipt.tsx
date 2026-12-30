import type { TaskRoutingGroup, TaskRoutingReceipt } from '@agent-delegate/contracts';
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  Maximize2,
  PanelRight,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button } from '../../shared/ui/index.js';
import { describeTopologyPattern, type TurnTraceStatus } from '../delegation-flow/index.js';

interface TaskRoutingReceiptProps {
  readonly receipt: TaskRoutingReceipt;
  readonly group?: TaskRoutingGroup | null;
  readonly turnStatus?: TurnTraceStatus;
  readonly isolationMode?: 'local' | 'worktree';
  readonly startedAt?: string | null;
  readonly channelId?: string | null;
  readonly messageId?: number | null;
  readonly runId?: string | null;
  readonly baselineMessageId?: number | null;
  readonly hidePinAction?: boolean;
  readonly onOpenTopology?: () => void;
  readonly onEditRules?: () => void;
}

const DIFFICULTY_LABEL: Readonly<Record<string, string>> = {
  simple: '简单',
  medium: '中等',
  hard: '高难',
};

const CATEGORY_LABEL: Readonly<Record<string, string>> = {
  solution_design: '方案设计',
  plan_review: '方案审核',
  code_review: '代码审核',
  frontend: '前端页面',
  backend: '后端核心',
  test_debug: '测试排查',
  quick_edit: '轻量快修',
  docs_ops: '文档配置',
};

export function TaskRoutingReceiptBar({
  receipt,
  group,
  turnStatus,
  isolationMode = 'local',
  startedAt = null,
  channelId = null,
  messageId = null,
  runId = null,
  baselineMessageId = null,
  hidePinAction = false,
  onOpenTopology,
  onEditRules,
}: TaskRoutingReceiptProps): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const openRoutingStudio = useAppStore((s) => s.openRoutingStudio);
  const openTopologySidebar = useAppStore((s) => s.openTopologySidebar);
  const openTopologyModal = useAppStore((s) => s.openTopologyModal);

  const pattern = describeTopologyPattern(receipt);
  const adapterLabel = adapterDisplayName(receipt.selectedAdapterId);
  const modelPart = receipt.selectedModel?.includes('group/')
    ? `${receipt.selectedModel} · 由上游选择`
    : (receipt.selectedModel ?? '引擎默认');
  const effortPart = receipt.selectedEffort ? ` · ${receipt.selectedEffort}` : '';
  const permPart = receipt.readOnly ? ' · 只读' : '';

  const stage =
    turnStatus === 'running' && !receipt.isVerificationTurn ? undefined : receipt.reviewState;
  const team = receipt.matchedRuleId?.startsWith('team_');
  const generated = team && receipt.selectedRoleName.includes(' · ' + adapterLabel + ' · ');
  const stageLabel =
    turnStatus === 'failed'
      ? receipt.isVerificationTurn
        ? '复核未完成'
        : '执行失败'
      : (receipt.waitingReason ??
        (turnStatus === 'running' && receipt.repairOf
          ? '正在返修并验证'
          : stage === 'approved'
            ? '已通过'
            : stage === 'changes_requested'
              ? '复核要求修改'
              : stage === 'exempt'
                ? '文案修正 · 免审'
                : stage === 'running'
                  ? '进行中'
                  : stage === 'pending'
                    ? receipt.verifyReviewerRoleName
                      ? team
                        ? '等待独立复核'
                        : `等待 ${receipt.verifyReviewerRoleName} 复核`
                      : '等待可用的复核模型'
                    : null));
  const ruleLabel = receipt.isVerificationTurn
    ? '独立代码审核（干净上下文）'
    : receipt.matchedRuleIndex !== null && receipt.matchedRuleName !== null
      ? `规则 #${receipt.matchedRuleIndex}「${receipt.matchedRuleName}」`
      : receipt.tier === 'L0'
        ? '直达快轨'
        : '自动分诊';

  const statusDotClass =
    turnStatus === 'running'
      ? 'status-dot--run status-dot--pulse'
      : turnStatus === 'failed' || stage === 'changes_requested'
        ? 'status-dot--err'
        : stage === 'pending' || stage === 'running'
          ? 'status-dot--run'
          : 'status-dot--ok';

  return (
    <div
      className="task-routing-receipt"
      data-testid="task-routing-receipt"
      data-verification={receipt.isVerificationTurn ? 'true' : 'false'}
      data-topology-pattern={pattern.kind}
      data-turn-status={turnStatus ?? 'completed'}
    >
      <div className="task-routing-receipt__head">
        <button
          type="button"
          className="task-routing-receipt__bar"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <ChevronDown size={14} strokeWidth={1.6} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} strokeWidth={1.6} aria-hidden="true" />
          )}
          <span className="task-routing-receipt__summary">
            {turnStatus !== undefined && turnStatus !== 'dryrun' ? (
              <span className={`status-dot ${statusDotClass}`} aria-hidden="true" />
            ) : null}
            {receipt.isVerificationTurn ? (
              <ShieldCheck size={14} strokeWidth={1.6} aria-hidden="true" />
            ) : (
              <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
            )}
            <span className="task-routing-receipt__pattern">{pattern.shortLabel}</span>
            {receipt.manualOverride ? (
              <span className="task-routing-receipt__override-chip">本轮手选</span>
            ) : null}
            <span>
              {stageLabel ??
                (team && receipt.matchedRuleName ? receipt.matchedRuleName : ruleLabel)}
            </span>
            <span className="muted">→</span>
            {!generated && (
              <strong>
                {receipt.selectedRoleMonogram ? `${receipt.selectedRoleMonogram} ` : ''}
                {receipt.selectedRoleName}
              </strong>
            )}
            <span className="task-routing-receipt__engine mono muted">
              {adapterLabel} ({modelPart}
              {effortPart}
              {permPart})
            </span>
          </span>
        </button>
        <div className="task-routing-receipt__actions">
          <Button
            size="sm"
            variant="ghost"
            className="task-routing-receipt__topo-btn"
            data-act="receipt-open-topology"
            onClick={() => {
              if (onOpenTopology !== undefined) {
                onOpenTopology();
                return;
              }
              const isDryRun = turnStatus === 'dryrun';
              openTopologyModal({
                mode: isDryRun ? 'studio' : 'conversation',
                ...(group !== undefined ? { group } : {}),
                channelId,
                receipt,
                turnStatus:
                  turnStatus === 'running' || turnStatus === 'failed' || turnStatus === 'dryrun'
                    ? turnStatus
                    : 'completed',
                isolationMode,
                startedAt,
                messageId,
                hidePinAction,
                followLive: !isDryRun && channelId !== null && messageId === null,
                runId,
                baselineMessageId,
              });
            }}
          >
            <Maximize2 size={13} strokeWidth={1.5} />
            <span>查看拓扑</span>
          </Button>
          {!hidePinAction ? (
            <Button
              size="sm"
              variant="ghost"
              className="task-routing-receipt__topo-btn"
              data-act="receipt-pin-topology"
              onClick={() =>
                openTopologySidebar(
                  channelId !== null && messageId !== null
                    ? {
                        channelId,
                        messageId,
                        receipt,
                        turnStatus:
                          turnStatus === 'running' || turnStatus === 'failed'
                            ? turnStatus
                            : 'completed',
                        isolationMode,
                        startedAt,
                      }
                    : null,
                )
              }
            >
              <PanelRight size={13} strokeWidth={1.5} />
              <span>固定边栏</span>
            </Button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div className="task-routing-receipt__details">
          {receipt.taskMessageId && (
            <div>
              任务 #{receipt.taskMessageId} · 分工版本 {receipt.routingRevision ?? '未知'}
              {receipt.repairAttempt ? ' · 返修 ' + receipt.repairAttempt + ' 次' : null}
              {receipt.verification &&
                ' · 验证 ' +
                  { passed: '通过', failed: '未通过', unknown: '未确认', pending: '待验证' }[
                    receipt.verification
                  ]}
              {receipt.evidenceIds?.length
                ? ' · 交接消息 ' + receipt.evidenceIds.map((id) => '#' + id).join(' ')
                : null}
              {receipt.changeDigest && ' · 版本 ' + receipt.changeDigest.slice(0, 10)}
              {receipt.reviewedRunId && ` · 复核执行 ${receipt.reviewedRunId}`}
            </div>
          )}
          <div className="task-routing-receipt__detail-row">
            <span>
              拓扑模式：{pattern.label}（{pattern.description}）
            </span>
            <span className="mono muted">
              {receipt.tier} · {receipt.latencyMs}ms
            </span>
          </div>
          <div className="task-routing-receipt__detail-row">
            <span>分诊依据：{receipt.reason || '按当前任务委派路由组匹配'}</span>
          </div>
          {receipt.manualOverride ? (
            <div>覆盖说明：已尊重本轮在输入框手选的引擎 / 模型配置执行。</div>
          ) : null}
          {receipt.difficulty !== null || receipt.category !== null ? (
            <div className="task-routing-receipt__detail-row">
              <span>
                任务画像：
                {receipt.difficulty
                  ? (DIFFICULTY_LABEL[receipt.difficulty] ?? receipt.difficulty)
                  : '常规'}
                {' · '}
                {receipt.category ? (CATEGORY_LABEL[receipt.category] ?? receipt.category) : '通用'}
                {receipt.isCrossDomainMultiStep ? ' · 跨模块协同' : ''}
              </span>
              <span>
                模式：{receipt.executionMode === 'planner_dag' ? '主规划器拆解 DAG' : '专职直派'}
              </span>
            </div>
          ) : null}
          {receipt.usedFallbackReason !== null ? (
            <div>主备顺延说明：{receipt.usedFallbackReason}</div>
          ) : null}
          {receipt.verifyReviewerRoleName !== null ? (
            <div>完工后自动复核：{receipt.verifyReviewerRoleName}（独立只读会话）</div>
          ) : null}
          <div className="task-routing-receipt__detail-row">
            <span className="muted">路由策略可在「记忆与规则 → 委派路由组」随时调整或回滚。</span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (onEditRules !== undefined) onEditRules();
                else openRoutingStudio();
              }}
            >
              <SlidersHorizontal size={13} strokeWidth={1.5} />
              <span>微调规则</span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
