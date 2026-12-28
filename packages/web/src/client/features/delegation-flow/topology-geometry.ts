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
const toRelRect = (dom: Element, sr: DOMRect, sx: number, sy: number): RelRect => {
  const r = dom.getBoundingClientRect();
  return {
    left: r.left - sr.left + sx,
    right: r.right - sr.left + sx,
    top: r.top - sr.top + sy,
    bottom: r.bottom - sr.top + sy,
    cx: r.left - sr.left + sx + r.width / 2,
    cy: r.top - sr.top + sy + r.height / 2,
    w: r.width,
    h: r.height,
  };
};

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
  const [sr, sx, sy] = [vp.getBoundingClientRect(), vp.scrollLeft, vp.scrollTop];
  const [scrollW, scrollH] = [
    Math.max(vp.scrollWidth, vp.clientWidth, 1),
    Math.max(vp.scrollHeight, vp.clientHeight, 1),
  ];
  const visibleLanes = ['entry', 'triage', 'roles', 'engines', 'delivery'].flatMap((name) => {
    const dom = grid.querySelector<HTMLElement>(`.df-lane[data-lane="${name}"]`);
    return dom && dom.offsetParent !== null ? [{ name, rect: toRelRect(dom, sr, sx, sy) }] : [];
  });
  const laneGutters: Record<
    string,
    { leftGutter: number; rightGutter: number; leftGap: number; rightGap: number }
  > = {};
  visibleLanes.forEach((cur, i) => {
    const [prev, next] = [visibleLanes[i - 1] ?? null, visibleLanes[i + 1] ?? null];
    laneGutters[cur.name] = {
      leftGutter: prev ? (prev.rect.right + cur.rect.left) / 2 : Math.max(18, cur.rect.left - 24),
      rightGutter: next
        ? (cur.rect.right + next.rect.left) / 2
        : Math.min(scrollW - 18, cur.rect.right + 24),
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
  const topbarBottom =
    topbar && topbar.offsetParent !== null ? toRelRect(topbar, sr, sx, sy).bottom : 42;
  const headTop = firstHead ? toRelRect(firstHead, sr, sx, sy).top : topbarBottom + 44;
  const topRailY =
    headTop - topbarBottom >= 28 ? (topbarBottom + headTop) / 2 : Math.max(58, headTop - 18);
  return {
    scrollW,
    scrollH,
    visibleH: Math.min(vp.clientHeight || scrollH, scrollH),
    lanesBottom: grid.getBoundingClientRect().bottom - sr.top + sy,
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
  mode: FlowCanvasMode,
  isVert: boolean,
): ComputedEdgeGeom | null {
  const [sr, sx, sy] = [vp.getBoundingClientRect(), vp.scrollLeft, vp.scrollTop];
  const [domA, domB] = [
    vp.querySelector<HTMLElement>(`[data-node-id="${edge.from}"]`),
    vp.querySelector<HTMLElement>(`[data-node-id="${edge.to}"]`),
  ];
  if (!domA || !domB || domA.offsetParent === null || domB.offsetParent === null) return null;
  const [a, b] = [toRelRect(domA, sr, sx, sy), toRelRect(domB, sr, sx, sy)];
  const inLane = (id: string) => {
    const l = BASE_FLOW_NODES[id]?.lane;
    const el = l ? grid.querySelector<HTMLElement>(`.df-lane[data-lane="${l}"]`) : null;
    return el ? Array.from(el.querySelectorAll<HTMLElement>('.df-node:not(.is-focus-hidden)')) : [];
  };
  const [isTop, isBot] = [
    (id: string) => inLane(id)[0]?.dataset['nodeId'] === id,
    (id: string) => {
      const list = inLane(id);
      return list[list.length - 1]?.dataset['nodeId'] === id;
    },
  ];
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
      const r = toRelRect(sib, sr, sx, sy);
      if (r.bottom < rect.top - 2 && r.bottom > aboveBot) aboveBot = r.bottom;
      if (r.top > rect.bottom + 2 && r.top < belowTop) belowTop = r.top;
    }
    const hd = el.querySelector<HTMLElement>('.df-lane__head');
    const hBot = hd ? toRelRect(hd, sr, sx, sy).bottom : rect.top - 12;
    return {
      hasAbove: aboveBot > -Infinity,
      hasBelow: belowTop < Infinity,
      gapAboveY: aboveBot > -Infinity ? (aboveBot + rect.top) / 2 : (hBot + rect.top) / 2,
      gapBelowY: belowTop < Infinity ? (rect.bottom + belowTop) / 2 : rect.bottom + 18,
    };
  };

  if (edge.route === 'top-self') {
    if (isVert || isTop(edge.from)) {
      const topY = Math.max(48, a.top - 46);
      return {
        d: `M ${a.cx + 26} ${a.top} C ${a.cx + 52} ${topY}, ${a.cx - 52} ${topY}, ${a.cx - 26} ${a.top}`,
        labelT: 0.5,
      };
    }
    const [railY, rG, lG] = [
      m.topRailY,
      getGutter(edge.from, 'right', m),
      getGutter(edge.from, 'left', m),
    ];
    return {
      d: roundedOrthPath(
        [
          { x: a.right, y: a.cy - 6 },
          { x: rG, y: a.cy - 6 },
          { x: rG, y: railY },
          { x: lG, y: railY },
          { x: lG, y: a.cy - 6 },
          { x: a.left, y: a.cy - 6 },
        ],
        14,
      ),
      labelT: 0.5,
      preferTopRail: true,
      railY,
      railStartX: rG,
      railEndX: lG,
      railMidX: (rG + lG) / 2,
    };
  }
  if (edge.route === 'self-side') {
    const [sIdx, yOff] = [edge.selfIndex ?? 0, (edge.selfIndex ?? 0) === 0 ? -10 : 12];
    const gap = (isVert ? 20 : Math.min(28, m.col3GapRight * 0.52)) + sIdx * 8;
    return {
      d: `M ${a.right} ${a.cy + yOff - 9} C ${a.right + gap} ${a.cy + yOff - 17}, ${a.right + gap} ${a.cy + yOff + 17}, ${a.right} ${a.cy + yOff + 9}`,
      labelT: 0.5,
    };
  }
  if (
    edge.route === 'vertical-down' ||
    (!isVert && edge.route === 'forward' && Math.abs(a.cx - b.cx) < 40 && b.top > a.bottom)
  ) {
    if (isVert && Math.abs(a.cy - b.cy) < 24 && b.left > a.right) {
      const dx = Math.min(12, Math.max(4, (b.left - a.right) * 0.45));
      return {
        d: `M ${a.right} ${a.cy} C ${a.right + dx} ${a.cy}, ${b.left - dx} ${b.cy}, ${b.left} ${b.cy}`,
        labelT: 0.5,
      };
    }
    const midY = (a.bottom + b.top) / 2;
    return {
      d: `M ${a.cx.toFixed(1)} ${a.bottom.toFixed(1)} C ${(a.cx + 2).toFixed(1)} ${midY.toFixed(1)}, ${(b.cx - 2).toFixed(1)} ${midY.toFixed(1)}, ${b.cx.toFixed(1)} ${b.top.toFixed(1)}`,
      labelT: 0.5,
      preferExactAnchor: true,
    };
  }
  if (edge.route === 'top-rail') {
    if (isVert) {
      const [iA, iB] = [rowInfo(edge.from, a), rowInfo(edge.to, b)];
      const pts = [
        ...(a.left > 36
          ? [
              { x: a.cx, y: a.top },
              { x: a.cx, y: iA.gapAboveY },
              { x: 10, y: iA.gapAboveY },
            ]
          : [
              { x: a.left, y: a.cy },
              { x: 10, y: a.cy },
            ]),
        ...(b.left > 36
          ? [
              { x: 10, y: iB.gapAboveY },
              { x: b.cx, y: iB.gapAboveY },
              { x: b.cx, y: b.top },
            ]
          : [
              { x: 10, y: b.cy },
              { x: b.left, y: b.cy },
            ]),
      ];
      return { d: roundedOrthPath(pts, 8), labelT: 0.5 };
    }
    const railY = m.topRailY + (edge.railOffset ?? 0) * 18;
    const railStartX = isTop(edge.from)
      ? a.cx
      : getGutter(
          edge.from,
          Math.abs(a.cx - b.cx) < 40 ? 'right' : b.cx < a.cx ? 'left' : 'right',
          m,
        );
    const railEndX = isTop(edge.to)
      ? b.cx
      : getGutter(
          edge.to,
          BASE_FLOW_NODES[edge.to]?.lane === 'roles' ? 'left' : a.cx > b.cx ? 'right' : 'left',
          m,
        );
    const pts = [
      ...(isTop(edge.from)
        ? [
            { x: a.cx, y: a.top },
            { x: a.cx, y: railY },
          ]
        : [
            { x: railStartX < a.cx ? a.left : a.right, y: a.cy - 6 },
            { x: railStartX, y: a.cy - 6 },
            { x: railStartX, y: railY },
          ]),
      ...(isTop(edge.to)
        ? [
            { x: b.cx, y: railY },
            { x: b.cx, y: b.top },
          ]
        : [
            { x: railEndX, y: railY },
            { x: railEndX, y: b.cy - 6 },
            { x: railEndX < b.cx ? b.left : b.right, y: b.cy - 6 },
          ]),
    ];
    return {
      d: roundedOrthPath(pts, 14),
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
    if (isVert) {
      const info = isOut ? rowInfo(edge.from, a) : rowInfo(edge.to, b);
      if (info.hasBelow || (isOut ? b.top - a.bottom : a.top - b.bottom) > 120) {
        const [sideX, railY] = [isOut ? m.scrollW - 10 : 10, (isOut ? b.top : a.top) - 16];
        const pts = isOut
          ? [
              { x: a.cx, y: a.bottom },
              { x: a.cx, y: info.gapBelowY },
              { x: sideX, y: info.gapBelowY },
              { x: sideX, y: railY },
              { x: b.cx + 36, y: railY },
              { x: b.cx + 36, y: b.top },
            ]
          : [
              { x: a.cx - 36, y: a.top },
              { x: a.cx - 36, y: railY },
              { x: sideX, y: railY },
              { x: sideX, y: info.gapBelowY },
              { x: b.cx, y: info.gapBelowY },
              { x: b.cx, y: b.bottom },
            ];
        return { d: roundedOrthPath(pts, 10), labelT: 0.5 };
      }
      const [y1, y2, x1, x2] = isOut
        ? [a.bottom, b.top, a.cx - 10, b.cx - 40]
        : [a.top, b.bottom, a.cx + 42, b.cx + 12];
      return {
        d: `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`,
        labelT: 0.5,
      };
    }
    const [ib, nr, nid] = isOut ? [b, a, edge.from] : [a, b, edge.to];
    const corridorY = Math.min(ib.top - 14, Math.max(m.lanesBottom + 14, ib.top - 18));
    if (isBot(nid) && (mode === 'focus' || (isOut && ib.top - nr.bottom < 120))) {
      const cx = Math.max(ib.left + 44, Math.min(ib.right - 44, nr.cx));
      const [y1, y2, x1, x2] = isOut ? [a.bottom, b.top, a.cx, cx] : [a.top, b.bottom, cx, b.cx];
      return {
        d: `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + 2).toFixed(1)} ${((y1 + y2) / 2).toFixed(1)}, ${(x2 - 2).toFixed(1)} ${((y1 + y2) / 2).toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`,
        labelT: 0.5,
      };
    }
    const lane = BASE_FLOW_NODES[nid]?.lane ?? 'roles';
    const useR =
      lane === 'engines' || (lane === 'roles' && nid === 'be') || (!isOut && lane === 'entry');
    const gX =
      !isOut && lane === 'roles' && m.visibleLanes[0]?.name === 'roles'
        ? Math.max(14, nr.left - 44)
        : getGutter(nid, useR ? 'right' : 'left', m) + (isOut ? 0 : useR ? -5 : 5);
    const [portX, ibX] = [
      useR ? nr.right : nr.left,
      lane === 'delivery'
        ? ib.cx + 96
        : lane === 'entry'
          ? ib.cx - 88
          : useR
            ? ib.cx + (isOut ? 60 : 32)
            : ib.cx - (isOut ? 60 : 24),
    ];
    const pts = isOut
      ? [
          { x: portX, y: nr.cy + 6 },
          { x: gX, y: nr.cy + 6 },
          { x: gX, y: corridorY },
          { x: ibX, y: corridorY },
          { x: ibX, y: ib.top },
        ]
      : [
          { x: ibX, y: ib.top },
          { x: ibX, y: corridorY },
          { x: gX, y: corridorY },
          { x: gX, y: nr.cy + 6 },
          { x: portX, y: nr.cy + 6 },
        ];
    return { d: roundedOrthPath(pts, 14), labelT: isOut ? 0.58 : 0.34 };
  }
  if (edge.route === 'col-arc') {
    if (isVert) {
      if (Math.abs(a.cy - b.cy) < 24) {
        const y =
          Math.min(a.top, b.top) -
          Math.min(18, Math.max(8, a.top - rowInfo(edge.from, a).gapAboveY));
        return {
          d: `M ${a.cx} ${a.top} C ${a.cx} ${y}, ${b.cx} ${y}, ${b.cx} ${b.top}`,
          labelT: 0.5,
        };
      }
      const [y1, y2] = b.cy > a.cy ? [a.bottom, b.top] : [a.top, b.bottom];
      return {
        d: `M ${a.cx} ${y1} C ${a.cx} ${(y1 + y2) / 2}, ${b.cx} ${(y1 + y2) / 2}, ${b.cx} ${y2}`,
        labelT: 0.5,
      };
    }
    const [side, off] = [edge.arcSide === 'right' ? 1 : -1, edge.arcOffset ?? 0];
    const avail = side > 0 ? m.col3GapRight : m.col3GapLeft;
    const bulge = (Math.min(avail * 0.28, 16) + off * Math.min(avail * 0.22, 14)) * side;
    const [x1, x2] = side > 0 ? [a.right, b.right] : [a.left, b.left];
    return {
      d: `M ${x1} ${a.cy + 4 + off * 7} C ${x1 + bulge} ${a.cy + 4 + off * 7}, ${x2 + bulge} ${b.cy}, ${x2} ${b.cy}`,
      labelT: off > 0 ? 0.78 : 0.42,
    };
  }
  if (isVert) {
    const [iA, iB] = [rowInfo(edge.from, a), rowInfo(edge.to, b)];
    if (iA.hasBelow || iB.hasAbove || b.top - a.bottom > 130) {
      const sideX = (a.cx + b.cx) / 2 < m.scrollW / 2 ? 10 : m.scrollW - 10;
      return {
        d: roundedOrthPath(
          [
            { x: a.cx, y: a.bottom },
            { x: a.cx, y: iA.gapBelowY },
            { x: sideX, y: iA.gapBelowY },
            { x: sideX, y: iB.gapAboveY },
            { x: b.cx, y: iB.gapAboveY },
            { x: b.cx, y: b.top },
          ],
          8,
        ),
        labelT: 0.5,
      };
    }
    const dy = Math.max(22, Math.abs(b.top - a.bottom) * 0.48);
    return {
      d: `M ${a.cx} ${a.bottom} C ${a.cx} ${a.bottom + dy}, ${b.cx} ${b.top - dy}, ${b.cx} ${b.top}`,
      labelT: 0.5,
    };
  }
  const gap = b.left - a.right;
  if (gap <= 2) {
    const dx = Math.max(12, Math.abs(gap) * 0.4);
    return {
      d: `M ${a.right.toFixed(1)} ${a.cy.toFixed(1)} C ${(a.right + dx).toFixed(1)} ${a.cy.toFixed(1)}, ${(b.left - dx).toFixed(1)} ${b.cy.toFixed(1)}, ${b.left.toFixed(1)} ${b.cy.toFixed(1)}`,
      labelT: edge.labelT ?? 0.5,
    };
  }
  if (Math.abs(b.cy - a.cy) < 1) {
    return {
      d: `M ${a.right.toFixed(1)} ${a.cy.toFixed(1)} L ${b.left.toFixed(1)} ${b.cy.toFixed(1)}`,
      labelT: edge.labelT ?? 0.5,
    };
  }
  // Reserve explicit horizontal lead-out/lead-in segments so end markers sit strictly flat (0 deg)
  // and clamp Bezier handles inside [x1, x2] so control points never fold backward.
  const leadOut = Math.min(12, gap * 0.22);
  const leadIn = Math.min(18, gap * 0.34);
  const x1 = a.right + leadOut;
  const x2 = b.left - leadIn;
  const ctrl = Math.max(0, x2 - x1) * 0.5;
  return {
    d: `M ${a.right.toFixed(1)} ${a.cy.toFixed(1)} L ${x1.toFixed(1)} ${a.cy.toFixed(1)} C ${(x1 + ctrl).toFixed(1)} ${a.cy.toFixed(1)}, ${(x2 - ctrl).toFixed(1)} ${b.cy.toFixed(1)}, ${x2.toFixed(1)} ${b.cy.toFixed(1)} L ${b.left.toFixed(1)} ${b.cy.toFixed(1)}`,
    labelT: edge.labelT ?? 0.5,
  };
}

export function collectObstacleRects(
  vp: HTMLElement,
  activeIds: ReadonlySet<string>,
): ObstacleRect[] {
  const [sr, sx, sy, out] = [
    vp.getBoundingClientRect(),
    vp.scrollLeft,
    vp.scrollTop,
    [] as ObstacleRect[],
  ];
  const push = (el: Element | null, pad: number, weight: number, hard: boolean) => {
    if (!el || (el instanceof HTMLElement && el.offsetParent === null)) return;
    const r = el.getBoundingClientRect();
    out.push({
      left: r.left - sr.left + sx - pad,
      right: r.right - sr.left + sx + pad,
      top: r.top - sr.top + sy - pad,
      bottom: r.bottom - sr.top + sy + pad,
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
