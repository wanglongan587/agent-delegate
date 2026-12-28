import {
  BASE_FLOW_NODES,
  ENGINE_TO_ROLE,
  ROLE_TO_ENG,
  type DelegationTraceFrame,
  type FlowCanvasMode,
  type FlowEdgeSpec,
  type FlowNodeView,
  type NodeVisualTone,
} from './trace-types.js';

function buildEngMap(
  rawEdges: readonly FlowEdgeSpec[],
  rawNodes: Readonly<Record<string, NodeVisualTone>>,
): Record<string, string> {
  const map: Record<string, string> = { ...ENGINE_TO_ROLE };
  for (const r of ['ar', 'mp', 'cr', 'fe', 'be', 'qk']) {
    if (rawNodes[r] && rawNodes[r] !== 'blocked' && ROLE_TO_ENG[r]) map[ROLE_TO_ENG[r]!] = r;
  }
  for (const e of rawEdges) {
    if (e.tone === 'blocked') continue;
    if (BASE_FLOW_NODES[e.from]?.lane === 'roles' && BASE_FLOW_NODES[e.to]?.lane === 'engines')
      map[e.to] = e.from;
    else if (BASE_FLOW_NODES[e.from]?.lane === 'engines' && BASE_FLOW_NODES[e.to]?.lane === 'roles')
      map[e.from] = e.to;
  }
  return map;
}

export function remapEdgesForView(
  edges: readonly FlowEdgeSpec[],
  rawNodes: Readonly<Record<string, NodeVisualTone>>,
  view: FlowNodeView,
  isBase: boolean,
): FlowEdgeSpec[] {
  if (view !== 'merged') return edges.filter((e) => !e.mergedOnly);
  const engMap = isBase ? ENGINE_TO_ROLE : buildEngMap(edges, rawNodes);
  const res = (id: string, e: FlowEdgeSpec, side: 'from' | 'to') =>
    side === 'from' && e.mergedFrom
      ? e.mergedFrom
      : side === 'to' && e.mergedTo
        ? e.mergedTo
        : BASE_FLOW_NODES[id]?.lane !== 'engines'
          ? id
          : BASE_FLOW_NODES[e.from]?.lane === 'roles'
            ? e.from
            : BASE_FLOW_NODES[e.to]?.lane === 'roles'
              ? e.to
              : (engMap[id] ?? ENGINE_TO_ROLE[id] ?? 'be');
  const out: FlowEdgeSpec[] = [];
  const seen = new Set<string>();
  const selfCounts: Record<string, number> = {};
  const dropped = new Set<number>();
  const kept = new Set<number>();
  for (const e of edges) {
    const [from, to] = [res(e.from, e, 'from'), res(e.to, e, 'to')];
    if (from === to && e.route !== 'top-self') {
      if (
        !isBase &&
        !e.trail &&
        e.badgeKind === 'pill' &&
        e.label &&
        !seen.has(`${from}:s:${e.id}`)
      ) {
        seen.add(`${from}:s:${e.id}`);
        const selfIndex = selfCounts[from] ?? 0;
        selfCounts[from] = selfIndex + 1;
        if (e.stepNum !== undefined) kept.add(e.stepNum);
        out.push({ ...e, from, to, route: 'self-side', selfIndex });
      } else if (!isBase && !e.trail && e.badgeKind === 'num' && e.stepNum !== undefined) {
        dropped.add(e.stepNum);
      }
      continue;
    }
    const key = `${from}->${to}:${e.route}:${e.tone}:${e.label ?? ''}:${e.stepNum ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (e.stepNum !== undefined) kept.add(e.stepNum);
    out.push({ ...e, from, to });
  }
  const removed = [...dropped].filter((n) => !kept.has(n)).sort((a, b) => a - b);
  return !isBase && removed.length > 0
    ? out.map((e) =>
        e.badgeKind === 'num' && e.stepNum !== undefined
          ? { ...e, stepNum: e.stepNum - removed.filter((r) => r < e.stepNum!).length }
          : e,
      )
    : out;
}

export function getEffectiveNodeStates(
  frame: DelegationTraceFrame,
  canvasMode: FlowCanvasMode,
  view: FlowNodeView,
): Record<string, NodeVisualTone> {
  const base: Record<string, NodeVisualTone> =
    canvasMode === 'overview' && frame.globalFaultNodes
      ? { ...frame.globalFaultNodes, ...frame.nodes }
      : { ...frame.nodes };
  if (view !== 'merged') return base;
  const engMap = buildEngMap(frame.edges, base);
  const prio: Record<NodeVisualTone, number> = {
    attend: 7,
    del: 6,
    active: 5,
    review: 4,
    add: 3,
    pending: 2,
    blocked: 1,
  };
  for (const [id, st] of Object.entries(base)) {
    const host = BASE_FLOW_NODES[id]?.lane === 'engines' ? engMap[id] : undefined;
    if (host && (!base[host] || prio[st] > prio[base[host]!])) base[host] = st;
  }
  return base;
}

export function computeFocusNodeSet(frame: DelegationTraceFrame, view: FlowNodeView): Set<string> {
  const set = new Set<string>(
    Object.keys(
      view === 'merged'
        ? getEffectiveNodeStates({ ...frame, globalFaultNodes: undefined }, 'focus', view)
        : frame.nodes,
    ),
  );
  for (const e of remapEdgesForView(frame.edges, frame.nodes, view, false)) {
    set.add(e.from);
    set.add(e.to);
  }
  if (frame.inboxState) set.add('inbox');
  return set;
}

export function computeLineage(
  seeds: readonly string[],
  activeEdges: readonly FlowEdgeSpec[],
): { readonly lineageNodes: Set<string>; readonly lineageEdgeIds: Set<string> } {
  const [lineageNodes, lineageEdgeIds] = [new Set(seeds), new Set<string>()];
  for (const dir of ['fwd', 'bwd'] as const) {
    const [q, seen] = [[...seeds], new Set(seeds)];
    while (q.length > 0) {
      const cur = q.shift()!;
      for (const e of activeEdges) {
        if ((dir === 'fwd' ? e.from : e.to) !== cur) continue;
        const next = dir === 'fwd' ? e.to : e.from;
        lineageEdgeIds.add(e.id);
        lineageNodes.add(next);
        if (!seen.has(next)) {
          seen.add(next);
          q.push(next);
        }
      }
    }
  }
  return { lineageNodes, lineageEdgeIds };
}
