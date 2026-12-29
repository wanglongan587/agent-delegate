import type { AdapterId } from '@agent-delegate/contracts';
import { Inbox } from 'lucide-react';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Badge, Button, EngineBrandIcon } from '../../shared/ui/index.js';
import { DelegationInspector, type InspectorTarget } from './DelegationInspector.js';
import { resolveEdgeAnchorSides } from './topology-geometry.js';
import {
  type ActivePathAnim,
  type HoverFocus,
  renderTopologySvg,
  stepFlowAnimation,
} from './topology-svg-renderer.js';
import {
  computeFocusNodeSet,
  computeLineage,
  getEffectiveNodeStates,
  remapEdgesForView,
} from './trace-graph-ops.js';
import {
  BASE_FLOW_EDGES,
  type DelegationTraceFrame,
  FLOW_LANES,
  type FlowCanvasMode,
  type FlowNodeSpec,
  type FlowNodeView,
} from './trace-types.js';

export type { InspectorTarget };

interface TopologyStageProps {
  readonly frame: DelegationTraceFrame;
  readonly nodesMap: Readonly<Record<string, FlowNodeSpec>>;
  readonly canvasMode: FlowCanvasMode;
  readonly nodeView: FlowNodeView;
  readonly reducedMotion: boolean;
  readonly theme: 'dark' | 'light';
  readonly rippleSeq: number;
  readonly inspectorOpen: boolean;
  readonly selectedTarget: InspectorTarget | null;
  readonly hideCanvasModeToggle?: boolean;
  readonly onToggleCanvasMode: () => void;
  readonly onSelectTarget: (target: InspectorTarget) => void;
  readonly onCloseInspector: () => void;
}

const MARKERS = [
  ['verify', 'var(--sig-verify)'],
  ['review', 'var(--sig-review)'],
  ['add', 'var(--sig-add)'],
  ['attend', 'var(--sig-attend-dot)'],
  ['del', 'var(--sig-del)'],
  ['claude', 'var(--engine-claude-bg)'],
  ['antigravity', 'var(--engine-antigravity-bg)'],
  ['opencode', 'var(--engine-opencode-bg)'],
  ['pi', 'var(--engine-pi-bg)'],
  ['blocked', 'var(--edge-blocked)'],
] as const;

const LEGEND = [
  ['verify', '进行中'],
  ['add', '已完成'],
  ['review', '后置复核'],
  ['attend', '需要你'],
  ['del', '失败 / 拦截'],
] as const;

