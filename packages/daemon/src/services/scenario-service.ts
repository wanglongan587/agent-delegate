import { randomUUID } from 'node:crypto';
import {
  CreateScenarioRequestSchema,
  type DeleteScenarioResponse,
  DeleteScenarioResponseSchema,
  EntityIdSchema,
  type PromoteSkillResponse,
  PromoteSkillResponseSchema,
  PromoteSkillRequestSchema,
  type ScenarioMcpMount,
  type ScenarioProfile,
  type ScenarioRoleSkillGrant,
  UpdateScenarioRequestSchema,
} from '@agent-delegate/shared';
import type {
  AssetsMcpServersRepository,
  AssetsMemoryBlocksRepository,
} from '../db/repositories/assets.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { ScenarioProfilesRepository } from '../db/repositories/scenarios.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import { DaemonServiceError } from './service-errors.js';

export interface ScenarioServiceOptions {
  readonly scenariosRepo: ScenarioProfilesRepository;
  readonly rosterRepo: RosterAgentsRepository;
  readonly skillsRepo: SkillsIndexRepository;
  readonly memoryRepo: AssetsMemoryBlocksRepository;
  readonly mcpRepo: AssetsMcpServersRepository;
  readonly workspacesRepo?: WorkspacesRepository;
  readonly withTransaction?: <T>(fn: () => T) => T;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

const RESERVED_SCENARIO_MCP_NAMES = new Set(['agent-delegate', 'delegate_mcp_hub']);

export class ScenarioService {
  private readonly scenariosRepo: ScenarioProfilesRepository;
  private readonly rosterRepo: RosterAgentsRepository;
  private readonly skillsRepo: SkillsIndexRepository;
  private readonly memoryRepo: AssetsMemoryBlocksRepository;
  private readonly mcpRepo: AssetsMcpServersRepository;
  private readonly workspacesRepo?: WorkspacesRepository;
  private readonly withTransaction: <T>(fn: () => T) => T;
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  constructor(options: ScenarioServiceOptions) {
    this.scenariosRepo = options.scenariosRepo;
    this.rosterRepo = options.rosterRepo;
    this.skillsRepo = options.skillsRepo;
    this.memoryRepo = options.memoryRepo;
    this.mcpRepo = options.mcpRepo;
    this.workspacesRepo = options.workspacesRepo;
    this.withTransaction = options.withTransaction ?? ((fn) => fn());
    this.idGenerator = options.idGenerator ?? (() => `scen_${randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private parseId(rawId: string, label: string): string {
    const parsed = EntityIdSchema.safeParse(rawId);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid ${label} id "${String(rawId)}".`, {
        details: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  private validateWorkspaceId(workspaceId: string | null | undefined): void {
    if (workspaceId === undefined || workspaceId === null || this.workspacesRepo === undefined) {
      return;
    }
    if (this.workspacesRepo.findById(workspaceId) === null) {
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${workspaceId}" not found.`,
      );
    }
  }

  private validateDefaultRoleId(roleId: string | null | undefined): void {
    if (roleId === undefined || roleId === null) {
      return;
    }
    if (this.rosterRepo.findById(roleId) === null) {
      throw new DaemonServiceError(
        404,
        'ROSTER_AGENT_NOT_FOUND',
        `RosterAgent "${roleId}" not found.`,
      );
    }
  }

  private validateAndDedupeMemoryBlockIds(blockIds: readonly string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const blockId of blockIds) {
      if (this.memoryRepo.findById(blockId) === null) {
        throw new DaemonServiceError(
          404,
          'MEMORY_BLOCK_NOT_FOUND',
          `Memory block "${blockId}" not found.`,
        );
      }
      if (!seen.has(blockId)) {
        seen.add(blockId);
        out.push(blockId);
      }
    }
    return out;
  }

  private validateMcpMounts(mounts: readonly ScenarioMcpMount[]): ScenarioMcpMount[] {
    const seenServerIds = new Set<string>();
    const seenNames = new Set<string>();
    const validated: ScenarioMcpMount[] = [];

    for (const mount of mounts) {
      if (RESERVED_SCENARIO_MCP_NAMES.has(mount.name)) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          `MCP mount name "${mount.name}" is reserved.`,
        );
      }
      if (seenServerIds.has(mount.mcpServerId)) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          `Duplicate mcpServerId "${mount.mcpServerId}" in scenario mcpMounts.`,
        );
      }
      if (seenNames.has(mount.name)) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          `Duplicate MCP mount name "${mount.name}" in scenario mcpMounts.`,
        );
      }
      if (this.mcpRepo.findById(mount.mcpServerId) === null) {
        throw new DaemonServiceError(
          404,
          'MCP_SERVER_NOT_FOUND',
          `MCP server "${mount.mcpServerId}" not found.`,
        );
      }
      seenServerIds.add(mount.mcpServerId);
      seenNames.add(mount.name);
      validated.push({
        mcpServerId: mount.mcpServerId,
        name: mount.name,
        enabledTools: Array.from(new Set(mount.enabledTools)),
        ...(mount.allowedToolsMode !== undefined
          ? { allowedToolsMode: mount.allowedToolsMode }
          : {}),
      });
    }
    return validated;
  }

  private validateAndNormalizeRoleSkillGrants(
    grants: readonly ScenarioRoleSkillGrant[],
  ): ScenarioRoleSkillGrant[] {
    const mergedByRole = new Map<string, string[]>();
    const roleOrder: string[] = [];

    for (const grant of grants) {
      if (grant.roleId !== 'ALL' && this.rosterRepo.findById(grant.roleId) === null) {
        throw new DaemonServiceError(
          404,
          'ROSTER_AGENT_NOT_FOUND',
          `RosterAgent "${grant.roleId}" not found.`,
        );
      }

      let bucket = mergedByRole.get(grant.roleId);
      if (bucket === undefined) {
        bucket = [];
        mergedByRole.set(grant.roleId, bucket);
        roleOrder.push(grant.roleId);
      }

      for (const skillId of grant.skillIds) {
        if (this.skillsRepo.findById(skillId) === null) {
          throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${skillId}" not found.`);
        }
        if (!bucket.includes(skillId)) {
          bucket.push(skillId);
        }
      }
    }

    return roleOrder.map((roleId) => ({
      roleId,
      skillIds: mergedByRole.get(roleId)!,
    }));
  }

  listScenarios(filter?: {
    readonly workspaceId?: string | null;
    readonly isBuiltin?: boolean;
  }): ScenarioProfile[] {
    if (filter?.workspaceId !== undefined && filter.workspaceId !== null) {
      this.parseId(filter.workspaceId, 'workspace');
    }
    return this.scenariosRepo.list(
      filter !== undefined
        ? {
            ...(filter.workspaceId !== undefined ? { workspaceId: filter.workspaceId } : {}),
            ...(filter.isBuiltin !== undefined ? { isBuiltin: filter.isBuiltin } : {}),
          }
        : undefined,
    );
  }

  getScenario(id: string): ScenarioProfile {
    const validId = this.parseId(id, 'scenario');
    const scenario = this.scenariosRepo.findById(validId);
    if (scenario === null) {
      throw new DaemonServiceError(404, 'SCENARIO_NOT_FOUND', `Scenario "${validId}" not found.`);
    }
    return scenario;
  }

  createScenario(rawInput: unknown): ScenarioProfile {
    const parsed = CreateScenarioRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create scenario request.', {
        details: parsed.error.issues,
      });
    }
    const input = parsed.data;
    this.validateWorkspaceId(input.workspaceId);
    this.validateDefaultRoleId(input.defaultRoleId);
    const memoryBlockIds = this.validateAndDedupeMemoryBlockIds(input.memoryBlockIds);
    const mcpMounts = this.validateMcpMounts(input.mcpMounts);
    const roleSkillGrants = this.validateAndNormalizeRoleSkillGrants(input.roleSkillGrants);

    const ts = this.now();
    const id = EntityIdSchema.parse(this.idGenerator());
    return this.scenariosRepo.create({
      id,
      name: input.name,
      description: input.description,
      workspaceId: input.workspaceId ?? null,
      preferredDomain: input.preferredDomain ?? null,
      defaultRoleId: input.defaultRoleId ?? null,
      memoryBlockIds,
      mcpMounts,
      roleSkillGrants,
      isolationMode: input.isolationMode,
      modelOverride: input.modelOverride ?? null,
      effortOverride: input.effortOverride ?? null,
      autoApprovePlans: input.autoApprovePlans,
      isBuiltin: false,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  updateScenario(id: string, rawInput: unknown): ScenarioProfile {
    const existing = this.getScenario(id);
    const parsed = UpdateScenarioRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update scenario request.', {
        details: parsed.error.issues,
      });
    }
    const patch = parsed.data;
    if (patch.workspaceId !== undefined) {
      this.validateWorkspaceId(patch.workspaceId);
    }
    if (patch.defaultRoleId !== undefined) {
      this.validateDefaultRoleId(patch.defaultRoleId);
    }
    const memoryBlockIds =
      patch.memoryBlockIds !== undefined
        ? this.validateAndDedupeMemoryBlockIds(patch.memoryBlockIds)
        : undefined;
    const mcpMounts =
      patch.mcpMounts !== undefined ? this.validateMcpMounts(patch.mcpMounts) : undefined;
    const roleSkillGrants =
      patch.roleSkillGrants !== undefined
        ? this.validateAndNormalizeRoleSkillGrants(patch.roleSkillGrants)
        : undefined;

    const updated = this.scenariosRepo.update(existing.id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
      ...(patch.preferredDomain !== undefined ? { preferredDomain: patch.preferredDomain } : {}),
      ...(patch.defaultRoleId !== undefined ? { defaultRoleId: patch.defaultRoleId } : {}),
      ...(memoryBlockIds !== undefined ? { memoryBlockIds } : {}),
      ...(mcpMounts !== undefined ? { mcpMounts } : {}),
      ...(roleSkillGrants !== undefined ? { roleSkillGrants } : {}),
      ...(patch.isolationMode !== undefined ? { isolationMode: patch.isolationMode } : {}),
      ...(patch.modelOverride !== undefined ? { modelOverride: patch.modelOverride } : {}),
      ...(patch.effortOverride !== undefined ? { effortOverride: patch.effortOverride } : {}),
      ...(patch.autoApprovePlans !== undefined
        ? { autoApprovePlans: patch.autoApprovePlans }
        : {}),
      isBuiltin: existing.isBuiltin,
      updatedAt: this.now(),
    });
    if (updated === null) {
      throw new DaemonServiceError(404, 'SCENARIO_NOT_FOUND', `Scenario "${existing.id}" not found.`);
    }
    return updated;
  }

  deleteScenario(id: string): DeleteScenarioResponse {
    const existing = this.getScenario(id);
    if (existing.isBuiltin) {
      throw new DaemonServiceError(
        409,
        'CONFLICT',
        '内置预设场景不可删除，请复制或新建自定义场景。',
      );
    }
    const deleted = this.scenariosRepo.delete(existing.id);
    if (!deleted) {
      throw new DaemonServiceError(404, 'SCENARIO_NOT_FOUND', `Scenario "${existing.id}" not found.`);
    }
    return DeleteScenarioResponseSchema.parse({ deletedId: existing.id });
  }

  promoteSkillToRole(scenarioId: string, rawInput: unknown): PromoteSkillResponse {
    const scenario = this.getScenario(scenarioId);
    const parsed = PromoteSkillRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid promote skill request.', {
        details: parsed.error.issues,
      });
    }
    const input = parsed.data;
    const role = this.rosterRepo.findById(input.roleId);
    if (role === null) {
      throw new DaemonServiceError(
        404,
        'ROSTER_AGENT_NOT_FOUND',
        `RosterAgent "${input.roleId}" not found.`,
      );
    }
    const skill = this.skillsRepo.findById(input.skillId);
    if (skill === null) {
      throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${input.skillId}" not found.`);
    }

    const ts = this.now();
    const { updatedRole, updatedScenario } = this.withTransaction(() => {
      const nextSkillIds = role.skillIds.includes(skill.id)
        ? role.skillIds
        : [...role.skillIds, skill.id];
      const nextRole = this.rosterRepo.update(role.id, {
        skillIds: nextSkillIds,
        updatedAt: ts,
      });
      if (nextRole === null) {
        throw new DaemonServiceError(
          404,
          'ROSTER_AGENT_NOT_FOUND',
          `RosterAgent "${role.id}" not found.`,
        );
      }

      if (!input.alsoAddToScenario) {
        return { updatedRole: nextRole, updatedScenario: null };
      }

      const freshScenario = this.scenariosRepo.findById(scenario.id);
      if (freshScenario === null) {
        throw new DaemonServiceError(
          404,
          'SCENARIO_NOT_FOUND',
          `Scenario "${scenario.id}" not found.`,
        );
      }

      let foundGrant = false;
      const nextGrants: ScenarioRoleSkillGrant[] = freshScenario.roleSkillGrants.map((grant) => {
        if (grant.roleId !== role.id) {
          return grant;
        }
        foundGrant = true;
        return {
          roleId: grant.roleId,
          skillIds: grant.skillIds.includes(skill.id)
            ? grant.skillIds
            : [...grant.skillIds, skill.id],
        };
      });
      if (!foundGrant) {
        nextGrants.push({
          roleId: role.id,
          skillIds: [skill.id],
        });
      }

      const nextScenario = this.scenariosRepo.update(freshScenario.id, {
        roleSkillGrants: nextGrants,
        updatedAt: ts,
      });
      if (nextScenario === null) {
        throw new DaemonServiceError(
          404,
          'SCENARIO_NOT_FOUND',
          `Scenario "${freshScenario.id}" not found.`,
        );
      }
      return { updatedRole: nextRole, updatedScenario: nextScenario };
    });

    return PromoteSkillResponseSchema.parse({
      role: updatedRole,
      scenario: updatedScenario,
    });
  }
}
