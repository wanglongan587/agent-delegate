import type { DoctorReport, DriversModelsResponse, RosterAgent, TaskRoutingGroup, TaskRoutingReceipt } from '@agent-delegate/contracts';
import { ChevronLeft, ChevronRight, Maximize2, PanelRight, Pause, Play, RotateCcw, Sparkles } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { prefersReducedMotion } from '../../shared/lib/motion.js';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button, SegmentedTabs } from '../../shared/ui/index.js';
import { buildDelegationScenarios } from './scenarios.js';
import { type InspectorTarget, TopologyStage } from './TopologyStage.js';
import { buildDelegationTraceFrameFromReceipt, buildDelegationTraceFrameFromRule, type DelegationTraceFrame, type DelegationTraceLogEntry, type FaultSimulationFlags, FLOW_DRY_RUN_SAMPLES, type FlowCanvasMode, type FlowNodeView, hydrateFlowNodes } from './trace-model.js';

interface DelegationFlowPanelProps {
  readonly group: TaskRoutingGroup | null; readonly rosterAgents: readonly RosterAgent[]; readonly doctorReport: DoctorReport | null; readonly driversModels: DriversModelsResponse | null;
  readonly dryRunPrompt: string; readonly onChangeDryRunPrompt: (prompt: string) => void; readonly dryRunning: boolean; readonly dryRunReceipt: TaskRoutingReceipt | null;
  readonly dryRunSeq?: number; readonly onDryRun: (prompt: string) => Promise<void> | void; readonly previewRuleId?: string | null; readonly previewRuleSeq?: number;
  readonly onSelectRule?: (ruleId: string | null) => void; readonly onOpenTheater?: () => void; readonly variant?: 'embedded' | 'theater'; readonly entryNodeId?: 'e_dry' | 'e_chat';
  readonly initialReceipt?: TaskRoutingReceipt | null; readonly canvasMode?: FlowCanvasMode; readonly onCanvasModeChange?: (mode: FlowCanvasMode) => void;
  readonly nodeView?: FlowNodeView; readonly onNodeViewChange?: (view: FlowNodeView) => void; readonly reducedMotion?: boolean; readonly defaultInspectorOpen?: boolean;
}

