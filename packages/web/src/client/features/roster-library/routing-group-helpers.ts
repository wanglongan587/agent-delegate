import {
  clampEffortToSupported,
  type DoctorReport,
  type DriversModelsResponse,
  type DryRunRoutingRequestInput,
  getEngineAvailability,
  type ReasoningEffort,
  type RosterAgent,
  type RoutingConditionChip,
  type RoutingExecutionMode,
  supportsPlannerMcp,
  type TaskCategory,
  type TaskDifficulty,
  type TaskRoutingGroup,
  type TaskRoutingReceipt,
  type TaskRoutingRule,
} from '@agent-delegate/contracts';

export const DIFFICULTY_LABELS: Readonly<Record<TaskDifficulty, string>> = {
  simple: '简单',
  medium: '中等',
  hard: '高难',
};

export const CATEGORY_LABELS: Readonly<Record<TaskCategory, string>> = {
  solution_design: '方案设计',
  plan_review: '方案审核',
  code_review: '代码审核',
  frontend: '前端页面',
  backend: '后端核心',
  test_debug: '测试排查',
  quick_edit: '轻量快修',
  docs_ops: '文档配置',
};

export const EXECUTION_MODE_LABELS: Readonly<Record<RoutingExecutionMode, string>> = {
  auto_by_scope: '自动按范围直派/拆解',
  direct_specialist: '专职直派（免主规划器）',
  planner_dag: '主规划器只读拆解 DAG',
};

export const REVISION_SOURCE_LABELS: Readonly<Record<string, string>> = {
  seed: '初始化',
  manual: '手动保存',
  nl_compile: '智能修改',
  rollback: '版本回滚',
  recommended_team: '推荐团队',
};

export const NL_EXAMPLE_PROMPTS = [
  '方案设计、方案审核、代码审核等高难度任务交给 gpt 系列的模型执行，前端页面开发等交给 antigravity 执行，简单的任务开发可以交给 pi agent 中的普通大模型',
  '把高难架构设计和安全审计交给 GPT 只读审核员，后端核心开发交给 Claude，简单文档和小修交给 Pi 快修助手',
  '关闭自动审核',
];

export const DRY_RUN_SAMPLES = [
  { label: '简单快修', prompt: '把 README 里的端口号示例改成 4310' },
  { label: '前端页面', prompt: '重新设计设置页角色卡片的空状态与悬停交互' },
  { label: '代码审核', prompt: '全面审核这套并发队列锁机制是否存在竞态死锁风险' },
  {
    label: '跨模块大任务',
    prompt: '请完成跨模块前后端联调开发：新增数据库迁移并更新前端设置页面和服务端 API',
  },
];

export function formatConditionChip(chip: RoutingConditionChip): string {
  switch (chip.kind) {
    case 'difficulty':
      return `难度: ${chip.values.map((v) => DIFFICULTY_LABELS[v] ?? v).join(' / ')}`;
    case 'category':
      return `类型: ${chip.values.map((v) => CATEGORY_LABELS[v] ?? v).join(' / ')}`;
    case 'intent':
      return `意图是: ${chip.description}`;
    case 'path_glob':
      return `路径匹配: ${chip.globs.join(', ')}`;
    case 'token_min':
      return `≥ ${chip.minTokens} token`;
    case 'has_image':
      return '包含图片附件';
    case 'subtask_origin':
      return '子代理发出';
    case 'keyword_or_slash':
      return `关键词: ${chip.patterns.join(', ')}`;
    case 'cross_domain':
      return '涉及跨前后端多模块';
  }
}

