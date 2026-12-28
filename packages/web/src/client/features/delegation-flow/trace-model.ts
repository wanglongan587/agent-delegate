import type {
  AdapterId,
  EventEnvelope,
  RosterAgent,
  TaskRoutingGroup,
  TaskRoutingReceipt,
  TaskRoutingRule,
} from '@agent-delegate/contracts';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import {
  ADAPTER_TO_ENG,
  BASE_FLOW_NODES,
  type DelegationStepItem,
  type DelegationTraceFrame,
  describeTopologyPattern,
  type EdgeTone,
  ENGINE_TO_ROLE,
  type FaultSimulationFlags,
  type FlowCanvasMode,
  type FlowEdgeSpec,
  type FlowNodeView,
  matchRoleSlot,
  matchRoleSlotByName,
  MONO_TO_NODE,
  type NodeVisualTone,
  PRESET_ID_TO_NODE,
  ROLE_TO_ENG,
  type RoleNodeOverride,
  type TraceBuildContext,
  type TurnTraceStatus,
} from './trace-types.js';

export {
  BASE_FLOW_EDGES,
  BASE_FLOW_NODES,
  describeTopologyPattern,
  FLOW_DRY_RUN_SAMPLES,
  FLOW_LANES,
  hydrateFlowNodes,
  type DelegationStepItem,
  type DelegationTraceFrame,
  type EdgeTone,
  type FlowCanvasMode,
  type FlowEdgeSpec,
  type FlowNodeSpec,
  type FlowNodeView,
  type NodeVisualTone,
  type TurnTraceStatus,
} from './trace-types.js';

const toneFor = (a?: string | null): EdgeTone =>
  a === 'claude-code' ? 'claude' : a === 'antigravity' || a === 'antigravity_ide' ? 'antigravity' : a === 'opencode' ? 'opencode' : a === 'pi' ? 'pi' : 'verify';

