import {
  type DoctorReport,
  type DriversModelsResponse,
  type ProposedRoleDraft,
  type RosterAgent,
  type RoutingCompilationPreview,
  RoutingCompilationPreviewSchema,
  type TaskRoutingGroup,
  type TaskRoutingRule,
  TaskRoutingRuleSchema,
} from '@agent-delegate/contracts';
import type { LocalFsPort } from '../../ports/local-fs.js';
import {
  resolveOpenAiChatCompletionsUrl,
  resolveOpenAiEndpointApiKey,
} from '../../domain/routing/magpie-endpoint.js';
import {
  isPlainObjectRecord,
  type ParsedClauseSpec,
  parseSingleClause,
  resolveOrDraftRoleForFamily,
  splitInstructionIntoClauses,
  tryImportLocalMagpieGroup,
} from './nl-role-drafter.js';

export interface NaturalLanguageCompilerOptions {
  readonly instruction: string;
  readonly currentGroup: TaskRoutingGroup;
  readonly existingAgents: readonly RosterAgent[];
  readonly doctorReport: DoctorReport | null;
  readonly driversModels: DriversModelsResponse | null;
  readonly importMagpieGroupId?: string;
  readonly userHomeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly localFs?: LocalFsPort;
  readonly fetchImpl?: typeof fetch;
  readonly httpEndpointUrl?: string | null;
  readonly httpApiKey?: string | null;
  readonly httpModel?: string | null;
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
      isPlainObjectRecord(rawJson) &&
      Array.isArray(rawJson['choices']) &&
      isPlainObjectRecord(rawJson['choices'][0]) &&
      isPlainObjectRecord(rawJson['choices'][0]['message']) &&
      typeof rawJson['choices'][0]['message']['content'] === 'string'
        ? rawJson['choices'][0]['message']['content']
        : null;
    if (content === null) {
      return null;
    }
    const parsedObj = JSON.parse(content) as unknown;
    if (!isPlainObjectRecord(parsedObj)) {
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
    const imported = tryImportLocalMagpieGroup({
      groupId: options.importMagpieGroupId.trim(),
      instruction: options.instruction,
      currentGroup: options.currentGroup,
      existingAgents: options.existingAgents,
      doctorReport: options.doctorReport,
      driversModels: options.driversModels,
      ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.localFs !== undefined ? { localFs: options.localFs } : {}),
    });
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

  const clauses = splitInstructionIntoClauses(options.instruction);
  const parsedClauses = clauses
    .map(parseSingleClause)
    .filter((c): c is ParsedClauseSpec => c !== null);

  const draftsByKey = new Map<string, ProposedRoleDraft>();
  const proposedRules: TaskRoutingRule[] = incrementalAddRequested
    ? options.currentGroup.rules.map((r) => ({ ...r }))
    : [];
  const diffSummary: string[] = [];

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

  if (reviewerRefId !== null && !disableVerifyRequested) {
    for (let i = baseIdx; i < proposedRules.length; i += 1) {
      const r = proposedRules[i]!;
      const clause = parsedClauses[i - baseIdx];
      if (clause?.needsIndependentVerify && !r.targetRoleIds.includes(reviewerRefId)) {
        proposedRules[i] = {
          ...r,
          verifyReviewerRoleId: reviewerRefId,
        };
      }
    }
  }

  if (!proposedRules.some((r) => r.conditions.some((c) => c.kind === 'cross_domain'))) {
    proposedRules.push(
      TaskRoutingRuleSchema.parse({
        id: 'rule_nl_cross_domain',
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
