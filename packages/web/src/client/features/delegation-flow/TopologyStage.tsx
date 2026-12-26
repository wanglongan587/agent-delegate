import type { AdapterId, TaskRoutingRule } from '@agent-delegate/contracts';
import { Inbox, X } from 'lucide-react';
import { Fragment, type ReactElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Badge, Button, EngineBrandIcon } from '../../shared/ui/index.js';
import { collectObstacleRects, computeEdgeGeometry, findBestBadgePlacement, measureLayoutMetrics, toneArrowId, toneColorVar } from './topology-geometry.js';
import { BASE_FLOW_EDGES, computeFocusNodeSet, computeLineage, type DelegationTraceFrame, type DelegationTraceLogEntry, FLOW_LANES, type FlowCanvasMode, type FlowEdgeSpec, type FlowNodeSpec, type FlowNodeView, getEffectiveNodeStates, remapEdgesForView } from './trace-model.js';

export type InspectorTarget = { readonly type: 'node'; readonly id: string; readonly data: FlowNodeSpec } | { readonly type: 'edge'; readonly id: string; readonly data: FlowEdgeSpec } | { readonly type: 'rule'; readonly id: string; readonly data: TaskRoutingRule };
interface HoverFocus { readonly type: 'node' | 'edge'; readonly id: string; readonly from?: string; readonly to?: string; readonly label?: string; }
interface ActivePathAnim {
  readonly edge: FlowEdgeSpec; readonly pathEl: SVGPathElement; readonly beamEl: SVGPathElement | null; readonly gradEl: SVGLinearGradientElement | null;
  readonly totalLen: number; readonly tailLen: number; readonly particles: readonly { readonly halo: SVGCircleElement; readonly core: SVGCircleElement; readonly phaseOffset: number; readonly isReview: boolean }[]; phase: number;
}
interface TopologyStageProps {
  readonly frame: DelegationTraceFrame; readonly nodesMap: Readonly<Record<string, FlowNodeSpec>>; readonly canvasMode: FlowCanvasMode; readonly nodeView: FlowNodeView;
  readonly reducedMotion: boolean; readonly playing: boolean; readonly speed: number; readonly theme: 'dark' | 'light'; readonly rippleSeq: number;
  readonly inspectorOpen: boolean; readonly selectedTarget: InspectorTarget | null; readonly traceLog: readonly DelegationTraceLogEntry[];
  readonly onToggleCanvasMode: () => void; readonly onSelectTarget: (target: InspectorTarget) => void; readonly onCloseInspector: () => void; readonly onInboxAction: (actionId: string) => void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const MARKERS = [['verify', 'var(--sig-verify)'], ['review', 'var(--sig-review)'], ['add', 'var(--sig-add)'], ['attend', 'var(--sig-attend-dot)'], ['del', 'var(--sig-del)'], ['claude', 'var(--engine-claude-bg)'], ['antigravity', 'var(--engine-antigravity-bg)'], ['opencode', 'var(--engine-opencode-bg)'], ['pi', 'var(--engine-pi-bg)'], ['blocked', 'var(--edge-blocked)']] as const;
const LEGEND = [['verify', '委派'], ['review', '后置复核'], ['add', '汇流 / 放行'], ['attend', '需要你'], ['del', '拦截 / 打回']] as const;
const mkSvg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string>): SVGElementTagNameMap[K] => { const el = document.createElementNS(SVG_NS, tag); if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };

