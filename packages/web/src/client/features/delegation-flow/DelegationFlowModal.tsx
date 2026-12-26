import type { DoctorReport, DriversModelsResponse, RosterAgent, TaskRoutingGroup, TaskRoutingReceipt } from '@agent-delegate/contracts';
import { Moon, Sparkles, Sun } from 'lucide-react';
import { type ReactElement, useEffect, useState } from 'react';
import { prefersReducedMotion } from '../../shared/lib/motion.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button, Modal, SegmentedTabs } from '../../shared/ui/index.js';
import { DelegationFlowPanel } from './DelegationFlowPanel.js';
import type { FlowCanvasMode, FlowNodeView } from './trace-model.js';

interface DelegationFlowModalProps {
  readonly open: boolean; readonly onClose: () => void; readonly workspaceId?: string | null; readonly group?: TaskRoutingGroup | null;
  readonly rosterAgents?: readonly RosterAgent[]; readonly doctorReport?: DoctorReport | null; readonly driversModels?: DriversModelsResponse | null;
  readonly initialReceipt?: TaskRoutingReceipt | null; readonly initialPrompt?: string; readonly onDryRun?: (prompt: string) => Promise<void> | void;
  readonly dryRunReceipt?: TaskRoutingReceipt | null; readonly dryRunSeq?: number; readonly dryRunning?: boolean;
}

export function DelegationFlowModal(props: DelegationFlowModalProps): ReactElement | null {
  const { open, onClose, initialReceipt = null, initialPrompt = '' } = props;
  const [theme, setTheme, storeRoster, storeDoctor, storeModels, storeWsId, activeByScope, storeDryRun] = [
    useAppStore((s) => s.theme), useAppStore((s) => s.setTheme), useAppStore((s) => s.rosterAgents), useAppStore((s) => s.doctorReport),
    useAppStore((s) => s.driversModels), useAppStore((s) => s.selectedWorkspaceId), useAppStore((s) => s.activeRoutingGroupByScope), useAppStore((s) => s.dryRunRouting),
  ];
  const [canvasMode, setCanvasMode] = useState<FlowCanvasMode>(initialReceipt ? 'focus' : 'overview');
  const [nodeView, setNodeView] = useState<FlowNodeView>('split');
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => prefersReducedMotion());
  const [localPrompt, setLocalPrompt] = useState(initialPrompt);
  const [localReceipt, setLocalReceipt] = useState<TaskRoutingReceipt | null>(initialReceipt);
  const [localSeq, setLocalSeq] = useState(0);
  const [localRunning, setLocalRunning] = useState(false);

  useEffect(() => {
    if (open) { setCanvasMode(initialReceipt || props.dryRunReceipt ? 'focus' : 'overview'); setLocalPrompt(initialPrompt); setLocalReceipt(initialReceipt); }
  }, [open, initialReceipt, props.dryRunReceipt, initialPrompt]);

  if (!open) return null;
  const wsId = props.workspaceId !== undefined ? props.workspaceId : storeWsId;
  const resolvedGroup = props.group ?? activeByScope[wsId ?? '__global__']?.group ?? activeByScope['__global__']?.group ?? null;
  const handleDryRun = async (prompt: string) => {
    if (props.onDryRun) { await props.onDryRun(prompt); return; }
    setLocalRunning(true);
    try { const res = await storeDryRun({ workspaceId: wsId ?? null, prompt }); setLocalReceipt(res.receipt); setLocalSeq((n) => n + 1); } finally { setLocalRunning(false); }
  };

  return (
    <Modal open={open} onClose={onClose} title="委派拓扑剧场" subtitle="全宽委派交互画布 · 支持视图切换、主题预览与宽屏停靠检视器" maxWidth={1420} className="df-theater-modal" headerActions={
      <div className="df-modal-controls">
        <SegmentedTabs<FlowCanvasMode> size="sm" ariaLabel="剧场弹窗画布模式" value={canvasMode} items={[{ value: 'focus', label: '专注链路' }, { value: 'overview', label: '全景拓扑' }]} onChange={setCanvasMode} />
        <SegmentedTabs<FlowNodeView> size="sm" ariaLabel="剧场弹窗节点视图" value={nodeView} items={[{ value: 'split', label: '分列' }, { value: 'merged', label: '合卡' }]} onChange={setNodeView} />
        <Button size="sm" variant="ghost" data-act="df-modal-reduced-motion" aria-pressed={reducedMotion} onClick={() => setReducedMotion((v) => !v)}><Sparkles size={13} strokeWidth={1.6} /><span>减弱动效</span></Button>
        <Button size="sm" variant="ghost" data-act="df-modal-theme-toggle" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={14} strokeWidth={1.6} /> : <Moon size={14} strokeWidth={1.6} />}<span>{theme === 'dark' ? '浅色模式' : '深色模式'}</span></Button>
      </div>
    }>
      <DelegationFlowPanel variant="theater" group={resolvedGroup} rosterAgents={props.rosterAgents ?? storeRoster} doctorReport={props.doctorReport ?? storeDoctor} driversModels={props.driversModels ?? storeModels} dryRunPrompt={localPrompt} onChangeDryRunPrompt={setLocalPrompt} dryRunning={props.dryRunning ?? localRunning} dryRunReceipt={props.dryRunReceipt ?? localReceipt} dryRunSeq={props.dryRunSeq ?? localSeq} onDryRun={handleDryRun} initialReceipt={initialReceipt} entryNodeId={initialReceipt ? 'e_chat' : 'e_dry'} canvasMode={canvasMode} onCanvasModeChange={setCanvasMode} nodeView={nodeView} onNodeViewChange={setNodeView} reducedMotion={reducedMotion} defaultInspectorOpen />
    </Modal>
  );
}
