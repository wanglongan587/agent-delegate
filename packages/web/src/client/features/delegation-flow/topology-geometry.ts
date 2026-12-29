import {
  BASE_FLOW_NODES,
  type EdgeTone,
  type FlowCanvasMode,
  type FlowEdgeSpec,
} from './trace-types.js';

interface RelRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly cx: number;
  readonly cy: number;
  readonly w: number;
  readonly h: number;
}
interface LayoutMetrics {
  readonly scrollW: number;
  readonly scrollH: number;
  readonly visibleH: number;
  readonly lanesBottom: number;
  readonly topRailY: number;
  readonly visibleLanes: readonly { readonly name: string; readonly rect: RelRect }[];
  readonly laneGutters: Readonly<
    Record<
      string,
      {
        readonly leftGutter: number;
        readonly rightGutter: number;
        readonly leftGap: number;
        readonly rightGap: number;
      }
    >
  >;
  readonly col3GapLeft: number;
  readonly col3GapRight: number;
}
interface ComputedEdgeGeom {
  readonly d: string;
  readonly labelT: number;
  readonly preferTopRail?: boolean;
  readonly preferExactAnchor?: boolean;
  readonly railY?: number;
  readonly railStartX?: number;
  readonly railEndX?: number;
  readonly railMidX?: number;
}
interface ObstacleRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly weight: number;
  readonly hard: boolean;
}
interface BadgePlacement {
  readonly cx: number;
  readonly cy: number;
  readonly boxW: number;
  readonly boxH: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly needsLeader: boolean;
}

type AnchorSide = 'left' | 'right';

export const ARROW_TIP_OVERHANG = 5;

export function resolveEdgeAnchorSides(edge: FlowEdgeSpec): {
  readonly fromSide: AnchorSide;
  readonly toSide: AnchorSide;
} {
  if (edge.route === 'col-arc') {
    const side: AnchorSide = edge.arcSide === 'right' ? 'right' : 'left';
    return { fromSide: side, toSide: side };
  }
  if (edge.route === 'self-side' || edge.route === 'bottom-rail') {
    return { fromSide: 'right', toSide: 'right' };
  }
  if (edge.route === 'bottom-return') {
    return { fromSide: 'left', toSide: 'left' };
  }
  return { fromSide: 'right', toSide: 'left' };
}