export function TopologyStage(props: TopologyStageProps): ReactElement {
  const { frame, nodesMap, canvasMode, nodeView, reducedMotion, playing, speed, theme, rippleSeq, inspectorOpen, selectedTarget, traceLog, onToggleCanvasMode, onSelectTarget, onCloseInspector, onInboxAction } = props;
  const rawId = useId();
  const svgPrefix = useMemo(() => `df-${rawId.replace(/[^A-Za-z0-9_-]/g, '')}`, [rawId]);
  const [viewportRef, lanesGridRef, topoSvgRef, gridSvgRef] = [useRef<HTMLDivElement | null>(null), useRef<HTMLDivElement | null>(null), useRef<SVGSVGElement | null>(null), useRef<SVGSVGElement | null>(null)];
  const [defsRef, baseRef, activeRef, partRef, labelRef] = [useRef<SVGDefsElement | null>(null), useRef<SVGGElement | null>(null), useRef<SVGGElement | null>(null), useRef<SVGGElement | null>(null), useRef<SVGGElement | null>(null)];
  const [animPathsRef, flowClockRef, beatRef, lastRippleRef] = [useRef<ActivePathAnim[]>([]), useRef(0), useRef(4), useRef(0)];
  const [hoverFocus, setHoverFocus] = useState<HoverFocus | null>(null);
  const [resizeTick, setResizeTick] = useState(0);

  const effectiveNodes = useMemo(() => getEffectiveNodeStates(frame, canvasMode, nodeView), [frame, canvasMode, nodeView]);
  const focusSet = useMemo(() => (canvasMode === 'focus' ? computeFocusNodeSet(frame, nodeView) : null), [canvasMode, frame, nodeView]);
  const isBeatFlow = Boolean(frame.nodeBeats);
  const visibleLaneIds = useMemo(() => FLOW_LANES.filter((l) => !(nodeView === 'merged' && l.id === 'engines') && (canvasMode !== 'focus' || focusSet === null || Object.values(nodesMap).some((n) => n.lane === l.id && focusSet.has(n.id)))).map((l) => l.id), [nodeView, canvasMode, focusSet, nodesMap]);
  const showInbox = !focusSet || focusSet.has('inbox') || Boolean(frame.inboxState);

  const lineage = useMemo(() => {
    if (!hoverFocus) return null;
    const allActive = remapEdgesForView(frame.edges, frame.nodes, nodeView, false);
    const res = computeLineage(hoverFocus.type === 'edge' && hoverFocus.from && hoverFocus.to ? [hoverFocus.from, hoverFocus.to] : [hoverFocus.id], allActive);
    if (hoverFocus.type === 'edge') res.lineageEdgeIds.add(hoverFocus.id);
    if (hoverFocus.type === 'node' && res.lineageEdgeIds.size === 0) for (const e of remapEdgesForView(BASE_FLOW_EDGES, frame.nodes, nodeView, true)) if (e.from === hoverFocus.id || e.to === hoverFocus.id) { res.lineageNodes.add(e.from); res.lineageNodes.add(e.to); }
    return res;
  }, [hoverFocus, frame, nodeView]);

  const syncFocusOpacity = useCallback(() => {
    if (!baseRef.current || !activeRef.current || !labelRef.current || !partRef.current) return;
    const hit = (el: SVGElement) => Boolean(lineage && ((el.dataset['edgeId'] && lineage.lineageEdgeIds.has(el.dataset['edgeId']!)) || (hoverFocus?.type === 'edge' && el.dataset['from'] === hoverFocus.from && el.dataset['to'] === hoverFocus.to)));
    baseRef.current.querySelectorAll<SVGPathElement>('.df-edge-base').forEach((p) => { p.style.opacity = !hoverFocus ? '' : (hoverFocus.type === 'node' && (p.dataset['from'] === hoverFocus.id || p.dataset['to'] === hoverFocus.id) ? 'var(--edge-base-hover-opacity)' : '0.03'); });
    for (const [root, sel, hi, lo] of [[activeRef.current, '.df-edge-group', '1', '0.14'], [labelRef.current, '.df-edge-chip', '1', '0.16'], [labelRef.current, '.df-edge-leader', '0.65', '0.08'], [partRef.current, '.df-edge-particle', '', '0.05']] as const) {
      root.querySelectorAll<SVGElement>(sel).forEach((el) => { el.style.opacity = !hoverFocus || el.classList.contains('is-beat-pending') ? '' : (hit(el) ? hi : lo); });
    }
  }, [hoverFocus, lineage]);

  const updateFlowStep = useCallback((dt: number) => {
    flowClockRef.current += dt * (playing ? 0.42 : 0.16) * speed;
    for (const item of animPathsRef.current) {
      if (item.totalLen <= 0 || typeof item.pathEl.getPointAtLength !== 'function') continue;
      const t = (flowClockRef.current + item.phase) % 1;
      if (item.beamEl) {
        const [head, tail] = [t * item.totalLen, Math.max(0, t * item.totalLen - item.tailLen)];
        item.beamEl.setAttribute('stroke-dashoffset', (item.totalLen - tail).toFixed(1));
        if (item.gradEl) {
          const [pT, pH] = [item.pathEl.getPointAtLength(tail), item.pathEl.getPointAtLength(head)];
          if (Math.hypot(pH.x - pT.x, pH.y - pT.y) >= 1) { item.gradEl.setAttribute('x1', pT.x.toFixed(1)); item.gradEl.setAttribute('y1', pT.y.toFixed(1)); item.gradEl.setAttribute('x2', pH.x.toFixed(1)); item.gradEl.setAttribute('y2', pH.y.toFixed(1)); }
        }
      }
      for (const p of item.particles) {
        const ptT = (t + p.phaseOffset) % 1;
        const pt = item.pathEl.getPointAtLength(ptT * item.totalLen);
        const fade = ptT < 0.08 ? ptT / 0.08 : (ptT > 0.92 ? (1 - ptT) / 0.08 : 1);
        p.halo.setAttribute('cx', pt.x.toFixed(1)); p.halo.setAttribute('cy', pt.y.toFixed(1)); p.halo.setAttribute('opacity', ((p.isReview ? 0.24 : 0.4) * fade).toFixed(2));
        p.core.setAttribute('cx', pt.x.toFixed(1)); p.core.setAttribute('cy', pt.y.toFixed(1)); p.core.setAttribute('opacity', ((p.isReview ? 0.78 : 0.95) * fade).toFixed(2));
      }
    }
  }, [playing, speed]);

  useLayoutEffect(() => {
    const [vp, grid, svg, defs, baseG, activeG, partG, labelG] = [viewportRef.current, lanesGridRef.current, topoSvgRef.current, defsRef.current, baseRef.current, activeRef.current, partRef.current, labelRef.current];
    if (!vp || !grid || !svg || !defs || !baseG || !activeG || !partG || !labelG) return;
    const isVert = (vp.clientWidth > 0 ? vp.clientWidth : (typeof globalThis.window !== 'undefined' ? globalThis.window.innerWidth : 1200)) <= 860;
    if (canvasMode === 'focus' && !isVert && visibleLaneIds.length > 0) {
      const wMap: Record<string, [number, number]> = { entry: nodeView === 'merged' ? [150, 0.9] : [144, 0.88], triage: [184, 1.18], roles: nodeView === 'merged' ? [220, 1.32] : [156, 0.96], engines: [168, 1.04], delivery: [168, 1.04] };
      const cap = visibleLaneIds.length <= 2 ? 232 : (visibleLaneIds.length === 3 ? 218 : (visibleLaneIds.length === 4 ? 214 : 0));
      grid.style.gridTemplateColumns = visibleLaneIds.map((id) => { const [m, f] = wMap[id] ?? [164, 1]; return cap > 0 ? `minmax(${m}px, ${Math.round(cap * Math.min(1.16, f))}px)` : `minmax(${m}px, ${f}fr)`; }).join(' ');
    } else grid.style.gridTemplateColumns = '';

    defs.querySelectorAll('[data-dynamic-beam="1"]').forEach((n) => n.remove());
    baseG.replaceChildren(); activeG.replaceChildren(); partG.replaceChildren(); labelG.replaceChildren(); animPathsRef.current = [];
    const metrics = measureLayoutMetrics(vp, grid, svg, gridSvgRef.current);
    svg.style.width = `${metrics.scrollW}px`; svg.style.height = `${metrics.scrollH}px`; svg.setAttribute('viewBox', `0 0 ${metrics.scrollW} ${metrics.scrollH}`);
    if (gridSvgRef.current) { gridSvgRef.current.style.width = `${metrics.scrollW}px`; gridSvgRef.current.style.height = `${metrics.scrollH}px`; }

    const bindEdge = (el: SVGElement, edge: FlowEdgeSpec, richLabel: string, withKey = false) => {
      const payload: HoverFocus = { type: 'edge', id: edge.id, from: edge.from, to: edge.to, label: richLabel };
      el.addEventListener('mouseenter', () => setHoverFocus(payload)); el.addEventListener('mouseleave', () => setHoverFocus(null));
      el.addEventListener('click', () => onSelectTarget({ type: 'edge', id: edge.id, data: edge }));
      if (withKey) { el.addEventListener('focus', () => setHoverFocus(payload)); el.addEventListener('blur', () => setHoverFocus(null)); el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelectTarget({ type: 'edge', id: edge.id, data: edge }); } }); }
    };

    if (canvasMode !== 'focus') for (const e of remapEdgesForView(BASE_FLOW_EDGES, effectiveNodes, nodeView, true)) {
      const g = computeEdgeGeometry(e, vp, grid, metrics, canvasMode, isVert);
      if (g) baseG.appendChild(mkSvg('path', { d: g.d, class: 'df-edge-base', fill: 'none', stroke: 'var(--edge-base-color)', 'stroke-width': '1.4', 'stroke-linecap': 'round', 'data-from': e.from, 'data-to': e.to }));
    }

    const candidates: { edge: FlowEdgeSpec; pathEl: SVGPathElement; totalLen: number; geom: NonNullable<ReturnType<typeof computeEdgeGeometry>>; color: string; kind: 'num' | 'pill'; text: string; richLabel: string; beatAttr: string }[] = [];
    remapEdgesForView(frame.edges, frame.nodes, nodeView, false).forEach((e, idx) => {
      const geom = computeEdgeGeometry(e, vp, grid, metrics, canvasMode, isVert);
      if (!geom) return;
      const [color, isBlocked, isReview, isTrail, beatAttr, richLabel] = [toneColorVar(e.tone), e.tone === 'blocked', e.tone === 'review', e.trail === true, String(e.beat ?? 1), e.detail ?? e.label ?? e.id];
      const group = mkSvg('g', { class: 'df-edge-group', 'data-edge-id': e.id, 'data-from': e.from, 'data-to': e.to, 'data-beat': beatAttr });
      if (!isBlocked && !isTrail) group.appendChild(mkSvg('path', { d: geom.d, class: 'df-edge-glow', fill: 'none', stroke: color, 'stroke-width': isReview ? '4.2' : '5.5', 'stroke-linecap': 'round', opacity: isReview ? '0.14' : 'var(--beam-glow-opacity)', filter: `url(#${svgPrefix}-beamGlow)` }));
      const attrs: Record<string, string> = { d: geom.d, class: 'df-edge-active', fill: 'none', stroke: color, 'stroke-width': isTrail ? '1.7' : (isBlocked || isReview ? '1.8' : '2.35'), 'stroke-linecap': 'round', opacity: isTrail ? '0.45' : (isReview ? '0.78' : '0.94'), 'marker-end': toneArrowId(svgPrefix, e.tone) };
      if (e.style === 'dashed') attrs['stroke-dasharray'] = '7 5'; else if (e.style === 'double-dash') attrs['stroke-dasharray'] = '8 4 2 4';
      const activePath = mkSvg('path', attrs); group.appendChild(activePath);
      const totalLen = typeof activePath.getTotalLength === 'function' ? activePath.getTotalLength() : 0;
      const tailLen = Math.min(76, Math.max(24, totalLen * (isReview ? 0.22 : 0.3)));
      let [beamEl, gradEl] = [null as SVGPathElement | null, null as SVGLinearGradientElement | null];
      const particles: ActivePathAnim['particles'][number][] = [];
      if (!isBlocked && !isTrail && !reducedMotion && totalLen > 12) {
        const gradId = `${svgPrefix}-beam-${idx}`;
        gradEl = mkSvg('linearGradient', { id: gradId, gradientUnits: 'userSpaceOnUse', 'data-dynamic-beam': '1', x1: '0', y1: '0', x2: '10', y2: '0' });
        gradEl.append(mkSvg('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': '0' }), mkSvg('stop', { offset: '62%', 'stop-color': color, 'stop-opacity': isReview ? '0.54' : (theme === 'dark' ? '0.78' : '0.68') }), mkSvg('stop', { offset: '100%', 'stop-color': theme === 'dark' ? '#f8fafc' : color, 'stop-opacity': isReview ? '0.82' : '0.98' }));
        defs.appendChild(gradEl);
        beamEl = mkSvg('path', { d: geom.d, class: 'df-edge-beam', fill: 'none', stroke: `url(#${gradId})`, 'stroke-width': isReview ? '2.2' : '3.0', 'stroke-linecap': 'round', 'stroke-dasharray': `${tailLen.toFixed(1)} ${Math.max(40, totalLen).toFixed(1)}`, filter: `url(#${svgPrefix}-beamGlow)` });
        group.appendChild(beamEl);
        for (let p = 0; p < (isReview ? 1 : 2); p += 1) {
          const halo = mkSvg('circle', { class: 'df-edge-particle', r: isReview ? '4.8' : (p === 0 ? '6.2' : '4.2'), fill: color, opacity: isReview ? '0.28' : (p === 0 ? '0.4' : '0.24'), filter: `url(#${svgPrefix}-orbGlow)`, 'data-from': e.from, 'data-to': e.to, 'data-edge-id': e.id, 'data-beat': beatAttr });
          const core = mkSvg('circle', { class: 'df-edge-particle', r: isReview ? '2.3' : (p === 0 ? '3.0' : '2.0'), fill: theme === 'dark' ? '#f8fafc' : color, opacity: isReview ? '0.82' : (p === 0 ? '0.96' : '0.8'), 'data-from': e.from, 'data-to': e.to, 'data-edge-id': e.id, 'data-beat': beatAttr });
          partG.append(halo, core); particles.push({ halo, core, phaseOffset: p * 0.5, isReview });
        }
      }
      const hit = mkSvg('path', { d: geom.d, class: 'df-edge-hit' }); bindEdge(hit, e, richLabel); group.appendChild(hit); activeG.appendChild(group);
      animPathsRef.current.push({ edge: e, pathEl: activePath, beamEl, gradEl, totalLen, tailLen, particles, phase: (idx * 0.19) % 1 });
      if (e.badgeKind === 'num' && e.stepNum !== undefined) candidates.push({ edge: e, pathEl: activePath, totalLen, geom, color, kind: 'num', text: String(e.stepNum), richLabel, beatAttr });
      else if (e.label) candidates.push({ edge: e, pathEl: activePath, totalLen, geom, color, kind: 'pill', text: reducedMotion && e.stepNum !== undefined && !e.label.startsWith('#') ? `[${e.stepNum}] ${e.label}` : e.label, richLabel, beatAttr });
    });

    const [obstacles, placed] = [collectObstacleRects(vp, new Set(Object.keys(effectiveNodes))), [] as { left: number; right: number; top: number; bottom: number }[]];
    const measureEl = mkSvg('text', { x: '-9999', y: '-9999', opacity: '0', 'font-size': '13', 'font-weight': '500', 'font-family': 'var(--font-sans)' }); labelG.appendChild(measureEl);
    candidates.sort((a, b) => (a.geom.preferTopRail ? 0 : a.geom.preferExactAnchor ? 1 : a.kind === 'pill' ? 2 : 3) - (b.geom.preferTopRail ? 0 : b.geom.preferExactAnchor ? 1 : b.kind === 'pill' ? 2 : 3));
    for (const c of candidates) {
      const isNum = c.kind === 'num';
      const boxW = isNum ? 22 : (() => { measureEl.textContent = c.text; return Math.max(46, Math.ceil(typeof measureEl.getComputedTextLength === 'function' ? measureEl.getComputedTextLength() : c.text.length * 11) + 12); })();
      const boxH = isNum ? 22 : 24;
      const pos = findBestBadgePlacement(c.pathEl, c.totalLen, c.geom, boxW, boxH, obstacles, placed, metrics.scrollW, metrics.visibleH);
      const chipG = mkSvg('g', { class: isNum ? 'df-edge-chip df-edge-chip--num' : 'df-edge-chip', 'data-edge-id': c.edge.id, 'data-from': c.edge.from, 'data-to': c.edge.to, 'data-beat': c.beatAttr, tabindex: '0', role: 'button', 'aria-label': `查看曲线详情：${c.richLabel}` });
      chipG.appendChild(isNum ? mkSvg('circle', { cx: pos.cx.toFixed(1), cy: pos.cy.toFixed(1), r: '11', fill: 'var(--bg-overlay)', stroke: c.color, 'stroke-width': '1.5' }) : mkSvg('rect', { x: (pos.cx - boxW / 2).toFixed(1), y: (pos.cy - boxH / 2).toFixed(1), width: String(boxW), height: String(boxH), rx: '6', fill: 'var(--bg-overlay)', stroke: c.color, 'stroke-width': '1.25' }));
      const txt = mkSvg('text', { x: pos.cx.toFixed(1), y: (pos.cy + 4.5).toFixed(1), 'text-anchor': 'middle', fill: 'var(--text-primary)', 'font-size': '13', 'font-weight': isNum ? '600' : '500', 'font-family': isNum ? 'var(--font-mono)' : 'var(--font-sans)' });
      txt.textContent = c.text; chipG.appendChild(txt);
      if (pos.needsLeader) labelG.appendChild(mkSvg('line', { class: 'df-edge-leader', 'data-edge-id': c.edge.id, 'data-from': c.edge.from, 'data-to': c.edge.to, 'data-beat': c.beatAttr, x1: pos.anchorX.toFixed(1), y1: pos.anchorY.toFixed(1), x2: Math.max(pos.cx - boxW / 2, Math.min(pos.cx + boxW / 2, pos.anchorX)).toFixed(1), y2: Math.max(pos.cy - boxH / 2, Math.min(pos.cy + boxH / 2, pos.anchorY)).toFixed(1), stroke: c.color, 'stroke-width': '1.1', 'stroke-dasharray': '2 3', opacity: '0.58' }));
      bindEdge(chipG, c.edge, c.richLabel, true); labelG.appendChild(chipG);
    }
    measureEl.remove(); updateFlowStep(0);
  }, [frame, canvasMode, nodeView, reducedMotion, theme, visibleLaneIds, effectiveNodes, inspectorOpen, resizeTick, svgPrefix, onSelectTarget, updateFlowStep]);

  const applyBeat = useCallback((beat: number, resetPhase = false) => {
    beatRef.current = beat;
    viewportRef.current?.querySelectorAll<HTMLElement>('.df-node[data-node-id]').forEach((el) => { const b = frame.nodeBeats?.[el.dataset['nodeId'] ?? '']; el.classList.toggle('is-beat-pending', isBeatFlow && typeof b === 'number' && b > beat); });
    topoSvgRef.current?.querySelectorAll<SVGElement>('[data-beat]').forEach((el) => el.classList.toggle('is-beat-pending', isBeatFlow && (Number(el.dataset['beat']) || 1) > beat));
    if (resetPhase && isBeatFlow && !reducedMotion) for (const item of animPathsRef.current) if ((item.edge.beat ?? 1) === beat) item.phase = ((1 - (flowClockRef.current % 1)) + 0.02) % 1;
    syncFocusOpacity();
  }, [frame.nodeBeats, isBeatFlow, reducedMotion, syncFocusOpacity]);

  useEffect(() => {
    const target = Math.max(3, frame.maxBeat);
    if (!isBeatFlow || reducedMotion || rippleSeq === 0) { lastRippleRef.current = rippleSeq; applyBeat(target); return; }
    if (rippleSeq === lastRippleRef.current) { applyBeat(beatRef.current); return; }
    lastRippleRef.current = rippleSeq;
    applyBeat(1, true);
    const sched: [number, number][] = [[2, 300], [3, 620], ...(target >= 4 ? ([[4, 980]] as [number, number][]) : [])];
    const timers = sched.map(([b, ms]) => setTimeout(() => applyBeat(b, true), ms));
    return () => { timers.forEach(clearTimeout); };
  }, [isBeatFlow, frame.maxBeat, reducedMotion, rippleSeq, applyBeat]);

  useEffect(() => { applyBeat(beatRef.current); }, [applyBeat, resizeTick]);

  useEffect(() => {
    if (reducedMotion || typeof globalThis.requestAnimationFrame !== 'function') return;
    let [rafId, lastTs] = [0, 0];
    const tick = (ts: number) => { if (!lastTs) lastTs = ts; updateFlowStep(Math.min(0.06, (ts - lastTs) / 1000)); lastTs = ts; rafId = globalThis.requestAnimationFrame(tick); };
    rafId = globalThis.requestAnimationFrame(tick); return () => globalThis.cancelAnimationFrame(rafId);
  }, [reducedMotion, updateFlowStep]);

  useEffect(() => {
    if (!viewportRef.current || !lanesGridRef.current) return;
    let raf = 0;
    const sched = () => { if (raf) globalThis.cancelAnimationFrame(raf); raf = globalThis.requestAnimationFrame(() => setResizeTick((t) => t + 1)); };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sched) : null;
    ro?.observe(viewportRef.current); ro?.observe(lanesGridRef.current); globalThis.window?.addEventListener('resize', sched);
    return () => { if (raf) globalThis.cancelAnimationFrame(raf); ro?.disconnect(); globalThis.window?.removeEventListener('resize', sched); };
  }, []);

  const narrationMeta = hoverFocus?.type === 'node' && nodesMap[hoverFocus.id] ? `聚焦节点：${nodesMap[hoverFocus.id]!.name}（关联 ${lineage?.lineageNodes.size ?? 1} 个上下游节点 · 点击检视字段）`
    : hoverFocus?.type === 'edge' ? `聚焦连线：${nodesMap[hoverFocus.from ?? '']?.name ?? hoverFocus.from ?? ''} → ${nodesMap[hoverFocus.to ?? '']?.name ?? hoverFocus.to ?? ''}${hoverFocus.label ? ` · ${hoverFocus.label}` : ''}`
    : frame.meta || '悬停节点可聚焦路径 · 点击可查看字段';
  const nodeKv: [string, string, boolean][] = selectedTarget?.type === 'node' ? [['nodeId', selectedTarget.data.id, true], ...(selectedTarget.data.roleId ? [['roleId', selectedTarget.data.roleId, true] as [string, string, boolean]] : []), ...(selectedTarget.data.adapterId ? [['adapterId', selectedTarget.data.adapterId, true] as [string, string, boolean]] : []), ...(selectedTarget.data.permissionMode ? [['permission', selectedTarget.data.permissionMode, true] as [string, string, boolean]] : []), ...(selectedTarget.data.executionTarget ? [['execTarget', selectedTarget.data.executionTarget, true] as [string, string, boolean]] : []), ...Object.entries(selectedTarget.data.details).map(([k, v]) => [k, v, false] as [string, string, boolean])] : [];
  const edgeKv: [string, string, boolean][] = selectedTarget?.type === 'edge' ? [['起点', nodesMap[selectedTarget.data.from]?.name ?? selectedTarget.data.from, false], ['终点', nodesMap[selectedTarget.data.to]?.name ?? selectedTarget.data.to, false], ['说明', selectedTarget.data.detail ?? selectedTarget.data.label ?? '标准委派流向', false], ['轨道', selectedTarget.data.route, true], ['事件', selectedTarget.data.event ?? 'delegation.edge_active', true]] : [];

  return (
    <>
      <div className={`df-stage-workspace${inspectorOpen ? ' has-inspector' : ''}`}>
        <div ref={viewportRef} className="df-canvas" data-testid="delegation-flow-canvas" data-view={nodeView} data-canvas-mode={canvasMode} data-visible-lanes={String(visibleLaneIds.length)} data-has-active={Object.keys(effectiveNodes).length > 0 || Boolean(frame.inboxState) ? 'true' : 'false'} data-focus={hoverFocus !== null ? 'true' : 'false'}>
          <svg ref={gridSvgRef} className="df-grid-svg" aria-hidden="true"><defs><pattern id={`${svgPrefix}-dots`} width="22" height="22" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="var(--stage-grid-dot)" /></pattern></defs><rect width="100%" height="100%" fill={`url(#${svgPrefix}-dots)`} /></svg>
          <div className="df-canvas-topbar">
            <div className="df-rail-hint"><span className="df-mode-dot" aria-hidden="true" /><span>{canvasMode === 'focus' ? '专注链路 · 仅展示命中节点与主干' : '全景拓扑 · 自动图底分离'}</span><button type="button" className="df-mode-quick-btn" data-act="df-toggle-canvas-mode" onClick={onToggleCanvasMode}>{canvasMode === 'focus' ? '切回全景' : '专注链路'}</button></div>
            <div className="df-rail-hint df-rail-hint--legend" aria-label="曲线语义图例">{LEGEND.map(([k, lbl]) => <span key={k} className="df-legend-item"><span className={`df-swatch df-swatch--${k}`} />{lbl}</span>)}</div>
          </div>
          <svg ref={topoSvgRef} className="df-topo-svg" aria-label="委派连线与动态流光层">
            <defs ref={defsRef}>
              <filter id={`${svgPrefix}-beamGlow`} x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3.4" result="blur" /><feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge></filter>
              <filter id={`${svgPrefix}-orbGlow`} x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="4" result="blur" /><feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge></filter>
              {MARKERS.map(([k, f]) => <marker key={k} id={`${svgPrefix}-arrow-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth={k === 'review' || k === 'blocked' ? '6' : '6.5'} markerHeight={k === 'review' || k === 'blocked' ? '6' : '6.5'} orient="auto-start-reverse"><path d="M1 1.5 8.5 5 1 8.5Z" fill={f} /></marker>)}
            </defs>
            <g ref={baseRef} /><g ref={activeRef} /><g ref={partRef} /><g ref={labelRef} />
          </svg>
          <div ref={lanesGridRef} className="df-lanes-grid">
            {FLOW_LANES.map((lane) => {
              const laneNodes = Object.values(nodesMap).filter((n) => n.lane === lane.id);
              const isEmpty = canvasMode === 'focus' && focusSet !== null && !laneNodes.some((n) => focusSet.has(n.id));
              return (
                <div key={lane.id} className={`df-lane${isEmpty ? ' is-lane-empty' : ''}`} data-lane={lane.id}>
                  <div className="df-lane__head"><span className="df-lane__title">{lane.title}</span><span className="df-lane__idx">{lane.index}</span></div>
                  <div className="df-lane__stack">
                    {laneNodes.map((node) => {
                      const [st, isSel, isHidden] = [effectiveNodes[node.id], selectedTarget?.type === 'node' && selectedTarget.id === node.id, focusSet !== null && !focusSet.has(node.id)];
                      const bound = node.lane === 'roles' ? frame.edges.find((e) => e.from === node.id && nodesMap[e.to]?.lane === 'engines' && e.tone !== 'blocked') : undefined;
                      const mAdapter = (bound ? nodesMap[bound.to]?.adapterId : node.adapterId) ?? 'codex';
                      const mLabel = bound?.to === 'eng_ag_ide' ? 'Antigravity IDE' : bound?.to === 'eng_oc' ? 'OpenCode (顺延)' : (node.model ?? mAdapter);
                      const dynTag = st === 'review' && node.id === 'cr' ? { cls: 'df-tag--review', text: '后置复核' } : st === 'blocked' && (node.id === 'eng_cl' || (nodeView === 'merged' && node.id === 'be')) ? { cls: 'df-tag--fault', text: '5m 限流冷却' } : st === 'blocked' && (node.id === 'eng_ag' || (nodeView === 'merged' && node.id === 'fe')) ? { cls: 'df-tag--fault', text: '无额度' } : st === 'blocked' && node.id === 'cr' ? { cls: '', text: '已跳过 CR' } : null;
                      const iconId: AdapterId | undefined = node.adapterId === 'antigravity_ide' ? 'antigravity' : node.adapterId;
                      return (
                        <button key={node.id} type="button" data-node-id={node.id} className={`df-node${st ? ` is-${st}` : ''}${isSel ? ' is-selected' : ''}${!st && !isSel ? ' is-idle-dim' : ''}${isHidden ? ' is-focus-hidden' : ''}${lineage?.lineageNodes.has(node.id) ? ' is-focused' : ''}`} onMouseEnter={() => setHoverFocus({ type: 'node', id: node.id })} onMouseLeave={() => setHoverFocus(null)} onFocus={() => setHoverFocus({ type: 'node', id: node.id })} onBlur={() => setHoverFocus(null)} onClick={() => onSelectTarget({ type: 'node', id: node.id, data: node })}>
                          <div className="df-node__top"><div className="df-node__ident">{node.lane === 'engines' ? <EngineBrandIcon adapterId={iconId} size={20} /> : <span className="df-monogram">{node.monogram}</span>}<span className="df-node__name">{node.name}</span></div><span className="df-status-dot" aria-hidden="true" /></div>
                          <div className="df-node__sub">{node.sub}</div>
                          <div className={`df-node__meta${node.lane === 'roles' ? ' df-node__meta--role' : ''}${dynTag ? ' has-dynamic-badge' : ''}`}>
                            {node.lane === 'roles' && node.adapterId ? <span className="df-tag df-tag--merged-engine"><EngineBrandIcon adapterId={mAdapter === 'antigravity_ide' ? 'antigravity' : mAdapter} size={15} /><span>{mLabel}</span></span> : null}
                            {dynTag ? <span className={`df-tag ${dynTag.cls}`}>{dynTag.text}</span> : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
          {showInbox ? (
            <div className="df-inbox-rail">
              <div data-node-id="inbox" tabIndex={0} role="button" aria-label="用户收件箱 Inbox 审批节点" className={`df-inbox${frame.inboxState ? ` is-${frame.inboxState.tone}` : ' is-idle-dim'}${selectedTarget?.type === 'node' && selectedTarget.id === 'inbox' ? ' is-selected' : ''}${lineage?.lineageNodes.has('inbox') ? ' is-focused' : ''}`} onMouseEnter={() => setHoverFocus({ type: 'node', id: 'inbox' })} onMouseLeave={() => setHoverFocus(null)} onFocus={() => setHoverFocus({ type: 'node', id: 'inbox' })} onBlur={() => setHoverFocus(null)} onClick={(ev) => { if (!(ev.target as HTMLElement).closest('button')) onSelectTarget({ type: 'node', id: 'inbox', data: nodesMap['inbox']! }); }} onKeyDown={(ev) => { if ((ev.key === 'Enter' || ev.key === ' ') && !(ev.target as HTMLElement).closest('button')) { ev.preventDefault(); onSelectTarget({ type: 'node', id: 'inbox', data: nodesMap['inbox']! }); } }}>
                <div className="df-inbox__info">
                  <span className="df-inbox__badge" aria-hidden="true"><Inbox size={17} strokeWidth={1.6} /></span>
                  <div>
                    <div className="df-inbox__title"><span>底部外轨 · 用户收件箱 Inbox</span><Badge variant={frame.inboxState?.tone === 'add' ? 'success' : frame.inboxState?.tone === 'del' ? 'danger' : 'warning'}>{frame.inboxState?.pill ?? '唯一琥珀语义 · 待命'}</Badge></div>
                    <div className="df-inbox__sub">{frame.inboxState?.sub ?? '仅在计划审批门禁、越界权限挂起、需求卡人工确认或最终验收时唤醒你。'}</div>
                  </div>
                </div>
                {frame.inboxState?.actions?.length ? <div className="df-inbox__actions">{frame.inboxState.actions.map((a) => <Button key={a.id} size="sm" variant={a.variant} data-inbox-act={a.id} onClick={() => onInboxAction(a.id)}>{a.label}</Button>)}</div> : null}
              </div>
            </div>
          ) : null}
        </div>
        {inspectorOpen ? (
          <aside className="df-inspector" aria-label="节点与曲线字段检视器">
            <div className="df-inspector__head">
              <h3 className="df-inspector__title">{selectedTarget?.type === 'node' ? selectedTarget.data.name : selectedTarget?.type === 'edge' ? `曲线 · ${selectedTarget.data.detail ?? selectedTarget.data.label ?? selectedTarget.id}` : selectedTarget?.type === 'rule' ? `规则 · ${selectedTarget.data.name}` : '拓扑与回执检视器'}</h3>
              <Button size="sm" variant="ghost" aria-label="关闭检视器" onClick={onCloseInspector}><X size={14} strokeWidth={1.6} /></Button>
            </div>
            <div className="df-inspector__grid">
              {selectedTarget?.type === 'node' || selectedTarget?.type === 'edge' ? (
                <div className="df-inspector__block">
                  <div className="df-inspector__block-title">{selectedTarget.type === 'node' ? '节点领域字段（@agent-delegate/contracts）' : '交互曲线语义'}</div>
                  <div className="df-inspector__kv">
                    {(selectedTarget.type === 'node' ? nodeKv : edgeKv).map(([k, v, mono]) => <Fragment key={k}><span className="df-k">{k}</span><span className={mono ? 'df-v mono' : 'df-v'}>{v}</span></Fragment>)}
                    {selectedTarget.type === 'node' && selectedTarget.data.tags.length > 0 ? <><span className="df-k">能力标签</span><span className="df-v df-tag-wrap">{selectedTarget.data.tags.map((t) => <Badge key={t}>{t}</Badge>)}</span></> : null}
                  </div>
                </div>
              ) : selectedTarget?.type === 'rule' ? (
                <div className="df-inspector__block"><div className="df-inspector__block-title">TaskRoutingRule 草稿配置</div><pre className="df-inspector__code">{JSON.stringify(selectedTarget.data, null, 2)}</pre></div>
              ) : <div className="df-inspector__block"><div className="df-inspector__block-title">使用提示</div><div className="df-inspector__hint">点击画布中任意角色、引擎、Inbox 节点或流动曲线，即可查看完整权限边界、MCP 工具与回执 JSON。</div></div>}
              {frame.receipt ? <div className="df-inspector__block"><div className="df-inspector__block-title">TaskRoutingReceipt JSON 摘要</div><pre className="df-inspector__code">{JSON.stringify(frame.receipt, null, 2)}</pre></div> : null}
              {traceLog.length > 0 ? <div className="df-inspector__block"><div className="df-inspector__block-title">实时事件流预留（delegation-trace）</div><div className="df-trace-list">{traceLog.slice(0, 5).map((item, i) => <div key={`${item.type}-${i}`} className="df-trace-item"><div className="df-trace-item__head"><span>{item.type}</span><span className="muted">{item.ts}</span></div><div className="df-trace-item__body">{item.summary}</div></div>)}</div></div> : null}
            </div>
          </aside>
        ) : null}
      </div>
      <div className="df-narration" aria-live="polite">
        <div className="df-narration__main"><span className={`df-narration__badge is-${frame.tone}`}>{frame.badge}</span><span className="df-narration__text">{frame.narration}</span></div>
        <div className="df-narration__meta">{narrationMeta}</div>
      </div>
    </>
  );
}
