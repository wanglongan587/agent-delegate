import path from 'node:path';
import {
  type AdapterId,
  type DoctorReport,
  getEngineAvailability,
  type InitPresetsResponse,
  InitPresetsResponseSchema,
  supportsPlannerMcp,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import {
  assertPathContained,
  ensurePrivateDirectory,
  PRIVATE_FILE_MODE,
  type StatePaths,
  writePrivateFileAtomic,
} from '../../config/index.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import {
  type AdapterUsageCounts,
  BUILTIN_ROSTER_PRESETS,
  type BuiltinRosterPresetSpec,
  BUILTIN_SKILL_SPECS,
  resolvePresetAdapterBinding,
} from './builtin-presets.js';
import type { RosterService } from './roster-service.js';
import {
  type LocalFsPort,
  requireLocalFs,
  type SkillServicePort as SkillService,
} from '../../ports/local-fs.js';

export const PRESETS_INITIALIZED_MARKER_FILENAME = 'presets_v1_initialized.json';
export const PRESETS_V4_INITIALIZED_MARKER_FILENAME = 'presets_v4_initialized.json';
export const PRESETS_V4_STARTUP_REBOUND_MARKER_FILENAME = 'presets_v4_startup_rebound.json';

const V4_NEW_PRESET_IDS = new Set([
  'preset_architect',
  'preset_product_strategist',
  'preset_data_compliance',
]);

function buildAdapterUsage(
  agents: readonly { readonly adapterId: AdapterId; readonly enabled: boolean }[],
): AdapterUsageCounts {
  const usage: AdapterUsageCounts = new Map();
  for (const agent of agents) {
    if (agent.enabled) {
      usage.set(agent.adapterId, (usage.get(agent.adapterId) ?? 0) + 1);
    }
  }
  return usage;
}

function decrementAdapterUsage(usage: AdapterUsageCounts, adapterId: AdapterId): void {
  const current = usage.get(adapterId) ?? 0;
  if (current <= 1) {
    usage.delete(adapterId);
  } else {
    usage.set(adapterId, current - 1);
  }
}

function incrementAdapterUsage(usage: AdapterUsageCounts, adapterId: AdapterId): void {
  usage.set(adapterId, (usage.get(adapterId) ?? 0) + 1);
}

function hasAnyUsableAdapter(doctorReport: DoctorReport): boolean {
  return doctorReport.adapters.some((entry) => getEngineAvailability(entry).usable);
}

function isAdapterConfirmedUnusable(doctorReport: DoctorReport, adapterId: AdapterId): boolean {
  const status = doctorReport.adapters.find((entry) => entry.adapterId === adapterId);
  if (status === undefined) {
    return false;
  }
  const availability = getEngineAvailability(status);
  // `auth_unknown` is unverified, not confirmed unusable; never churn bindings on it.
  return !availability.usable && availability.reason !== 'auth_unknown';
}

export interface PresetInitializerOptions {
  readonly statePaths: StatePaths;
  readonly localFs?: LocalFsPort;
  readonly skillsRepo: SkillsIndexRepository;
  readonly rosterRepo: RosterAgentsRepository;
  readonly skillService: Pick<SkillService, 'createSkill' | 'listSkills'>;
  readonly rosterService: Pick<RosterService, 'createAgent' | 'updateAgent' | 'listAgents'>;
  readonly eventBus: Pick<EventBus, 'publish'>;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
}

export interface InitializePresetsOptions {
  readonly emitEvents?: boolean;
  readonly rebindDisabledPresets?: boolean;
}

export class PresetInitializer {
  private readonly statePaths: StatePaths;
  private readonly localFs: LocalFsPort;
  private readonly skillsRepo: SkillsIndexRepository;
  private readonly rosterRepo: RosterAgentsRepository;
  private readonly skillService: Pick<SkillService, 'createSkill' | 'listSkills'>;
  private readonly rosterService: Pick<RosterService, 'createAgent' | 'updateAgent' | 'listAgents'>;
  private readonly eventBus: Pick<EventBus, 'publish'>;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;

  private activeChain: Promise<void> = Promise.resolve();
  private startupPendingPromise: Promise<void> | null = null;