interface ViewportCoordContext {
  readonly sr: DOMRect;
  readonly sx: number;
  readonly sy: number;
  readonly clientLeft: number;
  readonly clientTop: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

interface NodeAnchors {
  readonly leftX: number;
  readonly leftY: number;
  readonly rightX: number;
  readonly rightY: number;
}

const TONE_VARS: Readonly<Record<EdgeTone, string>> = {
  verify: 'var(--sig-verify)',
  review: 'var(--sig-review)',
  add: 'var(--sig-add)',
  attend: 'var(--sig-attend-dot)',
  del: 'var(--sig-del)',
  claude: 'var(--engine-claude-bg)',
  antigravity: 'var(--engine-antigravity-bg)',
  opencode: 'var(--engine-opencode-bg)',
  pi: 'var(--engine-pi-bg)',
  blocked: 'var(--edge-blocked)',
};
export const toneColorVar = (tone: EdgeTone): string => TONE_VARS[tone];
export const toneArrowId = (svgPrefix: string, tone: EdgeTone): string =>
  `url(#${svgPrefix}-arrow-${tone})`;

function getViewportCoordContext(vp: HTMLElement): ViewportCoordContext {
  const sr = vp.getBoundingClientRect();
  const ow = vp.offsetWidth;
  const oh = vp.offsetHeight;
  const rawScaleX = ow > 0 && sr.width > 0 ? sr.width / ow : 1;
  const rawScaleY = oh > 0 && sr.height > 0 ? sr.height / oh : 1;
  return {
    sr,
    sx: vp.scrollLeft,
    sy: vp.scrollTop,
    clientLeft: vp.clientLeft || 0,
    clientTop: vp.clientTop || 0,
    scaleX: Number.isFinite(rawScaleX) && rawScaleX > 0.05 ? rawScaleX : 1,
    scaleY: Number.isFinite(rawScaleY) && rawScaleY > 0.05 ? rawScaleY : 1,
  };
}

const toRelRect = (dom: Element, ctx: ViewportCoordContext): RelRect => {
  const r = dom.getBoundingClientRect();
  const left = (r.left - ctx.sr.left) / ctx.scaleX - ctx.clientLeft + ctx.sx;
  const right = (r.right - ctx.sr.left) / ctx.scaleX - ctx.clientLeft + ctx.sx;
  const top = (r.top - ctx.sr.top) / ctx.scaleY - ctx.clientTop + ctx.sy;
  const bottom = (r.bottom - ctx.sr.top) / ctx.scaleY - ctx.clientTop + ctx.sy;
  const w = right - left;
  const h = bottom - top;
  return {
    left,
    right,
    top,
    bottom,
    cx: left + w / 2,
    cy: top + h / 2,
    w,
    h,
  };
};

function measureNodeAnchors(
  dom: HTMLElement,
  rect: RelRect,
  ctx: ViewportCoordContext,
): NodeAnchors {
  const leftEl = dom.querySelector<HTMLElement>('[data-anchor-side="left"]');
  const rightEl = dom.querySelector<HTMLElement>('[data-anchor-side="right"]');
  const leftRect = leftEl ? toRelRect(leftEl, ctx) : null;
  const rightRect = rightEl ? toRelRect(rightEl, ctx) : null;
  const useLeft = leftRect !== null && leftRect.w > 0 && leftRect.h > 0;
  const useRight = rightRect !== null && rightRect.w > 0 && rightRect.h > 0;
  return {
    leftX: useLeft ? leftRect.left : rect.left,
    leftY: useLeft ? leftRect.cy : rect.cy,
    rightX: useRight ? rightRect.right : rect.right,
    rightY: useRight ? rightRect.cy : rect.cy,
  };
}

export function measureLayoutMetrics(
  vp: HTMLElement,
  grid: HTMLElement,
  svg: SVGSVGElement,
  gridSvg: SVGSVGElement | null,
): LayoutMetrics {
  svg.style.width = '0px';
  svg.style.height = '0px';
  if (gridSvg) {
    gridSvg.style.width = '0px';
    gridSvg.style.height = '0px';
  }
  const ctx = getViewportCoordContext(vp);
  const [scrollW, scrollH] = [
    Math.max(vp.scrollWidth, vp.clientWidth, 1),
    Math.max(vp.scrollHeight, vp.clientHeight, 1),
  ];
  const visibleLanes = ['entry', 'triage', 'roles', 'engines', 'delivery'].flatMap((name) => {
    const dom = grid.querySelector<HTMLElement>(`.df-lane[data-lane="${name}"]`);
    return dom && dom.offsetParent !== null ? [{ name, rect: toRelRect(dom, ctx) }] : [];
  });
  const laneGutters: Record<
    string,
    { leftGutter: number; rightGutter: number; leftGap: number; rightGap: number }
  > = {};
  visibleLanes.forEach((cur, i) => {
    const [prev, next] = [visibleLanes[i - 1] ?? null, visibleLanes[i + 1] ?? null];
    laneGutters[cur.name] = {
      leftGutter: prev ? (prev.rect.right + cur.rect.left) / 2 : Math.max(10, cur.rect.left - 18),
      rightGutter: next
        ? (cur.rect.right + next.rect.left) / 2
        : Math.min(scrollW - 10, cur.rect.right + 18),
      leftGap: prev ? Math.max(18, cur.rect.left - prev.rect.right) : Math.max(24, cur.rect.left),
      rightGap: next
        ? Math.max(18, next.rect.left - cur.rect.right)
        : Math.max(24, scrollW - cur.rect.right),
    };
  });
  const topbar = vp.querySelector<HTMLElement>('.df-canvas-topbar');
  const firstHead =
    visibleLanes
      .map((l) => grid.querySelector<HTMLElement>(`.df-lane[data-lane="${l.name}"] .df-lane__head`))
      .find((el) => el && el.offsetParent !== null) ?? null;
  const topbarBottom = topbar && topbar.offsetParent !== null ? toRelRect(topbar, ctx).bottom : 42;
  const headTop = firstHead ? toRelRect(firstHead, ctx).top : topbarBottom + 44;
  const topRailY =
    headTop - topbarBottom >= 28 ? (topbarBottom + headTop) / 2 : Math.max(58, headTop - 18);
  return {
    scrollW,
    scrollH,
    visibleH: Math.min(vp.clientHeight || scrollH, scrollH),
    lanesBottom: toRelRect(grid, ctx).bottom,
    topRailY,
    visibleLanes,
    laneGutters,
    col3GapLeft: laneGutters['roles']?.leftGap ?? 28,
    col3GapRight: laneGutters['roles']?.rightGap ?? 28,
  };
}

function roundedOrthPath(
  pts: readonly { readonly x: number; readonly y: number }[],
  radius: number,
): string {
  if (pts.length < 2) return '';
  let d = `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const [p, c, n] = [pts[i - 1]!, pts[i]!, pts[i + 1]!];
    const [d1, d2] = [Math.hypot(c.x - p.x, c.y - p.y), Math.hypot(n.x - c.x, n.y - c.y)];
    if (d1 < 0.5 || d2 < 0.5) continue;
    const r = Math.min(radius, d1 * 0.45, d2 * 0.45);
    d += ` L ${(c.x - ((c.x - p.x) / d1) * r).toFixed(1)} ${(c.y - ((c.y - p.y) / d1) * r).toFixed(1)} Q ${c.x.toFixed(1)} ${c.y.toFixed(1)} ${(c.x + ((n.x - c.x) / d2) * r).toFixed(1)} ${(c.y + ((n.y - c.y) / d2) * r).toFixed(1)}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d} L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
}

