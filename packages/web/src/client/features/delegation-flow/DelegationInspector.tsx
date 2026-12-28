import type { TaskRoutingRule } from '@agent-delegate/contracts';
import { AlertCircle, CheckCircle2, Circle, Clock, X } from 'lucide-react';
import { Fragment, type ReactElement } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { Badge, Button } from '../../shared/ui/index.js';
import type {
  DelegationStepItem,
  DelegationTraceFrame,
  FlowEdgeSpec,
  FlowNodeSpec,
} from './trace-types.js';

export type InspectorTarget =
  | { readonly type: 'node'; readonly id: string; readonly data: FlowNodeSpec }
  | { readonly type: 'edge'; readonly id: string; readonly data: FlowEdgeSpec }
  | { readonly type: 'rule'; readonly id: string; readonly data: TaskRoutingRule };

interface DelegationInspectorProps {
  readonly frame: DelegationTraceFrame;
  readonly nodesMap: Readonly<Record<string, FlowNodeSpec>>;
  readonly selectedTarget: InspectorTarget | null;
  readonly onClose: () => void;
}

export function StepStatusIcon({
  status,
}: {
  readonly status: DelegationStepItem['status'];
}): ReactElement {
  switch (status) {
    case 'done':
      return (
        <CheckCircle2
          size={14}
          strokeWidth={1.7}
          className="df-step-icon is-done"
          aria-hidden="true"
        />
      );
    case 'active':
      return (
        <Clock size={14} strokeWidth={1.7} className="df-step-icon is-active" aria-hidden="true" />
      );
    case 'failed':
      return (
        <AlertCircle
          size={14}
          strokeWidth={1.7}
          className="df-step-icon is-failed"
          aria-hidden="true"
        />
      );
    default:
      return (
        <Circle
          size={13}
          strokeWidth={1.5}
          className="df-step-icon is-pending"
          aria-hidden="true"
        />
      );
  }
}

