import fs from 'node:fs';
import path from 'node:path';
import {
  type DoctorReport,
  type InitPresetsResponse,
  InitPresetsResponseSchema,
  type RoomTemplate,
  supportsPlannerMcp,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import {
  assertPathContained,
  ensurePrivateDirectory,
  PRIVATE_FILE_MODE,
  type StatePaths,
  writePrivateFileAtomic,
} from '../config/index.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { ScenarioProfilesRepository } from '../db/repositories/scenarios.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import {
  BUILTIN_ROOM_TEMPLATES,
  BUILTIN_ROSTER_PRESETS,
  type BuiltinRosterPresetSpec,
  BUILTIN_SCENARIO_PROFILES,
  BUILTIN_SKILL_SPECS,
  resolvePresetAdapterBinding,
} from './builtin-presets.js';
import type { RosterService } from './roster-service.js';
import type { SkillService } from './skill-service.js';

export const PRESETS_INITIALIZED_MARKER_FILENAME = 'presets_v1_initialized.json';
export const PRESETS_V4_INITIALIZED_MARKER_FILENAME = 'presets_v4_initialized.json';

const V4_NEW_PRESET_IDS = new Set([
  'preset_architect',
  'preset_product_strategist',
  'preset_data_compliance',
]);

export interface PresetInitializerOptions {
  readonly statePaths: StatePaths;
  readonly skillsRepo: SkillsIndexRepository;
  readonly rosterRepo: RosterAgentsRepository;
  readonly scenariosRepo?: ScenarioProfilesRepository;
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
  private readonly skillsRepo: SkillsIndexRepository;
  private readonly rosterRepo: RosterAgentsRepository;
  private readonly scenariosRepo: ScenarioProfilesRepository | undefined;
  private readonly skillService: Pick<SkillService, 'createSkill' | 'listSkills'>;
  private readonly rosterService: Pick<RosterService, 'createAgent' | 'updateAgent' | 'listAgents'>;
  private readonly eventBus: Pick<EventBus, 'publish'>;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;

  private activeChain: Promise<void> = Promise.resolve();
  private startupPendingPromise: Promise<void> | null = null;

  constructor(options: PresetInitializerOptions) {
    this.statePaths = options.statePaths;
    this.skillsRepo = options.skillsRepo;
    this.rosterRepo = options.rosterRepo;
    this.scenariosRepo = options.scenariosRepo;
    this.skillService = options.skillService;
    this.rosterService = options.rosterService;
    this.eventBus = options.eventBus;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  getRoomTemplates(): RoomTemplate[] {
    return BUILTIN_ROOM_TEMPLATES.map((tpl) => ({
      ...tpl,
      recommendedRoleSlots: tpl.recommendedRoleSlots.map((slot) => ({ ...slot })),
    }));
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
          timer.unref?.();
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
   * Non-destructive startup seeding:
   * - Fresh DB (`presets_v1_initialized.json` absent AND `roster_agents` empty): seeds all builtin skills,
   *   all 7 v4 presets, and all builtin ScenarioProfiles (`emitEvents: false`), writing v1 & v4 markers.
   * - Upgraded DB (`presets_v1_initialized.json` present OR `roster_agents` non-empty):
   *   - If `presets_v4_initialized.json` is absent: seeds ONLY missing new v4 roles (`preset_architect`,
   *     `preset_product_strategist`, `preset_data_compliance`) once (`emitEvents: false`) without touching
   *     existing roles or resurrecting deleted v1 presets, and writes both markers.
   *   - Always idempotently seeds missing `BUILTIN_SCENARIO_PROFILES` decoupled from markers (`0` events).
   */
  initializeOnStartup(doctorReport: DoctorReport | null): Promise<InitPresetsResponse> {
    return this.runLocked(() => {
      if (!this.isStoreOpen()) {
        return this.buildClosedResponse();
      }

      const v1MarkerPath = this.getMarkerPath(PRESETS_INITIALIZED_MARKER_FILENAME);
      const v4MarkerPath = this.getMarkerPath(PRESETS_V4_INITIALIZED_MARKER_FILENAME);
      const existingAgents = this.rosterRepo.list();
      const isUpgradedOrPopulated = this.hasMarkerFile(v1MarkerPath) || existingAgents.length > 0;

      if (isUpgradedOrPopulated) {
        if (!this.hasMarkerFile(v4MarkerPath)) {
          const createdAgentIds: string[] = [];
          const skippedAgentIds: string[] = [];
          const skillNameByBuiltinId = new Map(BUILTIN_SKILL_SPECS.map((s) => [s.id, s.name]));

          for (const preset of BUILTIN_ROSTER_PRESETS) {
            const existingAgent = this.rosterRepo.findById(preset.id);
            if (existingAgent !== null) {
              skippedAgentIds.push(preset.id);
              continue;
            }
            if (!V4_NEW_PRESET_IDS.has(preset.id)) {
              continue;
            }
            const created = this.createPresetAgent(preset, doctorReport, skillNameByBuiltinId, false);
            createdAgentIds.push(created.id);
          }

          this.seedMissingScenarios();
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
            roomTemplates: this.getRoomTemplates(),
          });
        }

        this.seedMissingScenarios();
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
          roomTemplates: this.getRoomTemplates(),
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
    const emitEvents = opts?.emitEvents === true;
    const targetSet = opts?.targetAgentIds !== undefined ? new Set(opts.targetAgentIds) : null;
    return this.runLocked(() => {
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
          roomTemplates: this.getRoomTemplates(),
        });
      }

      const updatedAgentIds: string[] = [];
      const skippedAgentIds: string[] = [];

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
        if (existingAgent.isBuiltinPreset && (!existingAgent.enabled || incompatiblePlanner)) {
          const binding = resolvePresetAdapterBinding(
            preset.preferredAdapters,
            doctorReport,
            isMainPlanner,
          );
          if (binding.enabled) {
            this.rosterService.updateAgent(
              existingAgent.id,
              {
                adapterId: binding.adapterId,
                model: binding.model,
                enabled: true,
              },
              { emitEvents },
            );
            updatedAgentIds.push(existingAgent.id);
            continue;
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
        roomTemplates: this.getRoomTemplates(),
      });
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
      const lst = fs.lstatSync(markerPath);
      return lst.isFile() && !lst.isSymbolicLink();
    } catch {
      return false;
    }
  }

  private writeMarkerIfAbsent(filename: string, version: number): void {
    const stateParent = path.dirname(this.statePaths.stateDir);
    if (stateParent !== this.statePaths.stateDir) {
      fs.mkdirSync(stateParent, { recursive: true });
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
      isMainPlanner,
    );
    return this.rosterService.createAgent(
      {
        displayName: preset.displayName,
        avatar: null,
        monogram: preset.monogram,
        domain: preset.domain,
        canDelegate: preset.canDelegate,
        specialtySummary: preset.specialtySummary,
        adapterId: binding.adapterId,
        model: binding.model,
        personaPrompt: preset.personaPrompt,
        skillIds: resolvedSkillIds,
        mcpRefs: [],
        defaultTrustMode: preset.defaultTrustMode,
        enabled: binding.enabled,
      },
      {
        id: preset.id,
        isBuiltinPreset: true,
        emitEvents,
      },
    );
  }

  private seedMissingScenarios(): void {
    if (this.scenariosRepo === undefined) {
      return;
    }
    for (const spec of BUILTIN_SCENARIO_PROFILES) {
      const existing = this.scenariosRepo.findById(spec.id);
      if (existing !== null) {
        continue;
      }
      const defaultRoleExists = this.rosterRepo.findById(spec.defaultRoleId) !== null;
      const ts = this.now();
      this.scenariosRepo.create({
        id: spec.id,
        name: spec.name,
        description: spec.description,
        workspaceId: spec.workspaceId,
        preferredDomain: spec.preferredDomain,
        defaultRoleId: defaultRoleExists ? spec.defaultRoleId : null,
        memoryBlockIds: [...spec.memoryBlockIds],
        mcpMounts: spec.mcpMounts.map((mount) => ({
          ...mount,
          enabledTools: [...mount.enabledTools],
        })),
        roleSkillGrants: spec.roleSkillGrants.map((grant) => ({
          ...grant,
          skillIds: [...grant.skillIds],
        })),
        isolationMode: spec.isolationMode,
        modelOverride: spec.modelOverride,
        effortOverride: spec.effortOverride,
        autoApprovePlans: spec.autoApprovePlans,
        isBuiltin: true,
        createdAt: ts,
        updatedAt: ts,
      });
    }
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
    const skillNameByBuiltinId = new Map<string, string>();

    for (const spec of BUILTIN_SKILL_SPECS) {
      skillNameByBuiltinId.set(spec.id, spec.name);
      const existing =
        this.skillsRepo.findById(spec.id) ?? this.skillsRepo.findByName(spec.name);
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
        if (
          rebindDisabledPresets &&
          existingAgent.isBuiltinPreset &&
          (!existingAgent.enabled || incompatiblePlanner)
        ) {
          const binding = resolvePresetAdapterBinding(
            preset.preferredAdapters,
            doctorReport,
            isMainPlanner,
          );
          if (binding.enabled) {
            this.rosterService.updateAgent(
              existingAgent.id,
              {
                adapterId: binding.adapterId,
                model: binding.model,
                enabled: true,
              },
              { emitEvents },
            );
            updatedAgentIds.push(existingAgent.id);
            continue;
          }
        }
        skippedAgentIds.push(preset.id);
        continue;
      }

      const createdAgent = this.createPresetAgent(preset, doctorReport, skillNameByBuiltinId, emitEvents);
      createdAgentIds.push(createdAgent.id);
    }

    this.seedMissingScenarios();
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
      roomTemplates: this.getRoomTemplates(),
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
      roomTemplates: this.getRoomTemplates(),
    });
  }
}
