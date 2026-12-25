import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type AdapterId,
  type DoctorReport,
  type DriversModelsResponse,
  getEngineAvailability,
  type ProposedRoleDraft,
  ProposedRoleDraftSchema,
  type ReasoningEffort,
  type RoleExecutionTarget,
  type RolePermissionMode,
  type RosterAgent,
  type RoutingCompilationPreview,
  RoutingCompilationPreviewSchema,
  type RoutingConditionChip,
  supportsPlannerMcp,
  type TaskCategory,
  type TaskDifficulty,
  type TaskRoutingGroup,
  type TaskRoutingRule,
  TaskRoutingRuleSchema,
} from '@agent-delegate/contracts';
import { stripJsoncCommentsAndTrailingCommas } from '../config/jsonc.js';
import {
  resolveOpenAiChatCompletionsUrl,
  resolveOpenAiEndpointApiKey,
} from '../domain/routing/magpie-endpoint.js';

export interface NaturalLanguageCompilerOptions {
  readonly instruction: string;
  readonly currentGroup: TaskRoutingGroup;
  readonly existingAgents: readonly RosterAgent[];
  readonly doctorReport: DoctorReport | null;
  readonly driversModels: DriversModelsResponse | null;
  readonly importMagpieGroupId?: string;
  readonly userHomeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly httpEndpointUrl?: string | null;
  readonly httpApiKey?: string | null;
  readonly httpModel?: string | null;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function pickUsableAdapter(
  preferred: readonly AdapterId[],
  doctorReport: DoctorReport | null,
  requirePlannerMcp = false,
): AdapterId {
  if (doctorReport !== null) {
    for (const id of preferred) {
      if (requirePlannerMcp && !supportsPlannerMcp(id, doctorReport)) {
        continue;
      }
      const status = doctorReport.adapters.find((a) => a.adapterId === id);
      if (status !== undefined && getEngineAvailability(status).usable) {
        return id;
      }
    }
    for (const id of preferred) {
      if (requirePlannerMcp && !supportsPlannerMcp(id, doctorReport)) {
        continue;
      }
      const status = doctorReport.adapters.find((a) => a.adapterId === id);
      if (status?.installed) {
        return id;
      }
    }
  }
  for (const id of preferred) {
    if (!requirePlannerMcp || supportsPlannerMcp(id, doctorReport)) {
      return id;
    }
  }
  return 'codex';
}

function listConcreteModels(
  adapterId: AdapterId,
  driversModels: DriversModelsResponse | null,
  doctorReport: DoctorReport | null,
): string[] {
  const fromProbe =
    driversModels?.engines
      .find((e) => e.adapterId === adapterId)
      ?.models.filter((m) => !m.includes('group/')) ?? [];
  if (fromProbe.length > 0) {
    return fromProbe;
  }
  return (
    doctorReport?.adapters
      .find((a) => a.adapterId === adapterId)
      ?.availableModels.filter((m) => !m.includes('group/')) ?? []
  );
}

interface ParsedClauseSpec {
  readonly rawClause: string;
  readonly ruleName: string;
  readonly conditions: RoutingConditionChip[];
  readonly targetFamily: 'gpt_high' | 'antigravity_fe' | 'pi_fast' | 'claude' | 'backend' | 'planner';
  readonly permissionMode: RolePermissionMode;
  readonly desiredEffort: ReasoningEffort;
  readonly executionMode: 'direct_specialist' | 'planner_dag' | 'auto_by_scope';
  readonly needsIndependentVerify: boolean;
}

function splitInstructionIntoClauses(instruction: string): string[] {
  // First split by sentence/semicolon/newline boundaries
  const primaryChunks = instruction
    .split(/[；;。\r\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const clauses: string[] = [];
  for (const chunk of primaryChunks) {
    // Also split comma-separated routing clauses where each segment contains an assignment verb ("交给" / "使用" / "派给" / "由...执行" / "route to" / "assigned to")
    const commaParts = chunk
      .split(/[，,]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    let buffer = '';
    for (const part of commaParts) {
      const next = buffer.length > 0 ? `${buffer}，${part}` : part;
      if (/(交给|派给|分配给|分派给|交由|给\s*[A-Za-z0-9\u4e00-\u9fa5]|走|使用|采用|用|route\s+to|assign\s+to|handled\s+by)/i.test(part)) {
        clauses.push(next);
        buffer = '';
      } else {
        buffer = next;
      }
    }
    if (buffer.length > 0) {
      if (clauses.length > 0 && !/(交给|派给|分配给|交由|给\s*[A-Za-z0-9\u4e00-\u9fa5]|route|assign)/i.test(buffer)) {
        clauses[clauses.length - 1] = `${clauses[clauses.length - 1]!}，${buffer}`;
      } else {
        clauses.push(buffer);
      }
    }
  }
  return clauses.length > 0 ? clauses : [instruction.trim()];
}

function parseSingleClause(clause: string): ParsedClauseSpec | null {
  const lower = clause.toLowerCase();

  const categories: TaskCategory[] = [];
  if (/方案设计|架构设计|技术方案|系统设计|architecture|design/.test(lower)) {
    categories.push('solution_design');
  }
  if (/方案审核|方案评审|评审方案|plan\s*review/.test(lower)) {
    categories.push('plan_review');
  }
  if (/代码审核|代码审查|code\s*review|安全审计/.test(lower)) {
    categories.push('code_review');
  }
  if (/前端|页面|组件|样式|交互|ui|ux|react|frontend/.test(lower)) {
    categories.push('frontend');
  }
  if (/后端|服务端|数据库|接口|api|backend/.test(lower)) {
    categories.push('backend');
  }
  if (/测试|单测|调试|排查|test|debug/.test(lower)) {
    categories.push('test_debug');
  }
  if (/简单|小\s*bug|快修|微调|普通任务|轻量|simple|quick/.test(lower)) {
    if (!categories.includes('quick_edit')) {
      categories.push('quick_edit');
    }
    if (!categories.includes('docs_ops')) {
      categories.push('docs_ops');
    }
  }
  if (/文档|readme|配置|docs/.test(lower)) {
    if (!categories.includes('docs_ops')) {
      categories.push('docs_ops');
    }
  }

  const difficulties: TaskDifficulty[] = [];
  if (/高难|复杂|深度|核心架构|hard|complex/.test(lower)) {
    difficulties.push('hard');
  } else if (/中等|常规|medium/.test(lower)) {
    difficulties.push('medium');
  } else if (/简单|轻量|容易|小任务|simple|easy/.test(lower)) {
    difficulties.push('simple');
  }

  const isCrossDomain = /跨模块|前后端联调|多模块拆解|主规划器拆解/.test(lower);

  // Target engine/model family detection
  let targetFamily: ParsedClauseSpec['targetFamily'] = 'backend';
  if (/antigravity|agy/i.test(lower)) {
    targetFamily = 'antigravity_fe';
  } else if (/\bpi\b|pi\s*agent|普通大模型|轻量模型|flash/i.test(lower)) {
    targetFamily = 'pi_fast';
  } else if (/gpt|codex|openai|astra|o3/i.test(lower)) {
    targetFamily = 'gpt_high';
  } else if (/claude|anthropic|sonnet|opus/i.test(lower)) {
    targetFamily = 'claude';
  } else if (isCrossDomain || /主规划器|planner/.test(lower)) {
    targetFamily = 'planner';
  } else if (categories.includes('frontend')) {
    targetFamily = 'antigravity_fe';
  } else if (
    categories.includes('solution_design') ||
    categories.includes('plan_review') ||
    categories.includes('code_review')
  ) {
    targetFamily = 'gpt_high';
  } else if (difficulties.includes('simple')) {
    targetFamily = 'pi_fast';
  }

  const conditions: RoutingConditionChip[] = [];
  if (isCrossDomain) {
    conditions.push({ kind: 'cross_domain', value: true });
  }
  if (difficulties.length > 0) {
    conditions.push({ kind: 'difficulty', values: difficulties });
  }
  if (categories.length > 0) {
    conditions.push({ kind: 'category', values: categories });
  }
  if (conditions.length === 0) {
    conditions.push({ kind: 'intent', description: clause.slice(0, 120) });
  } else if (categories.includes('frontend') && difficulties.length === 0) {
    conditions.push({
      kind: 'intent',
      description: '页面布局、组件样式、交互重设计与前端体验优化',
    });
  }

  const isReviewOrDesignOnly =
    categories.length > 0 &&
    categories.every(
      (c) => c === 'solution_design' || c === 'plan_review' || c === 'code_review',
    );
  const permissionMode: RolePermissionMode = isReviewOrDesignOnly
    ? 'readonly_review'
    : 'workspace_write';

  const desiredEffort: ReasoningEffort =
    targetFamily === 'gpt_high' || difficulties.includes('hard')
      ? 'xhigh'
      : targetFamily === 'pi_fast' || difficulties.includes('simple')
        ? 'medium'
        : 'high';

  const executionMode: ParsedClauseSpec['executionMode'] = isCrossDomain
    ? 'planner_dag'
    : isReviewOrDesignOnly || difficulties.includes('simple') || targetFamily === 'pi_fast'
      ? 'direct_specialist'
      : 'auto_by_scope';

  const ruleName = isReviewOrDesignOnly
    ? '高难方案设计与代码审核'
    : categories.includes('frontend')
      ? '前端页面与交互开发'
      : difficulties.includes('simple') || targetFamily === 'pi_fast'
        ? '简单任务与轻量开发'
        : isCrossDomain
          ? '跨模块复杂任务拆解'
          : categories.includes('backend')
            ? '后端与核心功能开发'
            : clause.slice(0, 24);

  return {
    rawClause: clause,
    ruleName,
    conditions,
    targetFamily,
    permissionMode,
    desiredEffort,
    executionMode,
    needsIndependentVerify:
      !isReviewOrDesignOnly &&
      !difficulties.includes('simple') &&
      targetFamily !== 'pi_fast',
  };
}

function resolveOrDraftRoleForFamily(
  family: ParsedClauseSpec['targetFamily'],
  permissionMode: RolePermissionMode,
  existingAgents: readonly RosterAgent[],
  draftsByKey: Map<string, ProposedRoleDraft>,
  doctorReport: DoctorReport | null,
  driversModels: DriversModelsResponse | null,
  mainPlannerRoleId: string,
): { readonly roleIdOrTempKey: string; readonly roleLabel: string; readonly isNewDraft: boolean } {
  const enabled = existingAgents.filter((a) => a.enabled);

  if (family === 'planner') {
    const planner = existingAgents.find((a) => a.id === mainPlannerRoleId);
    return {
      roleIdOrTempKey: mainPlannerRoleId,
      roleLabel: planner?.displayName ?? '主规划器',
      isNewDraft: false,
    };
  }

  if (family === 'gpt_high') {
    const existingGptReviewer = enabled.find(
      (a) =>
        !a.canDelegate &&
        (a.permissionMode ?? 'workspace_write') === permissionMode &&
        (a.adapterId === 'codex' || /gpt|astra|o3/i.test(a.model ?? '')) &&
        (/审核|审查|设计|架构|reviewer|architect/i.test(a.displayName) ||
          a.monogram === 'CR' ||
          a.monogram === 'SR' ||
          a.monogram === 'AR'),
    );
    if (existingGptReviewer !== undefined) {
      return {
        roleIdOrTempKey: existingGptReviewer.id,
        roleLabel: existingGptReviewer.displayName,
        isNewDraft: false,
      };
    }

    const tempKey =
      permissionMode === 'readonly_review' ? 'draft_role_gpt_cr' : 'draft_role_gpt_exec';
    const existingDraft = draftsByKey.get(tempKey);
    if (existingDraft !== undefined) {
      return {
        roleIdOrTempKey: existingDraft.tempKey,
        roleLabel: existingDraft.displayName,
        isNewDraft: true,
      };
    }

    const adapterId = pickUsableAdapter(['codex', 'opencode', 'claude-code'], doctorReport, false);
    const models = listConcreteModels(adapterId, driversModels, doctorReport);
    const gptModel =
      models.find((m) => /(gpt-6|gpt-5|astra|o3)/i.test(m) && !/mini|flash/i.test(m)) ??
      models.find((m) => /gpt/i.test(m)) ??
      models[0] ??
      'gpt-5.3-codex';
    const engineSupportsUltra =
      driversModels?.engines
        .find((e) => e.adapterId === adapterId)
        ?.supportedEfforts.includes('ultra') === true;

    const draft = ProposedRoleDraftSchema.parse({
      tempKey,
      displayName: permissionMode === 'readonly_review' ? '方案与代码审核员' : '高难方案专家',
      monogram: permissionMode === 'readonly_review' ? 'CR' : 'AR',
      specialtySummary:
        '高难度方案设计、方案审核、代码审核、并发与安全边界严格复核（GPT 高推理只读专家）',
      adapterId,
      model: gptModel,
      reasoningEffort: engineSupportsUltra ? 'ultra' : 'xhigh',
      permissionMode,
      executionTarget: 'headless_cli',
      personaPrompt:
        '你是高难方案设计与代码审核专家。严格审视架构契约、并发安全、边界条件与回归测试覆盖，输出结构化设计或审核结论。',
      skillIds: [],
    });
    draftsByKey.set(tempKey, draft);
    return {
      roleIdOrTempKey: draft.tempKey,
      roleLabel: draft.displayName,
      isNewDraft: true,
    };
  }

  if (family === 'antigravity_fe') {
    const existingAgyFe = enabled.find(
      (a) =>
        !a.canDelegate &&
        (a.adapterId === 'antigravity' ||
          /antigravity/i.test(a.model ?? '') ||
          a.executionTarget === 'antigravity_ide' ||
          /antigravity/i.test(a.displayName)),
    );
    if (existingAgyFe !== undefined) {
      return {
        roleIdOrTempKey: existingAgyFe.id,
        roleLabel: existingAgyFe.displayName,
        isNewDraft: false,
      };
    }

    const tempKey = 'draft_role_agy_fe';
    const existingDraft = draftsByKey.get(tempKey);
    if (existingDraft !== undefined) {
      return {
        roleIdOrTempKey: existingDraft.tempKey,
        roleLabel: existingDraft.displayName,
        isNewDraft: true,
      };
    }

    const nativeAgyStatus = doctorReport?.adapters.find((a) => a.adapterId === 'antigravity');
    const nativeAgyUsable =
      nativeAgyStatus !== undefined && getEngineAvailability(nativeAgyStatus).usable;
    const nativeAgyModels = listConcreteModels('antigravity', driversModels, doctorReport);
    const ocModels = listConcreteModels('opencode', driversModels, doctorReport);
    const piModels = listConcreteModels('pi', driversModels, doctorReport);
    const ocAgyModel = ocModels.find((m) => /antigravity/i.test(m));
    const piAgyModel = piModels.find((m) => /antigravity/i.test(m));
    const magpieAgyModel = driversModels?.magpieCatalog?.models.find(
      (m) => m.provider === 'antigravity' && !m.isRoutingGroup,
    );
    const agyIdeDetected =
      driversModels?.readonlyIntegrations.some(
        (r) => r.source === 'antigravity' && r.detected,
      ) === true;

    let adapterId: AdapterId;
    let model: string | null;
    let executionTarget: RoleExecutionTarget = 'headless_cli';

    if (nativeAgyUsable || nativeAgyModels.length > 0) {
      adapterId = 'antigravity';
      model =
        nativeAgyModels.find((m) => /gemini-4-neon|gemini-4-carbon|gemini.*pro/i.test(m)) ??
        nativeAgyModels[0] ??
        null;
      executionTarget = 'headless_cli';
    } else if (ocAgyModel !== undefined) {
      adapterId = 'opencode';
      model = ocAgyModel;
    } else if (piAgyModel !== undefined) {
      adapterId = 'pi';
      model = piAgyModel;
    } else if (magpieAgyModel !== undefined) {
      adapterId = pickUsableAdapter(['opencode', 'pi', 'claude-code', 'codex'], doctorReport, false);
      model = `magpie/${magpieAgyModel.id}`;
    } else {
      adapterId = pickUsableAdapter(['opencode', 'claude-code', 'pi', 'codex'], doctorReport, false);
      const fallbackModels = listConcreteModels(adapterId, driversModels, doctorReport);
      model =
        fallbackModels.find((m) => /gemini|claude-sonnet|minimax/i.test(m)) ??
        fallbackModels[0] ??
        'antigravity/gemini-2.5-pro';
      if (agyIdeDetected) {
        executionTarget = 'antigravity_ide';
      }
    }

    const draft = ProposedRoleDraftSchema.parse({
      tempKey,
      displayName: '前端页面开发',
      monogram: 'FE',
      specialtySummary: '负责前端页面开发、组件布局、视觉样式重构、响应式与无障碍交互体验（Antigravity）',
      adapterId,
      model,
      reasoningEffort: 'high',
      permissionMode: 'workspace_write',
      executionTarget,
      personaPrompt:
        '你是前端页面与交互开发专家。遵循项目视觉设计系统令牌与现代 Web 标准，实现精致、克制、无障碍的前端界面。',
      skillIds: [],
    });
    draftsByKey.set(tempKey, draft);
    return {
      roleIdOrTempKey: draft.tempKey,
      roleLabel: draft.displayName,
      isNewDraft: true,
    };
  }

  if (family === 'pi_fast') {
    const existingPiRole = enabled.find(
      (a) =>
        !a.canDelegate &&
        a.adapterId === 'pi' &&
        (a.permissionMode ?? 'workspace_write') === 'workspace_write',
    );
    if (existingPiRole !== undefined) {
      return {
        roleIdOrTempKey: existingPiRole.id,
        roleLabel: existingPiRole.displayName,
        isNewDraft: false,
      };
    }

    const tempKey = 'draft_role_pi_qk';
    const existingDraft = draftsByKey.get(tempKey);
    if (existingDraft !== undefined) {
      return {
        roleIdOrTempKey: existingDraft.tempKey,
        roleLabel: existingDraft.displayName,
        isNewDraft: true,
      };
    }

    const piModels = listConcreteModels('pi', driversModels, doctorReport);
    const fastModel =
      piModels.find((m) => /flash|deepseek|qwen|glm|mini|haiku/i.test(m)) ??
      piModels[0] ??
      null;

    const draft = ProposedRoleDraftSchema.parse({
      tempKey,
      displayName: '轻量快修助手',
      monogram: 'QK',
      specialtySummary: '简单需求开发、小 Bug 修复、文案与配置微调（Pi Agent 高速直出）',
      adapterId: 'pi',
      model: fastModel,
      reasoningEffort: 'medium',
      permissionMode: 'workspace_write',
      executionTarget: 'headless_cli',
      personaPrompt:
        '你是轻量快修助手（运行在 Pi Agent）。针对明确简单的开发任务与小修改快速精准完成，保持最小改动面。',
      skillIds: [],
    });
    draftsByKey.set(tempKey, draft);
    return {
      roleIdOrTempKey: draft.tempKey,
      roleLabel: draft.displayName,
      isNewDraft: true,
    };
  }

  // Claude or Backend fallback
  const existingBe = enabled.find(
    (a) =>
      !a.canDelegate &&
      (a.id === 'preset_backend_executor' ||
        a.monogram === 'BE' ||
        (family === 'claude' && a.adapterId === 'claude-code')),
  );
  if (existingBe !== undefined) {
    return {
      roleIdOrTempKey: existingBe.id,
      roleLabel: existingBe.displayName,
      isNewDraft: false,
    };
  }

  const tempKey = family === 'claude' ? 'draft_role_claude_be' : 'draft_role_core_be';
  const existingDraft = draftsByKey.get(tempKey);
  if (existingDraft !== undefined) {
    return {
      roleIdOrTempKey: existingDraft.tempKey,
      roleLabel: existingDraft.displayName,
      isNewDraft: true,
    };
  }
  const adapterId = pickUsableAdapter(
    family === 'claude'
      ? ['claude-code', 'opencode', 'codex', 'pi']
      : ['codex', 'claude-code', 'opencode', 'pi'],
    doctorReport,
    false,
  );
  const models = listConcreteModels(adapterId, driversModels, doctorReport);
  const draft = ProposedRoleDraftSchema.parse({
    tempKey,
    displayName: '核心功能开发',
    monogram: 'BE',
    specialtySummary: '后端接口、数据库存储、业务逻辑与单测开发',
    adapterId,
    model: models[0] ?? null,
    reasoningEffort: 'high',
    permissionMode: 'workspace_write',
    executionTarget: 'headless_cli',
    personaPrompt: '你是核心功能开发工程师，使用 TDD 实现严格类型化的服务端与核心模块。',
    skillIds: [],
  });
  draftsByKey.set(tempKey, draft);
  return {
    roleIdOrTempKey: draft.tempKey,
    roleLabel: draft.displayName,
    isNewDraft: true,
  };
}

function tryImportLocalMagpieGroup(
  groupId: string,
  options: NaturalLanguageCompilerOptions,
): RoutingCompilationPreview | null {
  const home = options.userHomeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const xdgCfg = env['XDG_CONFIG_HOME']?.trim() || path.join(home, '.config');
  const appData = env['APPDATA']?.trim() || path.join(home, 'AppData', 'Roaming');

  const candidates = [
    path.join(xdgCfg, 'magpie', 'config.json'),
    path.join(home, '.config', 'magpie', 'config.json'),
    path.join(home, '.magpie', 'config.json'),
    path.join(appData, 'magpie', 'config.json'),
  ];

  for (const cfgPath of candidates) {
    try {
      if (!fs.existsSync(cfgPath) || !fs.statSync(cfgPath).isFile()) {
        continue;
      }
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(raw)) as unknown;
      if (!isRecord(parsed)) {
        continue;
      }
      const groups = parsed['groups'] ?? parsed['routingGroups'];
      const cleanId = groupId.replace(/^group\//, '');
      const groupObj = isRecord(groups)
        ? groups[cleanId] ?? groups[`group/${cleanId}`]
        : Array.isArray(groups)
          ? groups.find(
              (g) =>
                isRecord(g) &&
                (g['id'] === cleanId || g['id'] === `group/${cleanId}` || g['name'] === cleanId),
            )
          : undefined;
      if (!isRecord(groupObj) || !Array.isArray(groupObj['rules'])) {
        continue;
      }

      const draftsByKey = new Map<string, ProposedRoleDraft>();
      const proposedRules: TaskRoutingRule[] = [];
      const diffSummary: string[] = [];

      groupObj['rules'].forEach((rawRule, index) => {
        if (!isRecord(rawRule)) {
          return;
        }
        const conditions: RoutingConditionChip[] = [];
        if (typeof rawRule['intent'] === 'string' && rawRule['intent'].trim().length > 0) {
          conditions.push({ kind: 'intent', description: rawRule['intent'].trim() });
        }
        if (typeof rawRule['minTokens'] === 'number' && rawRule['minTokens'] > 0) {
          conditions.push({ kind: 'token_min', minTokens: Math.trunc(rawRule['minTokens']) });
        }
        if (rawRule['hasImage'] === true) {
          conditions.push({ kind: 'has_image', value: true });
        }
        if (rawRule['subagent'] === true || rawRule['subtaskOrigin'] === true) {
          conditions.push({ kind: 'subtask_origin', value: true });
        }
        if (conditions.length === 0) {
          return;
        }

        const targetStr = JSON.stringify(rawRule['models'] ?? rawRule['targets'] ?? '');
        const family: ParsedClauseSpec['targetFamily'] = /antigravity/i.test(targetStr)
          ? 'antigravity_fe'
          : /gpt|astra|o3/i.test(targetStr)
            ? 'gpt_high'
            : /flash|deepseek/i.test(targetStr)
              ? 'pi_fast'
              : 'backend';

        const resolved = resolveOrDraftRoleForFamily(
          family,
          family === 'gpt_high' ? 'readonly_review' : 'workspace_write',
          options.existingAgents,
          draftsByKey,
          options.doctorReport,
          options.driversModels,
          options.currentGroup.mainPlannerRoleId,
        );

        const rule = TaskRoutingRuleSchema.parse({
          id: `rule_magpie_${index + 1}`,
          enabled: true,
          priority: (index + 1) * 10,
          name:
            typeof rawRule['name'] === 'string' && rawRule['name'].trim().length > 0
              ? rawRule['name'].trim()
              : `Magpie 导入规则 #${index + 1}`,
          conditions,
          targetRoleIds: [resolved.roleIdOrTempKey],
          effortOverride: null,
          executionMode: 'auto_by_scope',
          verifyReviewerRoleId: null,
        });
        proposedRules.push(rule);
        diffSummary.push(`导入 Magpie 规则 #${index + 1}「${rule.name}」 → ${resolved.roleLabel}`);
      });

      if (proposedRules.length > 0) {
        const drafts = [...draftsByKey.values()];
        const poolIds = [
          ...options.currentGroup.candidateRolePoolIds,
          ...drafts.map((d) => d.tempKey),
        ];
        return RoutingCompilationPreviewSchema.parse({
          instruction: options.instruction,
          proposedName:
            typeof groupObj['name'] === 'string' && groupObj['name'].trim().length > 0
              ? groupObj['name'].trim()
              : options.currentGroup.name,
          proposedNote:
            typeof groupObj['note'] === 'string'
              ? groupObj['note']
              : options.currentGroup.note,
          proposedMainPlannerRoleId: options.currentGroup.mainPlannerRoleId,
          proposedCandidateRolePoolIds: Array.from(new Set(poolIds)),
          proposedRolesToCreate: drafts,
          proposedRules,
          diffSummary,
          compilerTier: 'magpie_import',
        });
      }
    } catch {
      // Ignore malformed local file and continue.
    }
  }
  return null;
}

async function tryLlmCompileNaturalLanguage(
  options: NaturalLanguageCompilerOptions,
): Promise<RoutingCompilationPreview | null> {
  const hasExplicitEndpoint =
    typeof options.httpEndpointUrl === 'string' && options.httpEndpointUrl.trim().length > 0;
  const rawEndpoint = hasExplicitEndpoint
    ? options.httpEndpointUrl!
    : options.currentGroup.classifierConfig.mode === 'http_openai' &&
        options.currentGroup.classifierConfig.model !== null &&
        options.driversModels?.magpieCatalog?.detected &&
        options.driversModels.magpieCatalog.endpointUrl
      ? options.driversModels.magpieCatalog.endpointUrl
      : null;
  const model =
    (typeof options.httpModel === 'string' && options.httpModel.trim().length > 0
      ? options.httpModel.trim()
      : null) ??
    (options.currentGroup.classifierConfig.mode === 'http_openai'
      ? options.currentGroup.classifierConfig.model
      : null);
  if (!rawEndpoint || !model) {
    return null;
  }
  const endpointUrl = resolveOpenAiChatCompletionsUrl(rawEndpoint, {
    treatAsBaseUrl: !hasExplicitEndpoint,
  });
  if (endpointUrl.length === 0) {
    return null;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  timer.unref?.();
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = resolveOpenAiEndpointApiKey({
      targetUrl: endpointUrl,
      explicitApiKey: options.httpApiKey,
      magpieCatalog: options.driversModels?.magpieCatalog,
    });
    if (apiKey !== null) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
    const res = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'Compile the user natural-language routing instruction into a RoutingCompilationPreview JSON object matching the exact schema with existing role IDs or draft tempKeys.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              instruction: options.instruction,
              currentGroup: options.currentGroup,
              existingAgents: options.existingAgents.map((a) => ({
                id: a.id,
                displayName: a.displayName,
                monogram: a.monogram,
                adapterId: a.adapterId,
                model: a.model,
                canDelegate: a.canDelegate,
                permissionMode: a.permissionMode ?? 'workspace_write',
              })),
            }),
          },
        ],
      }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      return null;
    }
    const rawJson = (await res.json()) as unknown;
    const content =
      isRecord(rawJson) &&
      Array.isArray(rawJson['choices']) &&
      isRecord(rawJson['choices'][0]) &&
      isRecord(rawJson['choices'][0]['message']) &&
      typeof rawJson['choices'][0]['message']['content'] === 'string'
        ? rawJson['choices'][0]['message']['content']
        : null;
    if (content === null) {
      return null;
    }
    const parsedObj = JSON.parse(content) as unknown;
    if (!isRecord(parsedObj)) {
      return null;
    }
    const valid = RoutingCompilationPreviewSchema.safeParse({
      ...parsedObj,
      instruction: options.instruction,
      compilerTier: 'llm',
    });
    return valid.success && valid.data.proposedRules.length > 0 ? valid.data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function compileNaturalLanguageRouting(
  options: NaturalLanguageCompilerOptions,
): Promise<RoutingCompilationPreview> {
  if (options.importMagpieGroupId !== undefined && options.importMagpieGroupId.trim().length > 0) {
    const imported = tryImportLocalMagpieGroup(options.importMagpieGroupId.trim(), options);
    if (imported !== null) {
      return imported;
    }
  }

  const llmCompiled = await tryLlmCompileNaturalLanguage(options);
  if (llmCompiled !== null) {
    return llmCompiled;
  }

  const disableVerifyRequested =
    /关闭自动审核|取消自动审核|不要自动审核|不用审核|不开启审核|禁用自动审核|不需要审核|免审核|关闭代码审核/.test(
      options.instruction,
    );
  const incrementalAddRequested = /^(?:新增|添加|追加|再加|补充)(?:一条)?规则/.test(
    options.instruction.trim(),
  );

  // Pure toggle: disable independent review on existing rules without rewriting everything
  if (
    disableVerifyRequested &&
    !/(交给|派给|分配给|分派给|交由|route\s+to|assign\s+to)/i.test(options.instruction) &&
    options.currentGroup.rules.length > 0
  ) {
    const updatedRules = options.currentGroup.rules.map((r) => ({
      ...r,
      verifyReviewerRoleId: null,
    }));
    return RoutingCompilationPreviewSchema.parse({
      instruction: options.instruction,
      proposedName: options.currentGroup.name,
      proposedNote: options.currentGroup.note,
      proposedMainPlannerRoleId: options.currentGroup.mainPlannerRoleId,
      proposedCandidateRolePoolIds: options.currentGroup.candidateRolePoolIds,
      proposedRolesToCreate: [],
      proposedRules: updatedRules,
      diffSummary: ['已关闭全部现有规则的完工后自动独立审核钩子'],
      compilerTier: 'heuristic',
    });
  }

  // Deterministic, rich clause-by-clause compiler (also validates against current roster & real probed engines)
  const clauses = splitInstructionIntoClauses(options.instruction);
  const parsedClauses = clauses
    .map(parseSingleClause)
    .filter((c): c is ParsedClauseSpec => c !== null);

  const draftsByKey = new Map<string, ProposedRoleDraft>();
  const proposedRules: TaskRoutingRule[] = incrementalAddRequested
    ? options.currentGroup.rules.map((r) => ({ ...r }))
    : [];
  const diffSummary: string[] = [];

  // Pre-locate or draft reviewer if any rule mentions GPT review or needs verification
  let reviewerRefId: string | null = null;
  const existingReviewer = options.existingAgents.find(
    (a) =>
      a.enabled &&
      !a.canDelegate &&
      ((a.permissionMode ?? 'workspace_write') === 'readonly_review' ||
        a.id === 'preset_code_reviewer' ||
        a.monogram === 'CR' ||
        a.monogram === 'SR'),
  );
  if (existingReviewer !== undefined) {
    reviewerRefId = existingReviewer.id;
  }

  const baseIdx = proposedRules.length;
  parsedClauses.forEach((spec, idx) => {
    const resolved = resolveOrDraftRoleForFamily(
      spec.targetFamily,
      spec.permissionMode,
      options.existingAgents,
      draftsByKey,
      options.doctorReport,
      options.driversModels,
      options.currentGroup.mainPlannerRoleId,
    );
    if (spec.permissionMode === 'readonly_review') {
      reviewerRefId = resolved.roleIdOrTempKey;
    }
    const rule = TaskRoutingRuleSchema.parse({
      id: `rule_nl_${baseIdx + idx + 1}`,
      enabled: true,
      priority: (baseIdx + idx + 1) * 10,
      name: spec.ruleName,
      conditions: spec.conditions,
      targetRoleIds: [resolved.roleIdOrTempKey],
      effortOverride: spec.desiredEffort,
      executionMode: spec.executionMode,
      verifyReviewerRoleId: null,
    });
    proposedRules.push(rule);
    diffSummary.push(
      `规则 #${baseIdx + idx + 1}「${rule.name}」 → ${resolved.roleLabel}${resolved.isNewDraft ? '（将自动创建专职角色）' : ''} · ${spec.desiredEffort} 推理强度`,
    );
  });

  // Attach independent verification hook to medium/hard R/W rules when a read-only reviewer exists
  if (reviewerRefId !== null && !disableVerifyRequested) {
    for (let i = baseIdx; i < proposedRules.length; i += 1) {
      const r = proposedRules[i]!;
      const clause = parsedClauses[i - baseIdx];
      if (
        clause?.needsIndependentVerify &&
        !r.targetRoleIds.includes(reviewerRefId)
      ) {
        proposedRules[i] = {
          ...r,
          verifyReviewerRoleId: reviewerRefId,
        };
      }
    }
  }

  // Always ensure a cross-domain multi-module rule exists at the tail so complex work wakes the read-only Main Planner
  if (!proposedRules.some((r) => r.conditions.some((c) => c.kind === 'cross_domain'))) {
    proposedRules.push(
      TaskRoutingRuleSchema.parse({
        id: `rule_nl_cross_domain`,
        enabled: true,
        priority: (proposedRules.length + 1) * 10,
        name: '跨前后端多模块复杂协作',
        conditions: [{ kind: 'cross_domain', value: true }],
        targetRoleIds: [options.currentGroup.mainPlannerRoleId],
        effortOverride: 'xhigh',
        executionMode: 'planner_dag',
        verifyReviewerRoleId:
          reviewerRefId !== options.currentGroup.mainPlannerRoleId ? reviewerRefId : null,
      }),
    );
    diffSummary.push('保留跨模块复杂任务兜底规则 → 主规划器只读拆解并行子任务');
  }

  const proposedRolesToCreate = [...draftsByKey.values()];
  for (const draft of proposedRolesToCreate) {
    diffSummary.unshift(
      `新增专职角色「${draft.displayName} (${draft.monogram ?? ''})」：${draft.adapterId}${draft.model ? ` · ${draft.model}` : ''} · ${draft.permissionMode === 'readonly_review' ? '只读设计/审核' : '代码读写'}`,
    );
  }

  const poolSet = new Set<string>(options.currentGroup.candidateRolePoolIds);
  for (const draft of proposedRolesToCreate) {
    poolSet.add(draft.tempKey);
  }
  for (const rule of proposedRules) {
    for (const targetId of rule.targetRoleIds) {
      if (targetId !== options.currentGroup.mainPlannerRoleId) {
        poolSet.add(targetId);
      }
    }
  }

  const noteSummary = proposedRules
    .slice(0, 4)
    .map((r) => r.name)
    .join(' · ');

  return RoutingCompilationPreviewSchema.parse({
    instruction: options.instruction,
    proposedName: options.currentGroup.name,
    proposedNote: noteSummary,
    proposedMainPlannerRoleId: options.currentGroup.mainPlannerRoleId,
    proposedCandidateRolePoolIds: [...poolSet],
    proposedRolesToCreate,
    proposedRules,
    diffSummary,
    compilerTier: 'heuristic',
  });
}
