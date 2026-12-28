import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CreateSkillRequestSchema,
  EntityIdSchema,
  getUtf8ByteLength,
  type ImportLocalSkillsResponse,
  MAX_MEMORY_MARKDOWN_BYTES,
  type ScanLocalSkillsResponse,
  type Skill,
  type SkillDetail,
  SkillDetailSchema,
  type SkillSource,
  UpdateSkillRequestSchema,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  resolveSkillDir,
  resolveSkillMdPath,
  type StatePaths,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from '../../config/index.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import { DaemonServiceError, isSqliteUniqueError } from '../../ports/service-errors.js';
import {
  formatSkillMarkdown,
  parseSkillFrontmatter,
  updateSkillFrontmatterMetadata,
} from './skill-frontmatter.js';
import {
  ensureSkillsDirectoryHierarchy,
  inspectNestedSkillTree,
  makeTempSubdirName,
  mapZodIssuesToSkillError,
  readSkillMarkdownSafe,
  removeManagedSkillDirectory,
  removeNonSkillMdEntries,
  validateTemplatesInput,
  writeTemplatesInsideDir,
} from './skill-fs-helpers.js';
import {
  importLocalSkillBatch,
  scanLocalSkillRoots,
  type SkillLocalDiscoveryDeps,
} from './skill-local-discovery.js';

export interface SkillServiceLifecycleHooks {
  readonly onSkillChanged?: (skill: Skill) => void;
  readonly onBeforeDeleteSkill?: (skill: Skill) => void;
}

export interface SkillServiceOptions {
  readonly statePaths: StatePaths;
  readonly skillsRepo: SkillsIndexRepository;
  readonly rosterRepo?: RosterAgentsRepository;
  readonly withTransaction?: <T>(fn: () => T) => T;
  readonly eventBus: Pick<EventBus, 'publish'>;
  readonly userHomeDir?: string;
  readonly defaultScanRoots?: readonly string[];
  readonly onSkillChanged?: (skill: Skill) => void;
  readonly onBeforeDeleteSkill?: (skill: Skill) => void;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

export interface CreateSkillServiceOptions {
  readonly id?: string;
  readonly source?: SkillSource;
  readonly originPath?: string | null;
  readonly emitEvents?: boolean;
  readonly skipAutoSync?: boolean;
}

export interface MutateSkillServiceOptions {
  readonly emitEvents?: boolean;
  readonly skipAutoSync?: boolean;
}

export class SkillService {
  private readonly statePaths: StatePaths;
  private readonly skillsRepo: SkillsIndexRepository;
  private readonly rosterRepo?: RosterAgentsRepository;
  private readonly withTransaction?: <T>(fn: () => T) => T;
  private readonly eventBus: Pick<EventBus, 'publish'>;
  private readonly userHomeDir: string;
  private readonly defaultScanRoots?: readonly string[];
  private onSkillChanged?: (skill: Skill) => void;
  private onBeforeDeleteSkill?: (skill: Skill) => void;
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  constructor(options: SkillServiceOptions) {
    this.statePaths = options.statePaths;
    this.skillsRepo = options.skillsRepo;
    this.rosterRepo = options.rosterRepo;
    this.withTransaction = options.withTransaction;
    this.eventBus = options.eventBus;
    this.userHomeDir = options.userHomeDir ?? os.homedir();
    this.defaultScanRoots = options.defaultScanRoots;
    this.onSkillChanged = options.onSkillChanged;
    this.onBeforeDeleteSkill = options.onBeforeDeleteSkill;
    this.idGenerator = options.idGenerator ?? (() => `skill_${crypto.randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  setLifecycleHooks(hooks: SkillServiceLifecycleHooks): void {
    this.onSkillChanged = hooks.onSkillChanged;
    this.onBeforeDeleteSkill = hooks.onBeforeDeleteSkill;
  }

  private notifySkillChanged(skill: Skill, skipAutoSync?: boolean): void {
    if (skipAutoSync !== true && this.onSkillChanged !== undefined && skill.enabled !== false) {
      this.onSkillChanged(skill);
    }
  }

  private discoveryDeps(): SkillLocalDiscoveryDeps {
    return {
      statePaths: this.statePaths,
      skillsRepo: this.skillsRepo,
      eventBus: this.eventBus,
      userHomeDir: this.userHomeDir,
      ...(this.defaultScanRoots !== undefined ? { defaultScanRoots: this.defaultScanRoots } : {}),
      idGenerator: this.idGenerator,
      now: this.now,
      onNotifyChanged: (skill, skipAutoSync) => this.notifySkillChanged(skill, skipAutoSync),
    };
  }

  listSkills(): Skill[] {
    return this.skillsRepo.list();
  }

  getSkillDetail(id: string): SkillDetail {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid skill id "${String(id)}".`, {
        details: parsedId.error.issues,
      });
    }
    const skill = this.skillsRepo.findById(parsedId.data);
    if (skill === null) {
      throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${parsedId.data}" not found.`);
    }

