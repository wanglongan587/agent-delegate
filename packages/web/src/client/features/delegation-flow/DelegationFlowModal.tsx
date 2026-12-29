import type {
  DoctorReport,
  DriversModelsResponse,
  RosterAgent,
  TaskRoutingGroup,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import { PanelRight } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button, Modal, SegmentedTabs } from '../../shared/ui/index.js';
import { DelegationFlowPanel } from './DelegationFlowPanel.js';
import {
  describeTopologyPattern,
  type FlowCanvasMode,
  type TurnTraceStatus,
} from './trace-types.js';

interface DelegationFlowModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly mode?: 'conversation' | 'studio';
  readonly workspaceId?: string | null;
  readonly group?: TaskRoutingGroup | null;
  readonly rosterAgents?: readonly RosterAgent[];
  readonly doctorReport?: DoctorReport | null;
  readonly driversModels?: DriversModelsResponse | null;
  readonly initialReceipt?: TaskRoutingReceipt | null;
  readonly initialPrompt?: string;
  readonly turnStatus?: TurnTraceStatus;
  readonly isolationMode?: 'local' | 'worktree';
  readonly startedAt?: string | null;
  readonly channelId?: string | null;
  readonly messageId?: number | null;
  readonly hidePinAction?: boolean;
  readonly onDryRun?: (prompt: string) => Promise<void> | void;
  readonly dryRunReceipt?: TaskRoutingReceipt | null;
  readonly dryRunSeq?: number;
  readonly dryRunning?: boolean;
  readonly previewRuleId?: string | null;
  readonly previewRuleSeq?: number;
}

