import type { RosterAgent, TaskRoutingReceipt } from '@agent-delegate/contracts';
import {
  ADAPTER_TO_ENG,
  BASE_FLOW_NODES,
  type DelegationTraceFrame,
  type EdgeTone,
  type FaultSimulationFlags,
  type FlowEdgeSpec,
  matchRoleSlot,
  matchRoleSlotByName,
  MONO_TO_NODE,
  type NodeVisualTone,
  PRESET_ID_TO_NODE,
  type RoleNodeOverride,
  type TopologyPatternSummary,
  type TraceBuildContext,
  type TurnTraceStatus,
} from './trace-types.js';

export interface BlockedTransition {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly shortReason: string;
}

export const toneFor = (a?: string | null): EdgeTone =>
  a === 'claude-code'
    ? 'claude'
    : a === 'antigravity' || a === 'antigravity_ide'
      ? 'antigravity'
      : a === 'opencode'
        ? 'opencode'
        : a === 'pi'
          ? 'pi'
          : 'verify';

export function formatLocalClockTime(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export const simBlock = (engId: string, f?: FaultSimulationFlags) =>
  engId === 'eng_cl' && f?.claudeRateLimited
    ? { reason: '5 分钟限流冷却', shortReason: '5m 限流' }
    : engId === 'eng_ag' && f?.agyQuotaBlocked
      ? { reason: '额度耗尽', shortReason: '无额度' }
      : null;

export function resolveRoleNode(
  roleId: string | null | undefined,
  mono: string | null | undefined,
  roleName: string | null | undefined,
  aid: string | null | undefined,
  ctx: TraceBuildContext,
): string {
  if (roleId && ctx.group?.mainPlannerRoleId === roleId) return 'mp';
  if (roleId && PRESET_ID_TO_NODE[roleId]) return PRESET_ID_TO_NODE[roleId]!;
  const m = roleId ? (ctx.rosterAgents ?? []).find((a) => a.id === roleId) : undefined;
  const s = m ? matchRoleSlot(m, ctx.group?.mainPlannerRoleId) : null;
  if (s) return s;
  if (mono && MONO_TO_NODE[mono.toUpperCase()]) return MONO_TO_NODE[mono.toUpperCase()]!;
  const byName = matchRoleSlotByName(roleName, false);
  if (byName) return byName;
  return aid === 'antigravity' ? 'fe' : aid === 'pi' ? 'qk' : aid === 'codex' ? 'cr' : 'be';
}

export function buildRoleOverride(
  slot: string,
  roleId: string | null | undefined,
  name: string,
  mono: string | null | undefined,
  agent: RosterAgent | undefined,
  extra?: Partial<RoleNodeOverride>,
): RoleNodeOverride {
  const base = BASE_FLOW_NODES[slot];
  return {
    roleId: roleId ?? agent?.id ?? base?.roleId ?? null,
    monogram: (mono || agent?.monogram || base?.monogram || name.slice(0, 2) || 'AG')
      .slice(0, 3)
      .toUpperCase(),
    name,
    sub: agent?.specialtySummary?.trim() || base?.sub || name,
    ...extra,
  };
}

export function buildVerificationTraceFrame(
  receipt: TaskRoutingReceipt,
  params: {
    readonly isConversation: boolean;
    readonly turnStatus: TurnTraceStatus;
    readonly pattern: TopologyPatternSummary;
    readonly globalFaultNodes: Record<string, NodeVisualTone>;
    readonly adapterLabel: string;
    readonly modelDisplay: string;
    readonly verAgent?: RosterAgent;
  },
): DelegationTraceFrame {
  const {
    isConversation,
    turnStatus,
    pattern,
    globalFaultNodes,
    adapterLabel,
    modelDisplay,
    verAgent,
  } = params;
  const execTone: NodeVisualTone =
    turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : 'review';
  const deliveryTone: NodeVisualTone =
    turnStatus === 'completed' ? 'add' : turnStatus === 'failed' ? 'blocked' : 'pending';
  const verEng = ADAPTER_TO_ENG[receipt.selectedAdapterId] ?? 'eng_cx';
  return {
    source: isConversation ? 'live_ws' : 'dryrun',
    turnStatus,
    pattern,
    badge: `${pattern.shortLabel}${receipt.manualOverride ? ' · 本轮手选' : ''}`,
    tone: turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : 'verify',
    narration: `${receipt.selectedRoleName}（${adapterLabel} · ${modelDisplay} · 只读）${turnStatus === 'running' ? '正在独立复核本轮改动' : turnStatus === 'failed' ? '复核执行失败' : '已完成独立代码复核'}。`,
    meta: `${pattern.label} · ${receipt.tier} · ${receipt.latencyMs}ms`,
    nodes: { int: 'add', cr: execTone, [verEng]: execTone, diff: deliveryTone },
    globalFaultNodes,
    roleOverrides: {
      cr: buildRoleOverride(
        'cr',
        receipt.selectedRoleId,
        receipt.selectedRoleName,
        receipt.selectedRoleMonogram,
        verAgent,
        {
          adapterId: receipt.selectedAdapterId,
          permissionMode: 'readonly_review',
        },
      ),
    },
    engineOverrides: {
      [verEng]: {
        model: receipt.selectedModel,
        effort: receipt.selectedEffort,
        manualOverride: receipt.manualOverride === true,
        statusLabel:
          turnStatus === 'running' ? '复核中' : turnStatus === 'failed' ? '失败' : '已完成',
      },
    },
    nodeBeats: { int: 1, cr: 2, [verEng]: 3, diff: 3 },
    maxBeat: 3,
    edges: [
      {
        id: 'ver-1',
        from: 'int',
        to: 'cr',
        route: 'top-rail',
        railOffset: 0,
        tone: 'review',
        style: 'double-dash',
        badgeKind: 'pill',
        label: 'CR 独立复核',
        detail: '干净上下文自动唤醒独立复核',
        stepNum: 1,
        beat: 2,
      },
      {
        id: 'ver-2',
        from: 'cr',
        to: verEng,
        route: 'forward',
        tone: turnStatus === 'failed' ? 'del' : 'review',
        badgeKind: 'num',
        stepNum: 2,
        beat: 3,
        detail: `只读引擎 ${adapterLabel} (${modelDisplay})`,
      },
      {
        id: 'ver-3',
        from: verEng,
        to: 'diff',
        route: 'forward',
        tone: turnStatus === 'completed' ? 'add' : 'blocked',
        style: turnStatus === 'completed' ? 'solid' : 'dashed',
        badgeKind: 'num',
        stepNum: 3,
        beat: 3,
        detail: '输出审阅结论',
      },
    ],
    steps: [
      {
        step: 1,
        title: '触发独立复核',
        detail: '写任务完成后自动切入干净只读上下文',
        status: 'done',
      },
      {
        step: 2,
        title: `执行复核 · ${receipt.selectedRoleName}`,
        detail: `${adapterLabel} · ${modelDisplay}${receipt.selectedEffort ? ` · ${receipt.selectedEffort}` : ''}`,
        status: turnStatus === 'running' ? 'active' : turnStatus === 'failed' ? 'failed' : 'done',
      },
      {
        step: 3,
        title: '输出审阅意见',
        detail: turnStatus === 'completed' ? '复核意见已回写至对话流' : '等待复核完成',
        status:
          turnStatus === 'completed' ? 'done' : turnStatus === 'failed' ? 'skipped' : 'pending',
      },
    ],
    receipt,
    inboxState: null,
    matchedRuleId: receipt.matchedRuleId,
  };
}

export function appendDeliveryTopologyEdges(params: {
  readonly receipt: TaskRoutingReceipt;
  readonly faults: FaultSimulationFlags;
  readonly turnStatus: TurnTraceStatus;
  readonly isIde: boolean;
  readonly useWorktreeDelivery: boolean;
  readonly hasVerify: boolean;
  readonly selNode: string;
  readonly selEng: string;
  readonly activeNodes: Record<string, NodeVisualTone>;
  readonly nodeBeats: Record<string, number>;
  readonly edges: FlowEdgeSpec[];
  readonly blocked: BlockedTransition[];
  readonly usedReason: string | null;
  readonly deliveryTone: NodeVisualTone;
  readonly deliveryEdgeTone: EdgeTone;
  readonly deliveryEdgeStyle: 'solid' | 'dashed';
  readonly nextStep: () => number;
}): { readonly maxBeat: number; readonly usedReason: string | null } {
  const {
    receipt,
    faults,
    turnStatus,
    isIde,
    useWorktreeDelivery,
    hasVerify,
    selNode,
    selEng,
    activeNodes,
    nodeBeats,
    edges,
    blocked,
    deliveryTone,
    deliveryEdgeTone,
    deliveryEdgeStyle,
    nextStep,
  } = params;
  let maxBeat = 3;
  let usedReason = params.usedReason;

  if (receipt.executionMode === 'planner_dag') {
    const [feBlk, beBlk] = [simBlock('eng_ag', faults), simBlock('eng_cl', faults)];
    const [feE, beE] = [feBlk ? 'eng_oc' : 'eng_ag', beBlk ? 'eng_oc' : 'eng_cl'];
    const subTone: NodeVisualTone = turnStatus === 'completed' ? 'add' : 'pending';
    Object.assign(activeNodes, {
      fe: subTone,
      be: subTone,
      [feE]: subTone,
      [beE]: subTone,
      int: deliveryTone,
    });
    Object.assign(nodeBeats, { fe: 3, be: 3, [feE]: 3, [beE]: 3, int: 3 });
    if (feBlk) {
      blocked.push({ from: 'fe', to: 'eng_ag', ...feBlk });
      usedReason = usedReason ?? `DAG 子任务 FE 因 Antigravity ${feBlk.reason}顺延 OpenCode`;
    }
    if (beBlk) {
      blocked.push({ from: 'be', to: 'eng_cl', ...beBlk });
      usedReason = usedReason
        ? `${usedReason}；BE 顺延 OpenCode`
        : `DAG 子任务 BE 因 Claude Code ${beBlk.reason}顺延 OpenCode`;
    }
    const both = Boolean(feBlk && beBlk);
    const dagStep = nextStep();
    edges.push(
      {
        id: 'dr-dag1',
        from: selNode,
        to: 'fe',
        route: 'col-arc',
        arcSide: 'left',
        arcOffset: 0,
        tone: feBlk ? 'opencode' : 'antigravity',
        style: deliveryEdgeStyle,
        detail: 'DAG 并行拆解 · FE',
        stepNum: dagStep,
        beat: 3,
      },
      {
        id: 'dr-dag2',
        from: selNode,
        to: 'be',
        route: 'col-arc',
        arcSide: 'left',
        arcOffset: 1,
        tone: beBlk ? 'opencode' : 'claude',
        style: deliveryEdgeStyle,
        detail: 'DAG 并行拆解 · BE',
        stepNum: dagStep,
        beat: 3,
      },
      {
        id: 'dr-fe-e',
        from: 'fe',
        to: feE,
        route: 'forward',
        tone: feBlk ? 'opencode' : 'antigravity',
        style: deliveryEdgeStyle,
        badgeKind: feBlk ? 'pill' : 'num',
        label: feBlk ? (both ? 'FE 顺延' : '顺延 OpenCode') : undefined,
        labelT: both ? 0.34 : 0.5,
        stepNum: dagStep,
        beat: 3,
        detail: feBlk ? 'FE 顺延热备 OpenCode' : '子 Worktree · Antigravity',
      },
      {
        id: 'dr-be-e',
        from: 'be',
        to: beE,
        route: 'forward',
        tone: beBlk ? 'opencode' : 'claude',
        style: deliveryEdgeStyle,
        badgeKind: beBlk ? 'pill' : 'num',
        label: beBlk ? (both ? 'BE 顺延' : '顺延 OpenCode') : undefined,
        labelT: both ? 0.56 : 0.5,
        stepNum: dagStep,
        beat: 3,
        detail: beBlk ? 'BE 顺延热备 OpenCode' : '子 Worktree · Claude Code',
      },
      {
        id: 'dr-fe-i',
        from: feE,
        to: 'int',
        mergedFrom: 'fe',
        route: 'forward',
        tone: deliveryEdgeTone,
        style: deliveryEdgeStyle,
        beat: 3,
        detail: 'FE 产出汇流集成 Worktree',
      },
      {
        id: 'dr-be-i',
        from: beE,
        to: 'int',
        mergedFrom: 'be',
        mergedOnly: both,
        route: 'forward',
        tone: deliveryEdgeTone,
        style: deliveryEdgeStyle,
        beat: 3,
        detail: 'BE 产出汇流集成 Worktree',
      },
      {
        id: 'dr-int',
        from: 'int',
        to: 'diff',
        route: 'vertical-down',
        tone: deliveryEdgeTone,
        style: deliveryEdgeStyle,
        badgeKind: 'num',
        stepNum: nextStep(),
        beat: 3,
        detail: '集成交付全宽 Diff 审阅',
      },
    );
  } else if (isIde) {
    activeNodes['cr'] = 'blocked';
    nodeBeats['cr'] = 4;
    maxBeat = 4;
    edges.push({
      id: 'dr-ide',
      from: 'eng_ag_ide',
      to: 'diff',
      route: 'forward',
      tone: 'verify',
      style: 'dashed',
      badgeKind: 'pill',
      label: '跳过自动 CR',
      stepNum: nextStep(),
      beat: 3,
      detail: '伴生模式移交 IDE · 手动回 AD 审 Diff',
    });
  } else if (useWorktreeDelivery) {
    activeNodes['int'] = deliveryTone;
    nodeBeats['int'] = 3;
    edges.push(
      {
        id: 'dr-4',
        from: selEng,
        to: 'int',
        route: 'forward',
        tone: deliveryEdgeTone,
        style: deliveryEdgeStyle,
        badgeKind: 'num',
        stepNum: nextStep(),
        beat: 3,
        detail: '线程 Worktree 产出汇流',
      },
      {
        id: 'dr-5',
        from: 'int',
        to: 'diff',
        route: 'vertical-down',
        tone: deliveryEdgeTone,
        style: deliveryEdgeStyle,
        badgeKind: 'num',
        stepNum: nextStep(),
        beat: 3,
        detail: '推送全宽 Diff 审阅',
      },
    );
  } else if (receipt.readOnly) {
    edges.push({
      id: 'dr-ro',
      from: selEng,
      to: 'diff',
      route: 'forward',
      tone: deliveryEdgeTone,
      style: deliveryEdgeStyle,
      badgeKind: 'pill',
      label: '只读直出',
      stepNum: nextStep(),
      beat: 3,
      detail: '只读分析结论直接回写对话（不改文件）',
    });
  } else {
    edges.push({
      id: 'dr-local',
      from: selEng,
      to: 'diff',
      route: 'forward',
      tone: deliveryEdgeTone,
      style: deliveryEdgeStyle,
      badgeKind: 'num',
      stepNum: nextStep(),
      beat: 3,
      detail: '本地工作区执行并回写对话与变更记录',
    });
  }

  if (hasVerify) {
    activeNodes['cr'] = turnStatus === 'failed' ? 'blocked' : 'review';
    nodeBeats['cr'] = 4;
    maxBeat = 4;
    edges.push({
      id: 'dr-cr',
      from: useWorktreeDelivery ? 'int' : 'diff',
      to: 'cr',
      route: 'top-rail',
      railOffset: 0,
      tone: turnStatus === 'failed' ? 'blocked' : 'review',
      style: 'double-dash',
      badgeKind: 'pill',
      label: '完工后复核',
      detail: `完工后自动唤醒 ${receipt.verifyReviewerRoleName ?? 'CR 独立复核'}（只读）`,
      stepNum: nextStep(),
      beat: 4,
    });
  }

  blocked.forEach((be, i) => {
    if (!activeNodes[be.from]) {
      activeNodes[be.from] = 'blocked';
      nodeBeats[be.from] = 2;
    }
    activeNodes[be.to] = 'blocked';
    nodeBeats[be.to] = 3;
    edges.push({
      id: `dr-blk-${i}`,
      from: be.from,
      to: be.to,
      route: 'forward',
      tone: 'blocked',
      style: 'dashed',
      badgeKind: 'pill',
      label: `${be.shortReason}跳过`,
      detail: `跳过受限引擎：${be.reason}`,
      beat: 3,
    });
  });

  return { maxBeat, usedReason };
}
