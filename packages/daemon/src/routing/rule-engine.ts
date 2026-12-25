import {
  type AdapterId,
  type DoctorReport,
  type DriversModelsResponse,
  getEngineAvailability,
  type ReasoningEffort,
  type RoleExecutionTarget,
  type RolePermissionMode,
  type RosterAgent,
  type RoutingConditionChip,
  supportsPlannerMcp,
  type TaskCategory,
  type TaskDifficulty,
  type TaskRoutingRule,
} from '@agent-delegate/contracts';
import type { SaveTaskRoutingGroupInput } from '../db/repositories/routing-groups.js';

export interface HeuristicTaskClassification {
  readonly difficulty: TaskDifficulty;
  readonly category: TaskCategory;
  readonly isCrossDomainMultiStep: boolean;
  readonly confidence: number;
  readonly reason: string;
}

export interface RoutingEvalContext {
  readonly prompt: string;
  readonly estimatedTokens: number;
  readonly hasImage: boolean;
  readonly isSubtaskOrigin: boolean;
  readonly candidatePaths: readonly string[];
  readonly classification: HeuristicTaskClassification | null;
  readonly llmMatchedRuleId?: string | null;
  readonly ruleId: string;
  readonly ruleIndex: number;
}

export interface MatchedRoutingRuleResult {
  readonly rule: TaskRoutingRule;
  /** 1-based visible rule position among ordered enabled rules. */
  readonly ruleIndex: number;
  readonly deterministicOnly: boolean;
}

export interface ResolvedRoleFromChain {
  readonly agent: RosterAgent;
  readonly usedFallbackFromRoleId: string | null;
  readonly usedFallbackReason: string | null;
}

/**
 * Fast UTF-8 + CJK-aware token count estimate (~1.6 tokens/CJK char, ~1.3 tokens/ASCII word).
 */
export function estimateMessageTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let cjkCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f)
    ) {
      cjkCount += 1;
    }
  }
  const nonCjkLength = Math.max(0, text.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount * 1.4 + nonCjkLength / 3.8));
}

