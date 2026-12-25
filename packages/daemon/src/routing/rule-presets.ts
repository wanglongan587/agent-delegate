import {
  type AdapterId,
  type DoctorReport,
  type DriversModelsResponse,
  getEngineAvailability,
  type ReasoningEffort,
  type RoleExecutionTarget,
  type RolePermissionMode,
  type RosterAgent,
  type RoutingRevisionSource,
  supportsPlannerMcp,
  type TaskRoutingClassifierConfig,
  type TaskRoutingRule,
} from '@agent-delegate/contracts';

export interface DefaultTaskRoutingGroupSeed {
  readonly id?: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly note?: string;
  readonly mainPlannerRoleId: string;
  readonly fallbackPlannerRoleIds?: readonly string[];
  readonly classifierConfig?: TaskRoutingClassifierConfig;
  readonly candidateRolePoolIds?: readonly string[];
  readonly rules?: readonly TaskRoutingRule[];
  readonly revisionSource?: RoutingRevisionSource;
  readonly revisionSummary?: string;
  readonly updatedAt?: string;
}

/**
 * Synthesizes a sensible initial `DefaultTaskRoutingGroupSeed` from the current `RosterAgent` list.
 */
export function buildDefaultTaskRoutingGroupInput(
  agents: readonly RosterAgent[],
  workspaceId: string | null = null,
): DefaultTaskRoutingGroupSeed {
  const enabled = agents.filter((a) => a.enabled);
  const poolSource = enabled.length > 0 ? enabled : agents;

  const findRole = (pred: (a: RosterAgent) => boolean): RosterAgent | undefined =>
    enabled.find(pred) ?? agents.find(pred);

  const mainPlanner =
    findRole((a) => a.id === 'preset_main_planner') ??
    findRole((a) => a.canDelegate && supportsPlannerMcp(a.adapterId)) ??
    findRole((a) => supportsPlannerMcp(a.adapterId)) ??
    poolSource[0];

  const mainPlannerRoleId = mainPlanner?.id ?? 'preset_main_planner';

  const reviewer =
    findRole(
      (a) =>
        a.id === 'preset_code_reviewer' ||
        a.monogram === 'CR' ||
        a.monogram === 'SR' ||
        /审核|审查|reviewer/i.test(a.displayName),
    ) ?? null;
  const architect =
    findRole(
      (a) =>
        a.id === 'preset_architect' ||
        a.monogram === 'AR' ||
        /架构|设计|architect/i.test(a.displayName),
    ) ?? reviewer;
  const frontend =
    findRole(
      (a) =>
        a.id === 'preset_frontend_executor' ||
        a.monogram === 'FE' ||
        /前端|frontend/i.test(a.displayName),
    ) ?? null;
  const backend =
    findRole(
      (a) =>
        a.id === 'preset_backend_executor' ||
        a.monogram === 'BE' ||
        /后端|核心|backend/i.test(a.displayName),
    ) ?? null;
  const quick =
    findRole(
      (a) => a.monogram === 'QK' || a.adapterId === 'pi' || /快修|轻量|quick/i.test(a.displayName),
    ) ??
    backend ??
    frontend;

  const rules: TaskRoutingRule[] = [];

  const designReviewTargets = [
    ...(reviewer ? [reviewer.id] : []),
    ...(architect && architect.id !== reviewer?.id ? [architect.id] : []),
  ];
  if (designReviewTargets.length > 0) {
    rules.push({
      id: 'rule_high_design_review',
      enabled: true,
      priority: 10,
      name: '高难方案设计与代码审核',
      conditions: [
        { kind: 'difficulty', values: ['hard'] },
        { kind: 'category', values: ['solution_design', 'plan_review', 'code_review'] },
      ],
      targetRoleIds: designReviewTargets,
      effortOverride: 'xhigh',
      executionMode: 'direct_specialist',
      verifyReviewerRoleId: null,
    });
  }

  if (frontend !== null) {
    rules.push({
      id: 'rule_frontend_ui',
      enabled: true,
      priority: 20,
      name: '前端页面与交互开发',
      conditions: [{ kind: 'category', values: ['frontend'] }],
      targetRoleIds: [frontend.id, ...(backend && backend.id !== frontend.id ? [backend.id] : [])],
      effortOverride: 'high',
      executionMode: 'auto_by_scope',
      verifyReviewerRoleId: reviewer !== null && reviewer.id !== frontend.id ? reviewer.id : null,
    });
  }

  if (quick !== null) {
    rules.push({
      id: 'rule_simple_quick',
      enabled: true,
      priority: 30,
      name: '简单任务与轻量快修',
      conditions: [
        { kind: 'difficulty', values: ['simple'] },
        { kind: 'category', values: ['quick_edit', 'docs_ops'] },
      ],
      targetRoleIds: [quick.id],
      effortOverride: 'medium',
      executionMode: 'direct_specialist',
      verifyReviewerRoleId: null,
    });
  }

  rules.push({
    id: 'rule_cross_domain_dag',
    enabled: true,
    priority: 40,
    name: '跨前后端多模块复杂协作',
    conditions: [{ kind: 'cross_domain', value: true }],
    targetRoleIds: [mainPlannerRoleId],
    effortOverride: 'xhigh',
    executionMode: 'planner_dag',
    verifyReviewerRoleId:
      reviewer !== null && reviewer.id !== mainPlannerRoleId ? reviewer.id : null,
  });

  const candidateRolePoolIds = poolSource
    .filter((a) => a.id !== mainPlannerRoleId)
    .map((a) => a.id);
  if (candidateRolePoolIds.length === 0 && mainPlanner !== undefined) {
    candidateRolePoolIds.push(mainPlanner.id);
  }

  const fallbackPlannerRoleIds = poolSource
    .filter((a) => a.id !== mainPlannerRoleId && supportsPlannerMcp(a.adapterId))
    .slice(0, 2)
    .map((a) => a.id);

  return {
    workspaceId,
    name: '高低搭配智能路由组',
    note: '高难设计与审核(高推理只读) · 前端页面(专职前端) · 简单任务(轻量直派) · 跨模块复杂任务(主规划器拆解)',
    mainPlannerRoleId,
    fallbackPlannerRoleIds,
    candidateRolePoolIds,
    rules,
    revisionSource: 'seed',
    revisionSummary: '初始化默认任务委派路由组',
  };
}

