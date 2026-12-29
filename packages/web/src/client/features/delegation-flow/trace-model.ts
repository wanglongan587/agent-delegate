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
  type DelegationStepItem,
  type DelegationTraceFrame,
  describeTopologyPattern,
  type EdgeTone,
  type FlowEdgeSpec,
  type NodeVisualTone,
  ROLE_TO_ENG,
  type RoleNodeOverride,
  type TraceBuildContext,
  type TurnTraceStatus,
} from './trace-types.js';
import {
  appendDeliveryTopologyEdges,
  type BlockedTransition,
  buildRoleOverride,
  buildVerificationTraceFrame,
  formatLocalClockTime,
  resolveRoleNode,
  simBlock,
  toneFor,
} from './trace-receipt-helpers.js';

export function buildIdleGroupOverviewFrame(
  group: TaskRoutingGroup | null,
  rosterAgents: readonly RosterAgent[],
): DelegationTraceFrame {
  const enabledRules = (group?.rules ?? []).filter((r) => r.enabled);
  const nodes: Record<string, NodeVisualTone> = { e_dry: 'active', router: 'active' };
  const edges: FlowEdgeSpec[] = [
    {
      id: 'ov-0',
      from: 'e_dry',
      to: 'router',
      route: 'forward',
      tone: 'verify',
      badgeKind: 'num',
      stepNum: 1,
      detail: '输入任务文案进行试算',
    },
  ];
  const seenRole = new Set<string>();
  for (const rule of enabledRules) {
    const targetId =
      rule.executionMode === 'planner_dag'
        ? (group?.mainPlannerRoleId ?? rule.targetRoleIds[0])
        : rule.targetRoleIds[0];
    if (!targetId) continue;
    const agent = rosterAgents.find((a) => a.id === targetId);
    const slot = resolveRoleNode(targetId, agent?.monogram, agent?.displayName, agent?.adapterId, {
      group,
      rosterAgents,
    });
    if (seenRole.has(slot)) continue;
    seenRole.add(slot);
    nodes[slot] = 'pending';
    const engId = ADAPTER_TO_ENG[agent?.adapterId ?? ''] ?? ROLE_TO_ENG[slot] ?? 'eng_cx';
    nodes[engId] = 'pending';
    edges.push(
      {
        id: `ov-r-${slot}`,
        from: 'router',
        to: slot,
        route: 'forward',
        tone: 'verify',
        style: 'dashed',
        trail: true,
        detail: `规则覆盖：${rule.name}`,
      },
      {
        id: `ov-e-${slot}`,
        from: slot,
        to: engId,
        route: 'forward',
        tone: toneFor(agent?.adapterId),
        style: 'dashed',
        trail: true,
        detail: `绑定引擎 ${agent?.adapterId ?? ''}`,
      },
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
      {
        step: 1,
        title: '选择试算任务或点击规则行',
        detail: `当前已启用 ${enabledRules.length} 条派工规则，可立即试算任意任务将落到哪个角色与引擎。`,
        status: 'active',
      },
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
    const verAgent = (ctx.rosterAgents ?? []).find((a) => a.id === receipt.selectedRoleId);
    return buildVerificationTraceFrame(receipt, {
      isConversation,
      turnStatus,
      pattern,
      globalFaultNodes,
      adapterLabel,
      modelDisplay,
      verAgent,
    });
  }

  let selNode = resolveRoleNode(
    receipt.selectedRoleId,
    receipt.selectedRoleMonogram,
    receipt.selectedRoleName,
    receipt.selectedAdapterId,
    ctx,
  );
  const matchedA = (ctx.rosterAgents ?? []).find((a) => a.id === receipt.selectedRoleId);
  const isIde =
    matchedA?.executionTarget === 'antigravity_ide' &&
    receipt.executionMode === 'direct_specialist' &&
    !receipt.readOnly &&
    receipt.manualOverride !== true;
  let selEng = isIde
    ? 'eng_ag_ide'
    : (ADAPTER_TO_ENG[receipt.selectedAdapterId] ?? ROLE_TO_ENG[selNode] ?? 'eng_cl');
  let selAdapter: AdapterId = receipt.selectedAdapterId;
  let selRoleAgent: RosterAgent | undefined = matchedA;
  let [usedFrom, usedReason] = [receipt.usedFallbackFromRoleId, receipt.usedFallbackReason];
  const blocked: BlockedTransition[] = [];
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

  const hasVerify =
    Boolean(receipt.verifyReviewerRoleId || receipt.verifyReviewerRoleName) &&
    !isIde &&
    !(receipt.executionMode === 'direct_specialist' && receipt.readOnly);
  if (hasVerify && selNode === 'cr') {
    selNode = 'be';
  }

  const entryTone: NodeVisualTone = isConversation ? 'add' : 'active';
  const routerTone: NodeVisualTone = isConversation ? 'add' : 'active';
  const execTone: NodeVisualTone =
    turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : 'active';
  const deliveryTone: NodeVisualTone =
    turnStatus === 'completed' ? 'add' : turnStatus === 'failed' ? 'blocked' : 'pending';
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
  const nodeBeats: Record<string, number> = {
    [entryId]: 1,
    router: 1,
    [selNode]: 2,
    [selEng]: 3,
    diff: 3,
  };

  const rp = receipt.matchedRuleIndex !== null ? `#${receipt.matchedRuleIndex} ` : '';
  const routeEdgeTone: EdgeTone = isConversation ? 'add' : 'verify';
  const execEdgeTone: EdgeTone =
    turnStatus === 'failed'
      ? 'del'
      : turnStatus === 'completed'
        ? 'add'
        : toneFor(isIde ? 'antigravity_ide' : selAdapter);
  const deliveryEdgeTone: EdgeTone = turnStatus === 'completed' ? 'add' : 'blocked';
  const deliveryEdgeStyle: 'solid' | 'dashed' = turnStatus === 'completed' ? 'solid' : 'dashed';

  let stepCounter = 1;
  const nextStep = () => {
    const s = stepCounter;
    stepCounter += 1;
    return s;
  };

  const edges: FlowEdgeSpec[] = [
    {
      id: 'dr-1',
      from: entryId,
      to: 'router',
      route: 'forward',
      tone: routeEdgeTone,
      badgeKind: 'num',
      stepNum: nextStep(),
      beat: 1,
      detail: ctx.prompt ? `任务入站：${ctx.prompt.slice(0, 36)}` : '收到用户消息，进入分诊路由',
    },
    {
      id: 'dr-2',
      from: 'router',
      to: selNode,
      route: 'forward',
      tone: routeEdgeTone,
      badgeKind: 'pill',
      label: roleFb
        ? `${rp}顺延 ${selNode.toUpperCase()}`
        : `${rp}${receipt.executionMode === 'planner_dag' ? '升格 DAG' : '直派'}`,
      detail: receipt.matchedRuleName
        ? `命中规则 #${receipt.matchedRuleIndex ?? ''}「${receipt.matchedRuleName}」→ ${receipt.selectedRoleName}`
        : `分派至 ${receipt.selectedRoleName}`,
      stepNum: nextStep(),
      beat: 2,
    },
    {
      id: 'dr-3',
      from: selNode,
      to: selEng,
      route: 'forward',
      tone: execEdgeTone,
      badgeKind: receipt.manualOverride || engFb || isIde ? 'pill' : 'num',
      label: receipt.manualOverride
        ? '本轮手选'
        : isIde
          ? '伴生移交'
          : engFb
            ? '顺延 OpenCode'
            : undefined,
      detail: receipt.manualOverride
        ? `按本轮手选执行：${adapterDisplayName(selAdapter)} (${modelDisplay})`
        : isIde
          ? '直派非只读 · 移交 Antigravity IDE'
          : engFb
            ? '主引擎受限，顺延热备引擎'
            : `执行引擎 ${adapterDisplayName(selAdapter)} (${modelDisplay})`,
      stepNum: nextStep(),
      beat: 3,
    },
  ];

  const { maxBeat, usedReason: finalUsedReason } = appendDeliveryTopologyEdges({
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
    usedReason,
    deliveryTone,
    deliveryEdgeTone,
    deliveryEdgeStyle,
    nextStep,
  });
  usedReason = finalUsedReason;

  const previewReceipt: TaskRoutingReceipt = {
    ...receipt,
    selectedAdapterId: selAdapter,
    usedFallbackFromRoleId: usedFrom,
    usedFallbackReason: usedReason,
  };
  const ruleText =
    receipt.matchedRuleIndex !== null && receipt.matchedRuleName !== null
      ? `规则 #${receipt.matchedRuleIndex}「${receipt.matchedRuleName}」`
      : receipt.tier === 'L0'
        ? 'L0 直达快轨'
        : '默认兜底策略';
  const statusLabel =
    turnStatus === 'running'
      ? '执行中'
      : turnStatus === 'completed'
        ? '已完成'
        : turnStatus === 'failed'
          ? '执行失败'
          : '试算预览';

  const localClock = formatLocalClockTime(ctx.startedAt);
  const steps: DelegationStepItem[] = [
    {
      step: 1,
      title: isConversation ? '收到对话消息' : '输入试算任务',
      detail: ctx.prompt ? ctx.prompt.slice(0, 60) : '进入委派路由分诊',
      status: 'done',
      ...(localClock ? { meta: localClock } : {}),
    },
    {
      step: 2,
      title: `分诊命中 · ${ruleText}`,
      detail: previewReceipt.usedFallbackReason ?? previewReceipt.reason ?? pattern.description,
      status: 'done',
      meta: `${previewReceipt.tier} · ${previewReceipt.latencyMs}ms`,
    },
    {
      step: 3,
      title: `角色与引擎 · ${previewReceipt.selectedRoleName}`,
      detail: `${adapterDisplayName(selAdapter)} · ${modelDisplay}${previewReceipt.selectedEffort ? ` · 推理 ${previewReceipt.selectedEffort}` : ''}${previewReceipt.readOnly ? ' · 只读' : ''}`,
      status:
        turnStatus === 'running'
          ? 'active'
          : turnStatus === 'failed'
            ? 'failed'
            : turnStatus === 'completed'
              ? 'done'
              : 'active',
      meta: previewReceipt.manualOverride ? '本轮手选' : statusLabel,
    },
    {
      step: 4,
      title: useWorktreeDelivery
        ? 'Worktree 隔离汇流与审阅'
        : receipt.readOnly
          ? '只读结论直出'
          : '回写对话与变更追踪',
      detail:
        turnStatus === 'completed'
          ? '本轮已落库并完成工作区核验'
          : turnStatus === 'failed'
            ? '执行中断或触发保护拦截，未进入交付阶段'
            : turnStatus === 'running'
              ? '等待当前引擎执行完成'
              : '预计交付路径（试算不会改动文件）',
      status: turnStatus === 'completed' ? 'done' : turnStatus === 'failed' ? 'skipped' : 'pending',
    },
  ];
  if (hasVerify) {
    steps.push({
      step: 5,
      title: `完工后独立复核 · ${receipt.verifyReviewerRoleName ?? 'CR 独立复核'}`,
      detail: '将在干净只读会话中独立审查本轮改动',
      status: turnStatus === 'failed' ? 'skipped' : 'pending',
      meta: 'Maker-Checker',
    });
  }

  const badge = isConversation
    ? `${pattern.shortLabel}${receipt.matchedRuleIndex !== null ? ` · #${receipt.matchedRuleIndex}` : ''}${receipt.manualOverride ? ' · 本轮手选' : ''}`
    : receipt.matchedRuleIndex !== null
      ? `试算命中 #${receipt.matchedRuleIndex}`
      : '试算派工路径';
  const frameTone: DelegationTraceFrame['tone'] =
    turnStatus === 'failed' ? 'del' : turnStatus === 'completed' ? 'add' : 'verify';

  const revAgent = receipt.verifyReviewerRoleId
    ? (ctx.rosterAgents ?? []).find((a) => a.id === receipt.verifyReviewerRoleId)
    : undefined;
  const roleOverrides: Record<string, RoleNodeOverride> = {
    [selNode]: buildRoleOverride(
      selNode,
      roleFb ? selRoleAgent?.id : receipt.selectedRoleId,
      roleFb ? (selRoleAgent?.displayName ?? receipt.selectedRoleName) : receipt.selectedRoleName,
      roleFb ? selRoleAgent?.monogram : receipt.selectedRoleMonogram,
      selRoleAgent,
      {
        adapterId: isIde ? 'antigravity_ide' : selAdapter,
        permissionMode: receipt.readOnly
          ? 'readonly_review'
          : (selRoleAgent?.permissionMode ?? 'workspace_write'),
      },
    ),
    ...(hasVerify && receipt.verifyReviewerRoleName
      ? {
          cr: buildRoleOverride(
            'cr',
            receipt.verifyReviewerRoleId,
            receipt.verifyReviewerRoleName,
            revAgent?.monogram,
            revAgent,
            { permissionMode: 'readonly_review' },
          ),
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
      [selEng]: {
        model: previewReceipt.selectedModel,
        effort: previewReceipt.selectedEffort,
        manualOverride: previewReceipt.manualOverride === true,
        statusLabel,
      },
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
  const roleId =
    execMode === 'planner_dag'
      ? (ctx.group?.mainPlannerRoleId ?? rule.targetRoleIds[0] ?? 'preset_main_planner')
      : (rule.targetRoleIds[0] ?? 'preset_backend_executor');
  const [a, rev] = [
    agents.find((x) => x.id === roleId),
    rule.verifyReviewerRoleId ? agents.find((x) => x.id === rule.verifyReviewerRoleId) : undefined,
  ];
  return {
    ...buildDelegationTraceFrameFromReceipt(
      {
        routingGroupId: ctx.group?.id ?? null,
        tier: 'L1',
        matchedRuleId: rule.id,
        matchedRuleIndex: ruleIndex + 1,
        matchedRuleName: rule.name,
        executionMode: execMode,
        selectedRoleId: roleId,
        selectedRoleName: a?.displayName ?? roleId,
        selectedRoleMonogram: a?.monogram ?? null,
        selectedAdapterId: a?.adapterId ?? 'codex',
        selectedModel: a?.model ?? null,
        selectedEffort: rule.effortOverride ?? a?.reasoningEffort ?? null,
        readOnly: execMode === 'planner_dag' || a?.permissionMode === 'readonly_review',
        usedFallbackFromRoleId: null,
        usedFallbackReason: null,
        verifyReviewerRoleId: rule.verifyReviewerRoleId,
        verifyReviewerRoleName:
          rev?.displayName ?? (rule.verifyReviewerRoleId ? 'CR 独立复核' : null),
        isVerificationTurn: false,
        difficulty: null,
        category: null,
        isCrossDomainMultiStep: execMode === 'planner_dag',
        reason: `规则 #${ruleIndex + 1}「${rule.name}」路径预览`,
        latencyMs: 0,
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
    return buildDelegationTraceFrameFromReceipt(p['receipt'] as TaskRoutingReceipt, {
      ...ctx,
      entryNodeId: 'e_chat',
      turnStatus: 'running',
      startedAt: event.created_at,
    });
  }
  if (event.event_type === 'permission.requested') {
    const eid =
      ADAPTER_TO_ENG[typeof p['adapterId'] === 'string' ? p['adapterId'] : 'claude-code'] ??
      'eng_cl';
    return {
      source: 'live_ws',
      turnStatus: 'running',
      pattern: prev?.pattern ?? null,
      badge: '等待权限审批',
      tone: 'attend',
      narration: `运行态拦截：${String(p['command'] ?? p['toolName'] ?? '越界操作')} 已挂起并送入收件箱审批。`,
      meta: '等待处理 · permission.requested',
      nodes: { ...(prev?.nodes ?? {}), [eid]: 'attend', inbox: 'attend' },
      engineOverrides: prev?.engineOverrides,
      nodeBeats: null,
      maxBeat: 4,
      edges: [
        ...(prev?.edges ?? []),
        {
          id: `ws-perm-${event.seq_id}`,
          from: eid,
          to: 'inbox',
          route: 'bottom-rail',
          tone: 'attend',
          badgeKind: 'pill',
          label: '需要你审批',
          detail: '实时权限审批挂起',
        },
      ],
      steps: [
        ...(prev?.steps ?? []),
        {
          step: (prev?.steps.length ?? 0) + 1,
          title: '等待权限审批',
          detail: String(p['command'] ?? p['toolName'] ?? '越界操作'),
          status: 'active',
          meta: '收件箱',
        },
      ],
      receipt: prev?.receipt ?? null,
      inboxState: { tone: 'attend', pill: '实时权限待审批', sub: '请前往收件箱决定放行或拒绝。' },
      matchedRuleId: prev?.matchedRuleId ?? null,
    };
  }
  return prev;
}