function globToRegExp(globPattern: string): RegExp {
  const normalized = globPattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  let regexStr = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        regexStr += '(?:.+/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
      continue;
    }
    if (ch === '*') {
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

export function matchPathGlob(filePath: string, globPattern: string): boolean {
  const cleanPath = filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const cleanGlob = globPattern.trim();
  if (cleanPath.length === 0 || cleanGlob.length === 0) {
    return false;
  }
  if (!cleanGlob.includes('/')) {
    const basename = cleanPath.split('/').pop() ?? cleanPath;
    if (globToRegExp(cleanGlob).test(basename)) {
      return true;
    }
  }
  return globToRegExp(cleanGlob).test(cleanPath);
}

const PATH_TOKEN_REGEX =
  /(?:^|[\s`'"(（])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*-]+|[A-Za-z0-9_.-]+\.(?:tsx|ts|jsx|js|mjs|cjs|css|scss|html|vue|svelte|json|toml|yaml|yml|md|sql|py|rs|go))(?:$|[\s`'")），。；：])/g;

export function extractPathCandidatesFromPrompt(
  prompt: string,
  explicitPaths?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const normalized = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalized.length > 0 && !normalized.startsWith('http:') && !normalized.startsWith('https:')) {
      seen.add(normalized);
    }
  };
  for (const p of explicitPaths ?? []) {
    add(p);
  }
  for (const m of prompt.matchAll(PATH_TOKEN_REGEX)) {
    if (m[1]) {
      add(m[1]);
    }
  }
  return [...seen];
}

const DESIGN_SIGNALS = [
  '方案设计',
  '架构设计',
  '系统设计',
  '技术方案',
  '技术选型',
  '系统规划',
  '重构方案',
  '领域建模',
  'architecture design',
  'technical proposal',
  'rfc',
  'adr',
];
const PLAN_REVIEW_SIGNALS = [
  '方案审核',
  '方案评审',
  '评审方案',
  '审核方案',
  '检视方案',
  '架构评审',
  'plan review',
  'design review',
];
const CODE_REVIEW_SIGNALS = [
  '代码审核',
  '代码审查',
  '审核代码',
  '审查代码',
  'code review',
  'security review',
  '安全审计',
  '全面审核',
  '竞态',
  '死锁',
  '漏洞排查',
  '风险审计',
];
const FRONTEND_SIGNALS = [
  '前端',
  '页面',
  '组件',
  '样式',
  '交互',
  '布局',
  '界面',
  '视觉',
  '深色模式',
  '浅色模式',
  '响应式',
  '弹窗',
  '抽屉',
  '侧栏',
  '空状态',
  '悬停',
  'react',
  'tsx',
  'css',
  'ui',
  'ux',
  'frontend',
];
const BACKEND_SIGNALS = [
  '后端',
  '服务端',
  '数据库',
  '迁移',
  '接口',
  '守护进程',
  '编排器',
  '状态机',
  '工作树',
  '并发锁',
  'sqlite',
  'migration',
  'daemon',
  'api',
  'backend',
  'server',
  'webhook',
];
const TEST_DEBUG_SIGNALS = [
  '单测',
  '单元测试',
  '集成测试',
  'e2e',
  '测试用例',
  '修复报错',
  '排查报错',
  '回归测试',
  'unit test',
  'fix failing test',
];
const QUICK_EDIT_SIGNALS = [
  '简单',
  '小bug',
  '小 bug',
  '快修',
  '微调',
  '文案',
  '拼写',
  'typo',
  '改个',
  '改成',
  '端口号',
  '注释',
  '重命名',
  '格式化',
  '配置调整',
];
const DOCS_OPS_SIGNALS = ['readme', 'changelog', '文档', '说明文档', 'ci', 'dockerfile', '脚本'];
const CROSS_DOMAIN_SIGNALS = [
  '跨模块',
  '前后端',
  '全栈',
  '端到端',
  '拆分子任务',
  '并行开发',
  '同时修改前端和后端',
  '数据库迁移并更新前端',
];

function countMatches(lowerPrompt: string, keywords: readonly string[]): string[] {
  const hits: string[] = [];
  for (const kw of keywords) {
    if (lowerPrompt.includes(kw.toLowerCase())) {
      hits.push(kw);
    }
  }
  return hits;
}

export function classifyPromptHeuristically(
  prompt: string,
  candidatePaths: readonly string[] = [],
  hasImage = false,
): HeuristicTaskClassification {
  const trimmed = prompt.trim();
  const lower = trimmed.toLowerCase();

  // Explicit slash commands at prompt start
  if (/^\/(?:code-review|review-code|cr)\b/i.test(trimmed)) {
    return {
      difficulty: 'hard',
      category: 'code_review',
      isCrossDomainMultiStep: false,
      confidence: 0.96,
      reason: '命中代码审核指令前缀',
    };
  }
  if (/^\/(?:plan-review|review-plan)\b/i.test(trimmed)) {
    return {
      difficulty: 'hard',
      category: 'plan_review',
      isCrossDomainMultiStep: false,
      confidence: 0.96,
      reason: '命中方案审核指令前缀',
    };
  }
  if (/^\/(?:design|arch|rfc)\b/i.test(trimmed)) {
    return {
      difficulty: 'hard',
      category: 'solution_design',
      isCrossDomainMultiStep: false,
      confidence: 0.95,
      reason: '命中方案设计指令前缀',
    };
  }
  if (/^\/(?:quick|fast|fix)\b/i.test(trimmed)) {
    return {
      difficulty: 'simple',
      category: 'quick_edit',
      isCrossDomainMultiStep: false,
      confidence: 0.94,
      reason: '命中轻量快修指令前缀',
    };
  }

  const designHits = countMatches(lower, DESIGN_SIGNALS);
  const planReviewHits = countMatches(lower, PLAN_REVIEW_SIGNALS);
  const codeReviewHits = countMatches(lower, CODE_REVIEW_SIGNALS);
  const frontendHits = countMatches(lower, FRONTEND_SIGNALS);
  const backendHits = countMatches(lower, BACKEND_SIGNALS);
  const testHits = countMatches(lower, TEST_DEBUG_SIGNALS);
  const quickHits = countMatches(lower, QUICK_EDIT_SIGNALS);
  const docsHits = countMatches(lower, DOCS_OPS_SIGNALS);
  const crossHits = countMatches(lower, CROSS_DOMAIN_SIGNALS);

  const hasFrontendPath = candidatePaths.some(
    (p) =>
      /\.(tsx|jsx|css|scss|vue|svelte|html)$/i.test(p) ||
      p.includes('packages/web/') ||
      p.includes('src/client/'),
  );
  const hasBackendPath = candidatePaths.some(
    (p) =>
      p.includes('packages/daemon/') ||
      p.includes('migrations') ||
      /\.(sql|rs|go)$/i.test(p),
  );
  const hasDocOnlyPath =
    candidatePaths.length > 0 &&
    candidatePaths.every((p) => /\.(md|txt|json|ya?ml|toml)$/i.test(p));

  const effectiveFrontendScore =
    frontendHits.length + (hasFrontendPath ? 2 : 0) + (hasImage && frontendHits.length > 0 ? 1 : 0);
  const effectiveBackendScore = backendHits.length + (hasBackendPath ? 2 : 0);

  // 1. High-difficulty Review / Architecture Design takes priority when review/design intent is clear
  if (codeReviewHits.length > 0 && crossHits.length === 0) {
    return {
      difficulty: 'hard',
      category: 'code_review',
      isCrossDomainMultiStep: false,
      confidence: 0.88,
      reason: `识别到代码审核/风险审计意图（${codeReviewHits.slice(0, 2).join('、')}）`,
    };
  }
  if (planReviewHits.length > 0 && crossHits.length === 0) {
    return {
      difficulty: 'hard',
      category: 'plan_review',
      isCrossDomainMultiStep: false,
      confidence: 0.88,
      reason: `识别到方案审核意图（${planReviewHits.slice(0, 2).join('、')}）`,
    };
  }
  if (designHits.length > 0 && crossHits.length === 0 && quickHits.length === 0) {
    return {
      difficulty: 'hard',
      category: 'solution_design',
      isCrossDomainMultiStep: false,
      confidence: 0.86,
      reason: `识别到高难方案与架构设计意图（${designHits.slice(0, 2).join('、')}）`,
    };
  }

  // 2. Cross-domain multi-module tasks (both FE + BE signals/paths or explicit cross-domain terms)
  const isCrossDomain =
    crossHits.length > 0 || (effectiveFrontendScore >= 2 && effectiveBackendScore >= 2);
  if (isCrossDomain) {
    return {
      difficulty: 'hard',
      category: effectiveBackendScore >= effectiveFrontendScore ? 'backend' : 'frontend',
      isCrossDomainMultiStep: true,
      confidence: 0.85,
      reason:
        crossHits.length > 0
          ? `涉及跨模块协同（${crossHits.slice(0, 2).join('、')}）`
          : '同时涉及前端界面与后端服务跨模块改动',
    };
  }

  // 3. Simple quick-edit or short single-point doc/config change
  const isShortPrompt = trimmed.length <= 90;
  if (
    (quickHits.length > 0 || (hasDocOnlyPath && isShortPrompt)) &&
    designHits.length === 0 &&
    codeReviewHits.length === 0 &&
    effectiveBackendScore <= 1 &&
    effectiveFrontendScore <= 1
  ) {
    return {
      difficulty: 'simple',
      category: docsHits.length > 0 || hasDocOnlyPath ? 'docs_ops' : 'quick_edit',
      isCrossDomainMultiStep: false,
      confidence: 0.84,
      reason:
        quickHits.length > 0
          ? `识别到单一职责轻量修改（${quickHits.slice(0, 2).join('、')}）`
          : '短范围文档或配置单点调整',
    };
  }

  // 4. Frontend UI development
  if (effectiveFrontendScore > 0 && effectiveFrontendScore >= effectiveBackendScore) {
    return {
      difficulty: trimmed.length > 260 ? 'hard' : 'medium',
      category: 'frontend',
      isCrossDomainMultiStep: false,
      confidence: 0.83,
      reason: hasFrontendPath
        ? '涉及前端组件或样式路径'
        : `识别到前端页面与交互开发意图（${frontendHits.slice(0, 2).join('、')}）`,
    };
  }

  // 5. Test & debugging
  if (testHits.length > 0 && effectiveBackendScore === 0) {
    return {
      difficulty: 'medium',
      category: 'test_debug',
      isCrossDomainMultiStep: false,
      confidence: 0.78,
      reason: `识别到测试与故障排查任务（${testHits.slice(0, 2).join('、')}）`,
    };
  }

  // 6. Backend / core implementation
  if (effectiveBackendScore > 0) {
    return {
      difficulty: trimmed.length > 240 ? 'hard' : 'medium',
      category: 'backend',
      isCrossDomainMultiStep: false,
      confidence: 0.78,
      reason: hasBackendPath
        ? '涉及后端守护进程或存储路径'
        : `识别到后端与核心逻辑开发（${backendHits.slice(0, 2).join('、')}）`,
    };
  }

  // 7. Docs / ops
  if (docsHits.length > 0) {
    return {
      difficulty: isShortPrompt ? 'simple' : 'medium',
      category: 'docs_ops',
      isCrossDomainMultiStep: false,
      confidence: 0.74,
      reason: `识别到文档或工程配置任务（${docsHits.slice(0, 2).join('、')}）`,
    };
  }

  // Default fallback heuristic by length
  return {
    difficulty: isShortPrompt ? 'simple' : 'medium',
    category: isShortPrompt ? 'quick_edit' : 'backend',
    isCrossDomainMultiStep: false,
    confidence: 0.55,
    reason: isShortPrompt ? '短指令单点任务默认归入轻量开发' : '常规编码与分析任务',
  };
}

function matchKeywordOrSlash(prompt: string, pattern: string): boolean {
  const trimmedPattern = pattern.trim();
  if (trimmedPattern.length === 0) {
    return false;
  }
  const lowerPrompt = prompt.trim().toLowerCase();
  const lowerPat = trimmedPattern.toLowerCase();
  if (lowerPat.startsWith('/')) {
    return (
      lowerPrompt === lowerPat ||
      lowerPrompt.startsWith(`${lowerPat} `) ||
      lowerPrompt.startsWith(`${lowerPat}\n`)
    );
  }
  return lowerPrompt.includes(lowerPat);
}

function matchIntentHeuristic(description: string, ctx: RoutingEvalContext): boolean {
  if (ctx.llmMatchedRuleId !== undefined && ctx.llmMatchedRuleId !== null) {
    return ctx.llmMatchedRuleId === ctx.ruleId;
  }
  const lowerDesc = description.toLowerCase();
  const lowerPrompt = ctx.prompt.toLowerCase();

  // Direct phrase token match from comma/頓號/slash separated terms in intent description
  const tokens = lowerDesc
    .split(/[、，,;/|（()）\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  for (const tok of tokens) {
    if (lowerPrompt.includes(tok)) {
      return true;
    }
  }

  // Category alignment with intent description
  const cat = ctx.classification?.category;
  if (cat !== undefined) {
    if (
      (cat === 'frontend' && /前端|页面|组件|样式|ui|ux|react|frontend/.test(lowerDesc)) ||
      ((cat === 'solution_design' || cat === 'plan_review' || cat === 'code_review') &&
        /设计|架构|审核|审查|评审|review|design|rfc/.test(lowerDesc)) ||
      ((cat === 'quick_edit' || cat === 'docs_ops') &&
        /简单|快修|微调|文案|配置|小\s*bug|quick|simple/.test(lowerDesc)) ||
      (cat === 'backend' && /后端|接口|数据库|核心|backend|api/.test(lowerDesc)) ||
      (cat === 'test_debug' && /测试|单测|调试|排查|test|debug/.test(lowerDesc))
    ) {
      return true;
    }
  }
  return false;
}

export function evaluateConditionChip(
  chip: RoutingConditionChip,
  ctx: RoutingEvalContext,
): boolean {
  switch (chip.kind) {
    case 'difficulty':
      return ctx.classification !== null && chip.values.includes(ctx.classification.difficulty);
    case 'category':
      return ctx.classification !== null && chip.values.includes(ctx.classification.category);
    case 'intent':
      return matchIntentHeuristic(chip.description, ctx);
    case 'path_glob':
      return (
        ctx.candidatePaths.length > 0 &&
        ctx.candidatePaths.some((p) => chip.globs.some((g) => matchPathGlob(p, g)))
      );
    case 'token_min':
      return ctx.estimatedTokens >= chip.minTokens;
    case 'has_image':
      return ctx.hasImage === true;
    case 'subtask_origin':
      return ctx.isSubtaskOrigin === true;
    case 'keyword_or_slash':
      return chip.patterns.some((pat) => matchKeywordOrSlash(ctx.prompt, pat));
    case 'cross_domain':
      return ctx.classification?.isCrossDomainMultiStep === true;
  }
}

export function isDeterministicConditionChip(chip: RoutingConditionChip): boolean {
  return (
    chip.kind === 'path_glob' ||
    chip.kind === 'token_min' ||
    chip.kind === 'has_image' ||
    chip.kind === 'subtask_origin' ||
    chip.kind === 'keyword_or_slash'
  );
}

/**
 * Evaluates ordered enabled routing rules with First-Match-Wins semantics and AND across a rule's chips.
 */
export function evaluateRoutingRules(
  rules: readonly TaskRoutingRule[],
  baseCtx: Omit<RoutingEvalContext, 'ruleId' | 'ruleIndex'>,
  options?: { readonly deterministicRulesOnly?: boolean },
): MatchedRoutingRuleResult | null {
  const ordered = rules
    .map((rule, idx) => ({ rule, idx }))
    .filter(({ rule }) => rule.enabled)
    .sort((a, b) => (a.rule.priority !== b.rule.priority ? a.rule.priority - b.rule.priority : a.idx - b.idx));

  for (let pos = 0; pos < ordered.length; pos += 1) {
    const { rule } = ordered[pos]!;
    const ruleIndex = pos + 1;
    const deterministicOnly = rule.conditions.every(isDeterministicConditionChip);
    if (options?.deterministicRulesOnly === true && !deterministicOnly) {
      continue;
    }
    const ctx: RoutingEvalContext = {
      ...baseCtx,
      ruleId: rule.id,
      ruleIndex,
    };
    if (rule.conditions.every((chip) => evaluateConditionChip(chip, ctx))) {
      return {
        rule,
        ruleIndex,
        deterministicOnly,
      };
    }
  }
  return null;
}

/**
 * Resolves the first healthy, enabled, non-rate-limited `RosterAgent` from `targetRoleIds`.
 * Gracefully degrades to the first enabled role when `doctorReport` is null or all adapters are offline in tests.
 */
export function resolveTargetRoleFromChain(
  targetRoleIds: readonly string[],
  rosterById: ReadonlyMap<string, RosterAgent>,
  doctorReport: DoctorReport | null,
  rateLimitedRoleIds?: ReadonlySet<string>,
): ResolvedRoleFromChain | null {
  let firstEnabledFallback: RosterAgent | null = null;
  let skippedPrimaryId: string | null = null;
  let skippedReason: string | null = null;

  for (const roleId of targetRoleIds) {
    const agent = rosterById.get(roleId);
    if (agent === undefined || !agent.enabled) {
      if (skippedPrimaryId === null) {
        skippedPrimaryId = roleId;
        skippedReason = agent === undefined ? '首选角色不存在' : `首选角色「${agent.displayName}」已停用`;
      }
      continue;
    }
    if (firstEnabledFallback === null) {
      firstEnabledFallback = agent;
    }

    if (rateLimitedRoleIds?.has(agent.id) === true) {
      if (skippedPrimaryId === null) {
        skippedPrimaryId = agent.id;
        skippedReason = `首选角色「${agent.displayName}」近期触发限流，自动顺延至备选角色`;
      }
      continue;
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

    return {
      agent,
      usedFallbackFromRoleId: skippedPrimaryId !== agent.id ? skippedPrimaryId : null,
      usedFallbackReason: skippedPrimaryId !== agent.id ? skippedReason : null,
    };
  }

  if (firstEnabledFallback !== null) {
    return {
      agent: firstEnabledFallback,
      usedFallbackFromRoleId: null,
      usedFallbackReason: null,
    };
  }
  return null;
}

/**
 * Synthesizes a sensible initial `SaveTaskRoutingGroupInput` from the current `RosterAgent` list.
 */
export function buildDefaultTaskRoutingGroupInput(
  agents: readonly RosterAgent[],
  workspaceId: string | null = null,
): SaveTaskRoutingGroupInput {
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
      (a) =>
        a.monogram === 'QK' ||
        a.adapterId === 'pi' ||
        /快修|轻量|quick/i.test(a.displayName),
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
      conditions: [
        { kind: 'category', values: ['frontend'] },
      ],
      targetRoleIds: [
        frontend.id,
        ...(backend && backend.id !== frontend.id ? [backend.id] : []),
      ],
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
    .filter(
      (a) =>
        a.id !== mainPlannerRoleId &&
        supportsPlannerMcp(a.adapterId),
    )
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
  const pickAdapter = (
    prefs: readonly AdapterId[],
    requirePlannerMcp = false,
  ): AdapterId => {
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

  // Prefer native executable Antigravity CLI when usable, then fall back to OpenCode/Pi/IDE companion.
  const nativeAgyUsable = usableAdapters.has('antigravity');
  const ocHasAgy = modelsFor('opencode').some((m) => /antigravity/i.test(m));
  const piHasAgy = modelsFor('pi').some((m) => /antigravity/i.test(m));
  const agyIdeDetected =
    driversModels?.readonlyIntegrations.some(
      (r) => r.source === 'antigravity' && r.detected,
    ) === true;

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