export function DelegationFlowPanel(props: DelegationFlowPanelProps): ReactElement {
  const { group, rosterAgents, doctorReport, driversModels, dryRunPrompt, onChangeDryRunPrompt, dryRunning, dryRunReceipt, dryRunSeq = 0, onDryRun, previewRuleId = null, previewRuleSeq = 0, onSelectRule, onOpenTheater, variant = 'embedded', entryNodeId = 'e_dry', initialReceipt = null, canvasMode: ctrlMode, onCanvasModeChange, nodeView: ctrlView, onNodeViewChange, reducedMotion: ctrlRm, defaultInspectorOpen = false } = props;
  const storeTheme = useAppStore((s) => s.theme);
  const [innerMode, setInnerMode] = useState<FlowCanvasMode>(initialReceipt ? 'focus' : 'overview');
  const [innerView, setInnerView] = useState<FlowNodeView>('split');
  const [innerRm, setInnerRm] = useState<boolean>(() => prefersReducedMotion());
  const [manualOverview, setManualOverview] = useState(false);
  const [sourceMode, setSourceMode] = useState<'scenario' | 'dryrun' | 'rule_preview'>(initialReceipt ? 'dryrun' : 'scenario');
  const [scenarioId, setScenarioId] = useState('s1');
  const [subMode1, setSubMode1] = useState<'cli' | 'ide'>('cli');
  const [permDecision5, setPermDecision5] = useState<'allow' | 'denied'>('allow');
  const [frameIndex, setFrameIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<0.5 | 1 | 2>(1);
  const [faults, setFaults] = useState<FaultSimulationFlags>({ claudeRateLimited: false, agyQuotaBlocked: false });
  const [rippleSeq, setRippleSeq] = useState(0);
  const [inspectorOpen, setInspectorOpen] = useState(defaultInspectorOpen);
  const [selectedTarget, setSelectedTarget] = useState<InspectorTarget | null>(null);
  const [traceLog, setTraceLog] = useState<readonly DelegationTraceLogEntry[]>([]);

  const [canvasMode, nodeView, reducedMotion] = [ctrlMode ?? innerMode, ctrlView ?? innerView, ctrlRm ?? innerRm];
  const setCanvasMode = useCallback((next: FlowCanvasMode, manual = false) => { if (manual && sourceMode !== 'scenario') setManualOverview(next === 'overview'); if (onCanvasModeChange) onCanvasModeChange(next); else setInnerMode(next); }, [onCanvasModeChange, sourceMode]);
  const setNodeView = useCallback((next: FlowNodeView) => (onNodeViewChange ? onNodeViewChange(next) : setInnerView(next)), [onNodeViewChange]);
  const startRipple = useCallback(() => setRippleSeq((n) => n + 1), []);

  const nodesMap = useMemo(() => hydrateFlowNodes(rosterAgents, group, doctorReport, driversModels), [rosterAgents, group, doctorReport, driversModels]);
  const scenarios = useMemo(() => buildDelegationScenarios(subMode1, permDecision5), [subMode1, permDecision5]);
  const activeScenario = useMemo(() => scenarios.find((s) => s.id === scenarioId) ?? scenarios[0]!, [scenarios, scenarioId]);
  const activeReceipt = dryRunReceipt ?? initialReceipt;

  const [prevDrySeq, prevRuleSeq] = [useRef(dryRunSeq), useRef(previewRuleSeq)];
  useEffect(() => {
    if (dryRunSeq !== prevDrySeq.current && dryRunReceipt !== null) {
      prevDrySeq.current = dryRunSeq; setSourceMode('dryrun'); setPlaying(false);
      if (!manualOverview) setCanvasMode('focus');
      startRipple();
    }
  }, [dryRunSeq, dryRunReceipt, manualOverview, setCanvasMode, startRipple]);

  useEffect(() => {
    if (previewRuleSeq !== prevRuleSeq.current && previewRuleId !== null) {
      prevRuleSeq.current = previewRuleSeq; setSourceMode('rule_preview'); setPlaying(false);
      if (!manualOverview) setCanvasMode('focus');
      const rule = group?.rules?.find((r) => r.id === previewRuleId);
      if (rule) { setSelectedTarget({ type: 'rule', id: rule.id, data: rule }); startRipple(); }
    }
  }, [previewRuleSeq, previewRuleId, group, manualOverview, setCanvasMode, startRipple]);

  useEffect(() => {
    if (!playing || sourceMode !== 'scenario') return;
    const id = setInterval(() => setFrameIndex((i) => (i + 1) % activeScenario.frames.length), Math.max(1200, Math.round(3600 / speed)));
    return () => clearInterval(id);
  }, [playing, sourceMode, speed, activeScenario.frames.length]);

  const frame: DelegationTraceFrame = useMemo(() => {
    if (sourceMode === 'rule_preview' && previewRuleId && group) {
      const idx = group.rules.findIndex((r) => r.id === previewRuleId);
      if (idx >= 0) return buildDelegationTraceFrameFromRule(group.rules[idx]!, idx, { group, rosterAgents, faults });
    }
    if (sourceMode === 'dryrun' && activeReceipt) return buildDelegationTraceFrameFromReceipt(activeReceipt, { group, rosterAgents, faults, prompt: dryRunPrompt, entryNodeId: dryRunReceipt ? entryNodeId : (initialReceipt ? 'e_chat' : entryNodeId) });
    const idx = Math.max(0, Math.min(frameIndex, activeScenario.frames.length - 1));
    const def = activeScenario.frames[idx]!;
    return { source: 'scenario', badge: `第 ${idx + 1} / ${activeScenario.frames.length} 拍 · ${def.title}`, tone: def.tone, narration: def.narration, meta: def.meta, nodes: def.nodes, globalFaultNodes: { ...(faults.claudeRateLimited ? { eng_cl: 'blocked' } : {}), ...(faults.agyQuotaBlocked ? { eng_ag: 'blocked' } : {}) }, nodeBeats: null, maxBeat: 4, edges: def.edges, receipt: def.receipt ?? activeScenario.frames[0]?.receipt ?? null, inboxState: def.inboxState ?? null, matchedRuleId: null };
  }, [sourceMode, previewRuleId, group, rosterAgents, faults, activeReceipt, dryRunPrompt, dryRunReceipt, entryNodeId, initialReceipt, frameIndex, activeScenario]);

  useEffect(() => {
    const evs = frame.edges.filter((e) => e.event);
    if (evs.length === 0) return;
    const d = new Date();
    const ts = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    setTraceLog((prev) => [...evs.map((e) => ({ ts, type: e.event!, summary: `${e.from} → ${e.to}${e.detail || e.label ? ` · ${e.detail ?? e.label}` : ''}` })), ...prev].slice(0, 12));
  }, [frame]);

  const triggerDryRun = (promptText?: string) => { const p = (promptText ?? dryRunPrompt).trim() || FLOW_DRY_RUN_SAMPLES[1].prompt; onChangeDryRunPrompt(p); setSourceMode('dryrun'); setPlaying(false); if (!manualOverview) setCanvasMode('focus'); void onDryRun(p); };
  const jumpScenario = (nextIdx: number) => { setSourceMode('scenario'); setCanvasMode('overview'); setFrameIndex(nextIdx); };
  const handleInboxAction = (id: string) => { if (id === 'allow_once') { setPermDecision5('allow'); setFrameIndex(3); } else if (id === 'deny_perm') { setPermDecision5('denied'); setFrameIndex(3); setPlaying(false); } else if (id === 'reset_perm') { setPermDecision5('allow'); setFrameIndex(2); } else if (id === 'approve_plan') setFrameIndex(3); else if (id === 'confirm_handoff') setFrameIndex(5); };

  return (
    <section className={`df-root df-card${variant === 'theater' ? ' df-card--theater' : ''}`} data-testid="delegation-flow-panel" data-reduced-motion={reducedMotion ? 'true' : 'false'} aria-label="委派机制交互拓扑画布">
      {variant === 'embedded' ? (
        <div className="df-toolbar">
          <div className="df-toolbar__left"><strong className="df-toolbar__title">委派机制交互拓扑</strong><span className="df-toolbar__sub">6 大真实委派剧本 · 实时联动当前路由组与试算派工</span></div>
          <div className="df-toolbar__right">
            <SegmentedTabs<FlowCanvasMode> size="sm" ariaLabel="画布密度模式" value={canvasMode} items={[{ value: 'focus', label: '专注链路' }, { value: 'overview', label: '全景拓扑' }]} onChange={(m) => setCanvasMode(m, true)} />
            <SegmentedTabs<FlowNodeView> size="sm" ariaLabel="节点视图模式" value={nodeView} items={[{ value: 'split', label: '角色分列' }, { value: 'merged', label: '角色合卡' }]} onChange={setNodeView} />
            <Button size="sm" variant="ghost" data-act="df-reduced-motion" aria-pressed={reducedMotion} onClick={() => setInnerRm((v) => !v)}><Sparkles size={13} strokeWidth={1.6} /><span>减弱动效</span></Button>
            <Button size="sm" variant="ghost" data-act="df-toggle-inspector" onClick={() => setInspectorOpen((v) => !v)}><PanelRight size={14} strokeWidth={1.6} /><span>{inspectorOpen ? '收起检视器' : '检视器'}</span></Button>
            {onOpenTheater ? <Button size="sm" variant="secondary" data-act="df-open-theater" onClick={onOpenTheater}><Maximize2 size={14} strokeWidth={1.6} /><span>剧场弹窗</span></Button> : null}
          </div>
        </div>
      ) : null}
      <div className="df-scenario-bar">
        <div className="df-scenario-tabs" role="tablist" aria-label="委派机制剧本">
          {scenarios.map((sc) => <button key={sc.id} type="button" role="tab" data-scenario-id={sc.id} className="df-scenario-pill" aria-selected={sourceMode === 'scenario' && scenarioId === sc.id} onClick={() => { setSourceMode('scenario'); setScenarioId(sc.id); setFrameIndex(0); setManualOverview(false); setCanvasMode('overview'); if (sc.id === 's5') setPermDecision5('allow'); onSelectRule?.(null); }}><span className="df-scenario-pill__num">{sc.num}</span><span>{sc.shortTitle}</span></button>)}
        </div>
        <div className="df-subbar">
          <div className="df-playback">
            <Button size="sm" variant="primary" data-act="df-play-pause" onClick={() => { if (sourceMode !== 'scenario') { setSourceMode('scenario'); setCanvasMode('overview'); setPlaying(true); } else setPlaying((p) => !p); }}>{playing && sourceMode === 'scenario' ? <Pause size={13} strokeWidth={1.7} /> : <Play size={13} strokeWidth={1.7} />}<span>{playing && sourceMode === 'scenario' ? '暂停' : '播放'}</span></Button>
            <Button size="sm" variant="ghost" aria-label="上一拍" onClick={() => jumpScenario((frameIndex - 1 + activeScenario.frames.length) % activeScenario.frames.length)}><ChevronLeft size={14} strokeWidth={1.7} /></Button>
            <div className="df-frame-dots" role="group" aria-label="剧本帧进度">{activeScenario.frames.map((f, i) => <button key={`${activeScenario.id}-${i}`} type="button" title={f.title} className={`df-frame-dot${sourceMode === 'scenario' && i < frameIndex ? ' is-done' : ''}${sourceMode === 'scenario' && i === frameIndex ? ' is-current' : ''}`} onClick={() => jumpScenario(i)}>{i + 1}</button>)}</div>
            <Button size="sm" variant="ghost" aria-label="下一拍" onClick={() => jumpScenario((frameIndex + 1) % activeScenario.frames.length)}><ChevronRight size={14} strokeWidth={1.7} /></Button>
            <Button size="sm" variant="ghost" aria-label="重播剧本" onClick={() => { if (scenarioId === 's5') setPermDecision5('allow'); jumpScenario(0); }}><RotateCcw size={13} strokeWidth={1.7} /></Button>
            <SegmentedTabs<'0.5' | '1' | '2'> size="sm" ariaLabel="播放倍速" value={String(speed) as '0.5' | '1' | '2'} items={[{ value: '0.5', label: '0.5×' }, { value: '1', label: '1×' }, { value: '2', label: '2×' }]} onChange={(v) => setSpeed(Number(v) as 0.5 | 1 | 2)} />
          </div>
          {sourceMode === 'scenario' && scenarioId === 's1' ? <div className="df-submode"><span className="df-submode__label">执行分支：</span><SegmentedTabs<'cli' | 'ide'> size="sm" ariaLabel="剧本一执行目标分支" value={subMode1} items={[{ value: 'cli', label: 'Antigravity CLI + CR 复核' }, { value: 'ide', label: 'Antigravity IDE 伴生移交' }]} onChange={(v) => { setSubMode1(v); setFrameIndex(0); }} /></div> : null}
        </div>
      </div>
      <div className="df-dryrun-bar">
        <div className="df-dryrun-row">
          <div className="df-dryrun-input-wrap">
            <input type="text" className="input df-dryrun-input" aria-label="拓扑试算派工输入框" placeholder="输入任务文案触发真实 POST /api/routing-groups/dry-run 试算并驱动拓扑流向…" value={dryRunPrompt} onChange={(e) => onChangeDryRunPrompt(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) triggerDryRun(); }} />
            <Button size="sm" variant="primary" loading={dryRunning} data-act="df-dry-run-submit" onClick={() => triggerDryRun()}><Play size={13} strokeWidth={1.7} /><span>试算派工</span></Button>
            <Button size="sm" variant="secondary" data-act="df-replay-ripple" onClick={() => (sourceMode === 'scenario' ? triggerDryRun() : startRipple())}><RotateCcw size={13} strokeWidth={1.6} /><span>重播流向</span></Button>
          </div>
          <div className="df-faults" role="group" aria-label="前端限流与额度模拟开关">
            {([['claudeRateLimited', 'df-fault-claude', '模拟 Claude 限流冷却', FLOW_DRY_RUN_SAMPLES[4].prompt], ['agyQuotaBlocked', 'df-fault-agy', '模拟 Antigravity 无额度', FLOW_DRY_RUN_SAMPLES[1].prompt]] as const).map(([key, act, label, sample]) => (
              <button key={key} type="button" className="df-fault-btn" data-act={act} aria-pressed={faults[key]} onClick={() => { const next = !faults[key]; setFaults((f) => ({ ...f, [key]: next })); if (next && sourceMode === 'scenario') triggerDryRun(dryRunPrompt.trim() || sample); else if (sourceMode !== 'scenario') startRipple(); }}><span className="df-fault-dot" aria-hidden="true" /><span>{label}</span></button>
            ))}
          </div>
        </div>
        <div className="df-samples" aria-label="快捷试算样例"><span className="df-samples__label">快捷样例：</span>{FLOW_DRY_RUN_SAMPLES.map((s) => <button key={s.label} type="button" className="df-sample-chip" title={s.prompt} onClick={() => triggerDryRun(s.prompt)}>{s.label}</button>)}</div>
      </div>
      <TopologyStage frame={frame} nodesMap={nodesMap} canvasMode={canvasMode} nodeView={nodeView} reducedMotion={reducedMotion} playing={playing} speed={speed} theme={storeTheme} rippleSeq={rippleSeq} inspectorOpen={inspectorOpen} selectedTarget={selectedTarget} traceLog={traceLog} onToggleCanvasMode={() => setCanvasMode(canvasMode === 'focus' ? 'overview' : 'focus', true)} onSelectTarget={(t) => { setSelectedTarget(t); setInspectorOpen(true); }} onCloseInspector={() => setInspectorOpen(false)} onInboxAction={handleInboxAction} />
    </section>
  );
}