export function synthesizeFallbackGroup(
  agents: readonly RosterAgent[],
  workspaceId: string | null,
): TaskRoutingGroup {
  const planner =
    agents.find((a) => a.enabled && a.canDelegate && supportsPlannerMcp(a.adapterId)) ??
    agents.find((a) => supportsPlannerMcp(a.adapterId)) ??
    agents[0];
  const mainPlannerRoleId = planner?.id ?? 'preset_main_planner';
  const pool = agents.filter((a) => a.id !== mainPlannerRoleId).map((a) => a.id);
  return {
    id: 'rg_global_default',
    workspaceId,
    name: '高低搭配智能路由组',
    note: '高难设计与审核(高推理只读) · 前端页面(专职前端) · 简单任务(轻量直派) · 跨模块复杂任务(主规划器拆解)',
    mainPlannerRoleId,
    fallbackPlannerRoleIds: [],
    classifierConfig: { mode: 'auto_fast', model: null, confidenceThreshold: 0.45 },
    candidateRolePoolIds: pool,
    rules: [],
    revision: 1,
    updatedAt: new Date().toISOString(),
  };
}

export interface RoutingGroupDraftBaseline {
  readonly name: string;
  readonly note: string;
  readonly mainPlannerRoleId: string;
  readonly fallbackPlannerRoleIds: readonly string[];
  readonly candidateRolePoolIds: readonly string[];
  readonly rules: readonly TaskRoutingRule[];
}

export function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function sameConditionChip(a: RoutingConditionChip, b: RoutingConditionChip): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'difficulty':
      return b.kind === 'difficulty' && sameStringList(a.values, b.values);
    case 'category':
      return b.kind === 'category' && sameStringList(a.values, b.values);
    case 'intent':
      return b.kind === 'intent' && a.description === b.description;
    case 'path_glob':
      return b.kind === 'path_glob' && sameStringList(a.globs, b.globs);
    case 'token_min':
      return b.kind === 'token_min' && a.minTokens === b.minTokens;
    case 'keyword_or_slash':
      return b.kind === 'keyword_or_slash' && sameStringList(a.patterns, b.patterns);
    case 'has_image':
    case 'subtask_origin':
    case 'cross_domain':
      return true;
  }
}

export function sameRoutingRuleList(
  a: readonly TaskRoutingRule[],
  b: readonly TaskRoutingRule[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (
      ra.id !== rb.id ||
      ra.enabled !== rb.enabled ||
      ra.priority !== rb.priority ||
      ra.name !== rb.name ||
      ra.effortOverride !== rb.effortOverride ||
      ra.executionMode !== rb.executionMode ||
      ra.verifyReviewerRoleId !== rb.verifyReviewerRoleId ||
      !sameStringList(ra.targetRoleIds, rb.targetRoleIds) ||
      ra.conditions.length !== rb.conditions.length
    ) {
      return false;
    }
    for (let c = 0; c < ra.conditions.length; c += 1) {
      if (!sameConditionChip(ra.conditions[c]!, rb.conditions[c]!)) {
        return false;
      }
    }
  }
  return true;
}

export function cloneRoutingRule(rule: TaskRoutingRule): TaskRoutingRule {
  return {
    ...rule,
    conditions: rule.conditions.map((chip) => {
      switch (chip.kind) {
        case 'difficulty':
          return { kind: 'difficulty', values: [...chip.values] };
        case 'category':
          return { kind: 'category', values: [...chip.values] };
        case 'path_glob':
          return { kind: 'path_glob', globs: [...chip.globs] };
        case 'keyword_or_slash':
          return { kind: 'keyword_or_slash', patterns: [...chip.patterns] };
        default:
          return { ...chip };
      }
    }),
    targetRoleIds: [...rule.targetRoleIds],
  };
}