    const expectedDir = resolveSkillDir(this.statePaths, skill.name);
    const expectedMdPath = resolveSkillMdPath(this.statePaths, skill.name);
    const mdPath = skill.skillMdPath || expectedMdPath;
    assertPathContained(expectedDir, mdPath);

    const opened = openExistingRegularFileNoFollow(mdPath);
    if (opened === null) {
      throw new DaemonServiceError(
        404,
        'SKILL_NOT_FOUND',
        `Skill file SKILL.md not found for skill "${skill.id}".`,
      );
    }

    let contentMarkdown: string;
    try {
      const stat = fs.fstatSync(opened.fd);
      if (stat.size > MAX_MEMORY_MARKDOWN_BYTES) {
        throw new DaemonServiceError(
          400,
          'MEMORY_TOO_LARGE',
          `SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
        );
      }
      contentMarkdown = readFileFromFdUtf8(opened.fd);
      if (getUtf8ByteLength(contentMarkdown) > MAX_MEMORY_MARKDOWN_BYTES) {
        throw new DaemonServiceError(
          400,
          'MEMORY_TOO_LARGE',
          `SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
        );
      }
    } finally {
      fs.closeSync(opened.fd);
    }

    const realSkillDir = fs.realpathSync(expectedDir);
    const realSkillsRoot = fs.realpathSync(this.statePaths.skillsDir);
    assertPathContained(realSkillsRoot, realSkillDir);
    const { templateFiles } = inspectNestedSkillTree(realSkillDir);

    return SkillDetailSchema.parse({
      ...skill,
      contentMarkdown,
      templateFiles,
    });
  }

  createSkill(rawInput: unknown, opts?: CreateSkillServiceOptions): SkillDetail {
    const parsed = CreateSkillRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw mapZodIssuesToSkillError(parsed.error.issues, 'Invalid create skill request.');
    }

    const input = parsed.data;
    if (getUtf8ByteLength(input.contentMarkdown) > MAX_MEMORY_MARKDOWN_BYTES) {
      throw new DaemonServiceError(
        400,
        'MEMORY_TOO_LARGE',
        `Skill SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
      );
    }
    validateTemplatesInput(input.templates);

    let id: string;
    if (opts?.id !== undefined) {
      const parsedId = EntityIdSchema.safeParse(opts.id);
      if (!parsedId.success) {
        throw new DaemonServiceError(400, 'INVALID_ID', `Invalid skill id "${opts.id}".`, {
          details: parsedId.error.issues,
        });
      }
      id = parsedId.data;
    } else {
      id = EntityIdSchema.parse(this.idGenerator());
    }

    if (this.skillsRepo.findByName(input.name) !== null) {
      throw new DaemonServiceError(
        409,
        'SKILL_ALREADY_EXISTS',
        `Skill "${input.name}" already exists.`,
      );
    }

    const formattedMarkdown = formatSkillMarkdown(
      input.name,
      input.description,
      input.contentMarkdown,
    );
    if (getUtf8ByteLength(formattedMarkdown) > MAX_MEMORY_MARKDOWN_BYTES) {
      throw new DaemonServiceError(
        400,
        'MEMORY_TOO_LARGE',
        `Formatted SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
      );
    }
    const parsedFm = parseSkillFrontmatter(formattedMarkdown, input.name);
    const effectiveDescription =
      input.description.length > 0 ? input.description : parsedFm.description;

    ensureSkillsDirectoryHierarchy(this.statePaths);
    const targetDir = resolveSkillDir(this.statePaths, input.name);
    const targetMdPath = resolveSkillMdPath(this.statePaths, input.name);

    const stagingDir = path.join(this.statePaths.skillsDir, makeTempSubdirName('.create.tmp'));
    assertPathContained(this.statePaths.skillsDir, stagingDir);

    let movedToTarget = false;
    try {
      ensurePrivateDirectory(stagingDir);
      const stagingMdPath = path.join(stagingDir, 'SKILL.md');
      assertPathContained(stagingDir, stagingMdPath);
      writePrivateFileAtomic(stagingMdPath, formattedMarkdown, { mode: PRIVATE_FILE_MODE });
      writeTemplatesInsideDir(stagingDir, input.templates);

      try {
        fs.renameSync(stagingDir, targetDir);
        movedToTarget = true;
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'EEXIST' || code === 'ENOTEMPTY') {
          throw new DaemonServiceError(
            409,
            'SKILL_ALREADY_EXISTS',
            `Skill directory for "${input.name}" already exists on disk.`,
            { cause: err },
          );
        }
        throw err;
      }

