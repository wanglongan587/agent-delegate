import {
  ARROW_TIP_OVERHANG,
  collectObstacleRects,
  computeEdgeGeometry,
  findBestBadgePlacement,
  measureLayoutMetrics,
  toneArrowId,
  toneColorVar,
} from './topology-geometry.js';
import { remapEdgesForView } from './trace-graph-ops.js';
import {
  BASE_FLOW_EDGES,
  type DelegationTraceFrame,
  type FlowCanvasMode,
  type FlowEdgeSpec,
  type FlowNodeView,
  type NodeVisualTone,
} from './trace-types.js';

export interface HoverFocus {
  readonly type: 'node' | 'edge';
  readonly id: string;
  readonly from?: string;
  readonly to?: string;
  readonly label?: string;
}

export interface ActivePathAnim {
  readonly edge: FlowEdgeSpec;
  readonly pathEl: SVGPathElement;
  readonly beamEl: SVGPathElement | null;
  readonly gradEl: SVGLinearGradientElement | null;
  readonly totalLen: number;
  readonly tailLen: number;
  readonly particles: readonly {
    readonly halo: SVGCircleElement;
    readonly core: SVGCircleElement;
    readonly phaseOffset: number;
    readonly isReview: boolean;
  }[];
  phase: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function mkSvg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

export function stepFlowAnimation(animPaths: readonly ActivePathAnim[], clock: number): void {
  for (const item of animPaths) {
    if (item.totalLen <= 0 || typeof item.pathEl.getPointAtLength !== 'function') continue;
    const t = (clock + item.phase) % 1;
    if (item.beamEl) {
      const [head, tail] = [t * item.totalLen, Math.max(0, t * item.totalLen - item.tailLen)];
      item.beamEl.setAttribute('stroke-dashoffset', (item.totalLen - tail).toFixed(1));
      if (item.gradEl) {
        const [pT, pH] = [item.pathEl.getPointAtLength(tail), item.pathEl.getPointAtLength(head)];
        if (Math.hypot(pH.x - pT.x, pH.y - pT.y) >= 1) {
          item.gradEl.setAttribute('x1', pT.x.toFixed(1));
          item.gradEl.setAttribute('y1', pT.y.toFixed(1));
          item.gradEl.setAttribute('x2', pH.x.toFixed(1));
          item.gradEl.setAttribute('y2', pH.y.toFixed(1));
        }
      }
    }
    for (const p of item.particles) {
      const ptT = (t + p.phaseOffset) % 1;
      const pt = item.pathEl.getPointAtLength(ptT * item.totalLen);
      const fade = ptT < 0.08 ? ptT / 0.08 : ptT > 0.92 ? (1 - ptT) / 0.08 : 1;
      p.halo.setAttribute('cx', pt.x.toFixed(1));
      p.halo.setAttribute('cy', pt.y.toFixed(1));
      p.halo.setAttribute('opacity', ((p.isReview ? 0.24 : 0.4) * fade).toFixed(2));
      p.core.setAttribute('cx', pt.x.toFixed(1));
      p.core.setAttribute('cy', pt.y.toFixed(1));
      p.core.setAttribute('opacity', ((p.isReview ? 0.78 : 0.95) * fade).toFixed(2));
    }
  }
}

interface RenderTopologySvgParams {
  readonly vp: HTMLDivElement;
  readonly grid: HTMLDivElement;
  readonly svg: SVGSVGElement;
  readonly gridSvg: SVGSVGElement | null;
  readonly defs: SVGDefsElement;
  readonly baseG: SVGGElement;
  readonly activeG: SVGGElement;
  readonly partG: SVGGElement;
  readonly labelG: SVGGElement;
  readonly frame: DelegationTraceFrame;
  readonly effectiveNodes: Readonly<Record<string, NodeVisualTone>>;
  readonly visibleLaneIds: readonly string[];
  readonly canvasMode: FlowCanvasMode;
  readonly nodeView: FlowNodeView;
  readonly reducedMotion: boolean;
  readonly theme: 'dark' | 'light';
  readonly svgPrefix: string;
  readonly onHover: (hover: HoverFocus | null) => void;
  readonly onSelectEdge: (edge: FlowEdgeSpec) => void;
}

export function renderTopologySvg(params: RenderTopologySvgParams): ActivePathAnim[] {
  const {
    vp,
    grid,
    svg,
    gridSvg,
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
    onHover,
    onSelectEdge,
  } = params;

  const isVert =
    (vp.clientWidth > 0
      ? vp.clientWidth
      : typeof globalThis.window !== 'undefined'
        ? globalThis.window.innerWidth
        : 1200) <= 860;
  if (canvasMode === 'focus' && !isVert && visibleLaneIds.length > 0) {
    const wMap: Record<string, [number, number]> = {
      entry: nodeView === 'merged' ? [142, 0.92] : [138, 0.96],
      triage: [148, 1.02],
      roles: nodeView === 'merged' ? [204, 1.3] : [152, 1.02],
      engines: [152, 1.04],
      delivery: [146, 1.0],
    };
    const cap =
      visibleLaneIds.length <= 2
        ? 232
        : visibleLaneIds.length === 3
          ? 218
          : visibleLaneIds.length === 4
            ? 214
            : 0;
    grid.style.gridTemplateColumns = visibleLaneIds
      .map((id) => {
        const [m, f] = wMap[id] ?? [164, 1];
        return cap > 0
          ? `minmax(${m}px, ${Math.round(cap * Math.min(1.16, f))}px)`
          : `minmax(${m}px, ${f}fr)`;
      })
      .join(' ');
  } else {
    grid.style.gridTemplateColumns = '';
  }

  defs.querySelectorAll('[data-dynamic-beam="1"]').forEach((n) => n.remove());
  baseG.replaceChildren();
  activeG.replaceChildren();
  partG.replaceChildren();
  labelG.replaceChildren();

  const metrics = measureLayoutMetrics(vp, grid, svg, gridSvg);
  svg.style.width = `${metrics.scrollW}px`;
  svg.style.height = `${metrics.scrollH}px`;
  svg.setAttribute('viewBox', `0 0 ${metrics.scrollW} ${metrics.scrollH}`);
  if (gridSvg) {
    gridSvg.style.width = `${metrics.scrollW}px`;
    gridSvg.style.height = `${metrics.scrollH}px`;
  }

  const bindEdge = (el: SVGElement, edge: FlowEdgeSpec, richLabel: string, withKey = false) => {
    const payload: HoverFocus = {
      type: 'edge',
      id: edge.id,
      from: edge.from,
      to: edge.to,
      label: richLabel,
    };
    el.addEventListener('mouseenter', () => onHover(payload));
    el.addEventListener('mouseleave', () => onHover(null));
    el.addEventListener('click', () => onSelectEdge(edge));
    if (withKey) {
      el.addEventListener('focus', () => onHover(payload));
      el.addEventListener('blur', () => onHover(null));
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          onSelectEdge(edge);
        }
      });
    }
  };

  if (canvasMode !== 'focus') {
    for (const e of remapEdgesForView(BASE_FLOW_EDGES, effectiveNodes, nodeView, true)) {
      const g = computeEdgeGeometry(e, vp, grid, metrics, canvasMode, isVert);
      if (g) {
        baseG.appendChild(
          mkSvg('path', {
            d: g.d,
            class: 'df-edge-base',
            fill: 'none',
            stroke: 'var(--edge-base-color)',
            'stroke-width': '1.4',
            'stroke-linecap': 'butt',
            'data-from': e.from,
            'data-to': e.to,
          }),
        );
      }
    }
  }

  const animPaths: ActivePathAnim[] = [];
  const candidates: {
    edge: FlowEdgeSpec;
    pathEl: SVGPathElement;
    totalLen: number;
    geom: NonNullable<ReturnType<typeof computeEdgeGeometry>>;
    color: string;
    kind: 'num' | 'pill';
    text: string;
    richLabel: string;
    beatAttr: string;
  }[] = [];

  remapEdgesForView(frame.edges, frame.nodes, nodeView, false).forEach((e, idx) => {
    const geom = computeEdgeGeometry(e, vp, grid, metrics, canvasMode, isVert, ARROW_TIP_OVERHANG);
    if (!geom) return;
    const [color, isBlocked, isReview, isTrail, beatAttr, richLabel] = [
      toneColorVar(e.tone),
      e.tone === 'blocked',
      e.tone === 'review',
      e.trail === true,
      String(e.beat ?? 1),
      e.detail ?? e.label ?? e.id,
    ];
    const group = mkSvg('g', {
      class: 'df-edge-group',
      'data-edge-id': e.id,
      'data-from': e.from,
      'data-to': e.to,
      'data-beat': beatAttr,
    });
    if (!isBlocked && !isTrail) {
      group.appendChild(
        mkSvg('path', {
          d: geom.d,
          class: 'df-edge-glow',
          fill: 'none',
          stroke: color,
          'stroke-width': isReview ? '4.2' : '5.5',
          'stroke-linecap': 'butt',
          opacity: isReview ? '0.14' : 'var(--beam-glow-opacity)',
          filter: `url(#${svgPrefix}-beamGlow)`,
        }),
      );
    }
    const attrs: Record<string, string> = {
      d: geom.d,
      class: 'df-edge-active',
      fill: 'none',
      stroke: color,
      'stroke-width': isTrail ? '1.7' : isBlocked || isReview ? '1.8' : '2.35',
      'stroke-linecap': 'butt',
      opacity: isTrail ? '0.45' : isReview ? '0.78' : '0.94',
      'marker-end': toneArrowId(svgPrefix, e.tone),
    };
    if (e.style === 'dashed') attrs['stroke-dasharray'] = '7 5';
    else if (e.style === 'double-dash') attrs['stroke-dasharray'] = '8 4 2 4';
    const activePath = mkSvg('path', attrs);
    group.appendChild(activePath);
    const totalLen =
      typeof activePath.getTotalLength === 'function' ? activePath.getTotalLength() : 0;
    const tailLen = Math.min(76, Math.max(24, totalLen * (isReview ? 0.22 : 0.3)));
    let [beamEl, gradEl] = [null as SVGPathElement | null, null as SVGLinearGradientElement | null];
    const particles: ActivePathAnim['particles'][number][] = [];
    if (
      !isBlocked &&
      !isTrail &&
      !reducedMotion &&
      totalLen > 12 &&
      frame.turnStatus !== 'failed'
    ) {
      const gradId = `${svgPrefix}-beam-${idx}`;
      gradEl = mkSvg('linearGradient', {
        id: gradId,
        gradientUnits: 'userSpaceOnUse',
        'data-dynamic-beam': '1',
        x1: '0',
        y1: '0',
        x2: '10',
        y2: '0',
      });
      gradEl.append(
        mkSvg('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': '0' }),
        mkSvg('stop', {
          offset: '62%',
          'stop-color': color,
          'stop-opacity': isReview ? '0.54' : theme === 'dark' ? '0.78' : '0.68',
        }),
        mkSvg('stop', {
          offset: '100%',
          'stop-color': theme === 'dark' ? '#f8fafc' : color,
          'stop-opacity': isReview ? '0.82' : '0.98',
        }),
      );
      defs.appendChild(gradEl);
      beamEl = mkSvg('path', {
        d: geom.d,
        class: 'df-edge-beam',
        fill: 'none',
        stroke: `url(#${gradId})`,
        'stroke-width': isReview ? '2.2' : '3.0',
        'stroke-linecap': 'round',
        'stroke-dasharray': `${tailLen.toFixed(1)} ${Math.max(40, totalLen).toFixed(1)}`,
        filter: `url(#${svgPrefix}-beamGlow)`,
      });
      group.appendChild(beamEl);
      for (let p = 0; p < (isReview ? 1 : 2); p += 1) {
        const halo = mkSvg('circle', {
          class: 'df-edge-particle',
          r: isReview ? '4.8' : p === 0 ? '6.2' : '4.2',
          fill: color,
          opacity: isReview ? '0.28' : p === 0 ? '0.4' : '0.24',
          filter: `url(#${svgPrefix}-orbGlow)`,
          'data-from': e.from,
          'data-to': e.to,
          'data-edge-id': e.id,
          'data-beat': beatAttr,
        });
        const core = mkSvg('circle', {
          class: 'df-edge-particle',
          r: isReview ? '2.3' : p === 0 ? '3.0' : '2.0',
          fill: theme === 'dark' ? '#f8fafc' : color,
          opacity: isReview ? '0.82' : p === 0 ? '0.96' : '0.8',
          'data-from': e.from,
          'data-to': e.to,
          'data-edge-id': e.id,
          'data-beat': beatAttr,
        });
        partG.append(halo, core);
        particles.push({ halo, core, phaseOffset: p * 0.5, isReview });
      }
    }
    const hit = mkSvg('path', { d: geom.d, class: 'df-edge-hit' });
    bindEdge(hit, e, richLabel);
    group.appendChild(hit);
    activeG.appendChild(group);
    animPaths.push({
      edge: e,
      pathEl: activePath,
      beamEl,
      gradEl,
      totalLen,
      tailLen,
      particles,
      phase: (idx * 0.19) % 1,
    });

    if (e.badgeKind === 'num' && e.stepNum !== undefined) {
      candidates.push({
        edge: e,
        pathEl: activePath,
        totalLen,
        geom,
        color,
        kind: 'num',
        text: String(e.stepNum),
        richLabel,
        beatAttr,
      });
    } else if (e.label) {
      const pillText = e.stepNum !== undefined ? `${e.stepNum} · ${e.label}` : e.label;
      candidates.push({
        edge: e,
        pathEl: activePath,
        totalLen,
        geom,
        color,
        kind: 'pill',
        text: pillText,
        richLabel,
        beatAttr,
      });
    }
  });

  const [obstacles, placed] = [
    collectObstacleRects(vp, new Set(Object.keys(effectiveNodes))),
    [] as { left: number; right: number; top: number; bottom: number }[],
  ];
  const measureEl = mkSvg('text', {
    x: '-9999',
    y: '-9999',
    opacity: '0',
    'font-size': '13',
    'font-weight': '500',
    'font-family': 'var(--font-sans)',
  });
  labelG.appendChild(measureEl);
  candidates.sort(
    (a, b) =>
      (a.geom.preferTopRail ? 0 : a.geom.preferExactAnchor ? 1 : a.kind === 'pill' ? 2 : 3) -
      (b.geom.preferTopRail ? 0 : b.geom.preferExactAnchor ? 1 : b.kind === 'pill' ? 2 : 3),
  );
  for (const c of candidates) {
    const isNum = c.kind === 'num';
    const boxW = isNum
      ? 22
      : (() => {
          measureEl.textContent = c.text;
          return Math.max(
            52,
            Math.ceil(
              typeof measureEl.getComputedTextLength === 'function'
                ? measureEl.getComputedTextLength()
                : c.text.length * 10,
            ) + 14,
          );
        })();
    const boxH = isNum ? 22 : 24;
    const pos = findBestBadgePlacement(
      c.pathEl,
      c.totalLen,
      c.geom,
      boxW,
      boxH,
      obstacles,
      placed,
      metrics.scrollW,
      metrics.visibleH,
    );
    const chipG = mkSvg('g', {
      class: isNum ? 'df-edge-chip df-edge-chip--num' : 'df-edge-chip',
      'data-edge-id': c.edge.id,
      'data-from': c.edge.from,
      'data-to': c.edge.to,
      'data-beat': c.beatAttr,
      tabindex: '0',
      role: 'button',
      'aria-label': `查看连线详情：${c.richLabel}`,
    });
    chipG.appendChild(
      isNum
        ? mkSvg('circle', {
            cx: pos.cx.toFixed(1),
            cy: pos.cy.toFixed(1),
            r: '11',
            fill: 'var(--bg-overlay)',
            stroke: c.color,
            'stroke-width': '1.5',
          })
        : mkSvg('rect', {
            x: (pos.cx - boxW / 2).toFixed(1),
            y: (pos.cy - boxH / 2).toFixed(1),
            width: String(boxW),
            height: String(boxH),
            rx: '6',
            fill: 'var(--bg-overlay)',
            stroke: c.color,
            'stroke-width': '1.25',
          }),
    );
    const txt = mkSvg('text', {
      x: pos.cx.toFixed(1),
      y: (pos.cy + 4.5).toFixed(1),
      'text-anchor': 'middle',
      fill: 'var(--text-primary)',
      'font-size': '13',
      'font-weight': isNum ? '600' : '500',
      'font-family': isNum ? 'var(--font-mono)' : 'var(--font-sans)',
    });
    txt.textContent = c.text;
    chipG.appendChild(txt);
    if (pos.needsLeader) {
      labelG.appendChild(
        mkSvg('line', {
          class: 'df-edge-leader',
          'data-edge-id': c.edge.id,
          'data-from': c.edge.from,
          'data-to': c.edge.to,
          'data-beat': c.beatAttr,
          x1: pos.anchorX.toFixed(1),
          y1: pos.anchorY.toFixed(1),
          x2: Math.max(pos.cx - boxW / 2, Math.min(pos.cx + boxW / 2, pos.anchorX)).toFixed(1),
          y2: Math.max(pos.cy - boxH / 2, Math.min(pos.cy + boxH / 2, pos.anchorY)).toFixed(1),
          stroke: c.color,
          'stroke-width': '1.1',
          'stroke-dasharray': '2 3',
          opacity: '0.58',
        }),
      );
    }
    bindEdge(chipG, c.edge, c.richLabel, true);
    labelG.appendChild(chipG);
  }
  measureEl.remove();
  return animPaths;
}