const getGutter = (id: string, side: 'left' | 'right', m: LayoutMetrics) =>
  m.laneGutters[BASE_FLOW_NODES[id]?.lane ?? 'roles']?.[
    side === 'left' ? 'leftGutter' : 'rightGutter'
  ] ?? m.scrollW * (side === 'left' ? 0.3 : 0.7);

export function computeEdgeGeometry(
  edge: FlowEdgeSpec,
  vp: HTMLElement,
  grid: HTMLElement,
  m: LayoutMetrics,
  _mode: FlowCanvasMode,
  isVert: boolean,
  endInset = 0,
): ComputedEdgeGeom | null {
  const ctx = getViewportCoordContext(vp);
  const [domA, domB] = [
    vp.querySelector<HTMLElement>(`[data-node-id="${edge.from}"]`),
    vp.querySelector<HTMLElement>(`[data-node-id="${edge.to}"]`),
  ];
  if (!domA || !domB || domA.offsetParent === null || domB.offsetParent === null) return null;
  const [a, b] = [toRelRect(domA, ctx), toRelRect(domB, ctx)];
  const [aAnc, bAnc] = [measureNodeAnchors(domA, a, ctx), measureNodeAnchors(domB, b, ctx)];
  const rowInfo = (id: string, rect: RelRect) => {
    const l = BASE_FLOW_NODES[id]?.lane;
    const el =
      l && l !== 'rail' ? grid.querySelector<HTMLElement>(`.df-lane[data-lane="${l}"]`) : null;
    if (!el)
      return {
        hasAbove: false,
        hasBelow: false,
        gapAboveY: rect.top - 12,
        gapBelowY: rect.bottom + 16,
      };
    let [aboveBot, belowTop] = [-Infinity, Infinity];
    for (const sib of el.querySelectorAll<HTMLElement>('.df-node:not(.is-focus-hidden)')) {
      if (sib.dataset['nodeId'] === id || sib.offsetParent === null) continue;
      const r = toRelRect(sib, ctx);
      if (r.bottom < rect.top - 2 && r.bottom > aboveBot) aboveBot = r.bottom;
      if (r.top > rect.bottom + 2 && r.top < belowTop) belowTop = r.top;
    }
    const hd = el.querySelector<HTMLElement>('.df-lane__head');
    const hBot = hd ? toRelRect(hd, ctx).bottom : rect.top - 12;
    return {
      hasAbove: aboveBot > -Infinity,
      hasBelow: belowTop < Infinity,
      gapAboveY: aboveBot > -Infinity ? (aboveBot + rect.top) / 2 : (hBot + rect.top) / 2,
      gapBelowY: belowTop < Infinity ? (rect.bottom + belowTop) / 2 : rect.bottom + 18,
    };
  };

  if (edge.route === 'top-self') {
    const targetX = aAnc.leftX - endInset;
    const railY = isVert ? Math.max(18, rowInfo(edge.from, a).gapAboveY) : m.topRailY;
    const rG = Math.min(
      m.scrollW - 10,
      Math.max(isVert ? aAnc.rightX + 12 : getGutter(edge.from, 'right', m), aAnc.rightX + 12),
    );
    const lG = Math.max(
      10,
      Math.min(isVert ? targetX - 12 : getGutter(edge.from, 'left', m), targetX - 12),
    );
    return {
      d: roundedOrthPath(
        [
          { x: aAnc.rightX, y: aAnc.rightY },
          { x: rG, y: aAnc.rightY },
          { x: rG, y: railY },
          { x: lG, y: railY },
          { x: lG, y: aAnc.leftY },
          { x: targetX, y: aAnc.leftY },
        ],
        isVert ? 8 : 12,
      ),
      labelT: 0.5,
      preferTopRail: !isVert,
      railY,
      railStartX: rG,
      railEndX: lG,
      railMidX: (rG + lG) / 2,
    };
  }
  if (edge.route === 'self-side') {
    const sIdx = edge.selfIndex ?? 0;
    const gap = (isVert ? 20 : Math.min(28, m.col3GapRight * 0.52)) + sIdx * 8;
    const xEnd = aAnc.rightX + endInset;
    const y = aAnc.rightY;
    const h = 18 + sIdx * 8;
    const xLoop = Math.min(m.scrollW - 10, xEnd + gap);
    return {
      d: `M ${aAnc.rightX.toFixed(1)} ${y.toFixed(1)} C ${(aAnc.rightX + gap * 0.25).toFixed(1)} ${(y - h).toFixed(1)}, ${xLoop.toFixed(1)} ${(y - h).toFixed(1)}, ${xLoop.toFixed(1)} ${y.toFixed(1)} L ${xEnd.toFixed(1)} ${y.toFixed(1)}`,
      labelT: 0.5,
    };
  }
  if (
    edge.route === 'vertical-down' ||
    (!isVert && edge.route === 'forward' && Math.abs(a.cx - b.cx) < 40 && b.top > a.bottom)
  ) {
    if (isVert && Math.abs(a.cy - b.cy) < 24 && b.left > a.right) {
      const rawGap = bAnc.leftX - aAnc.rightX;
      const safeInset = Math.min(endInset, Math.max(0, rawGap - 2));
      const targetX = bAnc.leftX - safeInset;
      const dx = Math.min(12, Math.max(4, (targetX - aAnc.rightX) * 0.45));
      return {
        d: `M ${aAnc.rightX.toFixed(1)} ${aAnc.rightY.toFixed(1)} C ${(aAnc.rightX + dx).toFixed(1)} ${aAnc.rightY.toFixed(1)}, ${(targetX - dx).toFixed(1)} ${bAnc.leftY.toFixed(1)}, ${targetX.toFixed(1)} ${bAnc.leftY.toFixed(1)}`,
        labelT: 0.5,
      };
    }
    const midY = (a.bottom + b.top) / 2;
    const targetX = bAnc.leftX - endInset;
    const rightX = Math.min(
      m.scrollW - 10,
      Math.max(isVert ? aAnc.rightX + 12 : getGutter(edge.from, 'right', m), aAnc.rightX + 12),
    );
    const leftX = Math.max(
      10,
      Math.min(isVert ? targetX - 12 : getGutter(edge.to, 'left', m), targetX - 12),
    );
    return {
      d: roundedOrthPath(
        [
          { x: aAnc.rightX, y: aAnc.rightY },
          { x: rightX, y: aAnc.rightY },
          { x: rightX, y: midY },
          { x: leftX, y: midY },
          { x: leftX, y: bAnc.leftY },
          { x: targetX, y: bAnc.leftY },
        ],
        10,
      ),
      labelT: 0.5,
      preferExactAnchor: true,
    };
  }
  if (edge.route === 'top-rail') {
    const targetX = bAnc.leftX - endInset;
    if (isVert) {
      const rightX = Math.min(m.scrollW - 10, Math.max(aAnc.rightX + 12, m.scrollW - 10));
      const leftX = Math.max(10, Math.min(targetX - 12, 10));
      const railY = Math.max(18, rowInfo(edge.to, b).gapAboveY);
      return {
        d: roundedOrthPath(
          [
            { x: aAnc.rightX, y: aAnc.rightY },
            { x: rightX, y: aAnc.rightY },
            { x: rightX, y: railY },
            { x: leftX, y: railY },
            { x: leftX, y: bAnc.leftY },
            { x: targetX, y: bAnc.leftY },
          ],
          8,
        ),
        labelT: 0.5,
      };
    }
    const railY = m.topRailY + (edge.railOffset ?? 0) * 18;
    const railStartX = Math.min(
      m.scrollW - 10,
      Math.max(getGutter(edge.from, 'right', m), aAnc.rightX + 12),
    );
    const railEndX = Math.max(10, Math.min(getGutter(edge.to, 'left', m), targetX - 12));
    return {
      d: roundedOrthPath(
        [
          { x: aAnc.rightX, y: aAnc.rightY },
          { x: railStartX, y: aAnc.rightY },
          { x: railStartX, y: railY },
          { x: railEndX, y: railY },
          { x: railEndX, y: bAnc.leftY },
          { x: targetX, y: bAnc.leftY },
        ],
        12,
      ),
      labelT: 0.45,
      preferTopRail: true,
      railY,
      railStartX,
      railEndX,
      railMidX: (railStartX + railEndX) / 2,
    };
  }
  if (edge.route === 'bottom-rail' || edge.route === 'bottom-return') {
    const isOut = edge.route === 'bottom-rail';
    if (isOut) {
      const targetX = bAnc.rightX + endInset;
      const corridorY = Math.min(b.top - 14, Math.max(m.lanesBottom + 12, b.top - 18));
      const gX = Math.min(
        m.scrollW - 10,
        Math.max(isVert ? m.scrollW - 10 : getGutter(edge.from, 'right', m), aAnc.rightX + 12),
      );
      const ibTurnX = Math.min(m.scrollW - 10, Math.max(gX, targetX + 14));
      const pts =
        Math.abs(ibTurnX - gX) < 2
          ? [
              { x: aAnc.rightX, y: aAnc.rightY },
              { x: gX, y: aAnc.rightY },
              { x: gX, y: bAnc.rightY },
              { x: targetX, y: bAnc.rightY },
            ]
          : [
              { x: aAnc.rightX, y: aAnc.rightY },
              { x: gX, y: aAnc.rightY },
              { x: gX, y: corridorY },
              { x: ibTurnX, y: corridorY },
              { x: ibTurnX, y: bAnc.rightY },
              { x: targetX, y: bAnc.rightY },
            ];
      return { d: roundedOrthPath(pts, isVert ? 10 : 12), labelT: 0.58 };
    }
    const targetX = bAnc.leftX - endInset;
    const corridorY = Math.min(a.top - 14, Math.max(m.lanesBottom + 12, a.top - 18));
    const ibTurnX = Math.max(10, aAnc.leftX - 14);
    const gX = Math.max(10, Math.min(isVert ? 10 : getGutter(edge.to, 'left', m), targetX - 12));
    const pts =
      Math.abs(ibTurnX - gX) < 2
        ? [
            { x: aAnc.leftX, y: aAnc.leftY },
            { x: gX, y: aAnc.leftY },
            { x: gX, y: bAnc.leftY },
            { x: targetX, y: bAnc.leftY },
          ]
        : [
            { x: aAnc.leftX, y: aAnc.leftY },
            { x: ibTurnX, y: aAnc.leftY },
            { x: ibTurnX, y: corridorY },
            { x: gX, y: corridorY },
            { x: gX, y: bAnc.leftY },
            { x: targetX, y: bAnc.leftY },
          ];
    return { d: roundedOrthPath(pts, isVert ? 10 : 12), labelT: 0.34 };
  }
  if (edge.route === 'col-arc') {
    const side = edge.arcSide === 'right' ? 1 : -1;
    const off = edge.arcOffset ?? 0;
    const x1 = side > 0 ? aAnc.rightX : aAnc.leftX;
    const y1 = side > 0 ? aAnc.rightY : aAnc.leftY;
    const x2Base = side > 0 ? bAnc.rightX : bAnc.leftX;
    const y2 = side > 0 ? bAnc.rightY : bAnc.leftY;
    const x2 = side > 0 ? x2Base + endInset : x2Base - endInset;
    if (isVert) {
      const sameRow = Math.abs(a.cy - b.cy) < 24;
      const laneY = sameRow
        ? Math.max(12, Math.min(a.top, b.top) - 12 - off * 6)
        : (a.bottom + b.top) / 2 + off * 4;
      const startTurnX = side > 0 ? Math.min(m.scrollW - 8, x1 + 8) : Math.max(8, x1 - 8);
      const endTurnX = side > 0 ? Math.min(m.scrollW - 8, x2 + 7) : Math.max(8, x2 - 7);
      return {
        d: roundedOrthPath(
          [
            { x: x1, y: y1 },
            { x: startTurnX, y: y1 },
            { x: startTurnX, y: laneY },
            { x: endTurnX, y: laneY },
            { x: endTurnX, y: y2 },
            { x: x2, y: y2 },
          ],
          6,
        ),
        labelT: 0.5,
      };
    }
    const avail = side > 0 ? m.col3GapRight : m.col3GapLeft;
    const bulge =
      (Math.min(Math.max(avail * 0.34, 14), 22) + off * Math.min(Math.max(avail * 0.24, 10), 16)) *
      side;
    return {
      d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + bulge).toFixed(1)} ${y1.toFixed(1)}, ${(x2 + bulge).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`,
      labelT: off > 0 ? 0.78 : 0.42,
    };
  }
  if (isVert) {
    const targetX = bAnc.leftX - endInset;
    if (Math.abs(a.cy - b.cy) < 24 && b.left > a.right) {
      const rawGap = bAnc.leftX - aAnc.rightX;
      const safeInset = Math.min(endInset, Math.max(0, rawGap - 2));
      const endX = bAnc.leftX - safeInset;
      const dx = Math.min(12, Math.max(4, (endX - aAnc.rightX) * 0.45));
      return {
        d: `M ${aAnc.rightX.toFixed(1)} ${aAnc.rightY.toFixed(1)} C ${(aAnc.rightX + dx).toFixed(1)} ${aAnc.rightY.toFixed(1)}, ${(endX - dx).toFixed(1)} ${bAnc.leftY.toFixed(1)}, ${endX.toFixed(1)} ${bAnc.leftY.toFixed(1)}`,
        labelT: 0.5,
      };
    }
    const [iA, iB] = [rowInfo(edge.from, a), rowInfo(edge.to, b)];
    const rightX = Math.min(m.scrollW - 10, aAnc.rightX + 12);
    const leftX = Math.max(10, targetX - 12);
    const skipRows = iA.hasBelow || iB.hasAbove || b.top - a.bottom > 130;
    const pts = skipRows
      ? [
          { x: aAnc.rightX, y: aAnc.rightY },
          { x: rightX, y: aAnc.rightY },
          { x: rightX, y: iA.gapBelowY },
          { x: m.scrollW - 10, y: iA.gapBelowY },
          { x: m.scrollW - 10, y: iB.gapAboveY },
          { x: leftX, y: iB.gapAboveY },
          { x: leftX, y: bAnc.leftY },
          { x: targetX, y: bAnc.leftY },
        ]
      : [
          { x: aAnc.rightX, y: aAnc.rightY },
          { x: rightX, y: aAnc.rightY },
          { x: rightX, y: (a.bottom + b.top) / 2 },
          { x: leftX, y: (a.bottom + b.top) / 2 },
          { x: leftX, y: bAnc.leftY },
          { x: targetX, y: bAnc.leftY },
        ];
    return { d: roundedOrthPath(pts, 8), labelT: 0.5 };
  }
  const startX = aAnc.rightX;
  const rawGap = bAnc.leftX - startX;
  const safeInset = Math.min(endInset, Math.max(0, rawGap - 2));
  const endX = bAnc.leftX - safeInset;
  const gap = endX - startX;
  if (gap <= 2) {
    const dx = Math.max(12, Math.abs(gap) * 0.4);
    return {
      d: `M ${startX.toFixed(1)} ${aAnc.rightY.toFixed(1)} C ${(startX + dx).toFixed(1)} ${aAnc.rightY.toFixed(1)}, ${(endX - dx).toFixed(1)} ${bAnc.leftY.toFixed(1)}, ${endX.toFixed(1)} ${bAnc.leftY.toFixed(1)}`,
      labelT: edge.labelT ?? 0.5,
    };
  }
  if (Math.abs(bAnc.leftY - aAnc.rightY) < 1) {
    return {
      d: `M ${startX.toFixed(1)} ${aAnc.rightY.toFixed(1)} L ${endX.toFixed(1)} ${bAnc.leftY.toFixed(1)}`,
      labelT: edge.labelT ?? 0.5,
    };
  }
  // Reserve explicit horizontal lead-out/lead-in segments so end markers sit strictly flat (0 deg)
  // and clamp Bezier handles inside [x1, x2] so control points never fold backward.
  const leadOut = Math.min(12, gap * 0.22);
  const leadIn = Math.min(18, gap * 0.34);
  const x1 = startX + leadOut;
  const x2 = endX - leadIn;
  const ctrl = Math.max(0, x2 - x1) * 0.5;
  return {
    d: `M ${startX.toFixed(1)} ${aAnc.rightY.toFixed(1)} L ${x1.toFixed(1)} ${aAnc.rightY.toFixed(1)} C ${(x1 + ctrl).toFixed(1)} ${aAnc.rightY.toFixed(1)}, ${(x2 - ctrl).toFixed(1)} ${bAnc.leftY.toFixed(1)}, ${x2.toFixed(1)} ${bAnc.leftY.toFixed(1)} L ${endX.toFixed(1)} ${bAnc.leftY.toFixed(1)}`,
    labelT: edge.labelT ?? 0.5,
  };
}

export function collectObstacleRects(
  vp: HTMLElement,
  activeIds: ReadonlySet<string>,
): ObstacleRect[] {
  const ctx = getViewportCoordContext(vp);
  const out: ObstacleRect[] = [];
  const push = (el: Element | null, pad: number, weight: number, hard: boolean) => {
    if (!el || (el instanceof HTMLElement && el.offsetParent === null)) return;
    const r = toRelRect(el, ctx);
    out.push({
      left: r.left - pad,
      right: r.right + pad,
      top: r.top - pad,
      bottom: r.bottom + pad,
      weight,
      hard,
    });
  };
  for (const dom of vp.querySelectorAll<HTMLElement>(
    '.df-node:not(.is-focus-hidden), .df-inbox, .df-rail-hint, .df-lane:not(.is-lane-empty) .df-lane__head',
  )) {
    if (dom.offsetParent === null) continue;
    const active = activeIds.has(dom.dataset['nodeId'] ?? '');
    const isHint =
      dom.classList.contains('df-rail-hint') || dom.classList.contains('df-lane__head');
    push(
      dom,
      isHint ? 4 : active ? 2 : 0,
      isHint ? 560 : active ? 95 : dom.classList.contains('is-idle-dim') ? 18 : 65,
      isHint,
    );
    push(
      dom.querySelector('.df-node__ident, .df-inbox__title'),
      active ? 2 : 1,
      active ? 760 : 620,
      true,
    );
    if (active) {
      push(dom.querySelector('.df-node__top'), 1, 520, true);
      push(dom.querySelector('.df-node__sub'), 1, 340, false);
    }
  }
  return out;
}

const overlap = (
  a: { left: number; right: number; top: number; bottom: number },
  b: { left: number; right: number; top: number; bottom: number },
) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

export function findBestBadgePlacement(
  pathEl: SVGPathElement,
  totalLen: number,
  geom: ComputedEdgeGeom,
  boxW: number,
  boxH: number,
  obstacles: readonly ObstacleRect[],
  placed: { left: number; right: number; top: number; bottom: number }[],
  scrollW: number,
  visibleH: number,
): BadgePlacement {
  const getPt = (len: number) =>
    typeof pathEl.getPointAtLength === 'function'
      ? pathEl.getPointAtLength(len)
      : { x: scrollW / 2, y: visibleH / 2 };
  const [baseT, baseAnchor] = [geom.labelT || 0.5, getPt(totalLen * (geom.labelT || 0.5))];
  let best = { cx: baseAnchor.x, cy: baseAnchor.y, anchor: baseAnchor, cost: Infinity };
  const evalCand = (cxR: number, cyR: number, anc: { x: number; y: number }, extra: number) => {
    const [cx, cy] = [
      Math.max(boxW / 2 + 8, Math.min(scrollW - boxW / 2 - 8, cxR)),
      Math.max(boxH / 2 + 6, Math.min(visibleH - boxH / 2 - 8, cyR)),
    ];
    const rect = {
      left: cx - boxW / 2,
      right: cx + boxW / 2,
      top: cy - boxH / 2,
      bottom: cy + boxH / 2,
    };
    const dist = Math.hypot(cx - anc.x, cy - anc.y);
    let cost =
      Math.hypot(cx - baseAnchor.x, cy - baseAnchor.y) * 1.65 +
      (dist > 34 ? (dist - 34) ** 2 * 2.4 : 0) +
      extra;
    if (geom.preferTopRail && geom.railY !== undefined && Math.abs(cy - geom.railY) > 16)
      cost += 400;
    if (geom.preferExactAnchor && Math.hypot(cx - baseAnchor.x, cy - baseAnchor.y) > 16)
      cost += 220;
    for (const pb of placed) {
      const a = overlap(rect, pb);
      if (a > 0) cost += a * 1400 + 140000;
    }
    for (const o of obstacles) {
      const a = overlap(rect, o);
      if (a > 0) cost += a * o.weight + (o.hard ? 60000 : 0);
    }
    if (cost < best.cost) best = { cx, cy, anchor: anc, cost };
  };
  if (
    geom.preferTopRail &&
    geom.railMidX !== undefined &&
    geom.railStartX !== undefined &&
    geom.railEndX !== undefined &&
    geom.railY !== undefined
  ) {
    const [minX, maxX] = [
      Math.min(geom.railStartX, geom.railEndX),
      Math.max(geom.railStartX, geom.railEndX),
    ];
    for (const off of [0, -56, 56, -112, 112, -168, 168]) {
      const rx = Math.max(minX + 12, Math.min(maxX - 12, geom.railMidX + off));
      evalCand(rx, geom.railY, { x: rx, y: geom.railY }, Math.abs(off) * 0.12);
      if (best.cost < 8) break;
    }
  }
  if (best.cost >= 10) {
    const offs: readonly [number, number][] = [
      [0, 0],
      [0, -14],
      [0, 14],
      [0, -24],
      [0, 24],
      [-20, 0],
      [20, 0],
      [-24, -14],
      [24, -14],
      [-24, 14],
      [24, 14],
      [0, -40],
      [0, 40],
      [-44, 0],
      [44, 0],
      [-46, -24],
      [46, -24],
      [-46, 24],
      [46, 24],
      [0, -64],
      [0, 64],
      [-74, 0],
      [74, 0],
    ];
    for (const ts of [baseT, 0.5, 0.42, 0.58, 0.32, 0.68, 0.22, 0.78]) {
      const pt = getPt(totalLen * ts);
      for (const [dx, dy] of offs) {
        evalCand(pt.x + dx, pt.y + dy, pt, Math.abs(ts - baseT) * 16);
        if (best.cost < 10) break;
      }
      if (best.cost < 10) break;
    }
  }
  placed.push({
    left: best.cx - boxW / 2 - 4,
    right: best.cx + boxW / 2 + 4,
    top: best.cy - boxH / 2 - 3,
    bottom: best.cy + boxH / 2 + 3,
  });
  return {
    cx: best.cx,
    cy: best.cy,
    boxW,
    boxH,
    anchorX: best.anchor.x,
    anchorY: best.anchor.y,
    needsLeader: Math.hypot(best.cx - best.anchor.x, best.cy - best.anchor.y) > 20,
  };
}