export function TopologyStage(props: TopologyStageProps): ReactElement {
  const {
    frame,
    nodesMap,
    canvasMode,
    nodeView,
    reducedMotion,
    theme,
    rippleSeq,
    inspectorOpen,
    selectedTarget,
    hideCanvasModeToggle = false,
    onToggleCanvasMode,
    onSelectTarget,
    onCloseInspector,
  } = props;
  const rawId = useId();
  const svgPrefix = useMemo(() => `df-${rawId.replace(/[^A-Za-z0-9_-]/g, '')}`, [rawId]);
  const [viewportRef, lanesGridRef, topoSvgRef, gridSvgRef] = [
    useRef<HTMLDivElement | null>(null),
    useRef<HTMLDivElement | null>(null),
    useRef<SVGSVGElement | null>(null),
    useRef<SVGSVGElement | null>(null),
  ];
  const [defsRef, baseRef, activeRef, partRef, labelRef] = [
    useRef<SVGDefsElement | null>(null),
    useRef<SVGGElement | null>(null),
    useRef<SVGGElement | null>(null),
    useRef<SVGGElement | null>(null),
    useRef<SVGGElement | null>(null),
  ];
  const [animPathsRef, flowClockRef, beatRef, lastRippleRef] = [
    useRef<ActivePathAnim[]>([]),
    useRef(0),
    useRef(4),
    useRef(0),
  ];
  const applyBeatRef = useRef<(beat: number, resetPhase?: boolean) => void>(() => {});
  const onSelectTargetRef = useRef(onSelectTarget);
  onSelectTargetRef.current = onSelectTarget;
  const lastSizeRef = useRef<{ vw: number; vh: number; gw: number; gh: number }>({
    vw: -1,
    vh: -1,
    gw: -1,
    gh: -1,
  });
  const [hoverFocus, setHoverFocus] = useState<HoverFocus | null>(null);
  const [resizeTick, setResizeTick] = useState(0);

  const resolvedNodesMap = useMemo(() => {
    if (!frame.roleOverrides) return nodesMap;
    const next: Record<string, FlowNodeSpec> = { ...nodesMap };
    for (const [slot, ov] of Object.entries(frame.roleOverrides)) {
      const base = next[slot];
      if (!base) continue;
      next[slot] = {
        ...base,
        roleId: ov.roleId ?? base.roleId,
        monogram: ov.monogram ?? base.monogram,
        name: ov.name,
        sub: ov.sub ?? base.sub,
        adapterId: ov.adapterId ?? base.adapterId,
        permissionMode: ov.permissionMode ?? base.permissionMode,
      };
    }
    return next;
  }, [nodesMap, frame.roleOverrides]);

  const effectiveNodes = useMemo(
    () => getEffectiveNodeStates(frame, canvasMode, nodeView),
    [frame, canvasMode, nodeView],
  );
  const focusSet = useMemo(
    () => (canvasMode === 'focus' ? computeFocusNodeSet(frame, nodeView) : null),
    [canvasMode, frame, nodeView],
  );
  const isBeatFlow = Boolean(frame.nodeBeats);
  const visibleLaneIds = useMemo(
    () =>
      FLOW_LANES.filter(
        (l) =>
          !(nodeView === 'merged' && l.id === 'engines') &&
          (canvasMode !== 'focus' ||
            focusSet === null ||
            Object.values(resolvedNodesMap).some((n) => n.lane === l.id && focusSet.has(n.id))),
      ).map((l) => l.id),
    [nodeView, canvasMode, focusSet, resolvedNodesMap],
  );
  const showInbox = !focusSet || focusSet.has('inbox') || Boolean(frame.inboxState);

  const activeEdges = useMemo(
    () => remapEdgesForView(frame.edges, frame.nodes, nodeView, false),
    [frame.edges, frame.nodes, nodeView],
  );

  const connectedAnchors = useMemo(() => {
    const set = new Set<string>();
    for (const e of activeEdges) {
      const { fromSide, toSide } = resolveEdgeAnchorSides(e);
      set.add(`${e.from}:${fromSide}`);
      set.add(`${e.to}:${toSide}`);
    }
    return set;
  }, [activeEdges]);

  const lineage = useMemo(() => {
    if (!hoverFocus) return null;
    const res = computeLineage(
      hoverFocus.type === 'edge' && hoverFocus.from && hoverFocus.to
        ? [hoverFocus.from, hoverFocus.to]
        : [hoverFocus.id],
      activeEdges,
    );
    if (hoverFocus.type === 'edge') res.lineageEdgeIds.add(hoverFocus.id);
    if (hoverFocus.type === 'node' && res.lineageEdgeIds.size === 0) {
      for (const e of remapEdgesForView(BASE_FLOW_EDGES, frame.nodes, nodeView, true)) {
        if (e.from === hoverFocus.id || e.to === hoverFocus.id) {
          res.lineageNodes.add(e.from);
          res.lineageNodes.add(e.to);
        }
      }
    }
    return res;
  }, [hoverFocus, activeEdges, frame.nodes, nodeView]);

  const syncFocusOpacity = useCallback(() => {
    if (!baseRef.current || !activeRef.current || !labelRef.current || !partRef.current) return;
    const hit = (el: SVGElement) =>
      Boolean(
        lineage &&
        ((el.dataset['edgeId'] && lineage.lineageEdgeIds.has(el.dataset['edgeId']!)) ||
          (hoverFocus?.type === 'edge' &&
            el.dataset['from'] === hoverFocus.from &&
            el.dataset['to'] === hoverFocus.to)),
      );
    baseRef.current.querySelectorAll<SVGPathElement>('.df-edge-base').forEach((p) => {
      p.style.opacity = !hoverFocus
        ? ''
        : hoverFocus.type === 'node' &&
            (p.dataset['from'] === hoverFocus.id || p.dataset['to'] === hoverFocus.id)
          ? 'var(--edge-base-hover-opacity)'
          : '0.03';
    });
    for (const [root, sel, hi, lo] of [
      [activeRef.current, '.df-edge-group', '1', '0.14'],
      [labelRef.current, '.df-edge-chip', '1', '0.16'],
      [labelRef.current, '.df-edge-leader', '0.65', '0.08'],
      [partRef.current, '.df-edge-particle', '', '0.05'],
    ] as const) {
      root.querySelectorAll<SVGElement>(sel).forEach((el) => {
        el.style.opacity =
          !hoverFocus || el.classList.contains('is-beat-pending') ? '' : hit(el) ? hi : lo;
      });
    }
  }, [hoverFocus, lineage]);

  const updateFlowStep = useCallback((dt: number) => {
    flowClockRef.current += dt * 0.16;
    stepFlowAnimation(animPathsRef.current, flowClockRef.current);
  }, []);

  useLayoutEffect(() => {
    const [vp, grid, svg, defs, baseG, activeG, partG, labelG] = [
      viewportRef.current,
      lanesGridRef.current,
      topoSvgRef.current,
      defsRef.current,
      baseRef.current,
      activeRef.current,
      partRef.current,
      labelRef.current,
    ];
    if (!vp || !grid || !svg || !defs || !baseG || !activeG || !partG || !labelG) return;
    animPathsRef.current = renderTopologySvg({
      vp,
      grid,
      svg,
      gridSvg: gridSvgRef.current,
      defs,
      baseG,
      activeG,
      partG,
      labelG,
      frame,
      effectiveNodes,
      visibleLaneIds,
      canvasMode,
      nodeView,
      reducedMotion,
      theme,
      svgPrefix,
      onHover: setHoverFocus,
      onSelectEdge: (edge) => onSelectTargetRef.current({ type: 'edge', id: edge.id, data: edge }),
    });
    updateFlowStep(0);
  }, [
    frame,
    canvasMode,
    nodeView,
    reducedMotion,
    theme,
    visibleLaneIds,
    effectiveNodes,
    inspectorOpen,
    resizeTick,
    svgPrefix,
    updateFlowStep,
  ]);

  const applyBeat = useCallback(
    (beat: number, resetPhase = false) => {
      beatRef.current = beat;
      viewportRef.current?.querySelectorAll<HTMLElement>('.df-node[data-node-id]').forEach((el) => {
        const b = frame.nodeBeats?.[el.dataset['nodeId'] ?? ''];
        el.classList.toggle('is-beat-pending', isBeatFlow && typeof b === 'number' && b > beat);
      });
      topoSvgRef.current?.querySelectorAll<SVGElement>('[data-beat]').forEach((el) => {
        el.classList.toggle(
          'is-beat-pending',
          isBeatFlow && (Number(el.dataset['beat']) || 1) > beat,
        );
      });
      if (resetPhase && isBeatFlow && !reducedMotion) {
        for (const item of animPathsRef.current) {
          if ((item.edge.beat ?? 1) === beat)
            item.phase = (1 - (flowClockRef.current % 1) + 0.02) % 1;
        }
      }
      syncFocusOpacity();
    },
    [frame.nodeBeats, isBeatFlow, reducedMotion, syncFocusOpacity],
  );
  applyBeatRef.current = applyBeat;

  useEffect(() => {
    const target = Math.max(3, frame.maxBeat);
    if (!isBeatFlow || reducedMotion || rippleSeq === 0) {
      lastRippleRef.current = rippleSeq;
      applyBeatRef.current(target);
      return;
    }
    if (rippleSeq === lastRippleRef.current) {
      applyBeatRef.current(target);
      return;
    }
    lastRippleRef.current = rippleSeq;
    applyBeatRef.current(1, true);
    const sched: [number, number][] = [
      [2, 260],
      [3, 520],
      ...(target >= 4 ? ([[4, 820]] as [number, number][]) : []),
    ];
    const timers = sched.map(([b, ms]) => setTimeout(() => applyBeatRef.current(b, true), ms));
    return () => {
      timers.forEach(clearTimeout);
    };
  }, [isBeatFlow, frame.maxBeat, reducedMotion, rippleSeq]);

  useEffect(() => {
    applyBeat(beatRef.current);
  }, [applyBeat, resizeTick]);

  useEffect(() => {
    if (reducedMotion || typeof globalThis.requestAnimationFrame !== 'function') return;
    let [rafId, lastTs] = [0, 0];
    const tick = (ts: number) => {
      if (!lastTs) lastTs = ts;
      updateFlowStep(Math.min(0.06, (ts - lastTs) / 1000));
      lastTs = ts;
      rafId = globalThis.requestAnimationFrame(tick);
    };
    rafId = globalThis.requestAnimationFrame(tick);
    return () => globalThis.cancelAnimationFrame(rafId);
  }, [reducedMotion, updateFlowStep]);

  useEffect(() => {
    if (!viewportRef.current || !lanesGridRef.current) return;
    let raf = 0;
    const sched = () => {
      if (raf) globalThis.cancelAnimationFrame(raf);
      raf = globalThis.requestAnimationFrame(() => {
        const vp = viewportRef.current;
        const grid = lanesGridRef.current;
        if (!vp || !grid) return;
        const next = {
          vw: Math.round(vp.clientWidth),
          vh: Math.round(vp.clientHeight),
          gw: Math.round(grid.offsetWidth),
          gh: Math.round(grid.offsetHeight),
        };
        const prev = lastSizeRef.current;
        if (
          Math.abs(next.vw - prev.vw) < 1 &&
          Math.abs(next.vh - prev.vh) < 1 &&
          Math.abs(next.gw - prev.gw) < 1 &&
          Math.abs(next.gh - prev.gh) < 1
        )
          return;
        lastSizeRef.current = next;
        setResizeTick((t) => t + 1);
      });
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sched) : null;
    ro?.observe(viewportRef.current);
    ro?.observe(lanesGridRef.current);
    const dialogHost = viewportRef.current.closest('.modal-dialog, .drawer-slide');
    const onTransitionEnd = (ev: Event) => {
      const prop = (ev as TransitionEvent).propertyName;
      if (prop === 'transform' || prop === 'width' || prop === 'max-width') {
        setResizeTick((t) => t + 1);
      }
    };
    dialogHost?.addEventListener('transitionend', onTransitionEnd);
    globalThis.window?.addEventListener('resize', sched);
    return () => {
      if (raf) globalThis.cancelAnimationFrame(raf);
      ro?.disconnect();
      dialogHost?.removeEventListener('transitionend', onTransitionEnd);
      globalThis.window?.removeEventListener('resize', sched);
    };
  }, []);

  const narrationMeta =
    hoverFocus?.type === 'node' && resolvedNodesMap[hoverFocus.id]
      ? `节点：${resolvedNodesMap[hoverFocus.id]!.name}（点击查看详情）`
      : hoverFocus?.type === 'edge'
        ? `步骤：${resolvedNodesMap[hoverFocus.from ?? '']?.name ?? hoverFocus.from ?? ''} → ${resolvedNodesMap[hoverFocus.to ?? '']?.name ?? hoverFocus.to ?? ''}${hoverFocus.label ? ` · ${hoverFocus.label}` : ''}`
        : frame.meta || '点击任意节点或连线可查看详情';

  return (
    <>
      <div className={`df-stage-workspace${inspectorOpen ? ' has-inspector' : ''}`}>
        <div
          ref={viewportRef}
          className="df-canvas"
          data-testid="delegation-flow-canvas"
          data-view={nodeView}
          data-canvas-mode={canvasMode}
          data-visible-lanes={String(visibleLaneIds.length)}
          data-has-active={
            Object.keys(effectiveNodes).length > 0 || Boolean(frame.inboxState) ? 'true' : 'false'
          }
          data-focus={hoverFocus !== null ? 'true' : 'false'}
        >
          <svg ref={gridSvgRef} className="df-grid-svg" aria-hidden="true">
            <defs>
              <pattern
                id={`${svgPrefix}-dots`}
                width="22"
                height="22"
                patternUnits="userSpaceOnUse"
              >
                <circle cx="2" cy="2" r="1" fill="var(--stage-grid-dot)" />
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill={`url(#${svgPrefix}-dots)`} />
          </svg>
          <div className="df-canvas-topbar">
            {!hideCanvasModeToggle ? (
              <div className="df-rail-hint">
                <span className="df-mode-dot" aria-hidden="true" />
                <span>{canvasMode === 'focus' ? '仅看命中链路' : '完整路由总览'}</span>
                <button
                  type="button"
                  className="df-mode-quick-btn"
                  data-act="df-toggle-canvas-mode"
                  onClick={onToggleCanvasMode}
                >
                  {canvasMode === 'focus' ? '查看完整路由' : '仅看命中'}
                </button>
              </div>
            ) : (
              <span />
            )}
            <div className="df-rail-hint df-rail-hint--legend" aria-label="状态图例">
              {LEGEND.map(([k, lbl]) => (
                <span key={k} className="df-legend-item">
                  <span className={`df-swatch df-swatch--${k}`} />
                  {lbl}
                </span>
              ))}
            </div>
          </div>
          <svg ref={topoSvgRef} className="df-topo-svg" aria-label="委派链路流向图">
            <defs ref={defsRef}>
              <filter id={`${svgPrefix}-beamGlow`} x="-30%" y="-30%" width="160%" height="160%">
                <feGaussianBlur stdDeviation="3.4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <filter id={`${svgPrefix}-orbGlow`} x="-80%" y="-80%" width="260%" height="260%">
                <feGaussianBlur stdDeviation="4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              {MARKERS.map(([k, f]) => (
                <marker
                  key={k}
                  id={`${svgPrefix}-arrow-${k}`}
                  markerUnits="userSpaceOnUse"
                  viewBox="0 0 10 10"
                  refX="4"
                  refY="5"
                  markerWidth="10"
                  markerHeight="10"
                  orient="auto-start-reverse"
                >
                  <path d="M1 2 9 5 1 8 2.8 5Z" fill={f} />
                </marker>
              ))}
            </defs>
            <g ref={baseRef} />
            <g ref={activeRef} />
            <g ref={partRef} />
            <g ref={labelRef} />
          </svg>
          <div ref={lanesGridRef} className="df-lanes-grid">
            {FLOW_LANES.map((lane) => {
              const laneNodes = Object.values(resolvedNodesMap).filter((n) => n.lane === lane.id);
              const isEmpty =
                canvasMode === 'focus' &&
                focusSet !== null &&
                !laneNodes.some((n) => focusSet.has(n.id));
              return (
                <div
                  key={lane.id}
                  className={`df-lane${isEmpty ? ' is-lane-empty' : ''}`}
                  data-lane={lane.id}
                >
                  <div className="df-lane__head">
                    <span className="df-lane__title">{lane.title}</span>
                    <span className="df-lane__idx">{lane.index}</span>
                  </div>
                  <div className="df-lane__stack">
                    {laneNodes.map((node) => {
                      const [st, isSel, isHidden] = [
                        effectiveNodes[node.id],
                        selectedTarget?.type === 'node' && selectedTarget.id === node.id,
                        focusSet !== null && !focusSet.has(node.id),
                      ];
                      const engOverride = frame.engineOverrides?.[node.id];
                      const displaySub =
                        node.lane === 'engines' && engOverride?.model
                          ? `${engOverride.model}${engOverride.effort ? ` · ${engOverride.effort}` : ''}`
                          : node.sub;
                      const dynTag = engOverride?.manualOverride
                        ? { cls: 'df-tag--override', text: '本轮手选' }
                        : st === 'del'
                          ? { cls: 'df-tag--fault', text: '执行失败' }
                          : st === 'review' && node.id === 'cr'
                            ? { cls: 'df-tag--review', text: '完工复核' }
                            : st === 'blocked' && node.id === 'cr'
                              ? { cls: '', text: '跳过复核' }
                              : st === 'pending' && node.lane === 'delivery'
                                ? {
                                    cls: '',
                                    text: frame.turnStatus === 'running' ? '等待交付' : '预计交付',
                                  }
                                : null;
                      const iconId: AdapterId | undefined =
                        node.adapterId === 'antigravity_ide' ? 'antigravity' : node.adapterId;
                      return (
                        <button
                          key={node.id}
                          type="button"
                          data-node-id={node.id}
                          className={`df-node${st ? ` is-${st}` : ''}${isSel ? ' is-selected' : ''}${!st && !isSel ? ' is-idle-dim' : ''}${isHidden ? ' is-focus-hidden' : ''}${lineage?.lineageNodes.has(node.id) ? ' is-focused' : ''}`}
                          onMouseEnter={() => setHoverFocus({ type: 'node', id: node.id })}
                          onMouseLeave={() => setHoverFocus(null)}
                          onFocus={() => setHoverFocus({ type: 'node', id: node.id })}
                          onBlur={() => setHoverFocus(null)}
                          onClick={() => onSelectTarget({ type: 'node', id: node.id, data: node })}
                        >
                          <span
                            className={`df-node__anchor df-node__anchor--left${connectedAnchors.has(`${node.id}:left`) ? ' is-connected' : ''}`}
                            data-anchor-side="left"
                            aria-hidden="true"
                          />
                          <span
                            className={`df-node__anchor df-node__anchor--right${connectedAnchors.has(`${node.id}:right`) ? ' is-connected' : ''}`}
                            data-anchor-side="right"
                            aria-hidden="true"
                          />
                          <div className="df-node__top">
                            <div className="df-node__ident">
                              {node.lane === 'engines' ? (
                                <EngineBrandIcon adapterId={iconId} size={20} />
                              ) : (
                                <span className="df-monogram">{node.monogram}</span>
                              )}
                              <span className="df-node__name">{node.name}</span>
                            </div>
                          </div>
                          <div className="df-node__sub" title={displaySub}>
                            {displaySub}
                          </div>
                          {dynTag ? (
                            <div className="df-node__meta has-dynamic-badge">
                              <span className={`df-tag ${dynTag.cls}`}>{dynTag.text}</span>
                            </div>
                          ) : null}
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
              <div
                data-node-id="inbox"
                tabIndex={0}
                role="button"
                aria-label="用户收件箱 Inbox 审批节点"
                className={`df-inbox${frame.inboxState ? ` is-${frame.inboxState.tone}` : ' is-idle-dim'}${selectedTarget?.type === 'node' && selectedTarget.id === 'inbox' ? ' is-selected' : ''}${lineage?.lineageNodes.has('inbox') ? ' is-focused' : ''}`}
                onMouseEnter={() => setHoverFocus({ type: 'node', id: 'inbox' })}
                onMouseLeave={() => setHoverFocus(null)}
                onFocus={() => setHoverFocus({ type: 'node', id: 'inbox' })}
                onBlur={() => setHoverFocus(null)}
                onClick={(ev) => {
                  if (!(ev.target as HTMLElement).closest('button'))
                    onSelectTarget({ type: 'node', id: 'inbox', data: resolvedNodesMap['inbox']! });
                }}
                onKeyDown={(ev) => {
                  if (
                    (ev.key === 'Enter' || ev.key === ' ') &&
                    !(ev.target as HTMLElement).closest('button')
                  ) {
                    ev.preventDefault();
                    onSelectTarget({ type: 'node', id: 'inbox', data: resolvedNodesMap['inbox']! });
                  }
                }}
              >
                <span
                  className={`df-node__anchor df-node__anchor--left${connectedAnchors.has('inbox:left') ? ' is-connected' : ''}`}
                  data-anchor-side="left"
                  aria-hidden="true"
                />
                <span
                  className={`df-node__anchor df-node__anchor--right${connectedAnchors.has('inbox:right') ? ' is-connected' : ''}`}
                  data-anchor-side="right"
                  aria-hidden="true"
                />
                <div className="df-inbox__info">
                  <span className="df-inbox__badge" aria-hidden="true">
                    <Inbox size={17} strokeWidth={1.6} />
                  </span>
                  <div>
                    <div className="df-inbox__title">
                      <span>用户收件箱 Inbox</span>
                      <Badge
                        variant={
                          frame.inboxState?.tone === 'add'
                            ? 'success'
                            : frame.inboxState?.tone === 'del'
                              ? 'danger'
                              : 'warning'
                        }
                      >
                        {frame.inboxState?.pill ?? '待命'}
                      </Badge>
                    </div>
                    <div className="df-inbox__sub">
                      {frame.inboxState?.sub ?? '仅在计划审批、越界权限拦截或最终验收时唤醒你。'}
                    </div>
                  </div>
                </div>
                {frame.inboxState?.actions?.length ? (
                  <div className="df-inbox__actions">
                    {frame.inboxState.actions.map((a) => (
                      <Button key={a.id} size="sm" variant={a.variant}>
                        {a.label}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {inspectorOpen ? (
          <DelegationInspector
            frame={frame}
            nodesMap={resolvedNodesMap}
            selectedTarget={selectedTarget}
            onClose={onCloseInspector}
          />
        ) : null}
      </div>
      <div className="df-narration" aria-live="polite">
        <div className="df-narration__main">
          <span className={`df-narration__badge is-${frame.tone}`}>{frame.badge}</span>
          <span className="df-narration__text">{frame.narration}</span>
        </div>
        <div className="df-narration__meta" title={narrationMeta}>
          {narrationMeta}
        </div>
      </div>
    </>
  );
}
