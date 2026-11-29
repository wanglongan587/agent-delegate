import fs from 'node:fs';
import path from 'node:path';
import {
  type DoctorReport,
  type InitPresetsResponse,
  InitPresetsResponseSchema,
  type RoomTemplate,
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
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import {
  BUILTIN_ROOM_TEMPLATES,
  BUILTIN_ROSTER_PRESETS,
  BUILTIN_SKILL_SPECS,
  resolvePresetAdapterBinding,
} from './builtin-presets.js';
import type { RosterService } from './roster-service.js';
import type { SkillService } from './skill-service.js';

export const PRESETS_INITIALIZED_MARKER_FILENAME = 'presets_v1_initialized.json';

export interface PresetInitializerOptions {
  readonly statePaths: StatePaths;
  readonly skillsRepo: SkillsIndexRepository;
  readonly rosterRepo: RosterAgentsRepository;
  readonly skillService: Pick<SkillService, 'createSkill' | 'listSkills'>;
  readonly rosterService: Pick<RosterService, 'createAgent' | 'listAgents'>;
  readonly eventBus: Pick<EventBus, 'publish'>;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
}

export interface InitializePresetsOptions {
  readonly emitEvents?: boolean;
}

export class PresetInitializer {
  private readonly statePaths: StatePaths;
  private readonly skillsRepo: SkillsIndexRepository;
  private readonly rosterRepo: RosterAgentsRepository;
  private readonly skillService: Pick<SkillService, 'createSkill' | 'listSkills'>;
  private readonly rosterService: Pick<RosterService, 'createAgent' | 'listAgents'>;
  private readonly eventBus: Pick<EventBus, 'publish'>;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;

  private activeChain: Promise<void> = Promise.resolve();

  constructor(options: PresetInitializerOptions) {
    this.statePaths = options.statePaths;
    this.skillsRepo = options.skillsRepo;
    this.rosterRepo = options.rosterRepo;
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
   * Resolves (never rejects) once all currently queued preset initialization runs settle.
   * Used during daemon shutdown before closing `SqliteStore`.
   */
  async whenIdle(): Promise<void> {
    await this.activeChain;
  }

  /**
   * Non-destructive startup seeding: runs only when `<stateDir>/presets_v1_initialized.json`
   * is absent AND `roster_agents` is empty. Always seeds with `{ emitEvents: false }` so
   * `events_log` `seq_id` invariants remain untouched on daemon boot.
   */
  initializeOnStartup(doctorReport: DoctorReport | null): Promise<InitPresetsResponse> {
    return this.runLocked(() => {
      if (!this.isStoreOpen()) {
        return this.buildClosedResponse();
      }

      const markerPath = this.getMarkerPath();
      const existingAgents = this.rosterRepo.list();
      if (this.hasMarkerFile(markerPath) || existingAgents.length > 0) {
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

      return this.seedMissingPresets(doctorReport, false);
    });
  }

  /**
   * Idempotently seeds missing builtin skills and missing preset `RosterAgent`s.
   * Never overwrites existing skills or preset agents. Publishes domain events unless
   * `opts.emitEvents === false`.
   */
  initialize(
    doctorReport: DoctorReport | null,
    opts?: InitializePresetsOptions,
  ): Promise<InitPresetsResponse> {
    const emitEvents = opts?.emitEvents !== false;
    return this.runLocked(() => {
      if (!this.isStoreOpen()) {
        return this.buildClosedResponse();
      }
      return this.seedMissingPresets(doctorReport, emitEvents);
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

  private getMarkerPath(): string {
    const markerPath = path.join(this.statePaths.stateDir, PRESETS_INITIALIZED_MARKER_FILENAME);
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

  private writeMarkerIfAbsent(): void {
    const stateParent = path.dirname(this.statePaths.stateDir);
    if (stateParent !== this.statePaths.stateDir) {
      fs.mkdirSync(stateParent, { recursive: true });
    }
    ensurePrivateDirectory(this.statePaths.stateDir);
    const markerPath = this.getMarkerPath();
    const payload = JSON.stringify(
      {
        version: 1,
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

  private seedMissingPresets(
    doctorReport: DoctorReport | null,
    emitEvents: boolean,
  ): InitPresetsResponse {
    const createdSkillIds: string[] = [];
    const createdAgentIds: string[] = [];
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
      const existingAgent = this.rosterRepo.findById(preset.id);
      if (existingAgent !== null) {
        skippedAgentIds.push(preset.id);
        continue;
      }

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

      const binding = resolvePresetAdapterBinding(preset.preferredAdapters, doctorReport);
      const createdAgent = this.rosterService.createAgent(
        {
          displayName: preset.displayName,
          avatar: null,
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
      createdAgentIds.push(createdAgent.id);
    }

    this.writeMarkerIfAbsent();

    if (emitEvents) {
      this.eventBus.publish({
        event_type: 'presets.initialized',
        workspace_id: null,
        created_at: this.now(),
        payload: {
          createdSkillIds,
          createdAgentIds,
          updatedAgentIds: [],
        },
      });
    }

    return InitPresetsResponseSchema.parse({
      initialized: createdSkillIds.length > 0 || createdAgentIds.length > 0,
      createdSkillIds,
      createdAgentIds,
      updatedAgentIds: [],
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
