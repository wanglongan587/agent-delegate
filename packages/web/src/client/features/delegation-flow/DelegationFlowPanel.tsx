import type {
  DoctorReport,
  DriversModelsResponse,
  RosterAgent,
  TaskRoutingGroup,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import { Maximize2, PanelRight, Play } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { prefersReducedMotion } from '../../shared/lib/motion.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button, SegmentedTabs } from '../../shared/ui/index.js';
import { type InspectorTarget, TopologyStage } from './TopologyStage.js';
import {
  buildDelegationTraceFrameFromReceipt,
  buildDelegationTraceFrameFromRule,
  buildIdleGroupOverviewFrame,
} from './trace-model.js';
import {
  type DelegationTraceFrame,
  FLOW_DRY_RUN_SAMPLES,
  type FlowCanvasMode,
  hydrateFlowNodes,
  type TurnTraceStatus,
} from './trace-types.js';

interface DelegationFlowPanelProps {
  readonly mode?: 'studio' | 'conversation';
  readonly group: TaskRoutingGroup | null;
  readonly rosterAgents: readonly RosterAgent[];
  readonly doctorReport: DoctorReport | null;
  readonly driversModels: DriversModelsResponse | null;
  readonly dryRunPrompt?: string;
  readonly onChangeDryRunPrompt?: (prompt: string) => void;
  readonly dryRunning?: boolean;
  readonly dryRunReceipt?: TaskRoutingReceipt | null;
  readonly dryRunSeq?: number;
  readonly onDryRun?: (prompt: string) => Promise<void> | void;
  readonly previewRuleId?: string | null;
  readonly previewRuleSeq?: number;
  readonly onOpenTheater?: () => void;
  readonly variant?: 'embedded' | 'theater';
  readonly entryNodeId?: 'e_dry' | 'e_chat';
  readonly initialReceipt?: TaskRoutingReceipt | null;
  readonly turnStatus?: TurnTraceStatus;
  readonly isolationMode?: 'local' | 'worktree';
  readonly startedAt?: string | null;
  readonly canvasMode?: FlowCanvasMode;
  readonly onCanvasModeChange?: (mode: FlowCanvasMode) => void;
  readonly defaultInspectorOpen?: boolean;
  readonly hideCanvasModeToggle?: boolean;
}

export function DelegationFlowPanel(props: DelegationFlowPanelProps): ReactElement {
  const {
    mode = props.initialReceipt ? 'conversation' : 'studio',
    group,
    rosterAgents,
    doctorReport,
    driversModels,
    dryRunPrompt = '',
    onChangeDryRunPrompt,
    dryRunning = false,
    dryRunReceipt = null,
    dryRunSeq = 0,
    onDryRun,
    previewRuleId = null,
    previewRuleSeq = 0,
    onOpenTheater,
    variant = 'embedded',
    entryNodeId = mode === 'conversation' ? 'e_chat' : 'e_dry',
    initialReceipt = null,
    turnStatus,
    isolationMode,
    startedAt,
    canvasMode: ctrlMode,
    onCanvasModeChange,
    defaultInspectorOpen = mode === 'conversation',
    hideCanvasModeToggle = variant === 'theater' || mode === 'studio',
  } = props;

  const storeTheme = useAppStore((s) => s.theme);
  const reducedMotion = useMemo(() => prefersReducedMotion(), []);
  const initialPreviewRule = mode === 'studio' && previewRuleId !== null && previewRuleSeq > 0;
  const [innerMode, setInnerMode] = useState<FlowCanvasMode>(
    mode === 'conversation' || initialReceipt || dryRunReceipt || initialPreviewRule
      ? 'focus'
      : 'overview',
  );
  const [manualOverview, setManualOverview] = useState(false);
  const [sourceMode, setSourceMode] = useState<'overview' | 'dryrun' | 'rule_preview'>(
    initialPreviewRule ? 'rule_preview' : initialReceipt || dryRunReceipt ? 'dryrun' : 'overview',
  );
  const [rippleSeq, setRippleSeq] = useState(0);
  const [inspectorOpen, setInspectorOpen] = useState(defaultInspectorOpen);
  const [selectedTarget, setSelectedTarget] = useState<InspectorTarget | null>(null);

  const canvasMode = ctrlMode ?? innerMode;
  const setCanvasMode = useCallback(
    (next: FlowCanvasMode, manual = false) => {
      if (manual && sourceMode !== 'overview') setManualOverview(next === 'overview');
      if (onCanvasModeChange) onCanvasModeChange(next);
      else setInnerMode(next);
    },
    [onCanvasModeChange, sourceMode],
  );
  const startRipple = useCallback(() => setRippleSeq((n) => n + 1), []);

  const nodesMap = useMemo(
    () => hydrateFlowNodes(rosterAgents, group, doctorReport, driversModels),
    [rosterAgents, group, doctorReport, driversModels],
  );
  const activeReceipt = dryRunReceipt ?? initialReceipt;

  const [prevDrySeq, prevRuleSeq] = [useRef(dryRunSeq), useRef(previewRuleSeq)];
  useEffect(() => {
    if (dryRunSeq !== prevDrySeq.current && dryRunReceipt !== null) {
      prevDrySeq.current = dryRunSeq;
      setSourceMode('dryrun');
      if (!manualOverview) setCanvasMode('focus');
      startRipple();
    }
  }, [dryRunSeq, dryRunReceipt, manualOverview, setCanvasMode, startRipple]);

  useEffect(() => {
    if (previewRuleSeq !== prevRuleSeq.current && previewRuleId !== null) {
      prevRuleSeq.current = previewRuleSeq;
      setSourceMode('rule_preview');
      if (!manualOverview) setCanvasMode('focus');
      const rule = group?.rules?.find((r) => r.id === previewRuleId);
      if (rule) {
        setSelectedTarget({ type: 'rule', id: rule.id, data: rule });
        startRipple();
      }
    }
  }, [previewRuleSeq, previewRuleId, group, manualOverview, setCanvasMode, startRipple]);

  const frame: DelegationTraceFrame = useMemo(() => {
    if (mode === 'studio' && sourceMode === 'rule_preview' && previewRuleId && group) {
      const idx = group.rules.findIndex((r) => r.id === previewRuleId);
      if (idx >= 0) {
        return buildDelegationTraceFrameFromRule(group.rules[idx]!, idx, { group, rosterAgents });
      }
    }
    if (activeReceipt !== null) {
      return buildDelegationTraceFrameFromReceipt(activeReceipt, {
        group,
        rosterAgents,
        prompt: dryRunPrompt,
        entryNodeId,
        ...(turnStatus !== undefined ? { turnStatus } : {}),
        ...(isolationMode !== undefined ? { isolationMode } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
      });
    }
    return buildIdleGroupOverviewFrame(group, rosterAgents);
  }, [
    mode,
    sourceMode,
    previewRuleId,
    group,
    rosterAgents,
    activeReceipt,
    dryRunPrompt,
    entryNodeId,
    turnStatus,
    isolationMode,
    startedAt,
  ]);

  const handleSelectTarget = useCallback((t: InspectorTarget) => {
    setSelectedTarget(t);
    setInspectorOpen(true);
  }, []);
  const handleCloseInspector = useCallback(() => setInspectorOpen(false), []);
  const triggerDryRun = (promptText?: string) => {
    const p = (promptText ?? dryRunPrompt).trim() || FLOW_DRY_RUN_SAMPLES[1].prompt;
    onChangeDryRunPrompt?.(p);
    setSourceMode('dryrun');
    if (!manualOverview) setCanvasMode('focus');
    void onDryRun?.(p);
  };

  return (
    <section
      className={`df-root df-card${variant === 'theater' ? ' df-card--theater' : ''}`}
      data-testid="delegation-flow-panel"
      data-flow-mode={mode}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      aria-label={mode === 'conversation' ? '本轮委派拓扑画布' : '路由组委派拓扑预览'}
    >
      {variant === 'embedded' && mode === 'studio' ? (
        <div className="df-toolbar">
          <div className="df-toolbar__left">
            <strong className="df-toolbar__title">委派路由拓扑预览</strong>
            <span className="df-toolbar__sub">输入任务试算派工，或点击下方规则行查看实际走向</span>
          </div>
          <div className="df-toolbar__right">
            <SegmentedTabs<FlowCanvasMode>
              size="sm"
              ariaLabel="拓扑视图范围"
              value={canvasMode}
              items={[
                { value: 'focus', label: '仅看命中' },
                { value: 'overview', label: '完整拓扑' },
              ]}
              onChange={(m) => setCanvasMode(m, true)}
            />
            <Button
              size="sm"
              variant="ghost"
              data-act="df-toggle-inspector"
              onClick={() => setInspectorOpen((v) => !v)}
            >
              <PanelRight size={14} strokeWidth={1.6} />
              <span>{inspectorOpen ? '收起详情' : '查看详情'}</span>
            </Button>
            {onOpenTheater ? (
              <Button
                size="sm"
                variant="secondary"
                data-act="df-open-theater"
                onClick={onOpenTheater}
              >
                <Maximize2 size={14} strokeWidth={1.6} />
                <span>放大查看</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {mode === 'studio' && onDryRun !== undefined ? (
        <div className="df-dryrun-bar">
          <div className="df-dryrun-row">
            <div className="df-dryrun-input-wrap">
              <input
                type="text"
                className="input df-dryrun-input"
                aria-label="拓扑试算派工输入框"
                placeholder="输入一条任务描述，测试当前路由组会派给谁…"
                value={dryRunPrompt}
                onChange={(e) => onChangeDryRunPrompt?.(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    triggerDryRun();
                  }
                }}
              />
              <Button
                size="sm"
                variant="primary"
                loading={dryRunning}
                data-act="df-dry-run-submit"
                onClick={() => triggerDryRun()}
              >
                <Play size={13} strokeWidth={1.7} />
                <span>试算派工</span>
              </Button>
            </div>
          </div>
          <div className="df-samples" aria-label="快捷试算样例">
            <span className="df-samples__label">快捷样例：</span>
            {FLOW_DRY_RUN_SAMPLES.map((s) => (
              <button
                key={s.label}
                type="button"
                className="df-sample-chip"
                title={s.prompt}
                onClick={() => triggerDryRun(s.prompt)}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <TopologyStage
        frame={frame}
        nodesMap={nodesMap}
        canvasMode={canvasMode}
        nodeView="split"
        reducedMotion={reducedMotion}
        theme={storeTheme}
        rippleSeq={rippleSeq}
        inspectorOpen={inspectorOpen}
        selectedTarget={selectedTarget}
        hideCanvasModeToggle={hideCanvasModeToggle}
        onToggleCanvasMode={() =>
          setCanvasMode(canvasMode === 'focus' ? 'overview' : 'focus', true)
        }
        onSelectTarget={handleSelectTarget}
        onCloseInspector={handleCloseInspector}
      />
    </section>
  );
}
