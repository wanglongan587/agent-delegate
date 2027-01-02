import { matchesSource, reviewCandidates } from './delegation-policy.js';
import {
  type AdapterId,
  clampEffortToSupported,
  type DoctorReport,
  getEngineAvailability,
  type DriversModelsResponse,
  type PlannerChannel,
  type ReasoningEffort,
  type RosterAgent,
  supportsPlannerMcp,
  type TaskCategory,
  TaskCategorySchema,
  type TaskDifficulty,
  TaskDifficultySchema,
  type TaskRoutingGroup,
  type TaskRoutingReceipt,
  TaskRoutingReceiptSchema,
} from '@agent-delegate/contracts';
import {
  resolveOpenAiChatCompletionsUrl,
  resolveOpenAiEndpointApiKey,
} from '../../domain/routing/magpie-endpoint.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import {
  classifyPromptHeuristically,
  estimateMessageTokens,
  evaluateRoutingRules,
  extractPathCandidatesFromPrompt,
  type HeuristicTaskClassification,
  isReadOnlyInquiryPrompt,
  resolveTargetRoleFromChain,
} from './rule-engine.js';

const DEFAULT_L2_CLASSIFY_TIMEOUT_MS = 5000;
export interface TaskTriageL2Config {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly timeoutMs?: number;
}

export interface TaskTriageInput {
  readonly workspaceId: string | null;
  readonly channel?: PlannerChannel | null;
  readonly prompt: string;
  readonly mentionedAgentIds?: readonly string[];
  readonly explicitRoleId?: string | null;
  readonly hasImage?: boolean;
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly candidatePaths?: readonly string[];
  readonly isSubtaskOrigin?: boolean;
  readonly routingGroup: TaskRoutingGroup;
  readonly rosterAgents: readonly RosterAgent[];
  readonly doctorReport: DoctorReport | null;
  readonly driversModels?: DriversModelsResponse | null;
  readonly rateLimitedRoleIds?: ReadonlySet<string>;
}

export interface TaskTriageDecision {
  readonly receipt: TaskRoutingReceipt;
  readonly targetAgent: RosterAgent;
  readonly executionMode: 'direct_specialist' | 'planner_dag';
  readonly effectiveEffort: ReasoningEffort | null;
  readonly readOnly: boolean;
  readonly verifyReviewerAgent: RosterAgent | null;
}

export interface TaskTriageRouterOptions {
  readonly l2Config?: TaskTriageL2Config;
  readonly fetchImpl?: typeof fetch;
}

interface L2TriageClassification {
  readonly matchedRuleId: string | null;
  readonly difficulty: TaskDifficulty;
  readonly category: TaskCategory;
  readonly isCrossDomainMultiStep: boolean;
  readonly confidence: number;
  readonly reason: string;
}

type L2ClassifyOutcome =
  | { readonly kind: 'classified'; readonly data: L2TriageClassification }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'fallback'; readonly reason: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function resolveSupportedEffortsForAgent(
  agent: RosterAgent,
  driversModels: DriversModelsResponse | null | undefined,
): readonly ReasoningEffort[] {
  const probe = driversModels?.engines.find((e) => e.adapterId === agent.adapterId);
  if (probe !== undefined && probe.supportedEfforts.length > 0) {
    return probe.supportedEfforts;
  }
  return agent.adapterId === 'codex' || agent.adapterId === 'pi'
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high'];
}

export class TaskTriageRouter {
  private readonly l2Config: TaskTriageL2Config | undefined;
  private readonly fetchImpl: typeof fetch;
  private disposed = false;
  private readonly activeControllers = new Set<AbortController>();

