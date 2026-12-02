import type { ExecutionPlanStatus } from '@agent-delegate/shared';
import { FileDiff, GitFork, PanelRightClose, Terminal } from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { ExecutionStreamTab } from '../right/ExecutionStreamTab.js';
import { PlanDagTab } from '../right/PlanDagTab.js';
import { TotalDiffTab } from '../right/TotalDiffTab.js';
import { Badge, Button } from '../ui/index.js';

export interface RightWorkbenchProps {
  readonly className?: string;
}

function formatPlanStatus(status: ExecutionPlanStatus): string {
  switch (status) {
    case 'draft':
      return '草稿';
    case 'awaiting_approval':
      return '待审批';
    case 'running':
      return '执行中';
    case 'paused':
      return '已暂停';
    case 'ready_to_merge':
      return '待合入';
    case 'merged':
      return '已合入';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
  }
}

export function RightWorkbench({ className }: RightWorkbenchProps): ReactElement | null {
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightTab = useAppStore((s) => s.rightTab);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);

  const [diffFilterSubtaskId, setDiffFilterSubtaskId] = useState<string | null>(null);

  if (!rightPanelOpen) {
    return null;
  }

  const workspacePlans =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];
  const effectivePlanId = selectedPlanId ?? workspacePlans[0]?.id ?? null;
  const activePlan =
    effectivePlanId !== null
      ? (planDetailsById[effectivePlanId]?.plan ??
          workspacePlans.find((p) => p.id === effectivePlanId) ??
          null)
      : null;

  return (
    <section
      className={className ? `right-workbench ${className}` : 'right-workbench'}
      aria-label="Right Workbench"
    >
      <div className="tab-bar" role="tablist" aria-label="右侧工作台标签页">
        <button
          type="button"
          role="tab"
          aria-selected={rightTab === 'dag'}
          className={`tab-btn${rightTab === 'dag' ? ' active' : ''}`}
          onClick={() => setRightTab('dag')}
        >
          <GitFork size={13} />
          <span>DAG 看板</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={rightTab === 'stream'}
          className={`tab-btn${rightTab === 'stream' ? ' active' : ''}`}
          onClick={() => setRightTab('stream')}
        >
          <Terminal size={13} />
          <span>执行流</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={rightTab === 'diff'}
          className={`tab-btn${rightTab === 'diff' ? ' active' : ''}`}
          onClick={() => setRightTab('diff')}
        >
          <FileDiff size={13} />
          <span>总 Diff</span>
          {activePlan?.status === 'ready_to_merge' ? (
            <Badge variant="success">可验收</Badge>
          ) : null}
        </button>

        <div className="row-sm ml-auto">
          {activePlan !== null ? (
            <Badge
              variant={
                activePlan.status === 'merged' || activePlan.status === 'ready_to_merge'
                  ? 'success'
                  : activePlan.status === 'failed' || activePlan.status === 'cancelled'
                    ? 'danger'
                    : 'info'
              }
            >
              {formatPlanStatus(activePlan.status)}
            </Badge>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            aria-label="Collapse right workbench"
            onClick={() => setRightPanelOpen(false)}
          >
            <PanelRightClose size={14} />
          </Button>
        </div>
      </div>

      {rightTab === 'dag' ? (
        <PlanDagTab
          onInspectSubtaskLogs={(subtaskId) => {
            selectSubtask(subtaskId);
            setRightTab('stream');
          }}
          onInspectSubtaskDiff={(subtaskId) => {
            selectSubtask(subtaskId);
            setDiffFilterSubtaskId(subtaskId);
            setRightTab('diff');
          }}
        />
      ) : rightTab === 'stream' ? (
        <ExecutionStreamTab />
      ) : (
        <TotalDiffTab
          filterSubtaskId={diffFilterSubtaskId}
          onFilterSubtaskChange={setDiffFilterSubtaskId}
        />
      )}
    </section>
  );
}