function formatLocalClockTime(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

const simBlock = (engId: string, f?: FaultSimulationFlags) =>
  engId === 'eng_cl' && f?.claudeRateLimited
    ? { reason: '5 分钟限流冷却', shortReason: '5m 限流' }
    : engId === 'eng_ag' && f?.agyQuotaBlocked
      ? { reason: '额度耗尽', shortReason: '无额度' }
      : null;

function resolveRoleNode(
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

function buildRoleOverride(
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
    monogram: (mono || agent?.monogram || base?.monogram || name.slice(0, 2) || 'AG').slice(0, 3).toUpperCase(),
    name,
    sub: agent?.specialtySummary?.trim() || base?.sub || name,
    ...extra,
  };
}

export function buildIdleGroupOverviewFrame(
  group: TaskRoutingGroup | null,
  rosterAgents: readonly RosterAgent[],
): DelegationTraceFrame {
  const enabledRules = (group?.rules ?? []).filter((r) => r.enabled);
  const nodes: Record<string, NodeVisualTone> = { e_dry: 'active', router: 'active' };
  const edges: FlowEdgeSpec[] = [
    { id: 'ov-0', from: 'e_dry', to: 'router', route: 'forward', tone: 'verify', badgeKind: 'num', stepNum: 1, detail: '输入任务文案进行试算' },
  ];
  const seenRole = new Set<string>();
  for (const rule of enabledRules) {
    const targetId = rule.executionMode === 'planner_dag' ? (group?.mainPlannerRoleId ?? rule.targetRoleIds[0]) : rule.targetRoleIds[0];
    if (!targetId) continue;
    const agent = rosterAgents.find((a) => a.id === targetId);
    const slot = resolveRoleNode(targetId, agent?.monogram, agent?.displayName, agent?.adapterId, { group, rosterAgents });
    if (seenRole.has(slot)) continue;
    seenRole.add(slot);
    nodes[slot] = 'pending';
    const engId = ADAPTER_TO_ENG[agent?.adapterId ?? ''] ?? ROLE_TO_ENG[slot] ?? 'eng_cx';
    nodes[engId] = 'pending';
    edges.push(
      { id: `ov-r-${slot}`, from: 'router', to: slot, route: 'forward', tone: 'verify', style: 'dashed', trail: true, detail: `规则覆盖：${rule.name}` },
      { id: `ov-e-${slot}`, from: slot, to: engId, route: 'forward', tone: toneFor(agent?.adapterId), style: 'dashed', trail: true, detail: `绑定引擎 ${agent?.adapterId ?? ''}` },
    );
  }
  return {
    source: 'overview',
    turnStatus: 'dryrun',
    pattern: null,
    badge: group ? `${group.name} · ${enabledRules.length} 条规则` : '当前路由组总览',
    tone: 'verify',
    narration: '点击下方任意规则行预览走向，或输入任务文案点击「试算派工」验证真实派工结果。',
    meta: '真实路由组配置预览',
    nodes,
    nodeBeats: null,
    maxBeat: 3,
    edges,
    steps: [
      { step: 1, title: '选择试算任务或点击规则行', detail: `当前已启用 ${enabledRules.length} 条派工规则，可立即试算任意任务将落到哪个角色与引擎。`, status: 'active' },
    ],
    receipt: null,
    inboxState: null,
    matchedRuleId: null,
  };
}

export function buildDelegationTraceFrameFromReceipt(
  receipt: TaskRoutingReceipt,
  ctx: TraceBuildContext = {},
): DelegationTraceFrame {
  const entryId = ctx.entryNodeId ?? 'e_dry';
  const isConversation = entryId === 'e_chat';
  const turnStatus: TurnTraceStatus = ctx.turnStatus ?? (isConversation ? 'completed' : 'dryrun');
  const pattern = describeTopologyPattern(receipt);
  const faults = ctx.faults ?? { claudeRateLimited: false, agyQuotaBlocked: false };
  const globalFaultNodes: Record<string, NodeVisualTone> = {
    ...(faults.claudeRateLimited ? { eng_cl: 'blocked' } : {}),
    ...(faults.agyQuotaBlocked ? { eng_ag: 'blocked' } : {}),
  };

  const adapterLabel = adapterDisplayName(receipt.selectedAdapterId);
  const modelDisplay = receipt.selectedModel ?? `${adapterLabel} 默认模型`;

  if (receipt.isVerificationTurn) {
    const execTone: NodeVisualTone = turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : 'review';
    const deliveryTone: NodeVisualTone = turnStatus === 'completed' ? 'add' : turnStatus === 'failed' ? 'blocked' : 'pending';
    const verEng = ADAPTER_TO_ENG[receipt.selectedAdapterId] ?? 'eng_cx';
    const verAgent = (ctx.rosterAgents ?? []).find((a) => a.id === receipt.selectedRoleId);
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
        cr: buildRoleOverride('cr', receipt.selectedRoleId, receipt.selectedRoleName, receipt.selectedRoleMonogram, verAgent, {
          adapterId: receipt.selectedAdapterId,
          permissionMode: 'readonly_review',
        }),
      },
      engineOverrides: {
        [verEng]: {
          model: receipt.selectedModel,
          effort: receipt.selectedEffort,
          manualOverride: receipt.manualOverride === true,
          statusLabel: turnStatus === 'running' ? '复核中' : turnStatus === 'failed' ? '失败' : '已完成',
        },
      },
      nodeBeats: { int: 1, cr: 2, [verEng]: 3, diff: 3 },
      maxBeat: 3,
      edges: [
        { id: 'ver-1', from: 'int', to: 'cr', route: 'top-rail', railOffset: 0, tone: 'review', style: 'double-dash', badgeKind: 'pill', label: 'CR 独立复核', detail: '干净上下文自动唤醒独立复核', stepNum: 1, beat: 2 },
        { id: 'ver-2', from: 'cr', to: verEng, route: 'forward', tone: turnStatus === 'failed' ? 'del' : 'review', badgeKind: 'num', stepNum: 2, beat: 3, detail: `只读引擎 ${adapterLabel} (${modelDisplay})` },
        { id: 'ver-3', from: verEng, to: 'diff', route: 'forward', tone: turnStatus === 'completed' ? 'add' : 'blocked', style: turnStatus === 'completed' ? 'solid' : 'dashed', badgeKind: 'num', stepNum: 3, beat: 3, detail: '输出审阅结论' },
      ],
      steps: [
        { step: 1, title: '触发独立复核', detail: '写任务完成后自动切入干净只读上下文', status: 'done' },
        { step: 2, title: `执行复核 · ${receipt.selectedRoleName}`, detail: `${adapterLabel} · ${modelDisplay}${receipt.selectedEffort ? ` · ${receipt.selectedEffort}` : ''}`, status: turnStatus === 'running' ? 'active' : turnStatus === 'failed' ? 'failed' : 'done' },
        { step: 3, title: '输出审阅意见', detail: turnStatus === 'completed' ? '复核意见已回写至对话流' : '等待复核完成', status: turnStatus === 'completed' ? 'done' : turnStatus === 'failed' ? 'skipped' : 'pending' },
      ],
      receipt,
      inboxState: null,
      matchedRuleId: receipt.matchedRuleId,
    };
  }

  let selNode = resolveRoleNode(receipt.selectedRoleId, receipt.selectedRoleMonogram, receipt.selectedRoleName, receipt.selectedAdapterId, ctx);
  const matchedA = (ctx.rosterAgents ?? []).find((a) => a.id === receipt.selectedRoleId);
  const isIde =
    matchedA?.executionTarget === 'antigravity_ide' &&
    receipt.executionMode === 'direct_specialist' &&
    !receipt.readOnly &&
    receipt.manualOverride !== true;
  let selEng = isIde ? 'eng_ag_ide' : (ADAPTER_TO_ENG[receipt.selectedAdapterId] ?? ROLE_TO_ENG[selNode] ?? 'eng_cl');
  let selAdapter: AdapterId = receipt.selectedAdapterId;
  let selRoleAgent: RosterAgent | undefined = matchedA;
  let [usedFrom, usedReason] = [receipt.usedFallbackFromRoleId, receipt.usedFallbackReason];
  const blocked: { from: string; to: string; reason: string; shortReason: string }[] = [];
  let [roleFb, engFb] = [false, Boolean(receipt.usedFallbackReason)];

  const pBlk = simBlock(selEng, faults);
  if (pBlk) {
    blocked.push({ from: selNode, to: selEng, ...pBlk });
    const rule = ctx.group?.rules?.find((r) => r.id === receipt.matchedRuleId);
    let resolved = false;
    for (const altId of rule?.targetRoleIds ?? []) {
      if (altId === receipt.selectedRoleId) continue;
      const altA = (ctx.rosterAgents ?? []).find((a) => a.id === altId && a.enabled);
      const altN = resolveRoleNode(altId, altA?.monogram, altA?.displayName, altA?.adapterId, ctx);
      const altE = ADAPTER_TO_ENG[altA?.adapterId ?? ''] ?? ROLE_TO_ENG[altN] ?? 'eng_oc';
      if (!simBlock(altE, faults)) {
        usedFrom = receipt.selectedRoleId;
        usedReason = `引擎${pBlk.reason}，按规则顺延切换至「${altA?.displayName ?? altN.toUpperCase()}」`;
        selNode = altN;
        selEng = altE;
        selAdapter = altA?.adapterId ?? 'opencode';
        selRoleAgent = altA;
        roleFb = true;
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      usedFrom = receipt.selectedRoleId;
      usedReason = `主引擎${pBlk.reason}，自动顺延热备引擎 OpenCode`;
      selEng = 'eng_oc';
      selAdapter = 'opencode';
      engFb = true;
    }
  }

  const entryTone: NodeVisualTone = isConversation ? 'add' : 'active';
  const routerTone: NodeVisualTone = isConversation ? 'add' : 'active';
  const execTone: NodeVisualTone = turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : 'active';
  const deliveryTone: NodeVisualTone = turnStatus === 'completed' ? 'add' : turnStatus === 'failed' ? 'blocked' : 'pending';
  const useWorktreeDelivery =
    receipt.executionMode === 'planner_dag' ||
    ctx.isolationMode === 'worktree' ||
    (!isConversation && !receipt.readOnly && !isIde);

  const activeNodes: Record<string, NodeVisualTone> = {
    [entryId]: entryTone,
    router: routerTone,
    [selNode]: execTone,
    [selEng]: execTone,
    diff: deliveryTone,
  };
  const nodeBeats: Record<string, number> = { [entryId]: 1, router: 1, [selNode]: 2, [selEng]: 3, diff: 3 };

  const rp = receipt.matchedRuleIndex !== null ? `#${receipt.matchedRuleIndex} ` : '';
  const routeEdgeTone: EdgeTone = isConversation ? 'add' : 'verify';
  const execEdgeTone: EdgeTone = turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : toneFor(isIde ? 'antigravity_ide' : selAdapter);
  const deliveryEdgeTone: EdgeTone = turnStatus === 'completed' ? 'add' : 'blocked';
  const deliveryEdgeStyle: 'solid' | 'dashed' = turnStatus === 'completed' ? 'solid' : 'dashed';

  let stepCounter = 1;
  const nextStep = () => { const s = stepCounter; stepCounter += 1; return s; };

  const edges: FlowEdgeSpec[] = [
    { id: 'dr-1', from: entryId, to: 'router', route: 'forward', tone: routeEdgeTone, badgeKind: 'num', stepNum: nextStep(), beat: 1, detail: ctx.prompt ? `任务入站：${ctx.prompt.slice(0, 36)}` : '收到用户消息，进入分诊路由' },
    {
      id: 'dr-2', from: 'router', to: selNode, route: 'forward', tone: routeEdgeTone, badgeKind: 'pill',
      label: roleFb ? `${rp}顺延 ${selNode.toUpperCase()}` : `${rp}${receipt.executionMode === 'planner_dag' ? '升格 DAG' : '直派'}`,
      detail: receipt.matchedRuleName ? `命中规则 #${receipt.matchedRuleIndex ?? ''}「${receipt.matchedRuleName}」→ ${receipt.selectedRoleName}` : `分派至 ${receipt.selectedRoleName}`,
      stepNum: nextStep(), beat: 2,
    },
    {
      id: 'dr-3', from: selNode, to: selEng, route: 'forward', tone: execEdgeTone,
      badgeKind: receipt.manualOverride || engFb || isIde ? 'pill' : 'num',
      label: receipt.manualOverride ? '本轮手选' : isIde ? '伴生移交' : engFb ? '顺延 OpenCode' : undefined,
      detail: receipt.manualOverride ? `按本轮手选执行：${adapterDisplayName(selAdapter)} (${modelDisplay})` : isIde ? '直派非只读 · 移交 Antigravity IDE' : engFb ? '主引擎受限，顺延热备引擎' : `执行引擎 ${adapterDisplayName(selAdapter)} (${modelDisplay})`,
      stepNum: nextStep(), beat: 3,
    },
  ];

  let maxBeat = 3;
  const hasVerify =
    Boolean(receipt.verifyReviewerRoleId || receipt.verifyReviewerRoleName) &&
    !isIde &&
    !(receipt.executionMode === 'direct_specialist' && receipt.readOnly);

  if (receipt.executionMode === 'planner_dag') {
    const [feBlk, beBlk] = [simBlock('eng_ag', faults), simBlock('eng_cl', faults)];
    const [feE, beE] = [feBlk ? 'eng_oc' : 'eng_ag', beBlk ? 'eng_oc' : 'eng_cl'];
    const subTone: NodeVisualTone = turnStatus === 'completed' ? 'add' : 'pending';
    Object.assign(activeNodes, { fe: subTone, be: subTone, [feE]: subTone, [beE]: subTone, int: deliveryTone });
    Object.assign(nodeBeats, { fe: 3, be: 3, [feE]: 3, [beE]: 3, int: 3 });
    if (feBlk) { blocked.push({ from: 'fe', to: 'eng_ag', ...feBlk }); usedReason = usedReason ?? `DAG 子任务 FE 因 Antigravity ${feBlk.reason}顺延 OpenCode`; }
    if (beBlk) { blocked.push({ from: 'be', to: 'eng_cl', ...beBlk }); usedReason = usedReason ? `${usedReason}；BE 顺延 OpenCode` : `DAG 子任务 BE 因 Claude Code ${beBlk.reason}顺延 OpenCode`; }
    const both = Boolean(feBlk && beBlk);
    const dagStep = nextStep();
    edges.push(
      { id: 'dr-dag1', from: selNode, to: 'fe', route: 'col-arc', arcSide: 'left', arcOffset: 0, tone: feBlk ? 'opencode' : 'antigravity', style: deliveryEdgeStyle, detail: 'DAG 并行拆解 · FE', stepNum: dagStep, beat: 3 },
      { id: 'dr-dag2', from: selNode, to: 'be', route: 'col-arc', arcSide: 'left', arcOffset: 1, tone: beBlk ? 'opencode' : 'claude', style: deliveryEdgeStyle, detail: 'DAG 并行拆解 · BE', stepNum: dagStep, beat: 3 },
      { id: 'dr-fe-e', from: 'fe', to: feE, route: 'forward', tone: feBlk ? 'opencode' : 'antigravity', style: deliveryEdgeStyle, badgeKind: feBlk ? 'pill' : 'num', label: feBlk ? (both ? 'FE 顺延' : '顺延 OpenCode') : undefined, labelT: both ? 0.34 : 0.5, stepNum: dagStep, beat: 3, detail: feBlk ? 'FE 顺延热备 OpenCode' : '子 Worktree · Antigravity' },
      { id: 'dr-be-e', from: 'be', to: beE, route: 'forward', tone: beBlk ? 'opencode' : 'claude', style: deliveryEdgeStyle, badgeKind: beBlk ? 'pill' : 'num', label: beBlk ? (both ? 'BE 顺延' : '顺延 OpenCode') : undefined, labelT: both ? 0.56 : 0.5, stepNum: dagStep, beat: 3, detail: beBlk ? 'BE 顺延热备 OpenCode' : '子 Worktree · Claude Code' },
      { id: 'dr-fe-i', from: feE, to: 'int', mergedFrom: 'fe', route: 'forward', tone: deliveryEdgeTone, style: deliveryEdgeStyle, beat: 3, detail: 'FE 产出汇流集成 Worktree' },
      { id: 'dr-be-i', from: beE, to: 'int', mergedFrom: 'be', mergedOnly: both, route: 'forward', tone: deliveryEdgeTone, style: deliveryEdgeStyle, beat: 3, detail: 'BE 产出汇流集成 Worktree' },
      { id: 'dr-int', from: 'int', to: 'diff', route: 'vertical-down', tone: deliveryEdgeTone, style: deliveryEdgeStyle, badgeKind: 'num', stepNum: nextStep(), beat: 3, detail: '集成交付全宽 Diff 审阅' },
    );
  } else if (isIde) {
    activeNodes['cr'] = 'blocked';
    nodeBeats['cr'] = 4;
    maxBeat = 4;
    edges.push({ id: 'dr-ide', from: 'eng_ag_ide', to: 'diff', route: 'forward', tone: 'verify', style: 'dashed', badgeKind: 'pill', label: '跳过自动 CR', stepNum: nextStep(), beat: 3, detail: '伴生模式移交 IDE · 手动回 AD 审 Diff' });
  } else if (useWorktreeDelivery) {
    activeNodes['int'] = deliveryTone;
    nodeBeats['int'] = 3;
    edges.push(
      { id: 'dr-4', from: selEng, to: 'int', route: 'forward', tone: deliveryEdgeTone, style: deliveryEdgeStyle, badgeKind: 'num', stepNum: nextStep(), beat: 3, detail: '线程 Worktree 产出汇流' },
      { id: 'dr-5', from: 'int', to: 'diff', route: 'vertical-down', tone: deliveryEdgeTone, style: deliveryEdgeStyle, badgeKind: 'num', stepNum: nextStep(), beat: 3, detail: '推送全宽 Diff 审阅' },
    );
  } else if (receipt.readOnly) {
    edges.push({ id: 'dr-ro', from: selEng, to: 'diff', route: 'forward', tone: deliveryEdgeTone, style: deliveryEdgeStyle, badgeKind: 'pill', label: '只读直出', stepNum: nextStep(), beat: 3, detail: '只读分析结论直接回写对话（不改文件）' });
  } else {
    edges.push({ id: 'dr-local', from: selEng, to: 'diff', route: 'forward', tone: deliveryEdgeTone, style: deliveryEdgeStyle, badgeKind: 'num', stepNum: nextStep(), beat: 3, detail: '本地工作区执行并回写对话与变更记录' });
  }

  if (hasVerify) {
    activeNodes['cr'] = turnStatus === 'failed' ? 'blocked' : 'review';
    nodeBeats['cr'] = 4;
    maxBeat = 4;
    edges.push({
      id: 'dr-cr', from: useWorktreeDelivery ? 'int' : 'diff', to: 'cr', route: 'top-rail', railOffset: 0,
      tone: turnStatus === 'failed' ? 'blocked' : 'review', style: 'double-dash', badgeKind: 'pill', label: '完工后复核',
      detail: `完工后自动唤醒 ${receipt.verifyReviewerRoleName ?? 'CR 独立复核'}（只读）`, stepNum: nextStep(), beat: 4,
    });
  }

  blocked.forEach((be, i) => {
    if (!activeNodes[be.from]) { activeNodes[be.from] = 'blocked'; nodeBeats[be.from] = 2; }
    activeNodes[be.to] = 'blocked';
    nodeBeats[be.to] = 3;
    edges.push({ id: `dr-blk-${i}`, from: be.from, to: be.to, route: 'forward', tone: 'blocked', style: 'dashed', badgeKind: 'pill', label: `${be.shortReason}跳过`, detail: `跳过受限引擎：${be.reason}`, beat: 3 });
  });

  const previewReceipt: TaskRoutingReceipt = { ...receipt, selectedAdapterId: selAdapter, usedFallbackFromRoleId: usedFrom, usedFallbackReason: usedReason };
  const ruleText = receipt.matchedRuleIndex !== null && receipt.matchedRuleName !== null ? `规则 #${receipt.matchedRuleIndex}「${receipt.matchedRuleName}」` : receipt.tier === 'L0' ? 'L0 直达快轨' : '默认兜底策略';
  const statusLabel = turnStatus === 'running' ? '执行中' : turnStatus === 'completed' ? '已完成' : turnStatus === 'failed' ? '执行失败' : '试算预览';

  const localClock = formatLocalClockTime(ctx.startedAt);
  const steps: DelegationStepItem[] = [
    { step: 1, title: isConversation ? '收到对话消息' : '输入试算任务', detail: ctx.prompt ? ctx.prompt.slice(0, 60) : '进入委派路由分诊', status: 'done', ...(localClock ? { meta: localClock } : {}) },
    { step: 2, title: `分诊命中 · ${ruleText}`, detail: previewReceipt.usedFallbackReason ?? previewReceipt.reason ?? pattern.description, status: 'done', meta: `${previewReceipt.tier} · ${previewReceipt.latencyMs}ms` },
    {
      step: 3, title: `角色与引擎 · ${previewReceipt.selectedRoleName}`,
      detail: `${adapterDisplayName(selAdapter)} · ${modelDisplay}${previewReceipt.selectedEffort ? ` · 推理 ${previewReceipt.selectedEffort}` : ''}${previewReceipt.readOnly ? ' · 只读' : ''}`,
      status: turnStatus === 'running' ? 'active' : turnStatus === 'failed' ? 'failed' : turnStatus === 'completed' ? 'done' : 'active',
      meta: previewReceipt.manualOverride ? '本轮手选' : statusLabel,
    },
    {
      step: 4,
      title: useWorktreeDelivery ? 'Worktree 隔离汇流与审阅' : receipt.readOnly ? '只读结论直出' : '回写对话与变更追踪',
      detail: turnStatus === 'completed' ? '本轮已落库并完成工作区核验' : turnStatus === 'failed' ? '执行中断或触发保护拦截，未进入交付阶段' : turnStatus === 'running' ? '等待当前引擎执行完成' : '预计交付路径（试算不会改动文件）',
      status: turnStatus === 'completed' ? 'done' : turnStatus === 'failed' ? 'skipped' : 'pending',
    },
  ];
  if (hasVerify) {
    steps.push({ step: 5, title: `完工后独立复核 · ${receipt.verifyReviewerRoleName ?? 'CR 独立复核'}`, detail: '将在干净只读会话中独立审查本轮改动', status: turnStatus === 'failed' ? 'skipped' : 'pending', meta: 'Maker-Checker' });
  }

  const badge = isConversation
    ? `${pattern.shortLabel}${receipt.matchedRuleIndex !== null ? ` · #${receipt.matchedRuleIndex}` : ''}${receipt.manualOverride ? ' · 本轮手选' : ''}`
    : receipt.matchedRuleIndex !== null ? `试算命中 #${receipt.matchedRuleIndex}` : '试算派工路径';
  const frameTone: DelegationTraceFrame['tone'] = turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : 'verify';

  const revAgent = receipt.verifyReviewerRoleId ? (ctx.rosterAgents ?? []).find((a) => a.id === receipt.verifyReviewerRoleId) : undefined;
  const roleOverrides: Record<string, RoleNodeOverride> = {
    [selNode]: buildRoleOverride(
      selNode,
      roleFb ? selRoleAgent?.id : receipt.selectedRoleId,
      roleFb ? (selRoleAgent?.displayName ?? receipt.selectedRoleName) : receipt.selectedRoleName,
      roleFb ? selRoleAgent?.monogram : receipt.selectedRoleMonogram,
      selRoleAgent,
      { adapterId: isIde ? 'antigravity_ide' : selAdapter, permissionMode: receipt.readOnly ? 'readonly_review' : (selRoleAgent?.permissionMode ?? 'workspace_write') },
    ),
    ...(hasVerify && receipt.verifyReviewerRoleName
      ? {
          cr: buildRoleOverride('cr', receipt.verifyReviewerRoleId, receipt.verifyReviewerRoleName, revAgent?.monogram, revAgent, {
            permissionMode: 'readonly_review',
          }),
        }
      : {}),
  };

  return {
    source: isConversation ? 'live_ws' : 'dryrun',
    turnStatus,
    pattern,
    badge,
    tone: frameTone,
    narration: `${previewReceipt.selectedRoleName}（${adapterDisplayName(selAdapter)} · ${modelDisplay}）· ${previewReceipt.usedFallbackReason ?? previewReceipt.reason ?? pattern.description}`,
    meta: `${pattern.label} · ${statusLabel} · ${previewReceipt.tier} · ${previewReceipt.latencyMs}ms`,
    nodes: activeNodes,
    globalFaultNodes,
    roleOverrides,
    engineOverrides: {
      [selEng]: { model: previewReceipt.selectedModel, effort: previewReceipt.selectedEffort, manualOverride: previewReceipt.manualOverride === true, statusLabel },
    },
    nodeBeats,
    maxBeat,
    edges,
    steps,
    receipt: previewReceipt,
    inboxState: null,
    matchedRuleId: receipt.matchedRuleId,
  };
}