export interface RecommendedRoleSpec {
  readonly key: 'mp' | 'ar' | 'cr' | 'fe' | 'be' | 'qk';
  readonly displayName: string;
  readonly monogram: string;
  readonly canDelegate: boolean;
  readonly permissionMode: RolePermissionMode;
  readonly executionTarget: RoleExecutionTarget;
  readonly specialtySummary: string;
  readonly adapterId: AdapterId;
  readonly model: string | null;
  readonly reasoningEffort: ReasoningEffort;
  readonly personaPrompt: string;
  readonly preferredSkillNames: readonly string[];
}

export function buildRecommendedChineseTeamSpecs(
  doctorReport: DoctorReport | null,
  driversModels: DriversModelsResponse | null,
): readonly RecommendedRoleSpec[] {
  const usableAdapters = new Set<AdapterId>();
  for (const status of doctorReport?.adapters ?? []) {
    if (getEngineAvailability(status).usable) {
      usableAdapters.add(status.adapterId);
    }
  }
  const pickAdapter = (prefs: readonly AdapterId[], requirePlannerMcp = false): AdapterId => {
    for (const id of prefs) {
      if (requirePlannerMcp && !supportsPlannerMcp(id, doctorReport)) {
        continue;
      }
      if (usableAdapters.has(id)) {
        return id;
      }
    }
    for (const id of prefs) {
      if (!requirePlannerMcp || supportsPlannerMcp(id, doctorReport)) {
        return id;
      }
    }
    return 'codex';
  };

  const modelsFor = (adapterId: AdapterId): readonly string[] => {
    const eng = driversModels?.engines.find((e) => e.adapterId === adapterId);
    if (eng !== undefined && eng.models.length > 0) {
      return eng.models.filter((m) => !m.includes('group/'));
    }
    const doc = doctorReport?.adapters.find((a) => a.adapterId === adapterId);
    return (doc?.availableModels ?? []).filter((m) => !m.includes('group/'));
  };

  const pickModel = (adapterId: AdapterId, pattern: RegExp): string | null => {
    const list = modelsFor(adapterId);
    return list.find((m) => pattern.test(m)) ?? list[0] ?? null;
  };

  const mpAdapter = pickAdapter(['antigravity', 'codex', 'claude-code', 'opencode'], true);
  const gptAdapter = pickAdapter(['codex', 'opencode', 'claude-code'], false);

  const nativeAgyUsable = usableAdapters.has('antigravity');
  const ocHasAgy = modelsFor('opencode').some((m) => /antigravity/i.test(m));
  const piHasAgy = modelsFor('pi').some((m) => /antigravity/i.test(m));
  const agyIdeDetected =
    driversModels?.readonlyIntegrations.some((r) => r.source === 'antigravity' && r.detected) ===
    true;

  const feAdapter: AdapterId = nativeAgyUsable
    ? 'antigravity'
    : ocHasAgy
      ? 'opencode'
      : piHasAgy
        ? 'pi'
        : pickAdapter(['opencode', 'claude-code', 'codex', 'pi'], false);
  const feModel =
    pickModel(
      feAdapter,
      nativeAgyUsable
        ? /gemini-4-neon|gemini-4-carbon|gemini.*pro/i
        : /antigravity|gemini.*pro|claude-sonnet|minimax/i,
    ) ?? null;
  const feTarget: RoleExecutionTarget =
    !nativeAgyUsable && !ocHasAgy && !piHasAgy && agyIdeDetected
      ? 'antigravity_ide'
      : 'headless_cli';

  const beAdapter = pickAdapter(['claude-code', 'codex', 'opencode', 'pi'], false);
  const qkAdapter = pickAdapter(['pi', 'opencode', 'claude-code', 'codex'], false);

  return [
    {
      key: 'mp',
      displayName: '主规划器',
      monogram: 'MP',
      canDelegate: true,
      permissionMode: 'workspace_write',
      executionTarget: 'headless_cli',
      specialtySummary: '负责跨前后端复杂任务勘察、按路由组规则拆解并行子任务并把控最终合并质量',
      adapterId: mpAdapter,
      model: pickModel(
        mpAdapter,
        /gemini-4-neon|gemini-pro-orchestrator|gemini-4-carbon|gpt-6|gpt-5|astra|claude-opus|claude-sonnet/i,
      ),
      reasoningEffort: 'xhigh',
      personaPrompt:
        '你是团队唯一主规划器。你处于只读编排态，只负责阅读代码、澄清边界，并严格依据团队角色专长与派工路由规则将实施工作委派给专职角色，绝不亲自直接修改业务文件。',
      preferredSkillNames: ['grilling', 'code-review'],
    },
    {
      key: 'ar',
      displayName: '方案架构师',
      monogram: 'AR',
      canDelegate: false,
      permissionMode: 'readonly_review',
      executionTarget: 'headless_cli',
      specialtySummary: '高难度技术方案设计、架构边界梳理、接口契约设计与重构规划（只读不改文件）',
      adapterId: gptAdapter,
      model: pickModel(gptAdapter, /gpt-6|gpt-5|astra|o3|claude-opus/i),
      reasoningEffort: 'xhigh',
      personaPrompt:
        '你是方案架构师（只读模式）。深入勘察真实代码结构，识别并发、安全与兼容性边界，输出清晰可执行的技术方案与契约设计。',
      preferredSkillNames: ['grilling'],
    },
    {
      key: 'cr',
      displayName: '方案与代码审核员',
      monogram: 'CR',
      canDelegate: false,
      permissionMode: 'readonly_review',
      executionTarget: 'headless_cli',
      specialtySummary: '方案审核、代码审核、安全边界审计、竞态与回归风险复核（强制只读）',
      adapterId: gptAdapter,
      model: pickModel(gptAdapter, /gpt-6|gpt-5|astra|o3|claude-opus/i),
      reasoningEffort: 'xhigh',
      personaPrompt:
        '你是独立方案与代码审核员（强制只读）。严格对照需求契约与工程规范审查方案或 Diff，按 Blocker / Major / Minor 指出真实缺陷并给出精确文件行号与最小修复建议。',
      preferredSkillNames: ['code-review', 'grilling'],
    },
    {
      key: 'fe',
      displayName: '前端页面开发',
      monogram: 'FE',
      canDelegate: false,
      permissionMode: 'workspace_write',
      executionTarget: feTarget,
      specialtySummary: '页面布局、React 组件、CSS 样式、无障碍交互体验与前端状态联调',
      adapterId: feAdapter,
      model: feModel,
      reasoningEffort: 'high',
      personaPrompt:
        '你是前端页面开发工程师。严格遵循项目视觉设计令牌、无障碍规范与响应式约束，构建克制、清晰、零溢出的前端组件与交互。',
      preferredSkillNames: ['tdd'],
    },
    {
      key: 'be',
      displayName: '核心功能开发',
      monogram: 'BE',
      canDelegate: false,
      permissionMode: 'workspace_write',
      executionTarget: 'headless_cli',
      specialtySummary: '后端服务、SQLite 存储迁移、API 路由、并发状态机与自动化单测实现',
      adapterId: beAdapter,
      model: pickModel(beAdapter, /gpt-5|claude-sonnet|qwen|glm/i),
      reasoningEffort: 'high',
      personaPrompt:
        '你是核心功能开发工程师。采用测试驱动开发（TDD）实现严格类型化、事务安全、边界严密的后端服务与核心逻辑。',
      preferredSkillNames: ['tdd'],
    },
    {
      key: 'qk',
      displayName: '轻量快修助手',
      monogram: 'QK',
      canDelegate: false,
      permissionMode: 'workspace_write',
      executionTarget: 'headless_cli',
      specialtySummary: '简单需求开发、小 Bug 快修、文案配置微调与单文件快速修改',
      adapterId: qkAdapter,
      model: pickModel(qkAdapter, /deepseek.*flash|flash|mini|haiku|qwen|glm/i),
      reasoningEffort: 'medium',
      personaPrompt:
        '你是轻量快修助手。针对明确的单点需求与小修改快速精准落地，保持最小改动面并自检不引入回归。',
      preferredSkillNames: ['tdd'],
    },
  ];
}