export function mergeRuleConditionChip(
  rule: TaskRoutingRule,
  chip: RoutingConditionChip,
): TaskRoutingRule {
  const nextConditions: RoutingConditionChip[] = [...rule.conditions];
  const existingIdx = nextConditions.findIndex((c) => c.kind === chip.kind);
  if (existingIdx >= 0) {
    const existing = nextConditions[existingIdx]!;
    if (existing.kind === 'difficulty' && chip.kind === 'difficulty') {
      nextConditions[existingIdx] = {
        kind: 'difficulty',
        values: Array.from(new Set([...existing.values, ...chip.values])),
      };
      return { ...rule, conditions: nextConditions };
    }
    if (existing.kind === 'category' && chip.kind === 'category') {
      nextConditions[existingIdx] = {
        kind: 'category',
        values: Array.from(new Set([...existing.values, ...chip.values])),
      };
      return { ...rule, conditions: nextConditions };
    }
    if (existing.kind === 'path_glob' && chip.kind === 'path_glob') {
      nextConditions[existingIdx] = {
        kind: 'path_glob',
        globs: Array.from(new Set([...existing.globs, ...chip.globs])),
      };
      return { ...rule, conditions: nextConditions };
    }
    if (existing.kind === 'keyword_or_slash' && chip.kind === 'keyword_or_slash') {
      nextConditions[existingIdx] = {
        kind: 'keyword_or_slash',
        patterns: Array.from(new Set([...existing.patterns, ...chip.patterns])),
      };
      return { ...rule, conditions: nextConditions };
    }
    if (
      existing.kind === 'token_min' ||
      existing.kind === 'has_image' ||
      existing.kind === 'subtask_origin' ||
      existing.kind === 'cross_domain'
    ) {
      nextConditions[existingIdx] = chip;
      return { ...rule, conditions: nextConditions };
    }
  }
  return { ...rule, conditions: [...nextConditions, chip] };
}