export function buildDelegationTraceFrameFromRule(
  rule: TaskRoutingRule,
  ruleIndex: number,
  ctx: TraceBuildContext = {},
): DelegationTraceFrame {
  const agents = ctx.rosterAgents ?? [];
  const execMode = rule.executionMode === 'planner_dag' ? 'planner_dag' : 'direct_specialist';
  const roleId = execMode === 'planner_dag' ? (ctx.group?.mainPlannerRoleId ?? rule.targetRoleIds[0] ?? 'preset_main_planner') : (rule.targetRoleIds[0] ?? 'preset_backend_executor');
  const [a, rev] = [agents.find((x) => x.id === roleId), rule.verifyReviewerRoleId ? agents.find((x) => x.id === rule.verifyReviewerRoleId) : undefined];
  return {
    ...buildDelegationTraceFrameFromReceipt(
      {
        routingGroupId: ctx.group?.id ?? null, tier: 'L1', matchedRuleId: rule.id, matchedRuleIndex: ruleIndex + 1, matchedRuleName: rule.name,
        executionMode: execMode, selectedRoleId: roleId, selectedRoleName: a?.displayName ?? roleId, selectedRoleMonogram: a?.monogram ?? null,
        selectedAdapterId: a?.adapterId ?? 'codex', selectedModel: a?.model ?? null, selectedEffort: rule.effortOverride ?? a?.reasoningEffort ?? null,
        readOnly: execMode === 'planner_dag' || a?.permissionMode === 'readonly_review', usedFallbackFromRoleId: null, usedFallbackReason: null,
        verifyReviewerRoleId: rule.verifyReviewerRoleId, verifyReviewerRoleName: rev?.displayName ?? (rule.verifyReviewerRoleId ? 'CR 独立复核' : null),
        isVerificationTurn: false, difficulty: null, category: null, isCrossDomainMultiStep: execMode === 'planner_dag',
        reason: `规则 #${ruleIndex + 1}「${rule.name}」路径预览`, latencyMs: 0,
      },
      { ...ctx, turnStatus: 'dryrun' },
    ),
    source: 'rule_preview',
    badge: `规则 #${ruleIndex + 1} 预览`,
  };
}

