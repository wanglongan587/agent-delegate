import type { TaskRoutingReceipt } from '@agent-delegate/contracts';
import { ChevronDown, ChevronRight, GitBranch, Maximize2, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button } from '../../shared/ui/index.js';
import { DelegationFlowModal } from '../delegation-flow/index.js';

interface TaskRoutingReceiptProps {
  readonly receipt: TaskRoutingReceipt;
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
  onEditRules,
}: TaskRoutingReceiptProps): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const [topologyOpen, setTopologyOpen] = useState(false);
  const openRoutingStudio = useAppStore((s) => s.openRoutingStudio);

  const adapterLabel = adapterDisplayName(receipt.selectedAdapterId);
  const modelPart = receipt.selectedModel ? receipt.selectedModel : adapterLabel;
  const effortPart = receipt.selectedEffort ? ` · ${receipt.selectedEffort}` : '';
  const permPart = receipt.readOnly ? ' · 只读' : '';

  const prefixLabel = receipt.isVerificationTurn
    ? '独立代码审核（干净上下文 · 只读）'
    : receipt.matchedRuleIndex !== null && receipt.matchedRuleName !== null
      ? `命中规则 #${receipt.matchedRuleIndex}「${receipt.matchedRuleName}」`
      : receipt.executionMode === 'planner_dag'
        ? '跨模块复杂任务 · 主规划器只读拆解'
        : '直派执行';

  return (
    <div
      className="task-routing-receipt"
      data-testid="task-routing-receipt"
      data-verification={receipt.isVerificationTurn ? 'true' : 'false'}
    >
      <div className="task-routing-receipt__head">
        <button
          type="button"
          className="task-routing-receipt__bar"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="task-routing-receipt__summary">
            {receipt.isVerificationTurn ? (
              <ShieldCheck size={14} strokeWidth={1.6} aria-hidden="true" />
            ) : (
              <GitBranch size={14} strokeWidth={1.6} aria-hidden="true" />
            )}
            <span>{prefixLabel}</span>
            <span className="muted">→</span>
            <strong>
              {receipt.selectedRoleMonogram ? `${receipt.selectedRoleMonogram} ` : ''}
              {receipt.selectedRoleName}
            </strong>
            <span className="muted mono">
              · {adapterLabel} ({modelPart}
              {effortPart}
              {permPart})
            </span>
          </span>
          {expanded ? (
            <ChevronDown size={14} strokeWidth={1.6} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} strokeWidth={1.6} aria-hidden="true" />
          )}
        </button>
        <Button size="sm" variant="ghost" className="task-routing-receipt__topo-btn" data-act="receipt-open-topology" onClick={() => setTopologyOpen(true)}>
          <Maximize2 size={13} strokeWidth={1.5} />
          <span>委派拓扑</span>
        </Button>
      </div>

      {expanded ? (
        <div className="task-routing-receipt__details">
          <div className="task-routing-receipt__detail-row">
            <span>分诊依据：{receipt.reason || '按当前任务委派路由组匹配'}</span>
            <span className="mono muted">
              {receipt.tier} · {receipt.latencyMs}ms
            </span>
          </div>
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
            <Button size="sm" variant="ghost" onClick={() => { if (onEditRules !== undefined) onEditRules(); else openRoutingStudio(); }}>
              <SlidersHorizontal size={13} strokeWidth={1.5} />
              <span>微调规则</span>
            </Button>
          </div>
        </div>
      ) : null}

      <DelegationFlowModal open={topologyOpen} onClose={() => setTopologyOpen(false)} initialReceipt={receipt} />
    </div>
  );
}
