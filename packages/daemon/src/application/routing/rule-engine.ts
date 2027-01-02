import {
  type DoctorReport,
  getEngineAvailability,
  type RosterAgent,
  type RoutingConditionChip,
  type TaskCategory,
  type TaskDifficulty,
  type TaskRoutingRule,
} from '@agent-delegate/contracts';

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
    if (
      normalized.length > 0 &&
      !normalized.startsWith('http:') &&
      !normalized.startsWith('https:')
    ) {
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

const READONLY_QUESTION_RE =
  /(?:介绍|说明|解释|概括|总结|看看|查看|列出|讲一下|说说|梳理|读一下|有哪些|是什么|什么作用|怎么工作|工作原理|原理|结构|导出了哪些|导出哪几个|explain|describe|summarize|overview|what does|how does|list\s+(?:the|all))/i;
const WRITE_INTENT_RE =
  /(?:修改|改一[下个]|改个|改成|改好|修复|修好|实现|新增|添加|增加|删除|移除|重构|重命名|格式化|补.*测试|写.*测试|创建|新建|写入|调整|优化代码|改代码|edit\b|modify\b|fix\b|implement\b|add\b|remove\b|delete\b|refactor\b|write\b|create\b|update\b|rename\b)/i;

export function isReadOnlyInquiryPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.length === 0) return false;
  if (WRITE_INTENT_RE.test(trimmed)) return false;
  return READONLY_QUESTION_RE.test(trimmed) || /[?？]\s*$/.test(trimmed);
}

export function classifyPromptHeuristically(
  prompt: string,
  candidatePaths: readonly string[] = [],
  hasImage = false,
): HeuristicTaskClassification {
  const trimmed = prompt.trim();
  const lower = trimmed.toLowerCase();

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
    (p) => p.includes('packages/daemon/') || p.includes('migrations') || /\.(sql|rs|go)$/i.test(p),
  );
  const hasDocOnlyPath =
    candidatePaths.length > 0 &&
    candidatePaths.every((p) => /\.(md|txt|json|ya?ml|toml)$/i.test(p));

  const effectiveFrontendScore =
    frontendHits.length + (hasFrontendPath ? 2 : 0) + (hasImage && frontendHits.length > 0 ? 1 : 0);
  const effectiveBackendScore = backendHits.length + (hasBackendPath ? 2 : 0);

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
  if (isReadOnlyInquiryPrompt(trimmed) && crossHits.length === 0) {
    return {
      difficulty: 'medium',
      category: 'solution_design',
      isCrossDomainMultiStep: false,
      confidence: 0.88,
      reason: '识别到只读代码问答/结构说明诉求',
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

  if (testHits.length > 0 && effectiveBackendScore === 0) {
    return {
      difficulty: 'medium',
      category: 'test_debug',
      isCrossDomainMultiStep: false,
      confidence: 0.78,
      reason: `识别到测试与故障排查任务（${testHits.slice(0, 2).join('、')}）`,
    };
  }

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

  if (docsHits.length > 0) {
    return {
      difficulty: isShortPrompt ? 'simple' : 'medium',
      category: 'docs_ops',
      isCrossDomainMultiStep: false,
      confidence: 0.74,
      reason: `识别到文档或工程配置任务（${docsHits.slice(0, 2).join('、')}）`,
    };
  }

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

  const tokens = lowerDesc
    .split(/[、，,;/|（()）\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  for (const tok of tokens) {
    if (lowerPrompt.includes(tok)) {
      return true;
    }
  }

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
    .sort((a, b) =>
      a.rule.priority !== b.rule.priority ? a.rule.priority - b.rule.priority : a.idx - b.idx,
    );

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
 * An exhausted chain must never revive a blocked candidate.
 */
export function resolveTargetRoleFromChain(
  targetRoleIds: readonly string[],
  rosterById: ReadonlyMap<string, RosterAgent>,
  doctorReport: DoctorReport | null,
  rateLimitedRoleIds?: ReadonlySet<string>,
): ResolvedRoleFromChain | null {
  let skippedPrimaryId: string | null = null;
  let skippedReason: string | null = null;

  for (const roleId of targetRoleIds) {
    const agent = rosterById.get(roleId);
    if (agent === undefined || !agent.enabled) {
      if (skippedPrimaryId === null) {
        skippedPrimaryId = roleId;
        skippedReason =
          agent === undefined ? '首选角色不存在' : `首选角色「${agent.displayName}」已停用`;
      }
      continue;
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

  return null;
}
