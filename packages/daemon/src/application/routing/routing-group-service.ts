import {
  type ActiveRoutingGroupResponse,
  ActiveRoutingGroupResponseSchema,
  type ApplyCompiledRoutingRequest,
  type ApplyCompiledRoutingResponse,
  ApplyCompiledRoutingResponseSchema,
  type ApplyRecommendedTeamResponse,
  ApplyRecommendedTeamResponseSchema,
  type CompileNaturalLanguageRoutingRequest,
  type DoctorReport,
  type DriversModelsResponse,
  type DryRunRoutingRequest,
  type DryRunRoutingResponse,
  DryRunRoutingResponseSchema,
  EntityIdSchema,
  type ListRoutingGroupRevisionsResponse,
  ListRoutingGroupRevisionsResponseSchema,
  type RollbackRoutingGroupResponse,
  RollbackRoutingGroupResponseSchema,
  type RosterAgent,
  type RoutingCompilationPreview,
  type TaskRoutingGroup,
  TaskRoutingGroupSchema,
  type TaskRoutingRule,
  type UpsertRoutingGroupRequest,
} from '@agent-delegate/contracts';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { TaskRoutingGroupsRepositoryPort as TaskRoutingGroupsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { TaskTriageL2Config, TaskTriageRouter } from './task-triage-router.js';
import type { RosterService } from '../workspaces/roster-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { resolveOpenAiChatCompletionsUrl } from '../../domain/routing/magpie-endpoint.js';
import { compileNaturalLanguageRouting } from './nl-rule-compiler.js';
import {
  buildDefaultTaskRoutingGroupInput,
  buildRecommendedChineseTeamSpecs,
} from './rule-presets.js';

export interface RoutingGroupServiceOptions {
  readonly routingGroupsRepo: TaskRoutingGroupsRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterService: Pick<RosterService, 'createAgent' | 'updateAgent' | 'listAgents'> &
    Partial<Pick<RosterService, 'deleteAgent'>>;
  readonly triageRouter: TaskTriageRouter;
  readonly eventBus: Pick<EventBus, 'publish'>;
  readonly getDoctorReport: () => DoctorReport | null;
  readonly getDriversModels: (
    workspacePath?: string | null,
  ) => Promise<DriversModelsResponse | null>;
  readonly getRateLimitedRoleIds?: () => ReadonlySet<string>;
  readonly l2Config?: TaskTriageL2Config;
  readonly fetchImpl?: typeof fetch;
  readonly localFs?: LocalFsPort;
  readonly userHomeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => string;
}

export class RoutingGroupService {
  private readonly routingGroupsRepo: TaskRoutingGroupsRepository;
  private readonly rosterAgentsRepo: RosterAgentsRepository;
  private readonly skillsIndexRepo: SkillsIndexRepository;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly rosterService: Pick<
    RosterService,
    'createAgent' | 'updateAgent' | 'listAgents'
  > &
    Partial<Pick<RosterService, 'deleteAgent'>>;
  private readonly triageRouter: TaskTriageRouter;
  private readonly eventBus: Pick<EventBus, 'publish'>;
  private readonly getDoctorReport: () => DoctorReport | null;
  private readonly getDriversModels: (
    workspacePath?: string | null,
  ) => Promise<DriversModelsResponse | null>;
  private readonly getRateLimitedRoleIds: () => ReadonlySet<string>;
  private readonly l2Config: TaskTriageL2Config | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly localFs: LocalFsPort | undefined;
  private readonly userHomeDir: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly now: () => string;

  constructor(options: RoutingGroupServiceOptions) {
    this.routingGroupsRepo = options.routingGroupsRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.skillsIndexRepo = options.skillsIndexRepo;
    this.workspacesRepo = options.workspacesRepo;
    this.rosterService = options.rosterService;
    this.triageRouter = options.triageRouter;
    this.eventBus = options.eventBus;
    this.getDoctorReport = options.getDoctorReport;
    this.getDriversModels = options.getDriversModels;
    this.getRateLimitedRoleIds = options.getRateLimitedRoleIds ?? (() => new Set());
    this.l2Config = options.l2Config;
    this.fetchImpl = options.fetchImpl;
    this.localFs = options.localFs;
    this.userHomeDir = options.userHomeDir;
    this.env = options.env;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private validateWorkspaceIdOrNull(workspaceId?: string | null): string | null {
    if (workspaceId === undefined || workspaceId === null) {
      return null;
    }
    const parsed = EntityIdSchema.safeParse(workspaceId);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid workspaceId "${workspaceId}".`);
    }
    const ws = this.workspacesRepo.findById(parsed.data);
    if (ws === null) {
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${parsed.data}" not found.`,
      );
    }
    return ws.id;
  }

  /**
   * Returns the persisted routing group for `workspaceId` (or inherited global group),
   * or `null` if no routing group has been persisted yet.
   */
  findPersistedActiveGroup(workspaceId?: string | null): TaskRoutingGroup | null {
    return this.routingGroupsRepo.findActive(workspaceId ?? null).group;
  }

  /**
   * Returns the active routing group for UI display / editing / dry-run.
   * When none has been persisted yet, synthesizes a non-destructive default preview from current `RosterAgent`s
   * without writing to SQLite until the user saves/applies.
   */
  getActiveGroup(workspaceId?: string | null): ActiveRoutingGroupResponse {
    const validWsId = this.validateWorkspaceIdOrNull(workspaceId);
    const active = this.routingGroupsRepo.findActive(validWsId);
    if (active.group !== null) {
      return ActiveRoutingGroupResponseSchema.parse({
        group: active.group,
        inheritedFromGlobal: active.inheritedFromGlobal,
        persisted: true,
      });
    }

    const agents = this.rosterAgentsRepo.list();
    const synthInput = buildDefaultTaskRoutingGroupInput(agents, null);
    const synthesized = TaskRoutingGroupSchema.parse({
      id: 'rg_global_default',
      workspaceId: null,
      name: synthInput.name,
      note: synthInput.note ?? '',
      mainPlannerRoleId: synthInput.mainPlannerRoleId,
      fallbackPlannerRoleIds: [...(synthInput.fallbackPlannerRoleIds ?? [])],
      classifierConfig: {
        mode: 'auto_fast',
        model: null,
        confidenceThreshold: 0.45,
      },
      candidateRolePoolIds: [...(synthInput.candidateRolePoolIds ?? [])],
      rules: [...(synthInput.rules ?? [])],
      revision: 1,
      updatedAt: this.now(),
    });
    return ActiveRoutingGroupResponseSchema.parse({
      group: synthesized,
      inheritedFromGlobal: validWsId !== null,
      persisted: false,
    });
  }

  upsertGroup(input: UpsertRoutingGroupRequest): ActiveRoutingGroupResponse {
    const validWsId = this.validateWorkspaceIdOrNull(input.workspaceId ?? null);
    const timestamp = this.now();
    const { group } = this.routingGroupsRepo.save({
      workspaceId: validWsId,
      name: input.name,
      note: input.note,
      mainPlannerRoleId: input.mainPlannerRoleId,
      fallbackPlannerRoleIds: input.fallbackPlannerRoleIds,
      ...(input.classifierConfig !== undefined ? { classifierConfig: input.classifierConfig } : {}),
      candidateRolePoolIds: input.candidateRolePoolIds,
      rules: input.rules,
      revisionSource: 'manual',
      revisionSummary: input.summary?.trim() || '手动保存委派路由组配置',
      updatedAt: timestamp,
    });

    this.eventBus.publish({
      event_type: 'routing.group_updated',
      workspace_id: validWsId,
      created_at: timestamp,
      payload: {
        workspaceId: validWsId,
        group,
      },
    });

    return ActiveRoutingGroupResponseSchema.parse({
      group,
      inheritedFromGlobal: false,
      persisted: true,
    });
  }

  async compileNaturalLanguage(
    input: CompileNaturalLanguageRoutingRequest,
  ): Promise<RoutingCompilationPreview> {
    const validWsId = this.validateWorkspaceIdOrNull(input.workspaceId ?? null);
    const ws = validWsId !== null ? this.workspacesRepo.findById(validWsId) : null;
    const current = this.getActiveGroup(validWsId).group;
    const existingAgents = this.rosterAgentsRepo.list();
    const doctorReport = this.getDoctorReport();
    const driversModels = await this.getDriversModels(ws?.repoPath ?? null);

    const httpEndpointUrl =
      this.l2Config?.endpointUrl !== undefined
        ? resolveOpenAiChatCompletionsUrl(this.l2Config.endpointUrl)
        : current.classifierConfig.mode === 'http_openai' &&
            driversModels?.magpieCatalog?.detected &&
            driversModels.magpieCatalog.endpointUrl
          ? resolveOpenAiChatCompletionsUrl(driversModels.magpieCatalog.endpointUrl, {
              treatAsBaseUrl: true,
            })
          : null;
    const httpModel =
      this.l2Config?.model ??
      (current.classifierConfig.mode === 'http_openai' ? current.classifierConfig.model : null);

    return compileNaturalLanguageRouting({
      instruction: input.instruction,
      currentGroup: current,
      existingAgents,
      doctorReport,
      driversModels,
      ...(httpEndpointUrl !== null && httpEndpointUrl.length > 0 ? { httpEndpointUrl } : {}),
      ...(this.l2Config?.apiKey !== undefined ? { httpApiKey: this.l2Config.apiKey } : {}),
      ...(httpModel !== null ? { httpModel } : {}),
      ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
      ...(this.localFs !== undefined ? { localFs: this.localFs } : {}),
      ...(input.importMagpieGroupId !== undefined
        ? { importMagpieGroupId: input.importMagpieGroupId }
        : {}),
      ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
      ...(this.env !== undefined ? { env: this.env } : {}),
    });
  }

  applyCompiled(input: ApplyCompiledRoutingRequest): ApplyCompiledRoutingResponse {
    const validWsId = this.validateWorkspaceIdOrNull(input.workspaceId ?? null);
    const createdRoles: RosterAgent[] = [];
    const tempKeyToRealId = new Map<string, string>();

    const allSkills = this.skillsIndexRepo.list();
    const findSkillIds = (names: readonly string[]): string[] =>
      names
        .map((n) => allSkills.find((s) => s.name === n)?.id)
        .filter((id): id is string => id !== undefined);

    try {
      for (const draft of input.proposedRolesToCreate) {
        const defaultSkills =
          draft.skillIds.length > 0
            ? [...draft.skillIds]
            : draft.permissionMode === 'readonly_review'
              ? findSkillIds(['code-review', 'grilling'])
              : findSkillIds(['tdd']);

        const created = this.rosterService.createAgent({
          displayName: draft.displayName,
          monogram: draft.monogram,
          canDelegate: false,
          specialtySummary: draft.specialtySummary,
          permissionMode: draft.permissionMode,
          executionTarget: draft.executionTarget,
          adapterId: draft.adapterId,
          model: draft.model,
          reasoningEffort: draft.reasoningEffort,
          personaPrompt: draft.personaPrompt,
          skillIds: defaultSkills,
          defaultTrustMode: draft.permissionMode === 'readonly_review' ? 'strict' : 'sandbox_smart',
          enabled: true,
        });
        createdRoles.push(created);
        tempKeyToRealId.set(draft.tempKey, created.id);
      }

      const remapId = (id: string): string => tempKeyToRealId.get(id) ?? id;
      const remappedRules: TaskRoutingRule[] = input.proposedRules.map((rule) => ({
        ...rule,
        targetRoleIds: rule.targetRoleIds.map(remapId),
        verifyReviewerRoleId:
          rule.verifyReviewerRoleId !== null ? remapId(rule.verifyReviewerRoleId) : null,
      }));
      const remappedPool = Array.from(new Set(input.proposedCandidateRolePoolIds.map(remapId)));
      const remappedMainPlanner = remapId(input.proposedMainPlannerRoleId);

      const existingActive = this.routingGroupsRepo.findActive(validWsId).group;
      const timestamp = this.now();
      const { group, revisionRecord } = this.routingGroupsRepo.save({
        workspaceId: validWsId,
        name: input.proposedName,
        note: input.proposedNote,
        mainPlannerRoleId: remappedMainPlanner,
        fallbackPlannerRoleIds: existingActive?.fallbackPlannerRoleIds ?? [],
        candidateRolePoolIds: remappedPool,
        rules: remappedRules,
        revisionSource: 'nl_compile',
        revisionSummary: input.summary?.trim() || '自然语言智能修改委派路由规则',
        updatedAt: timestamp,
      });

      this.eventBus.publish({
        event_type: 'routing.group_updated',
        workspace_id: validWsId,
        created_at: timestamp,
        payload: {
          workspaceId: validWsId,
          group,
        },
      });

      return ApplyCompiledRoutingResponseSchema.parse({
        group,
        createdRoles,
        revision: revisionRecord,
      });
    } catch (err) {
      // Compensating rollback for any newly created roles so partial failures never leave orphan agents.
      for (const created of createdRoles.reverse()) {
        try {
          if (this.rosterService.deleteAgent !== undefined) {
            this.rosterService.deleteAgent(created.id, { emitEvents: false });
          } else {
            this.rosterAgentsRepo.delete(created.id);
          }
        } catch {
          // Best-effort cleanup.
        }
      }
      throw err;
    }
  }

  async dryRun(input: DryRunRoutingRequest): Promise<DryRunRoutingResponse> {
    const validWsId = this.validateWorkspaceIdOrNull(input.workspaceId ?? null);
    const ws = validWsId !== null ? this.workspacesRepo.findById(validWsId) : null;
    const persistedOrSynthGroup = this.getActiveGroup(validWsId).group;
    const activeGroup: TaskRoutingGroup =
      input.draftGroup !== undefined
        ? TaskRoutingGroupSchema.parse({
            ...persistedOrSynthGroup,
            id: input.draftGroup.id ?? persistedOrSynthGroup.id,
            name: input.draftGroup.name ?? persistedOrSynthGroup.name,
            note: input.draftGroup.note ?? persistedOrSynthGroup.note,
            mainPlannerRoleId: input.draftGroup.mainPlannerRoleId,
            fallbackPlannerRoleIds: [...input.draftGroup.fallbackPlannerRoleIds],
            classifierConfig:
              input.draftGroup.classifierConfig ?? persistedOrSynthGroup.classifierConfig,
            candidateRolePoolIds: [...input.draftGroup.candidateRolePoolIds],
            rules: [...input.draftGroup.rules],
          })
        : persistedOrSynthGroup;
    const rosterAgents = this.rosterAgentsRepo.list();
    const doctorReport = this.getDoctorReport();
    const driversModels = await this.getDriversModels(ws?.repoPath ?? null);

    const decision = await this.triageRouter.triage({
      workspaceId: validWsId,
      prompt: input.prompt,
      mentionedAgentIds: input.mentionedAgentIds,
      hasImage: input.hasImage,
      candidatePaths: input.candidatePaths,
      isSubtaskOrigin: input.isSubtaskOrigin,
      routingGroup: activeGroup,
      rosterAgents,
      doctorReport,
      driversModels,
      rateLimitedRoleIds: this.getRateLimitedRoleIds(),
    });

    return DryRunRoutingResponseSchema.parse({
      receipt: decision.receipt,
    });
  }

  listRevisions(groupId: string): ListRoutingGroupRevisionsResponse {
    const validId = EntityIdSchema.parse(groupId);
    const revisions = this.routingGroupsRepo.listRevisions(validId);
    return ListRoutingGroupRevisionsResponseSchema.parse({ revisions });
  }

  rollbackToRevision(groupId: string, targetRevision: number): RollbackRoutingGroupResponse {
    const validId = EntityIdSchema.parse(groupId);
    const existingGroup = this.routingGroupsRepo.findById(validId);
    if (existingGroup === null) {
      throw new DaemonServiceError(
        404,
        'ROUTING_GROUP_NOT_FOUND',
        `TaskRoutingGroup "${validId}" not found.`,
      );
    }
    const target = this.routingGroupsRepo.findRevision(validId, targetRevision);
    if (target === null) {
      throw new DaemonServiceError(
        404,
        'ROUTING_REVISION_NOT_FOUND',
        `Revision #${targetRevision} not found for TaskRoutingGroup "${validId}".`,
      );
    }

    const snap = target.snapshot;
    const authorized = existingGroup.classifierConfig.sources;
    if (authorized) {
      const old = snap.classifierConfig.sources;
      const leaders = [existingGroup.mainPlannerRoleId, ...existingGroup.fallbackPlannerRoleIds];
      if (
        !old ||
        old.some(
          (s) =>
            !authorized.some(
              (a) => a.roleId === s.roleId && a.model === s.model && a.adapterId === s.adapterId,
            ),
        ) ||
        [snap.mainPlannerRoleId, ...snap.fallbackPlannerRoleIds].some(
          (id) => !leaders.includes(id),
        ) ||
        snap.candidateRolePoolIds.some((id) => !existingGroup.candidateRolePoolIds.includes(id)) ||
        snap.rules.some(
          (rule) =>
            rule.enabled &&
            rule.targetRoleIds.some(
              (id) =>
                !existingGroup.rules.some(
                  (current) =>
                    current.enabled && current.id === rule.id && current.targetRoleIds.includes(id),
                ),
            ),
        )
      )
        throw new DaemonServiceError(
          409,
          'ROUTING_UNAVAILABLE',
          '历史版本包含当前分工以外的模型或职责，请先重新确认分工。',
        );
    }
    const timestamp = this.now();
    const { group, revisionRecord } = this.routingGroupsRepo.save({
      id: existingGroup.id,
      workspaceId: existingGroup.workspaceId,
      name: snap.name,
      note: snap.note,
      mainPlannerRoleId: snap.mainPlannerRoleId,
      fallbackPlannerRoleIds: snap.fallbackPlannerRoleIds,
      classifierConfig: snap.classifierConfig,
      candidateRolePoolIds: snap.candidateRolePoolIds,
      rules: snap.rules,
      revisionSource: 'rollback',
      revisionSummary: `回滚至历史版本 #${targetRevision}`,
      updatedAt: timestamp,
    });

    this.eventBus.publish({
      event_type: 'routing.group_updated',
      workspace_id: existingGroup.workspaceId,
      created_at: timestamp,
      payload: {
        workspaceId: existingGroup.workspaceId,
        group,
      },
    });

    return RollbackRoutingGroupResponseSchema.parse({
      group,
      revision: revisionRecord,
    });
  }

  async applyRecommendedTeam(workspaceId?: string | null): Promise<ApplyRecommendedTeamResponse> {
    const validWsId = this.validateWorkspaceIdOrNull(workspaceId ?? null);
    const ws = validWsId !== null ? this.workspacesRepo.findById(validWsId) : null;
    const doctorReport = this.getDoctorReport();
    const driversModels = await this.getDriversModels(ws?.repoPath ?? null);
    const specs = buildRecommendedChineseTeamSpecs(doctorReport, driversModels);
    const allSkills = this.skillsIndexRepo.list();
    const existingAgents = this.rosterAgentsRepo.list();

    const resolvedRolesByKey = new Map<string, RosterAgent>();

    for (const spec of specs) {
      const skillIds = spec.preferredSkillNames
        .map((n) => allSkills.find((s) => s.name === n)?.id)
        .filter((id): id is string => id !== undefined);

      // Reuse matching role by monogram+displayName if already created, otherwise create clean specialist/planner role
      const existingMatch = existingAgents.find(
        (a) =>
          a.displayName === spec.displayName ||
          (spec.key === 'mp' && a.id === 'preset_main_planner'),
      );

      if (existingMatch !== undefined) {
        if (
          existingMatch.enabled &&
          existingMatch.canDelegate === spec.canDelegate &&
          existingMatch.permissionMode === spec.permissionMode &&
          existingMatch.adapterId === spec.adapterId &&
          existingMatch.model === spec.model
        ) {
          resolvedRolesByKey.set(spec.key, existingMatch);
          continue;
        }
        const updated = this.rosterService.createAgent({
          displayName: spec.displayName,
          monogram: spec.monogram,
          canDelegate: spec.canDelegate,
          permissionMode: spec.permissionMode,
          executionTarget: spec.executionTarget,
          specialtySummary: spec.specialtySummary,
          adapterId: spec.adapterId,
          model: spec.model,
          reasoningEffort: spec.reasoningEffort,
          enabled: true,
        });
        resolvedRolesByKey.set(spec.key, updated);
      } else {
        const created = this.rosterService.createAgent({
          displayName: spec.displayName,
          monogram: spec.monogram,
          canDelegate: spec.canDelegate,
          permissionMode: spec.permissionMode,
          executionTarget: spec.executionTarget,
          specialtySummary: spec.specialtySummary,
          adapterId: spec.adapterId,
          model: spec.model,
          reasoningEffort: spec.reasoningEffort,
          personaPrompt: spec.personaPrompt,
          skillIds,
          defaultTrustMode: spec.permissionMode === 'readonly_review' ? 'strict' : 'sandbox_smart',
          enabled: true,
        });
        resolvedRolesByKey.set(spec.key, created);
      }
    }

    const mp = resolvedRolesByKey.get('mp')!;
    const ar = resolvedRolesByKey.get('ar')!;
    const cr = resolvedRolesByKey.get('cr')!;
    const fe = resolvedRolesByKey.get('fe')!;
    const be = resolvedRolesByKey.get('be')!;
    const qk = resolvedRolesByKey.get('qk')!;

    const rules: TaskRoutingRule[] = [
      {
        id: 'rule_rec_design_review',
        enabled: true,
        priority: 10,
        name: '高难方案设计与代码审核',
        conditions: [
          { kind: 'difficulty', values: ['hard'] },
          { kind: 'category', values: ['solution_design', 'plan_review', 'code_review'] },
        ],
        targetRoleIds: [cr.id, ar.id],
        effortOverride: 'xhigh',
        executionMode: 'direct_specialist',
        verifyReviewerRoleId: null,
      },
      {
        id: 'rule_rec_frontend',
        enabled: true,
        priority: 20,
        name: '前端页面与交互开发',
        conditions: [
          { kind: 'category', values: ['frontend'] },
          { kind: 'intent', description: '页面布局、组件样式、交互重设计与视觉体验开发' },
        ],
        targetRoleIds: [fe.id, be.id],
        effortOverride: 'high',
        executionMode: 'auto_by_scope',
        verifyReviewerRoleId: cr.id,
      },
      {
        id: 'rule_rec_simple_pi',
        enabled: true,
        priority: 30,
        name: '简单任务与轻量快修',
        conditions: [
          { kind: 'difficulty', values: ['simple'] },
          { kind: 'category', values: ['quick_edit', 'docs_ops'] },
        ],
        targetRoleIds: [qk.id, be.id],
        effortOverride: 'medium',
        executionMode: 'direct_specialist',
        verifyReviewerRoleId: null,
      },
      {
        id: 'rule_rec_cross_domain',
        enabled: true,
        priority: 40,
        name: '跨前后端多模块复杂协作',
        conditions: [{ kind: 'cross_domain', value: true }],
        targetRoleIds: [mp.id],
        effortOverride: 'xhigh',
        executionMode: 'planner_dag',
        verifyReviewerRoleId: cr.id,
      },
    ];

    const timestamp = this.now();
    const { group } = this.routingGroupsRepo.save({
      workspaceId: validWsId,
      name: '高低搭配智能路由组',
      note: '高难设计/审核(GPT 只读) · 前端页面(Antigravity) · 简单任务(Pi 轻量直出) · 复杂跨模块(主规划器拆解)',
      mainPlannerRoleId: mp.id,
      fallbackPlannerRoleIds: [],
      candidateRolePoolIds: [be.id, fe.id, qk.id],
      rules,
      revisionSource: 'recommended_team',
      revisionSummary: '一键启用推荐中文专职团队与高低搭配路由组',
      updatedAt: timestamp,
    });

    this.eventBus.publish({
      event_type: 'routing.group_updated',
      workspace_id: validWsId,
      created_at: timestamp,
      payload: {
        workspaceId: validWsId,
        group,
      },
    });

    return ApplyRecommendedTeamResponseSchema.parse({
      group,
      roles: [mp, ar, cr, fe, be, qk],
    });
  }
}