export function DelegationInspector({
  frame,
  nodesMap,
  selectedTarget,
  onClose,
}: DelegationInspectorProps): ReactElement {
  const receipt = frame.receipt;
  const heading =
    selectedTarget?.type === 'node'
      ? selectedTarget.data.name
      : selectedTarget?.type === 'edge'
        ? `步骤连线 · ${selectedTarget.data.detail ?? selectedTarget.data.label ?? selectedTarget.id}`
        : selectedTarget?.type === 'rule'
          ? `规则 · ${selectedTarget.data.name}`
          : '本轮委派说明';

  const nodeKv: [string, string, boolean][] =
    selectedTarget?.type === 'node'
      ? [
          ...(selectedTarget.data.adapterId
            ? [
                [
                  '引擎',
                  selectedTarget.data.adapterId === 'antigravity_ide'
                    ? 'Antigravity IDE'
                    : adapterDisplayName(selectedTarget.data.adapterId),
                  false,
                ] as [string, string, boolean],
              ]
            : []),
          ...(frame.engineOverrides?.[selectedTarget.id]?.model
            ? [
                ['实际模型', frame.engineOverrides[selectedTarget.id]!.model!, true] as [
                  string,
                  string,
                  boolean,
                ],
              ]
            : selectedTarget.data.model
              ? [['默认模型', selectedTarget.data.model, true] as [string, string, boolean]]
              : []),
          ...(selectedTarget.data.permissionMode
            ? [
                [
                  '权限边界',
                  selectedTarget.data.permissionMode === 'readonly_review'
                    ? '强制只读'
                    : '工作区可写',
                  false,
                ] as [string, string, boolean],
              ]
            : []),
          ...Object.entries(selectedTarget.data.details).map(
            ([k, v]) => [k, v, false] as [string, string, boolean],
          ),
        ]
      : [];

  const edgeKv: [string, string, boolean][] =
    selectedTarget?.type === 'edge'
      ? [
          ['起点', nodesMap[selectedTarget.data.from]?.name ?? selectedTarget.data.from, false],
          ['终点', nodesMap[selectedTarget.data.to]?.name ?? selectedTarget.data.to, false],
          [
            '说明',
            selectedTarget.data.detail ?? selectedTarget.data.label ?? '标准委派流向',
            false,
          ],
        ]
      : [];

  return (
    <aside className="df-inspector" aria-label="委派拓扑详情">
      <div className="df-inspector__head">
        <h3 className="df-inspector__title">{heading}</h3>
        <Button size="sm" variant="ghost" aria-label="关闭详情" onClick={onClose}>
          <X size={14} strokeWidth={1.6} />
        </Button>
      </div>

      <div className="df-inspector__grid">
        {receipt !== null ? (
          <div className="df-inspector__block">
            <div className="df-inspector__block-title">派工摘要</div>
            <div className="df-inspector__kv">
              <span className="df-k">拓扑模式</span>
              <span className="df-v">{frame.pattern?.label ?? '专职直派'}</span>
              <span className="df-k">命中规则</span>
              <span className="df-v">
                {receipt.matchedRuleIndex !== null && receipt.matchedRuleName !== null
                  ? `#${receipt.matchedRuleIndex} ${receipt.matchedRuleName}`
                  : receipt.tier === 'L0'
                    ? '直达快轨'
                    : '默认兜底'}
              </span>
              <span className="df-k">执行角色</span>
              <span className="df-v">
                {receipt.selectedRoleName}
                {receipt.readOnly ? '（只读）' : ''}
              </span>
              <span className="df-k">引擎与模型</span>
              <span className="df-v mono">
                {adapterDisplayName(receipt.selectedAdapterId)}
                {receipt.selectedModel ? ` · ${receipt.selectedModel}` : ''}
                {receipt.selectedEffort ? ` · ${receipt.selectedEffort}` : ''}
              </span>
              {receipt.manualOverride ? (
                <>
                  <span className="df-k">覆盖说明</span>
                  <span className="df-v">
                    <Badge variant="info">本轮手选模型</Badge>
                  </span>
                </>
              ) : null}
              {receipt.verifyReviewerRoleName ? (
                <>
                  <span className="df-k">完工复核</span>
                  <span className="df-v">{receipt.verifyReviewerRoleName}（独立只读）</span>
                </>
              ) : null}
            </div>
          </div>
        ) : null}

        {selectedTarget?.type === 'node' || selectedTarget?.type === 'edge' ? (
          <div className="df-inspector__block">
            <div className="df-inspector__block-title">
              {selectedTarget.type === 'node' ? '选中节点信息' : '选中连线信息'}
            </div>
            <div className="df-inspector__kv">
              {(selectedTarget.type === 'node' ? nodeKv : edgeKv).map(([k, v, mono]) => (
                <Fragment key={k}>
                  <span className="df-k">{k}</span>
                  <span className={mono ? 'df-v mono' : 'df-v'}>{v}</span>
                </Fragment>
              ))}
              {selectedTarget.type === 'node' && selectedTarget.data.tags.length > 0 ? (
                <>
                  <span className="df-k">能力标签</span>
                  <span className="df-v df-tag-wrap">
                    {selectedTarget.data.tags.map((t) => (
                      <Badge key={t}>{t}</Badge>
                    ))}
                  </span>
                </>
              ) : null}
            </div>
          </div>
        ) : selectedTarget?.type === 'rule' ? (
          <div className="df-inspector__block">
            <div className="df-inspector__block-title">选中规则</div>
            <div className="df-inspector__kv">
              <span className="df-k">规则名称</span>
              <span className="df-v">{selectedTarget.data.name}</span>
              <span className="df-k">执行方式</span>
              <span className="df-v">
                {selectedTarget.data.executionMode === 'planner_dag'
                  ? '主规划器拆解 DAG'
                  : selectedTarget.data.executionMode === 'direct_specialist'
                    ? '专职直派'
                    : '按复杂度自动决定'}
              </span>
            </div>
          </div>
        ) : null}

        {frame.steps.length > 0 ? (
          <div className="df-inspector__block">
            <div className="df-inspector__block-title">执行链路步骤</div>
            <ol className="df-step-list">
              {frame.steps.map((s) => (
                <li key={s.step} className={`df-step-item is-${s.status}`}>
                  <StepStatusIcon status={s.status} />
                  <div className="df-step-item__body">
                    <div className="df-step-item__head">
                      <span className="df-step-item__title">{s.title}</span>
                      {s.meta ? <span className="df-step-item__meta mono">{s.meta}</span> : null}
                    </div>
                    <div className="df-step-item__detail">{s.detail}</div>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        ) : null}

        {receipt !== null ? (
          <details className="df-inspector__details">
            <summary>查看技术回执 (JSON)</summary>
            <pre className="df-inspector__code">{JSON.stringify(receipt, null, 2)}</pre>
          </details>
        ) : null}
      </div>
    </aside>
  );
}