export function reconcileDryRunReceiptWithDraftGroup(
  receipt: TaskRoutingReceipt | null,
  draftGroup: TaskRoutingGroup,
  rosterAgents: readonly RosterAgent[],
  doctorReport: DoctorReport | null,
  driversModels: DriversModelsResponse | null,
): TaskRoutingReceipt | null {
  if (receipt === null || receipt.matchedRuleId === null) {
    return receipt;
  }

  const orderedEnabled = draftGroup.rules
    .map((rule, idx) => ({ rule, idx }))
    .filter(({ rule }) => rule.enabled)
    .sort((a, b) =>
      a.rule.priority !== b.rule.priority ? a.rule.priority - b.rule.priority : a.idx - b.idx,
    );
  const matchedPos = orderedEnabled.findIndex(({ rule }) => rule.id === receipt.matchedRuleId);
  if (matchedPos < 0) {
    return receipt;
  }

  const rule = orderedEnabled[matchedPos]!.rule;
  const matchedRuleIndex = matchedPos + 1;
  const agentById = new Map(rosterAgents.map((a) => [a.id, a]));
  const wantPlannerDag =
    rule.executionMode === 'planner_dag' ||
    (rule.executionMode === 'auto_by_scope' && receipt.isCrossDomainMultiStep);
  const targetChain = wantPlannerDag
    ? [draftGroup.mainPlannerRoleId, ...draftGroup.fallbackPlannerRoleIds, ...rule.targetRoleIds]
    : rule.targetRoleIds;

  let resolvedAgent: RosterAgent | null = null;
  let firstEnabledFallback: RosterAgent | null = null;
  let skippedPrimaryId: string | null = null;
  let skippedReason: string | null = null;
  let usedFallbackFromRoleId: string | null = null;
  let usedFallbackReason: string | null = null;

  for (const roleId of targetChain) {
    const agent = agentById.get(roleId);
    if (agent === undefined || !agent.enabled) {
      if (skippedPrimaryId === null) {
        skippedPrimaryId = roleId;
        skippedReason =
          agent === undefined ? '首选角色不存在' : `首选角色「${agent.displayName}」已停用`;
      }
      continue;
    }
    if (firstEnabledFallback === null) {
      firstEnabledFallback = agent;
    }
    if (doctorReport !== null) {
      const adapterStatus = doctorReport.adapters.find((a) => a.adapterId === agent.adapterId);
      if (adapterStatus !== undefined) {
        const availability = getEngineAvailability(adapterStatus);
        if (!availability.usable) {
          if (skippedPrimaryId === null) {
            skippedPrimaryId = agent.id;
            skippedReason =
              availability.reason === 'quota_blocked'
                ? `首选角色「${agent.displayName}」额度耗尽，自动顺延至备选角色`
                : `首选角色「${agent.displayName}」引擎当前不可用（${availability.reason}），自动顺延至备选角色`;
          }
          continue;
        }
      }
    }
    resolvedAgent = agent;
    usedFallbackFromRoleId = skippedPrimaryId !== agent.id ? skippedPrimaryId : null;
    usedFallbackReason = skippedPrimaryId !== agent.id ? skippedReason : null;
    break;
  }

  if (resolvedAgent === null) {
    resolvedAgent = firstEnabledFallback ?? agentById.get(receipt.selectedRoleId) ?? null;
  }
  if (resolvedAgent === null) {
    return receipt;
  }

  const canRunPlannerDag =
    resolvedAgent.canDelegate && supportsPlannerMcp(resolvedAgent.adapterId, doctorReport);
  const executionMode: 'direct_specialist' | 'planner_dag' =
    wantPlannerDag && canRunPlannerDag ? 'planner_dag' : 'direct_specialist';
  const readOnly =
    executionMode === 'planner_dag' ||
    (resolvedAgent.permissionMode ?? 'workspace_write') === 'readonly_review';
  const allowPostVerify = !(executionMode === 'direct_specialist' && readOnly);

  const rawReviewer =
    allowPostVerify &&
    rule.verifyReviewerRoleId !== null &&
    rule.verifyReviewerRoleId !== resolvedAgent.id
      ? agentById.get(rule.verifyReviewerRoleId)
      : undefined;
  const verifyReviewer = rawReviewer?.enabled === true ? rawReviewer : null;

  const probe = driversModels?.engines.find((e) => e.adapterId === resolvedAgent.adapterId);
  const supportedEfforts: readonly ReasoningEffort[] =
    probe !== undefined && probe.supportedEfforts.length > 0
      ? probe.supportedEfforts
      : resolvedAgent.adapterId === 'codex' || resolvedAgent.adapterId === 'pi'
        ? ['low', 'medium', 'high', 'xhigh']
        : ['low', 'medium', 'high'];
  const selectedEffort = clampEffortToSupported(
    rule.effortOverride ?? resolvedAgent.reasoningEffort ?? null,
    supportedEfforts,
  );
  const sameRoleAndAdapter =
    resolvedAgent.id === receipt.selectedRoleId &&
    resolvedAgent.adapterId === receipt.selectedAdapterId;
  const selectedModel = sameRoleAndAdapter ? receipt.selectedModel : (resolvedAgent.model ?? null);
  const preserveFallback =
    resolvedAgent.id === receipt.selectedRoleId && usedFallbackFromRoleId === null;

  return {
    ...receipt,
    matchedRuleIndex,
    matchedRuleName: rule.name,
    executionMode,
    selectedRoleId: resolvedAgent.id,
    selectedRoleName: resolvedAgent.displayName,
    selectedRoleMonogram: resolvedAgent.monogram ?? null,
    selectedAdapterId: resolvedAgent.adapterId,
    selectedModel,
    selectedEffort,
    readOnly,
    usedFallbackFromRoleId: preserveFallback
      ? receipt.usedFallbackFromRoleId
      : usedFallbackFromRoleId,
    usedFallbackReason: preserveFallback ? receipt.usedFallbackReason : usedFallbackReason,
    verifyReviewerRoleId: verifyReviewer?.id ?? null,
    verifyReviewerRoleName: verifyReviewer?.displayName ?? null,
  };
}

export function buildDryRunDraftGroupPayload(
  group: TaskRoutingGroup,
  orderedPoolIds: readonly string[],
): NonNullable<DryRunRoutingRequestInput['draftGroup']> {
  return {
    id: group.id,
    name: group.name.trim() || '高低搭配智能路由组',
    note: group.note.trim(),
    mainPlannerRoleId: group.mainPlannerRoleId,
    fallbackPlannerRoleIds: [...group.fallbackPlannerRoleIds],
    classifierConfig: group.classifierConfig,
    candidateRolePoolIds: [...orderedPoolIds],
    rules: group.rules.map((r, i) => ({
      ...r,
      name: r.name.trim() || '未命名规则',
      priority: (i + 1) * 10,
    })),
  };
}