export function DelegationFlowModal(props: DelegationFlowModalProps): ReactElement | null {
  const {
    open,
    onClose,
    mode = props.initialReceipt ? 'conversation' : 'studio',
    initialReceipt = null,
    initialPrompt = '',
    turnStatus,
    isolationMode,
    startedAt,
    channelId = null,
    messageId = null,
    hidePinAction = false,
  } = props;

  const storeRoster = useAppStore((s) => s.rosterAgents);
  const storeDoctor = useAppStore((s) => s.doctorReport);
  const storeModels = useAppStore((s) => s.driversModels);
  const storeWsId = useAppStore((s) => s.selectedWorkspaceId);
  const activeByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const storeDryRun = useAppStore((s) => s.dryRunRouting);
  const openTopologySidebar = useAppStore((s) => s.openTopologySidebar);

  const hasPreviewRule = Boolean(props.previewRuleId && (props.previewRuleSeq ?? 0) > 0);
  const [canvasMode, setCanvasMode] = useState<FlowCanvasMode>(
    mode === 'conversation' || initialReceipt || props.dryRunReceipt || hasPreviewRule
      ? 'focus'
      : 'overview',
  );
  const [localPrompt, setLocalPrompt] = useState(initialPrompt);
  const [localReceipt, setLocalReceipt] = useState<TaskRoutingReceipt | null>(initialReceipt);
  const [localSeq, setLocalSeq] = useState(0);
  const [localRunning, setLocalRunning] = useState(false);

  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setCanvasMode(
        mode === 'conversation' || initialReceipt || props.dryRunReceipt || hasPreviewRule
          ? 'focus'
          : 'overview',
      );
      setLocalPrompt(initialPrompt);
      setLocalReceipt(initialReceipt);
    }
    wasOpenRef.current = open;
  }, [open, mode, initialReceipt, props.dryRunReceipt, hasPreviewRule, initialPrompt]);

  if (!open) return null;

  const wsId = props.workspaceId !== undefined ? props.workspaceId : storeWsId;
  const resolvedGroup =
    props.group ??
    activeByScope[wsId ?? '__global__']?.group ??
    activeByScope['__global__']?.group ??
    null;

  const handleDryRun = async (prompt: string) => {
    if (props.onDryRun) {
      await props.onDryRun(prompt);
      return;
    }
    setLocalRunning(true);
    try {
      const res = await storeDryRun({ workspaceId: wsId ?? null, prompt });
      setLocalReceipt(res.receipt);
      setLocalSeq((n) => n + 1);
    } finally {
      setLocalRunning(false);
    }
  };

  const activeReceipt =
    mode === 'conversation' ? initialReceipt : (props.dryRunReceipt ?? localReceipt);
  const pattern = activeReceipt ? describeTopologyPattern(activeReceipt) : null;

  const modalTitle =
    mode === 'conversation' && pattern !== null
      ? `本轮委派拓扑 · ${pattern.label}`
      : '委派路由拓扑预览';

  const modalSubtitle =
    mode === 'conversation' && activeReceipt !== null
      ? [
          activeReceipt.matchedRuleIndex !== null && activeReceipt.matchedRuleName !== null
            ? `规则 #${activeReceipt.matchedRuleIndex}「${activeReceipt.matchedRuleName}」`
            : activeReceipt.tier === 'L0'
              ? '直达快轨'
              : '自动委派',
          activeReceipt.selectedRoleName,
          `${adapterDisplayName(activeReceipt.selectedAdapterId)}${activeReceipt.selectedModel ? ` (${activeReceipt.selectedModel})` : ''}`,
          ...(activeReceipt.manualOverride ? ['本轮手选'] : []),
        ].join(' · ')
      : '测试当前路由组的派工路径与规则覆盖范围';

  const canPinToSidebar = mode === 'conversation' && !hidePinAction && activeReceipt !== null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      subtitle={modalSubtitle}
      maxWidth={1560}
      className="df-theater-modal"
      headerActions={
        <div className="df-modal-controls">
          <SegmentedTabs<FlowCanvasMode>
            size="sm"
            ariaLabel="拓扑视图范围"
            value={canvasMode}
            items={
              mode === 'conversation'
                ? [
                    { value: 'focus', label: '仅看本轮' },
                    { value: 'overview', label: '完整路由图' },
                  ]
                : [
                    { value: 'focus', label: '仅看命中' },
                    { value: 'overview', label: '完整拓扑' },
                  ]
            }
            onChange={setCanvasMode}
          />
          {canPinToSidebar ? (
            <Button
              size="sm"
              variant="secondary"
              data-act="df-modal-pin-sidebar"
              onClick={() => {
                openTopologySidebar(
                  channelId !== null && messageId !== null
                    ? {
                        channelId,
                        messageId,
                        receipt: activeReceipt,
                        turnStatus:
                          turnStatus === 'running' || turnStatus === 'failed'
                            ? turnStatus
                            : 'completed',
                        isolationMode: isolationMode ?? 'local',
                        startedAt: startedAt ?? null,
                      }
                    : null,
                );
                onClose();
              }}
            >
              <PanelRight size={14} strokeWidth={1.6} />
              <span>固定到右侧边栏</span>
            </Button>
          ) : null}
        </div>
      }
    >
      <DelegationFlowPanel
        mode={mode}
        variant="theater"
        group={resolvedGroup}
        rosterAgents={props.rosterAgents ?? storeRoster}
        doctorReport={props.doctorReport ?? storeDoctor}
        driversModels={props.driversModels ?? storeModels}
        dryRunPrompt={localPrompt}
        onChangeDryRunPrompt={setLocalPrompt}
        dryRunning={props.dryRunning ?? localRunning}
        dryRunReceipt={mode === 'studio' ? (props.dryRunReceipt ?? localReceipt) : null}
        dryRunSeq={props.dryRunSeq ?? localSeq}
        onDryRun={mode === 'studio' ? handleDryRun : undefined}
        previewRuleId={props.previewRuleId ?? null}
        previewRuleSeq={props.previewRuleSeq ?? 0}
        initialReceipt={initialReceipt}
        entryNodeId={mode === 'conversation' ? 'e_chat' : 'e_dry'}
        {...(turnStatus !== undefined ? { turnStatus } : {})}
        {...(isolationMode !== undefined ? { isolationMode } : {})}
        {...(startedAt !== undefined ? { startedAt } : {})}
        canvasMode={canvasMode}
        onCanvasModeChange={setCanvasMode}
        defaultInspectorOpen
        hideCanvasModeToggle
      />
    </Modal>
  );
}