  constructor(options: TaskTriageRouterOptions = {}) {
    this.l2Config = options.l2Config;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  dispose(): void {
    this.disposed = true;
    for (const ctl of this.activeControllers) {
      ctl.abort();
    }
    this.activeControllers.clear();
  }

  private async tryL2Classify(
    prompt: string,
    group: TaskRoutingGroup,
    driversModels?: DriversModelsResponse | null,
  ): Promise<L2ClassifyOutcome> {
    if (this.disposed) {
      return { kind: 'skipped' };
    }

    const endpointBase =
      this.l2Config?.endpointUrl !== undefined
        ? resolveOpenAiChatCompletionsUrl(this.l2Config.endpointUrl)
        : driversModels?.magpieCatalog?.detected && driversModels.magpieCatalog.endpointUrl
          ? resolveOpenAiChatCompletionsUrl(driversModels.magpieCatalog.endpointUrl, {
              treatAsBaseUrl: true,
            })
          : null;
    const explicitEmptyGroupModel =
      typeof group.classifierConfig.model === 'string' &&
      group.classifierConfig.model.trim().length === 0;
    const configuredGroupModel =
      typeof group.classifierConfig.model === 'string' &&
      group.classifierConfig.model.trim().length > 0
        ? group.classifierConfig.model.trim()
        : null;
    const configuredL2Model =
      typeof this.l2Config?.model === 'string' && this.l2Config.model.trim().length > 0
        ? this.l2Config.model.trim()
        : null;
    const model =
      configuredGroupModel ??
      configuredL2Model ??
      driversModels?.magpieCatalog?.models.find(
        (m) =>
          !m.isRoutingGroup && /(?:^|[/:_-])(?:flash|mini|haiku)(?:$|[/:_-]|[0-9])/i.test(m.id),
      )?.id ??
      null;

    if (
      endpointBase === null ||
      endpointBase.length === 0 ||
      model === null ||
      group.classifierConfig.mode === 'cli_rpc' ||
      (this.l2Config === undefined && explicitEmptyGroupModel)
    ) {
      return { kind: 'skipped' };
    }

    const ctl = new AbortController();
    this.activeControllers.add(ctl);
    const timeoutMs = this.l2Config?.timeoutMs ?? DEFAULT_L2_CLASSIFY_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, timeoutMs);

    try {
      const rulesSummary = group.rules
        .filter((r) => r.enabled)
        .map((r, idx) => ({
          id: r.id,
          index: idx + 1,
          name: r.name,
          conditions: r.conditions,
        }));
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      const apiKey = resolveOpenAiEndpointApiKey({
        targetUrl: endpointBase,
        explicitApiKey: this.l2Config?.apiKey,
        magpieCatalog: driversModels?.magpieCatalog,
      });
      if (apiKey !== null) {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      const res = await this.fetchImpl(endpointBase, {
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
                'You are a strict JSON task triage router. Classify the user task and match the first applicable rule. Read-only codebase questions, architecture explanations, and root-cause analysis (without editing files) belong to "solution_design" or "code_review", NOT "docs_ops" or "quick_edit". Output ONLY JSON: {"matchedRuleId": string|null, "difficulty": "simple"|"medium"|"hard", "category": "solution_design"|"plan_review"|"code_review"|"frontend"|"backend"|"test_debug"|"quick_edit"|"docs_ops", "isCrossDomainMultiStep": boolean, "confidence": number, "reason": string}.',
            },
            {
              role: 'user',
              content: JSON.stringify({
                rules: rulesSummary,
                task: prompt.slice(0, 3000),
              }),
            },
          ],
        }),
        signal: ctl.signal,
      });

      if (!res.ok) {
        return {
          kind: 'fallback',
          reason: `L2 快模型分类请求失败（HTTP ${res.status}），已回退至 L1 规则分诊`,
        };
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
        return {
          kind: 'fallback',
          reason: 'L2 快模型响应缺少内容字段，已回退至 L1 规则分诊',
        };
      }
      const parsed = JSON.parse(content) as unknown;
      if (!isRecord(parsed)) {
        return {
          kind: 'fallback',
          reason: 'L2 快模型返回非 JSON 对象，已回退至 L1 规则分诊',
        };
      }
      const diffCheck = TaskDifficultySchema.safeParse(parsed['difficulty']);
      const catCheck = TaskCategorySchema.safeParse(parsed['category']);
      if (!diffCheck.success || !catCheck.success) {
        return {
          kind: 'fallback',
          reason: 'L2 快模型分类字段校验未通过，已回退至 L1 规则分诊',
        };
      }
      const confidence =
        typeof parsed['confidence'] === 'number' && Number.isFinite(parsed['confidence'])
          ? Math.max(0, Math.min(1, parsed['confidence']))
          : 0.7;
      if (confidence < group.classifierConfig.confidenceThreshold) {
        return {
          kind: 'fallback',
          reason: `L2 快模型置信度过低（${confidence.toFixed(2)} < ${group.classifierConfig.confidenceThreshold}），已回退至 L1 规则分诊`,
        };
      }
      const enabledRuleIds = new Set(group.rules.filter((r) => r.enabled).map((r) => r.id));
      const rawMatchedRuleId =
        typeof parsed['matchedRuleId'] === 'string' && parsed['matchedRuleId'].trim().length > 0
          ? parsed['matchedRuleId'].trim()
          : null;
      return {
        kind: 'classified',
        data: {
          matchedRuleId:
            rawMatchedRuleId !== null && enabledRuleIds.has(rawMatchedRuleId)
              ? rawMatchedRuleId
              : null,
          difficulty: diffCheck.data,
          category: catCheck.data,
          isCrossDomainMultiStep: parsed['isCrossDomainMultiStep'] === true,
          confidence,
          reason:
            typeof parsed['reason'] === 'string' ? parsed['reason'].trim() : 'L2 模型分诊匹配',
        },
      };
    } catch (err) {
      return {
        kind: 'fallback',
        reason: timedOut
          ? `L2 快模型分类超时（${timeoutMs}ms），已回退至 L1 规则分诊`
          : `L2 快模型调用异常（${err instanceof Error ? err.message : 'unknown'}），已回退至 L1 规则分诊`,
      };
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(ctl);
    }
  }

  async triage(input: TaskTriageInput): Promise<TaskTriageDecision> {
    const startMs = Date.now();
    const rosterById = new Map<string, RosterAgent>(input.rosterAgents.map((a) => [a.id, a]));
    const unavailable = (name: string): never => {
      throw new DaemonServiceError(
        409,
        'ROUTING_UNAVAILABLE',
        `「${name}」没有可用的授权候选，请检查模型、权限、登录状态或额度。已保留请求。`,
      );
    };
    const readOnlyRequest =
      /只(?:读|排查|分析|查|诊断)|先查[，, ]*别改|不要改代码|不改代码|(?:不要|别|禁止|不得)修改(?:文件|代码)|别改代码|read.only|do not (?:edit|modify)/i.test(
        input.prompt,
      ) || isReadOnlyInquiryPrompt(input.prompt);
    const needsWrite =
      !readOnlyRequest &&
      /补.*测试|写.*测试|开发|实现|修复|改好|修改|修好|implement|write tests|fix\b/i.test(
        input.prompt,
      );
    const select = (ids: readonly string[], name: string, planner = false, write = false) => {
      const candidates = new Map(rosterById);
      for (const [id, agent] of candidates) {
        const adapterId = input.adapterOverride ?? agent.adapterId;
        const probe = input.driversModels?.engines.find((e) => e.adapterId === adapterId);
        if (
          !matchesSource(group, agent) ||
          (planner && (!agent.canDelegate || !supportsPlannerMcp(adapterId, input.doctorReport))) ||
          (write && agent.permissionMode === 'readonly_review') ||
          (probe && !getEngineAvailability(probe).usable)
        )
          candidates.delete(id);
        else if (adapterId !== agent.adapterId) candidates.set(id, { ...agent, adapterId });
      }
      const chosen = resolveTargetRoleFromChain(
        ids,
        candidates,
        input.doctorReport,
        input.rateLimitedRoleIds,
      );
      if (!chosen) return unavailable(name);
      return { ...chosen, agent: rosterById.get(chosen.agent.id)! };
    };
    const group = input.routingGroup;

    const managed = group.classifierConfig.sources !== undefined;
    const resolveVerifyReviewer = (
      reviewerId: string | null | undefined,
      primaryAgent: RosterAgent,
    ): RosterAgent | null => {
      if (!reviewerId) {
        return null;
      }
      const configured = rosterById.get(reviewerId);
      if (configured === undefined || !configured.enabled || configured.id === primaryAgent.id) {
        return null;
      }
      return configured;
    };

    const buildDecision = (params: {
      readonly tier: 'L0' | 'L1' | 'L2' | 'fallback';
      readonly agent: RosterAgent;
      readonly executionMode: 'direct_specialist' | 'planner_dag';
      readonly effortOverride: ReasoningEffort | null;
      readonly matchedRuleId: string | null;
      readonly matchedRuleIndex: number | null;
      readonly matchedRuleName: string | null;
      readonly usedFallbackFromRoleId: string | null;
      readonly usedFallbackReason: string | null;
      readonly verifyReviewer: RosterAgent | null;
      readonly classification: HeuristicTaskClassification | null;
      readonly reason: string;
      readonly applyChannelOverrides?: boolean;
    }): TaskTriageDecision => {
      const useChannelOverrides = params.applyChannelOverrides === true;
      const hasTurnOverride =
        input.adapterOverride != null ||
        input.modelOverride != null ||
        input.effortOverride != null;
      const effectiveAdapter =
        input.adapterOverride ??
        (useChannelOverrides ? input.channel?.sessionAdapterOverride : null) ??
        params.agent.adapterId;
      const status = input.doctorReport?.adapters.find((e) => e.adapterId === effectiveAdapter);
      const probe = input.driversModels?.engines.find((e) => e.adapterId === effectiveAdapter);
      if (
        (status && !getEngineAvailability(status).usable) ||
        (probe && !getEngineAvailability(probe).usable) ||
        input.rateLimitedRoleIds?.has(params.agent.id)
      )
        return unavailable(params.agent.displayName);
      const adapterChanged = effectiveAdapter !== params.agent.adapterId;
      const effectiveModel =
        input.modelOverride ??
        (useChannelOverrides ? input.channel?.sessionModelOverride : null) ??
        (adapterChanged ? null : (params.agent.model ?? null));
      const manual =
        (params.tier === 'L0' &&
          (input.explicitRoleId === params.agent.id ||
            input.mentionedAgentIds?.includes(params.agent.id))) ||
        input.adapterOverride != null ||
        input.modelOverride != null;
      if (
        managed &&
        (!manual || params.executionMode === 'planner_dag') &&
        (!matchesSource(group, params.agent) ||
          effectiveAdapter !== params.agent.adapterId ||
          effectiveModel !== (params.agent.model ?? null))
      ) {
        return unavailable('所选模型不在当前分工内');
      }
      const rawDesiredEffort =
        input.effortOverride ??
        (useChannelOverrides ? input.channel?.sessionEffortOverride : null) ??
        params.effortOverride ??
        (adapterChanged ? null : (params.agent.reasoningEffort ?? null));
      const supportedEfforts = resolveSupportedEffortsForAgent(
        { ...params.agent, adapterId: effectiveAdapter },
        input.driversModels,
      );
      const effectiveEffort = clampEffortToSupported(rawDesiredEffort, supportedEfforts);
      const effectiveExecutionMode: 'direct_specialist' | 'planner_dag' =
        params.executionMode === 'planner_dag' &&
        input.adapterOverride != null &&
        !supportsPlannerMcp(effectiveAdapter, input.doctorReport)
          ? 'direct_specialist'
          : params.executionMode;
      const readOnly =
        readOnlyRequest ||
        effectiveExecutionMode === 'planner_dag' ||
        (params.agent.permissionMode ?? 'workspace_write') === 'readonly_review';
      const allowPostVerify = !(effectiveExecutionMode === 'direct_specialist' && readOnly);
      const reviewer = managed
        ? (reviewCandidates(
            group,
            input.rosterAgents,
            input.doctorReport,
            input.rateLimitedRoleIds,
          ).find(
            (a) =>
              a.id !== params.agent.id &&
              !input.driversModels?.engines.some(
                (e) => e.adapterId === a.adapterId && !getEngineAvailability(e).usable,
              ),
          ) ?? null)
        : params.verifyReviewer;
      const latencyMs = Math.max(0, Date.now() - startMs);
      const effectiveReason = hasTurnOverride
        ? `${params.reason} · 本轮按手选引擎/模型执行`
        : params.reason;

      const receipt = TaskRoutingReceiptSchema.parse({
        routingGroupId: group.id,
        routingRevision: group.revision,
        ...(managed && allowPostVerify ? { reviewState: 'pending' } : {}),
        tier: params.tier,
        matchedRuleId: params.matchedRuleId,
        matchedRuleIndex: params.matchedRuleIndex,
        matchedRuleName: params.matchedRuleName,
        executionMode: effectiveExecutionMode,
        selectedRoleId: params.agent.id,
        selectedRoleName: params.agent.displayName,
        selectedRoleMonogram: params.agent.monogram ?? null,
        selectedAdapterId: effectiveAdapter,
        selectedModel: effectiveModel,
        selectedEffort: effectiveEffort,
        ...(hasTurnOverride || (managed && manual) ? { manualOverride: true } : {}),
        readOnly,
        usedFallbackFromRoleId: params.usedFallbackFromRoleId,
        usedFallbackReason: params.usedFallbackReason,
        verifyReviewerRoleId: allowPostVerify ? (reviewer?.id ?? null) : null,
        verifyReviewerRoleName: allowPostVerify ? (reviewer?.displayName ?? null) : null,
        isVerificationTurn: false,
        difficulty: params.classification?.difficulty ?? null,
        category: params.classification?.category ?? null,
        isCrossDomainMultiStep: params.classification?.isCrossDomainMultiStep ?? false,
        reason: effectiveReason,
        latencyMs,
      });

      return {
        receipt,
        targetAgent: params.agent,
        executionMode: effectiveExecutionMode,
        effectiveEffort,
        readOnly,
        verifyReviewerAgent: allowPostVerify ? reviewer : null,
      };
    };

    for (const mentionedId of input.mentionedAgentIds ?? []) {
      const mentioned = rosterById.get(mentionedId);
      if (!mentioned?.enabled) return unavailable('指定角色');
      if (mentioned !== undefined && mentioned.enabled) {
        const isMainPlanner =
          mentioned.id === group.mainPlannerRoleId &&
          mentioned.canDelegate &&
          supportsPlannerMcp(mentioned.adapterId, input.doctorReport);
        return buildDecision({
          tier: 'L0',
          agent: mentioned,
          executionMode: isMainPlanner ? 'planner_dag' : 'direct_specialist',
          effortOverride: null,
          matchedRuleId: null,
          matchedRuleIndex: null,
          matchedRuleName: null,
          usedFallbackFromRoleId: null,
          usedFallbackReason: null,
          verifyReviewer: null,
          classification: null,
          reason: `显式 @${mentioned.displayName} 点名直达`,
        });
      }
    }

    const lockedRoleId = input.explicitRoleId ?? input.channel?.defaultRoleId ?? null;
    if (lockedRoleId !== null) {
      const locked = rosterById.get(lockedRoleId);
      if (!locked?.enabled) return unavailable('固定角色');
      const lead =
        input.explicitRoleId == null &&
        input.channel?.plannerAgentId === locked.id &&
        locked.canDelegate &&
        !readOnlyRequest;
      if (
        lead &&
        (!supportsPlannerMcp(input.adapterOverride ?? locked.adapterId, input.doctorReport) ||
          !matchesSource(group, locked))
      )
        return unavailable('主 Agent');
      if (locked !== undefined && locked.enabled) {
        return buildDecision({
          tier: 'L0',
          agent: locked,
          executionMode: lead ? 'planner_dag' : 'direct_specialist',
          effortOverride: null,
          matchedRuleId: null,
          matchedRuleIndex: null,
          matchedRuleName: null,
          usedFallbackFromRoleId: null,
          usedFallbackReason: null,
          verifyReviewer: null,
          classification: null,
          reason: lead
            ? `由「${locked.displayName}」主导并委派`
            : `本线程已锁定直连角色「${locked.displayName}」`,
          applyChannelOverrides:
            input.channel?.defaultRoleId !== null && input.channel?.defaultRoleId === locked.id,
        });
      }
    }

    const candidatePaths = extractPathCandidatesFromPrompt(input.prompt, input.candidatePaths);
    const estimatedTokens = estimateMessageTokens(input.prompt);
    const hasImage = input.hasImage === true;
    const isSubtaskOrigin = input.isSubtaskOrigin === true;

    const detMatch = evaluateRoutingRules(
      group.rules,
      {
        prompt: input.prompt,
        estimatedTokens,
        hasImage,
        isSubtaskOrigin,
        candidatePaths,
        classification: null,
      },
      { deterministicRulesOnly: true },
    );
    if (detMatch !== null) {
      const resolved = select(
        detMatch.rule.targetRoleIds,
        detMatch.rule.name,
        detMatch.rule.executionMode === 'planner_dag',
      );
      {
        const canRunPlannerDag =
          resolved.agent.canDelegate &&
          supportsPlannerMcp(resolved.agent.adapterId, input.doctorReport);
        const execMode =
          detMatch.rule.executionMode === 'planner_dag' && canRunPlannerDag
            ? 'planner_dag'
            : 'direct_specialist';
        return buildDecision({
          tier: 'L0',
          agent: resolved.agent,
          executionMode: readOnlyRequest ? 'direct_specialist' : execMode,
          effortOverride: detMatch.rule.effortOverride,
          matchedRuleId: detMatch.rule.id,
          matchedRuleIndex: detMatch.ruleIndex,
          matchedRuleName: detMatch.rule.name,
          usedFallbackFromRoleId: resolved.usedFallbackFromRoleId,
          usedFallbackReason: resolved.usedFallbackReason,
          verifyReviewer: resolveVerifyReviewer(detMatch.rule.verifyReviewerRoleId, resolved.agent),
          classification: null,
          reason: `确定性条件命中规则 #${detMatch.ruleIndex}「${detMatch.rule.name}」`,
        });
      }
    }

    const diagnosis = /根因|疑难|定位|排查|查明|诊断|root cause|diagnose/i.test(input.prompt);
    const heuristic: HeuristicTaskClassification =
      managed && (diagnosis || readOnlyRequest)
        ? {
            category: 'solution_design',
            difficulty: 'hard',
            confidence: 0.95,
            isCrossDomainMultiStep: needsWrite,
            reason: needsWrite ? '先诊断再委派执行和验证' : '只读诊断',
          }
        : classifyPromptHeuristically(input.prompt, candidatePaths, hasImage);
    const simpleLocal =
      heuristic.difficulty === 'simple' && heuristic.confidence >= 0.74 && !hasImage;
    const allowL2 = !simpleLocal && (!managed || group.classifierConfig.mode !== 'cli_rpc');
    const l2Outcome: L2ClassifyOutcome = allowL2
      ? await this.tryL2Classify(input.prompt, group, input.driversModels)
      : { kind: 'skipped' };
    const l2Result = l2Outcome.kind === 'classified' ? l2Outcome.data : null;
    const l2FallbackReason = l2Outcome.kind === 'fallback' ? l2Outcome.reason : null;
    const combineFallbackReason = (roleReason: string | null): string | null =>
      [roleReason, l2FallbackReason].filter((x): x is string => x !== null).join('；') || null;
    const readOnlyCategories = new Set(['solution_design', 'code_review', 'plan_review']);
    const effectiveClassification: HeuristicTaskClassification =
      l2Result !== null
        ? {
            difficulty: l2Result.difficulty,
            category:
              readOnlyRequest && !readOnlyCategories.has(l2Result.category)
                ? readOnlyCategories.has(heuristic.category)
                  ? heuristic.category
                  : 'solution_design'
                : l2Result.category,
            isCrossDomainMultiStep: readOnlyRequest ? false : l2Result.isCrossDomainMultiStep,
            confidence: l2Result.confidence,
            reason: l2Result.reason,
          }
        : heuristic;
    const tierUsed: 'L1' | 'L2' = l2Result !== null ? 'L2' : 'L1';
    const l2CandidateRule =
      l2Result?.matchedRuleId != null
        ? group.rules.find((r) => r.enabled && r.id === l2Result.matchedRuleId)
        : undefined;
    const effectiveLlmMatchedRuleId =
      readOnlyRequest &&
      l2CandidateRule !== undefined &&
      !l2CandidateRule.targetRoleIds.some(
        (id) => rosterById.get(id)?.permissionMode === 'readonly_review',
      )
        ? null
        : (l2Result?.matchedRuleId ?? null);

    const matched = evaluateRoutingRules(group.rules, {
      prompt: input.prompt,
      estimatedTokens,
      hasImage,
      isSubtaskOrigin,
      candidatePaths,
      classification: effectiveClassification,
      llmMatchedRuleId: effectiveLlmMatchedRuleId,
    });

    if (matched !== null) {
      const wantPlannerDag =
        matched.rule.executionMode === 'planner_dag' ||
        (matched.rule.executionMode === 'auto_by_scope' &&
          effectiveClassification.isCrossDomainMultiStep);

      const targetChain =
        wantPlannerDag && matched.rule.executionMode === 'auto_by_scope'
          ? [group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds]
          : matched.rule.targetRoleIds;
      const resolved = select(
        targetChain,
        matched.rule.name,
        wantPlannerDag,
        !wantPlannerDag &&
          needsWrite &&
          !['solution_design', 'code_review', 'plan_review'].includes(
            effectiveClassification.category,
          ),
      );
      {
        const canRunPlannerDag =
          resolved.agent.canDelegate &&
          supportsPlannerMcp(resolved.agent.adapterId, input.doctorReport);
        const execMode: 'direct_specialist' | 'planner_dag' =
          wantPlannerDag && canRunPlannerDag ? 'planner_dag' : 'direct_specialist';
        return buildDecision({
          tier: tierUsed,
          agent: resolved.agent,
          executionMode: readOnlyRequest ? 'direct_specialist' : execMode,
          effortOverride: matched.rule.effortOverride,
          matchedRuleId: matched.rule.id,
          matchedRuleIndex: matched.ruleIndex,
          matchedRuleName: matched.rule.name,
          usedFallbackFromRoleId: resolved.usedFallbackFromRoleId,
          usedFallbackReason: combineFallbackReason(resolved.usedFallbackReason),
          verifyReviewer: resolveVerifyReviewer(matched.rule.verifyReviewerRoleId, resolved.agent),
          classification: effectiveClassification,
          reason: `${effectiveClassification.reason} → 命中规则 #${matched.ruleIndex}「${matched.rule.name}」`,
        });
      }
    }

    if (effectiveClassification.isCrossDomainMultiStep) {
      const plannerResolved = select(
        [group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds],
        '主规划器',
        true,
      );
      {
        const canRunPlannerDag =
          plannerResolved.agent.canDelegate &&
          supportsPlannerMcp(plannerResolved.agent.adapterId, input.doctorReport);
        return buildDecision({
          tier: 'fallback',
          agent: plannerResolved.agent,
          executionMode: canRunPlannerDag ? 'planner_dag' : 'direct_specialist',
          effortOverride: null,
          matchedRuleId: null,
          matchedRuleIndex: null,
          matchedRuleName: null,
          usedFallbackFromRoleId: plannerResolved.usedFallbackFromRoleId,
          usedFallbackReason: combineFallbackReason(plannerResolved.usedFallbackReason),
          verifyReviewer: null,
          classification: effectiveClassification,
          reason: `${effectiveClassification.reason} → 唤醒主规划器拆解`,
        });
      }
    }

    const poolResolved = select(
      group.candidateRolePoolIds.length ? group.candidateRolePoolIds : [group.mainPlannerRoleId],
      '默认分工',
      false,
      needsWrite || (effectiveClassification.category === 'test_debug' && !readOnlyRequest),
    );
    const fallbackAgent = poolResolved.agent;
    return buildDecision({
      tier: 'fallback',
      agent: fallbackAgent,
      executionMode: 'direct_specialist',
      effortOverride: null,
      matchedRuleId: null,
      matchedRuleIndex: null,
      matchedRuleName: null,
      usedFallbackFromRoleId: poolResolved?.usedFallbackFromRoleId ?? null,
      usedFallbackReason: combineFallbackReason(poolResolved?.usedFallbackReason ?? null),
      verifyReviewer: null,
      classification: effectiveClassification,
      reason: `未命中专项规则，按团队角色池顺序兜底交由「${fallbackAgent.displayName}」执行`,
    });
  }
}