export function applyDomainEventToTraceFrame(
  prev: DelegationTraceFrame | null,
  event: EventEnvelope,
  ctx: TraceBuildContext = {},
): DelegationTraceFrame | null {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  if (event.event_type === 'routing.decided' && p['receipt'] && typeof p['receipt'] === 'object') {
    return buildDelegationTraceFrameFromReceipt(p['receipt'] as TaskRoutingReceipt, { ...ctx, entryNodeId: 'e_chat', turnStatus: 'running', startedAt: event.created_at });
  }
  if (event.event_type === 'permission.requested') {
    const eid = ADAPTER_TO_ENG[typeof p['adapterId'] === 'string' ? p['adapterId'] : 'claude-code'] ?? 'eng_cl';
    return {
      source: 'live_ws', turnStatus: 'running', pattern: prev?.pattern ?? null, badge: '等待权限审批', tone: 'attend',
      narration: `运行态拦截：${String(p['command'] ?? p['toolName'] ?? '越界操作')} 已挂起并送入收件箱审批。`,
      meta: '等待处理 · permission.requested',
      nodes: { ...(prev?.nodes ?? {}), [eid]: 'attend', inbox: 'attend' },
      engineOverrides: prev?.engineOverrides,
      nodeBeats: null, maxBeat: 4,
      edges: [...(prev?.edges ?? []), { id: `ws-perm-${event.seq_id}`, from: eid, to: 'inbox', route: 'bottom-rail', tone: 'attend', badgeKind: 'pill', label: '需要你审批', detail: '实时权限审批挂起' }],
      steps: [...(prev?.steps ?? []), { step: (prev?.steps.length ?? 0) + 1, title: '等待权限审批', detail: String(p['command'] ?? p['toolName'] ?? '越界操作'), status: 'active', meta: '收件箱' }],
      receipt: prev?.receipt ?? null,
      inboxState: { tone: 'attend', pill: '实时权限待审批', sub: '请前往收件箱决定放行或拒绝。' },
      matchedRuleId: prev?.matchedRuleId ?? null,
    };
  }
  return prev;
}

