import {
  type AdapterId,
  clampEffortToSupported,
  type DoctorReport,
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
import { inferModelFamily, type ModelFamily } from '../../domain/routing/model-family.js';
import {
  classifyPromptHeuristically,
  estimateMessageTokens,
  evaluateRoutingRules,
  extractPathCandidatesFromPrompt,
  type HeuristicTaskClassification,
  resolveTargetRoleFromChain,
} from './rule-engine.js';

const DEFAULT_L2_CLASSIFY_TIMEOUT_MS = 2800;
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
  ): Promise<L2TriageClassification | null> {
    if (this.disposed) {
      return null;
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
      return null;
    }

    const ctl = new AbortController();
    this.activeControllers.add(ctl);
    const timeoutMs = this.l2Config?.timeoutMs ?? DEFAULT_L2_CLASSIFY_TIMEOUT_MS;
    const timer = setTimeout(() => ctl.abort(), timeoutMs);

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
                'You are a strict JSON task triage router. Classify the user task and match the first applicable rule. Output ONLY JSON: {"matchedRuleId": string|null, "difficulty": "simple"|"medium"|"hard", "category": "solution_design"|"plan_review"|"code_review"|"frontend"|"backend"|"test_debug"|"quick_edit"|"docs_ops", "isCrossDomainMultiStep": boolean, "confidence": number, "reason": string}.',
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
      const parsed = JSON.parse(content) as unknown;
      if (!isRecord(parsed)) {
        return null;
      }
      const diffCheck = TaskDifficultySchema.safeParse(parsed['difficulty']);
      const catCheck = TaskCategorySchema.safeParse(parsed['category']);
      if (!diffCheck.success || !catCheck.success) {
        return null;
      }
      const confidence =
        typeof parsed['confidence'] === 'number' && Number.isFinite(parsed['confidence'])
          ? Math.max(0, Math.min(1, parsed['confidence']))
          : 0.7;
      if (confidence < group.classifierConfig.confidenceThreshold) {
        return null;
      }
      const enabledRuleIds = new Set(group.rules.filter((r) => r.enabled).map((r) => r.id));
      const rawMatchedRuleId =
        typeof parsed['matchedRuleId'] === 'string' && parsed['matchedRuleId'].trim().length > 0
          ? parsed['matchedRuleId'].trim()
          : null;
      return {
        matchedRuleId:
          rawMatchedRuleId !== null && enabledRuleIds.has(rawMatchedRuleId)
            ? rawMatchedRuleId
            : null,
        difficulty: diffCheck.data,
        category: catCheck.data,
        isCrossDomainMultiStep: parsed['isCrossDomainMultiStep'] === true,
        confidence,
        reason: typeof parsed['reason'] === 'string' ? parsed['reason'].trim() : 'L2 模型分诊匹配',
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(ctl);
    }
  }

  async triage(input: TaskTriageInput): Promise<TaskTriageDecision> {
    const startMs = Date.now();
    const rosterById = new Map<string, RosterAgent>(input.rosterAgents.map((a) => [a.id, a]));
    const enabledAgents = input.rosterAgents.filter((a) => a.enabled);
    const group = input.routingGroup;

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
      const effectiveAdapter = input.adapterOverride ?? primaryAgent.adapterId;
      const adapterChanged = effectiveAdapter !== primaryAgent.adapterId;
      const effectiveModel =
        input.modelOverride ?? (adapterChanged ? null : (primaryAgent.model ?? null));
      const primaryFamily: ModelFamily = inferModelFamily(effectiveAdapter, effectiveModel);
      const configuredFamily = inferModelFamily(configured.adapterId, configured.model ?? null);
      if (configuredFamily !== primaryFamily) {
        return configured;
      }
      const crossFamilyCandidate =
        enabledAgents.find(
          (candidate) =>
            candidate.id !== primaryAgent.id &&
            (candidate.permissionMode ?? 'workspace_write') === 'readonly_review' &&
            inferModelFamily(candidate.adapterId, candidate.model ?? null) !== primaryFamily,
        ) ??
        enabledAgents.find(
          (candidate) =>
            candidate.id !== primaryAgent.id &&
            !candidate.canDelegate &&
            inferModelFamily(candidate.adapterId, candidate.model ?? null) !== primaryFamily,
        );
      return crossFamilyCandidate ?? configured;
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
      const adapterChanged = effectiveAdapter !== params.agent.adapterId;
      const effectiveModel =
        input.modelOverride ??
        (useChannelOverrides ? input.channel?.sessionModelOverride : null) ??
        (adapterChanged ? null : (params.agent.model ?? null));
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
        effectiveExecutionMode === 'planner_dag' ||
        (params.agent.permissionMode ?? 'workspace_write') === 'readonly_review';
      const allowPostVerify = !(effectiveExecutionMode === 'direct_specialist' && readOnly);
      const latencyMs = Math.max(0, Date.now() - startMs);
      const effectiveReason = hasTurnOverride
        ? `${params.reason} · 本轮按手选引擎/模型执行`
        : params.reason;

      const receipt = TaskRoutingReceiptSchema.parse({
        routingGroupId: group.id,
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
        ...(hasTurnOverride ? { manualOverride: true } : {}),
        readOnly,
        usedFallbackFromRoleId: params.usedFallbackFromRoleId,
        usedFallbackReason: params.usedFallbackReason,
        verifyReviewerRoleId: allowPostVerify ? (params.verifyReviewer?.id ?? null) : null,
        verifyReviewerRoleName: allowPostVerify
          ? (params.verifyReviewer?.displayName ?? null)
          : null,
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
        verifyReviewerAgent: allowPostVerify ? params.verifyReviewer : null,
      };
    };

    for (const mentionedId of input.mentionedAgentIds ?? []) {
      const mentioned = rosterById.get(mentionedId);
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
      if (locked !== undefined && locked.enabled) {
        return buildDecision({
          tier: 'L0',
          agent: locked,
          executionMode: 'direct_specialist',
          effortOverride: null,
          matchedRuleId: null,
          matchedRuleIndex: null,
          matchedRuleName: null,
          usedFallbackFromRoleId: null,
          usedFallbackReason: null,
          verifyReviewer: null,
          classification: null,
          reason: `本线程已锁定直连角色「${locked.displayName}」`,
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
      const resolved = resolveTargetRoleFromChain(
        detMatch.rule.targetRoleIds,
        rosterById,
        input.doctorReport,
        input.rateLimitedRoleIds,
      );
      if (resolved !== null) {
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
          executionMode: execMode,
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

    const l2Result = await this.tryL2Classify(input.prompt, group, input.driversModels);
    const heuristic = classifyPromptHeuristically(input.prompt, candidatePaths, hasImage);
    const effectiveClassification: HeuristicTaskClassification =
      l2Result !== null
        ? {
            difficulty: l2Result.difficulty,
            category: l2Result.category,
            isCrossDomainMultiStep: l2Result.isCrossDomainMultiStep,
            confidence: l2Result.confidence,
            reason: l2Result.reason,
          }
        : heuristic;
    const tierUsed: 'L1' | 'L2' = l2Result !== null ? 'L2' : 'L1';

    const matched = evaluateRoutingRules(group.rules, {
      prompt: input.prompt,
      estimatedTokens,
      hasImage,
      isSubtaskOrigin,
      candidatePaths,
      classification: effectiveClassification,
      llmMatchedRuleId: l2Result?.matchedRuleId ?? null,
    });

    if (matched !== null) {
      const wantPlannerDag =
        matched.rule.executionMode === 'planner_dag' ||
        (matched.rule.executionMode === 'auto_by_scope' &&
          effectiveClassification.isCrossDomainMultiStep);

      const targetChain = wantPlannerDag
        ? [group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds, ...matched.rule.targetRoleIds]
        : matched.rule.targetRoleIds;

      const resolved = resolveTargetRoleFromChain(
        targetChain,
        rosterById,
        input.doctorReport,
        input.rateLimitedRoleIds,
      );
      if (resolved !== null) {
        const canRunPlannerDag =
          resolved.agent.canDelegate &&
          supportsPlannerMcp(resolved.agent.adapterId, input.doctorReport);
        const execMode: 'direct_specialist' | 'planner_dag' =
          wantPlannerDag && canRunPlannerDag ? 'planner_dag' : 'direct_specialist';
        return buildDecision({
          tier: tierUsed,
          agent: resolved.agent,
          executionMode: execMode,
          effortOverride: matched.rule.effortOverride,
          matchedRuleId: matched.rule.id,
          matchedRuleIndex: matched.ruleIndex,
          matchedRuleName: matched.rule.name,
          usedFallbackFromRoleId: resolved.usedFallbackFromRoleId,
          usedFallbackReason: resolved.usedFallbackReason,
          verifyReviewer: resolveVerifyReviewer(matched.rule.verifyReviewerRoleId, resolved.agent),
          classification: effectiveClassification,
          reason: `${effectiveClassification.reason} → 命中规则 #${matched.ruleIndex}「${matched.rule.name}」`,
        });
      }
    }

    if (effectiveClassification.isCrossDomainMultiStep) {
      const plannerResolved = resolveTargetRoleFromChain(
        [group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds],
        rosterById,
        input.doctorReport,
        input.rateLimitedRoleIds,
      );
      if (plannerResolved !== null) {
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
          usedFallbackReason: plannerResolved.usedFallbackReason,
          verifyReviewer: null,
          classification: effectiveClassification,
          reason: `${effectiveClassification.reason} → 唤醒主规划器拆解`,
        });
      }
    }

    const poolResolved = resolveTargetRoleFromChain(
      [...group.candidateRolePoolIds, group.mainPlannerRoleId],
      rosterById,
      input.doctorReport,
      input.rateLimitedRoleIds,
    );
    const fallbackAgent = poolResolved?.agent ?? enabledAgents[0] ?? input.rosterAgents[0];
    if (fallbackAgent === undefined) {
      throw new Error('No RosterAgent available for task triage routing.');
    }

    return buildDecision({
      tier: 'fallback',
      agent: fallbackAgent,
      executionMode: 'direct_specialist',
      effortOverride: null,
      matchedRuleId: null,
      matchedRuleIndex: null,
      matchedRuleName: null,
      usedFallbackFromRoleId: poolResolved?.usedFallbackFromRoleId ?? null,
      usedFallbackReason: poolResolved?.usedFallbackReason ?? null,
      verifyReviewer: null,
      classification: effectiveClassification,
      reason: `未命中专项规则，按团队角色池顺序兜底交由「${fallbackAgent.displayName}」执行`,
    });
  }
}