      const createdAt = this.now();
      let skill: Skill;
      try {
        skill = this.skillsRepo.create({
          id,
          name: input.name,
          description: effectiveDescription,
          skillMdPath: targetMdPath,
          source: opts?.source ?? 'user',
          originPath: opts?.originPath ?? null,
          hasTemplates: input.templates.length > 0,
          createdAt,
          updatedAt: createdAt,
        });
      } catch (err) {
        removeManagedSkillDirectory(this.statePaths.skillsDir, targetDir);
        if (isSqliteUniqueError(err)) {
          throw new DaemonServiceError(
            409,
            'SKILL_ALREADY_EXISTS',
            `Skill "${input.name}" already exists.`,
            { cause: err },
          );
        }
        throw err;
      }

      if (opts?.emitEvents !== false) {
        this.eventBus.publish({
          event_type: 'skill.created',
          workspace_id: null,
          created_at: skill.createdAt,
          payload: { skill },
        });
      }

      this.notifySkillChanged(skill, opts?.skipAutoSync);

      return SkillDetailSchema.parse({
        ...skill,
        contentMarkdown: formattedMarkdown,
        templateFiles: input.templates.map((t) => t.relativePath).sort(),
      });
    } finally {
      if (!movedToTarget) {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of staging directory.
        }
      }
    }
  }

  updateSkill(id: string, rawPatch: unknown, opts?: MutateSkillServiceOptions): SkillDetail {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid skill id "${String(id)}".`, {
        details: parsedId.error.issues,
      });
    }
    const existing = this.skillsRepo.findById(parsedId.data);
    if (existing === null) {
      throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${parsedId.data}" not found.`);
    }

    const parsed = UpdateSkillRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw mapZodIssuesToSkillError(parsed.error.issues, 'Invalid update skill request.');
    }

    const patch = parsed.data;
    if (patch.contentMarkdown !== undefined) {
      if (getUtf8ByteLength(patch.contentMarkdown) > MAX_MEMORY_MARKDOWN_BYTES) {
        throw new DaemonServiceError(
          400,
          'MEMORY_TOO_LARGE',
          `Skill SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
        );
      }
    }
    if (patch.templates !== undefined) {
      validateTemplatesInput(patch.templates);
    }

    const targetName = patch.name ?? existing.name;
    if (targetName !== existing.name && this.skillsRepo.findByName(targetName) !== null) {
      throw new DaemonServiceError(
        409,
        'SKILL_ALREADY_EXISTS',
        `Skill "${targetName}" already exists.`,
      );
    }

    const oldDir = resolveSkillDir(this.statePaths, existing.name);
    const oldMdPath = resolveSkillMdPath(this.statePaths, existing.name);
    const newDir = resolveSkillDir(this.statePaths, targetName);
    const newMdPath = resolveSkillMdPath(this.statePaths, targetName);

    const oldDirStat = fs.lstatSync(oldDir);
    if (oldDirStat.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink skill directory: ${oldDir}`,
        { targetPath: oldDir },
      );
    }
    if (!oldDirStat.isDirectory()) {
      throw new StateRootSecurityError('NOT_A_DIRECTORY', `Expected skill directory: ${oldDir}`, {
        targetPath: oldDir,
      });
    }
    assertOwnedByCurrentUid(oldDirStat, oldDir);

    const existingMarkdown = readSkillMarkdownSafe(oldMdPath);
    let nextMarkdown: string;
    let nextDescription: string;

    if (patch.contentMarkdown !== undefined) {
      const targetDesc = patch.description ?? existing.description;
      nextMarkdown = formatSkillMarkdown(targetName, targetDesc, patch.contentMarkdown);
      const parsedFm = parseSkillFrontmatter(nextMarkdown, targetName);
      nextDescription =
        patch.description !== undefined
          ? patch.description
          : parsedFm.description || existing.description;
    } else {
      nextDescription = patch.description ?? existing.description;
      nextMarkdown =
        patch.name !== undefined || patch.description !== undefined
          ? updateSkillFrontmatterMetadata(existingMarkdown, targetName, nextDescription)
          : existingMarkdown;
    }

    if (getUtf8ByteLength(nextMarkdown) > MAX_MEMORY_MARKDOWN_BYTES) {
      throw new DaemonServiceError(
        400,
        'MEMORY_TOO_LARGE',
        `Skill SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
      );
    }

    let renamed = false;
    if (targetName !== existing.name) {
      let destExists = false;
      try {
        fs.lstatSync(newDir);
        destExists = true;
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          throw err;
        }
      }
      if (destExists) {
        throw new DaemonServiceError(
          409,
          'SKILL_ALREADY_EXISTS',
          `Skill directory for "${targetName}" already exists on disk.`,
        );
      }
      fs.renameSync(oldDir, newDir);
      renamed = true;
    }

    try {
      if (
        renamed ||
        patch.contentMarkdown !== undefined ||
        patch.name !== undefined ||
        patch.description !== undefined
      ) {
        writePrivateFileAtomic(newMdPath, nextMarkdown, { mode: PRIVATE_FILE_MODE });
      }

      if (patch.templates !== undefined) {
        removeNonSkillMdEntries(newDir);
        writeTemplatesInsideDir(newDir, patch.templates);
      }

      const realNewDir = fs.realpathSync(newDir);
      const { templateFiles } = inspectNestedSkillTree(realNewDir);
      const hasTemplates = templateFiles.length > 0;
      const updatedAt = this.now();

      const updated = this.skillsRepo.update(existing.id, {
        name: targetName,
        description: nextDescription,
        skillMdPath: newMdPath,
        hasTemplates,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt,
      });
      if (updated === null) {
        throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${existing.id}" not found.`);
      }

      if (opts?.emitEvents !== false) {
        this.eventBus.publish({
          event_type: 'skill.updated',
          workspace_id: null,
          created_at: updated.updatedAt,
          payload: { skill: updated },
        });
      }

      this.notifySkillChanged(updated, opts?.skipAutoSync);

      return SkillDetailSchema.parse({
        ...updated,
        contentMarkdown: nextMarkdown,
        templateFiles,
      });
    } catch (err) {
      if (renamed) {
        try {
          fs.renameSync(newDir, oldDir);
        } catch {
          // Best-effort rollback of directory rename.
        }
      }
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'SKILL_ALREADY_EXISTS',
          `Skill "${targetName}" already exists.`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  deleteSkill(id: string, opts?: MutateSkillServiceOptions): { id: string; deleted: true } {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid skill id "${String(id)}".`, {
        details: parsedId.error.issues,
      });
    }
    const existing = this.skillsRepo.findById(parsedId.data);
    if (existing === null) {
      throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${parsedId.data}" not found.`);
    }

    const updatedAt = this.now();
    const runDbWork = () => {
      const updatedAgents = [] as ReturnType<RosterAgentsRepository['list']>;
      if (this.rosterRepo !== undefined) {
        const agents = this.rosterRepo.list();
        for (const agent of agents) {
          if (agent.skillIds.includes(existing.id)) {
            const nextSkillIds = agent.skillIds.filter((s) => s !== existing.id);
            const updatedAgent = this.rosterRepo.update(agent.id, {
              skillIds: nextSkillIds,
              updatedAt,
            });
            if (updatedAgent !== null) {
              updatedAgents.push(updatedAgent);
            }
          }
        }
      }

      const deleted = this.skillsRepo.delete(existing.id);
      if (!deleted) {
        throw new DaemonServiceError(404, 'SKILL_NOT_FOUND', `Skill "${existing.id}" not found.`);
      }
      return updatedAgents;
    };

    const updatedAgents = this.withTransaction ? this.withTransaction(runDbWork) : runDbWork();

    if (this.onBeforeDeleteSkill !== undefined) {
      this.onBeforeDeleteSkill(existing);
    }

    const skillDir = resolveSkillDir(this.statePaths, existing.name);
    removeManagedSkillDirectory(this.statePaths.skillsDir, skillDir);

    if (opts?.emitEvents !== false) {
      for (const updatedAgent of updatedAgents) {
        this.eventBus.publish({
          event_type: 'roster_agent.updated',
          workspace_id: null,
          created_at: updatedAgent.updatedAt,
          payload: { agent: updatedAgent },
        });
      }
      this.eventBus.publish({
        event_type: 'skill.deleted',
        workspace_id: null,
        created_at: updatedAt,
        payload: { skillId: existing.id },
      });
    }

    return { id: existing.id, deleted: true };
  }

  scanLocalSkills(rawInput?: unknown): ScanLocalSkillsResponse {
    return scanLocalSkillRoots(this.discoveryDeps(), rawInput);
  }

  importLocalSkills(
    rawInput: unknown,
    opts?: MutateSkillServiceOptions,
  ): ImportLocalSkillsResponse {
    return importLocalSkillBatch(this.discoveryDeps(), rawInput, opts);
  }
}