  constructor(options: PresetInitializerOptions) {
    this.statePaths = options.statePaths;
    this.localFs = requireLocalFs(options.localFs, 'PresetInitializer');
    this.skillsRepo = options.skillsRepo;
    this.rosterRepo = options.rosterRepo;
    this.skillService = options.skillService;
    this.rosterService = options.rosterService;
    this.eventBus = options.eventBus;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Registers the asynchronous daemon startup scan -> preset seeding chain so initial
   * `GET /api/roster-agents` and `GET /api/skills` calls can await it boundedly instead of
   * returning a transient empty list on cold boot.
   */
  trackStartupPromise(promise: Promise<unknown>): void {
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    );
    this.startupPendingPromise = tracked;
    void tracked.finally(() => {
      if (this.startupPendingPromise === tracked) {
        this.startupPendingPromise = null;
      }
    });
  }

  /**
   * Waits up to `maxWaitMs` for an in-flight startup preset seeding chain to settle.
   * Returns immediately (0ms) once startup seeding has completed or when none was tracked.
   */
  async waitForStartup(maxWaitMs = 2000): Promise<void> {
    const pending = this.startupPendingPromise;
    if (pending === null || maxWaitMs <= 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Resolves (never rejects) once all currently queued preset initialization runs settle.
   * Used during daemon shutdown before closing `SqliteStore`.
   */
  async whenIdle(): Promise<void> {
    await this.activeChain;
  }

  /**
   * Silently heals legacy builtin specialist presets that were previously seeded onto `pi`
   * with `canDelegate: true` (which violated the Planner MCP binding guard on edit/save).
   * Never touches `preset_main_planner` (which is repaired to a Planner-capable adapter on rebind).
   */
  healInvalidBuiltinPiDelegators(): string[] {
    if (!this.isStoreOpen()) {
      return [];
    }
    const healedIds: string[] = [];
    for (const agent of this.rosterRepo.list()) {
      if (
        agent.isBuiltinPreset &&
        agent.id !== 'preset_main_planner' &&
        !supportsPlannerMcp(agent.adapterId) &&
        agent.canDelegate
      ) {
        this.rosterRepo.update(agent.id, {
          canDelegate: false,
          updatedAt: agent.updatedAt,
        });
        healedIds.push(agent.id);
      }
    }
    return healedIds;
  }

  /**
   * Non-destructive startup seeding:
   * - Fresh DB (`presets_v1_initialized.json` absent AND `roster_agents` empty): seeds all builtin skills,
   *   all 7 v4 presets, and all builtin ScenarioProfiles (`emitEvents: false`), writing v1 & v4 markers.
   * - Upgraded DB (`presets_v1_initialized.json` present OR `roster_agents` non-empty):
   *   - Heals any historical non-main-planner builtin presets bound to `pi` with `canDelegate: true`.
   *   - If `presets_v4_initialized.json` is absent: seeds ONLY missing new v4 roles (`preset_architect`,
   *     `preset_product_strategist`, `preset_data_compliance`) once (`emitEvents: false`) without touching
   *     existing roles or resurrecting deleted v1 presets, and writes both markers.
   */
  initializeOnStartup(doctorReport: DoctorReport | null): Promise<InitPresetsResponse> {
    return this.runLocked(() => {
      if (!this.isStoreOpen()) {
        return this.buildClosedResponse();
      }

      this.healInvalidBuiltinPiDelegators();

      const v1MarkerPath = this.getMarkerPath(PRESETS_INITIALIZED_MARKER_FILENAME);
      const v4MarkerPath = this.getMarkerPath(PRESETS_V4_INITIALIZED_MARKER_FILENAME);
      const existingAgents = this.rosterRepo.list();
      const isUpgradedOrPopulated = this.hasMarkerFile(v1MarkerPath) || existingAgents.length > 0;

      if (isUpgradedOrPopulated) {
        if (!this.hasMarkerFile(v4MarkerPath)) {
          const createdAgentIds: string[] = [];
          const skippedAgentIds: string[] = [];
          const skillNameByBuiltinId = new Map(BUILTIN_SKILL_SPECS.map((s) => [s.id, s.name]));
          const usage = buildAdapterUsage(existingAgents);

          for (const preset of BUILTIN_ROSTER_PRESETS) {
            const existingAgent = this.rosterRepo.findById(preset.id);
            if (existingAgent !== null) {
              skippedAgentIds.push(preset.id);
              continue;
            }
            if (!V4_NEW_PRESET_IDS.has(preset.id)) {
              continue;
            }
            const created = this.createPresetAgent(
              preset,
              doctorReport,
              skillNameByBuiltinId,
              false,
              usage,
            );
            createdAgentIds.push(created.id);
          }

          this.writeMarkerIfAbsent(PRESETS_INITIALIZED_MARKER_FILENAME, 1);
          this.writeMarkerIfAbsent(PRESETS_V4_INITIALIZED_MARKER_FILENAME, 4);

          return InitPresetsResponseSchema.parse({
            initialized: createdAgentIds.length > 0,
            createdSkillIds: [],
            createdAgentIds,
            updatedAgentIds: [],
            skippedAgentIds,
            skills: this.skillsRepo.list(),
            agents: this.rosterRepo.list(),
          });
        }

        const existingIds = new Set(existingAgents.map((a) => a.id));
        const skippedAgentIds = BUILTIN_ROSTER_PRESETS.filter((p) => existingIds.has(p.id)).map(
          (p) => p.id,
        );
        return InitPresetsResponseSchema.parse({
          initialized: false,
          createdSkillIds: [],
          createdAgentIds: [],
          updatedAgentIds: [],
          skippedAgentIds,
          skills: this.skillsRepo.list(),
          agents: existingAgents,
        });
      }

      return this.seedMissingPresets(doctorReport, false, false);
    });
  }

  /**
   * Rebinds disabled or planner-incompatible builtin presets against a freshly scanned
   * `DoctorReport` without emitting boot events or overwriting user-edited metadata.
   */
  rebindDisabledPresets(
    doctorReport: DoctorReport | null,
    opts?: {
      readonly targetAgentIds?: readonly string[];
      readonly emitEvents?: boolean;
    },
  ): Promise<InitPresetsResponse> {
    return this.runLocked(() => this.rebindDisabledPresetsUnlocked(doctorReport, opts));
  }

  private rebindDisabledPresetsUnlocked(
    doctorReport: DoctorReport | null,
    opts?: {
      readonly targetAgentIds?: readonly string[];
      readonly emitEvents?: boolean;
    },
  ): InitPresetsResponse {
    const emitEvents = opts?.emitEvents === true;
    const targetSet = opts?.targetAgentIds !== undefined ? new Set(opts.targetAgentIds) : null;
    if (!this.isStoreOpen()) {
      return this.buildClosedResponse();
    }
    if (doctorReport === null || (targetSet !== null && targetSet.size === 0)) {
      return InitPresetsResponseSchema.parse({
        initialized: false,
        createdSkillIds: [],
        createdAgentIds: [],
        updatedAgentIds: [],
        skippedAgentIds: [],
        skills: this.skillsRepo.list(),
        agents: this.rosterRepo.list(),
      });
    }

    const updatedAgentIds: string[] = [];
    const skippedAgentIds: string[] = [];
    const usage = buildAdapterUsage(this.rosterRepo.list());
    const anyUsableAdapter = hasAnyUsableAdapter(doctorReport);

    for (const preset of BUILTIN_ROSTER_PRESETS) {
      if (targetSet !== null && !targetSet.has(preset.id)) {
        continue;
      }
      const existingAgent = this.rosterRepo.findById(preset.id);
      if (existingAgent === null) {
        continue;
      }
      const isMainPlanner = preset.id === 'preset_main_planner';
      const incompatiblePlanner =
        isMainPlanner && !supportsPlannerMcp(existingAgent.adapterId, doctorReport);
      const adapterUnusable =
        anyUsableAdapter && isAdapterConfirmedUnusable(doctorReport, existingAgent.adapterId);
      if (
        anyUsableAdapter &&
        existingAgent.isBuiltinPreset &&
        (!existingAgent.enabled || incompatiblePlanner || adapterUnusable)
      ) {
        const wasEnabled = existingAgent.enabled;
        if (wasEnabled) {
          decrementAdapterUsage(usage, existingAgent.adapterId);
        }
        const binding = resolvePresetAdapterBinding(
          preset.preferredAdapters,
          doctorReport,
          isMainPlanner,
          usage,
          preset.modelTier,
        );
        if (binding.enabled) {
          const adapterChanged = binding.adapterId !== existingAgent.adapterId;
          const needsEnable = !existingAgent.enabled;
          const needsDemoteDelegation =
            !isMainPlanner &&
            !supportsPlannerMcp(binding.adapterId, doctorReport) &&
            existingAgent.canDelegate;
          if (!adapterChanged && !needsEnable && !needsDemoteDelegation) {
            if (wasEnabled) {
              incrementAdapterUsage(usage, existingAgent.adapterId);
            }
            skippedAgentIds.push(preset.id);
            continue;
          }
          this.rosterService.updateAgent(
            existingAgent.id,
            adapterChanged
              ? {
                  adapterId: binding.adapterId,
                  model: binding.model,
                  enabled: true,
                  ...(needsDemoteDelegation ? { canDelegate: false } : {}),
                }
              : existingAgent.model === null && binding.model !== null
                ? {
                    model: binding.model,
                    enabled: true,
                    ...(needsDemoteDelegation ? { canDelegate: false } : {}),
                  }
                : {
                    enabled: true,
                    ...(needsDemoteDelegation ? { canDelegate: false } : {}),
                  },
            { emitEvents, allowPlannerIncompatibleAdapter: true },
          );
          updatedAgentIds.push(existingAgent.id);
          continue;
        }
        if (wasEnabled) {
          incrementAdapterUsage(usage, existingAgent.adapterId);
        }
      }
      skippedAgentIds.push(preset.id);
    }

    return InitPresetsResponseSchema.parse({
      initialized: updatedAgentIds.length > 0,
      createdSkillIds: [],
      createdAgentIds: [],
      updatedAgentIds,
      skippedAgentIds,
      skills: this.skillsRepo.list(),
      agents: this.rosterRepo.list(),
    });
  }

  /**
   * Startup follow-up rebinding once the initial `DoctorReport` finishes scanning.
   * Serialized inside `runLocked` so it never races with `initializeOnStartup` or `initialize`.
   * Recovers from an interrupted first boot (where `initializeOnStartup(null)` wrote the
   * v1/v4 markers with all presets disabled before the doctor scan completed) without
   * overriding manual disables once startup rebinding has succeeded at least once.
   */
  rebindStartupPresets(
    doctorReport: DoctorReport | null,
    opts?: {
      readonly createdAgentIds?: readonly string[];
      readonly emitEvents?: boolean;
    },
  ): Promise<InitPresetsResponse> {
    return this.runLocked(() => {
      if (!this.isStoreOpen() || doctorReport === null) {
        return this.buildClosedResponse();
      }
      const createdAgentIds = opts?.createdAgentIds ?? [];
      const emitEvents = opts?.emitEvents === true;
      const reboundMarkerPath = this.getMarkerPath(PRESETS_V4_STARTUP_REBOUND_MARKER_FILENAME);
      const hasReboundMarker = this.hasMarkerFile(reboundMarkerPath);
      const anyUsableAdapter = hasAnyUsableAdapter(doctorReport);
      const allAgents = this.rosterRepo.list();
      const anyEnabledAgent = allAgents.some((a) => a.enabled);

      const recoverUntouchedDisabledPresets =
        anyUsableAdapter && !hasReboundMarker && !anyEnabledAgent && allAgents.length > 0;

      const targetAgentIds = recoverUntouchedDisabledPresets ? undefined : createdAgentIds;
      const res = this.rebindDisabledPresetsUnlocked(doctorReport, {
        ...(targetAgentIds !== undefined ? { targetAgentIds } : {}),
        emitEvents,
      });

      if (
        anyUsableAdapter &&
        !hasReboundMarker &&
        allAgents.length > 0 &&
        (anyEnabledAgent || res.updatedAgentIds.length > 0) &&
        this.isStoreOpen()
      ) {
        this.writeMarkerIfAbsent(PRESETS_V4_STARTUP_REBOUND_MARKER_FILENAME, 4);
      }

      if (emitEvents && res.updatedAgentIds.length > 0 && this.isStoreOpen()) {
        this.eventBus.publish({
          event_type: 'presets.initialized',
          workspace_id: null,
          created_at: this.now(),
          payload: {
            createdSkillIds: [],
            createdAgentIds: [],
            updatedAgentIds: [...res.updatedAgentIds],
          },
        });
      }

      return res;
    });
  }

  /**
   * Idempotently seeds missing builtin skills and missing preset `RosterAgent`s.
   * Explicit rebinding can enable disabled presets or repair a legacy Main Planner
   * bound to an incompatible adapter. It changes only the adapter, model, and enabled state.
   */
  initialize(
    doctorReport: DoctorReport | null,
    opts?: InitializePresetsOptions,
  ): Promise<InitPresetsResponse> {
    const emitEvents = opts?.emitEvents !== false;
    const rebindDisabledPresets = opts?.rebindDisabledPresets === true;
    return this.runLocked(() => {
      if (!this.isStoreOpen()) {
        return this.buildClosedResponse();
      }
      return this.seedMissingPresets(doctorReport, emitEvents, rebindDisabledPresets);
    });
  }

  private runLocked(fn: () => InitPresetsResponse): Promise<InitPresetsResponse> {
    const next = this.activeChain.then(() => fn());
    this.activeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private getMarkerPath(filename: string): string {
    const markerPath = path.join(this.statePaths.stateDir, filename);
    assertPathContained(this.statePaths.stateDir, markerPath);
    return markerPath;
  }

  private hasMarkerFile(markerPath: string): boolean {
    try {
      const lst = this.localFs.lstat(markerPath);
      return lst.isFile && !lst.isSymbolicLink;
    } catch {
      return false;
    }
  }

  private writeMarkerIfAbsent(filename: string, version: number): void {
    const stateParent = path.dirname(this.statePaths.stateDir);
    if (stateParent !== this.statePaths.stateDir) {
      this.localFs.mkdirRecursive(stateParent);
    }
    ensurePrivateDirectory(this.statePaths.stateDir);
    const markerPath = this.getMarkerPath(filename);
    const payload = JSON.stringify(
      {
        version,
        initializedAt: this.now(),
      },
      null,
      2,
    );
    writePrivateFileAtomic(markerPath, `${payload}\n`, {
      noOverwrite: true,
      mode: PRIVATE_FILE_MODE,
    });
  }

  private createPresetAgent(
    preset: BuiltinRosterPresetSpec,
    doctorReport: DoctorReport | null,
    skillNameByBuiltinId: ReadonlyMap<string, string>,
    emitEvents: boolean,
    usage?: AdapterUsageCounts,
  ) {
    const isMainPlanner = preset.id === 'preset_main_planner';
    const resolvedSkillIds: string[] = [];
    for (const defaultSkillId of preset.defaultSkillIds) {
      const byId = this.skillsRepo.findById(defaultSkillId);
      if (byId !== null) {
        resolvedSkillIds.push(byId.id);
        continue;
      }
      const builtinName = skillNameByBuiltinId.get(defaultSkillId);
      if (builtinName !== undefined) {
        const byName = this.skillsRepo.findByName(builtinName);
        if (byName !== null) {
          resolvedSkillIds.push(byName.id);
        }
      }
    }

    const binding = resolvePresetAdapterBinding(
      preset.preferredAdapters,
      doctorReport,
      preset.canDelegate,
      usage,
      preset.modelTier,
    );
    const effectiveCanDelegate =
      preset.canDelegate && (isMainPlanner || supportsPlannerMcp(binding.adapterId, doctorReport));
    return this.rosterService.createAgent(
      {
        displayName: preset.displayName,
        avatar: null,
        monogram: preset.monogram,
        domain: preset.domain,
        canDelegate: effectiveCanDelegate,
        permissionMode: preset.permissionMode ?? 'workspace_write',
        specialtySummary: preset.specialtySummary,
        adapterId: binding.adapterId,
        model: binding.model,
        personaPrompt: preset.personaPrompt,
        skillIds: resolvedSkillIds,
        mcpRefs: [],
        defaultTrustMode: preset.defaultTrustMode,
        ...(preset.defaultStance !== undefined ? { defaultStance: preset.defaultStance } : {}),
        enabled: binding.enabled,
      },
      {
        id: preset.id,
        isBuiltinPreset: true,
        emitEvents,
      },
    );
  }

  private seedMissingPresets(
    doctorReport: DoctorReport | null,
    emitEvents: boolean,
    rebindDisabledPresets: boolean,
  ): InitPresetsResponse {
    const createdSkillIds: string[] = [];
    const createdAgentIds: string[] = [];
    const updatedAgentIds: string[] = [];
    const skippedAgentIds: string[] = [];
    const usage = buildAdapterUsage(this.rosterRepo.list());
    const anyUsableAdapter = doctorReport !== null && hasAnyUsableAdapter(doctorReport);
    const skillNameByBuiltinId = new Map<string, string>();

    for (const spec of BUILTIN_SKILL_SPECS) {
      skillNameByBuiltinId.set(spec.id, spec.name);
      const existing = this.skillsRepo.findById(spec.id) ?? this.skillsRepo.findByName(spec.name);
      if (existing !== null) {
        continue;
      }
      const created = this.skillService.createSkill(
        {
          name: spec.name,
          description: spec.description,
          contentMarkdown: spec.contentMarkdown,
          templates: [],
        },
        {
          id: spec.id,
          source: 'builtin',
          originPath: null,
          emitEvents,
        },
      );
      createdSkillIds.push(created.id);
    }

    for (const preset of BUILTIN_ROSTER_PRESETS) {
      const isMainPlanner = preset.id === 'preset_main_planner';
      const existingAgent = this.rosterRepo.findById(preset.id);
      if (existingAgent !== null) {
        const incompatiblePlanner =
          isMainPlanner && !supportsPlannerMcp(existingAgent.adapterId, doctorReport);
        const adapterUnusable =
          doctorReport !== null &&
          anyUsableAdapter &&
          isAdapterConfirmedUnusable(doctorReport, existingAgent.adapterId);
        if (
          rebindDisabledPresets &&
          anyUsableAdapter &&
          existingAgent.isBuiltinPreset &&
          (!existingAgent.enabled || incompatiblePlanner || adapterUnusable)
        ) {
          const wasEnabled = existingAgent.enabled;
          if (wasEnabled) {
            decrementAdapterUsage(usage, existingAgent.adapterId);
          }
          const binding = resolvePresetAdapterBinding(
            preset.preferredAdapters,
            doctorReport,
            isMainPlanner,
            usage,
            preset.modelTier,
          );
          if (binding.enabled) {
            const adapterChanged = binding.adapterId !== existingAgent.adapterId;
            const needsEnable = !existingAgent.enabled;
            const needsDemoteDelegation =
              !isMainPlanner &&
              !supportsPlannerMcp(binding.adapterId, doctorReport) &&
              existingAgent.canDelegate;
            if (!adapterChanged && !needsEnable && !needsDemoteDelegation) {
              if (wasEnabled) {
                incrementAdapterUsage(usage, existingAgent.adapterId);
              }
              skippedAgentIds.push(preset.id);
              continue;
            }
            this.rosterService.updateAgent(
              existingAgent.id,
              adapterChanged
                ? {
                    adapterId: binding.adapterId,
                    model: binding.model,
                    enabled: true,
                    ...(needsDemoteDelegation ? { canDelegate: false } : {}),
                  }
                : existingAgent.model === null && binding.model !== null
                  ? {
                      model: binding.model,
                      enabled: true,
                      ...(needsDemoteDelegation ? { canDelegate: false } : {}),
                    }
                  : {
                      enabled: true,
                      ...(needsDemoteDelegation ? { canDelegate: false } : {}),
                    },
              { emitEvents, allowPlannerIncompatibleAdapter: true },
            );
            updatedAgentIds.push(existingAgent.id);
            continue;
          }
          if (wasEnabled) {
            incrementAdapterUsage(usage, existingAgent.adapterId);
          }
        }
        skippedAgentIds.push(preset.id);
        continue;
      }

      const createdAgent = this.createPresetAgent(
        preset,
        doctorReport,
        skillNameByBuiltinId,
        emitEvents,
        usage,
      );
      createdAgentIds.push(createdAgent.id);
    }

    this.writeMarkerIfAbsent(PRESETS_INITIALIZED_MARKER_FILENAME, 1);
    this.writeMarkerIfAbsent(PRESETS_V4_INITIALIZED_MARKER_FILENAME, 4);

    if (emitEvents) {
      this.eventBus.publish({
        event_type: 'presets.initialized',
        workspace_id: null,
        created_at: this.now(),
        payload: {
          createdSkillIds,
          createdAgentIds,
          updatedAgentIds,
        },
      });
    }

    return InitPresetsResponseSchema.parse({
      initialized:
        createdSkillIds.length > 0 || createdAgentIds.length > 0 || updatedAgentIds.length > 0,
      createdSkillIds,
      createdAgentIds,
      updatedAgentIds,
      skippedAgentIds,
      skills: this.skillService.listSkills(),
      agents: this.rosterService.listAgents(),
    });
  }

  private buildClosedResponse(): InitPresetsResponse {
    return InitPresetsResponseSchema.parse({
      initialized: false,
      createdSkillIds: [],
      createdAgentIds: [],
      updatedAgentIds: [],
      skippedAgentIds: [],
      skills: [],
      agents: [],
    });
  }
}