function buildEngMap(rawEdges: readonly FlowEdgeSpec[], rawNodes: Readonly<Record<string, NodeVisualTone>>): Record<string, string> {
  const map: Record<string, string> = { ...ENGINE_TO_ROLE };
  for (const r of ['ar', 'mp', 'cr', 'fe', 'be', 'qk']) {
    if (rawNodes[r] && rawNodes[r] !== 'blocked' && ROLE_TO_ENG[r]) map[ROLE_TO_ENG[r]!] = r;
  }
  for (const e of rawEdges) {
    if (e.tone === 'blocked') continue;
    if (BASE_FLOW_NODES[e.from]?.lane === 'roles' && BASE_FLOW_NODES[e.to]?.lane === 'engines') map[e.to] = e.from;
    else if (BASE_FLOW_NODES[e.from]?.lane === 'engines' && BASE_FLOW_NODES[e.to]?.lane === 'roles') map[e.from] = e.to;
  }
  return map;
}

export function remapEdgesForView(edges: readonly FlowEdgeSpec[], rawNodes: Readonly<Record<string, NodeVisualTone>>, view: FlowNodeView, isBase: boolean): FlowEdgeSpec[] {
  if (view !== 'merged') return edges.filter((e) => !e.mergedOnly);
  const engMap = isBase ? ENGINE_TO_ROLE : buildEngMap(edges, rawNodes);
  const res = (id: string, e: FlowEdgeSpec, side: 'from' | 'to') =>
    side === 'from' && e.mergedFrom ? e.mergedFrom : side === 'to' && e.mergedTo ? e.mergedTo
      : BASE_FLOW_NODES[id]?.lane !== 'engines' ? id
      : BASE_FLOW_NODES[e.from]?.lane === 'roles' ? e.from
      : BASE_FLOW_NODES[e.to]?.lane === 'roles' ? e.to
      : (engMap[id] ?? ENGINE_TO_ROLE[id] ?? 'be');
  const out: FlowEdgeSpec[] = [];
  const seen = new Set<string>();
  const selfCounts: Record<string, number> = {};
  const dropped = new Set<number>();
  const kept = new Set<number>();
  for (const e of edges) {
    const [from, to] = [res(e.from, e, 'from'), res(e.to, e, 'to')];
    if (from === to && e.route !== 'top-self') {
      if (!isBase && !e.trail && e.badgeKind === 'pill' && e.label && !seen.has(`${from}:s:${e.id}`)) {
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
    ? out.map((e) => (e.badgeKind === 'num' && e.stepNum !== undefined ? { ...e, stepNum: e.stepNum - removed.filter((r) => r < e.stepNum!).length } : e))
    : out;
}

export function getEffectiveNodeStates(frame: DelegationTraceFrame, canvasMode: FlowCanvasMode, view: FlowNodeView): Record<string, NodeVisualTone> {
  const base: Record<string, NodeVisualTone> = canvasMode === 'overview' && frame.globalFaultNodes ? { ...frame.globalFaultNodes, ...frame.nodes } : { ...frame.nodes };
  if (view !== 'merged') return base;
  const engMap = buildEngMap(frame.edges, base);
  const prio: Record<NodeVisualTone, number> = { attend: 7, del: 6, active: 5, review: 4, add: 3, pending: 2, blocked: 1 };
  for (const [id, st] of Object.entries(base)) {
    const host = BASE_FLOW_NODES[id]?.lane === 'engines' ? engMap[id] : undefined;
    if (host && (!base[host] || prio[st] > prio[base[host]!])) base[host] = st;
  }
  return base;
}

export function computeFocusNodeSet(frame: DelegationTraceFrame, view: FlowNodeView): Set<string> {
  const set = new Set<string>(Object.keys(view === 'merged' ? getEffectiveNodeStates({ ...frame, globalFaultNodes: undefined }, 'focus', view) : frame.nodes));
  for (const e of remapEdgesForView(frame.edges, frame.nodes, view, false)) { set.add(e.from); set.add(e.to); }
  if (frame.inboxState) set.add('inbox');
  return set;
}

export function computeLineage(seeds: readonly string[], activeEdges: readonly FlowEdgeSpec[]): { readonly lineageNodes: Set<string>; readonly lineageEdgeIds: Set<string> } {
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
        if (!seen.has(next)) { seen.add(next); q.push(next); }
      }
    }
  }
  return { lineageNodes, lineageEdgeIds };
}
