import fs from 'node:fs';
import path from 'node:path';
import {
  type DiscoveredLocalSkill,
  EntityIdSchema,
  ImportLocalSkillsRequestSchema,
  type ImportLocalSkillsResponse,
  SafeSkillNameSchema,
  ScanLocalSkillsRequestSchema,
  type ScanLocalSkillsResponse,
  type Skill,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  ensurePrivateDirectory,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  resolveSkillDir,
  resolveSkillMdPath,
  type StatePaths,
  StateRootSecurityError,
} from '../../config/index.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import { DaemonServiceError, isSqliteUniqueError } from '../../ports/service-errors.js';
import { parseSkillFrontmatter } from '../../domain/workspaces/skill-frontmatter.js';
import {
  copyRegularFilePrivate,
  ensureSkillsDirectoryHierarchy,
  formatRootLabel,
  getDefaultSkillScanRoots,
  inspectNestedSkillTree,
  isSameOrContained,
  makeTempSubdirName,
  mapSecurityErrorToClientError,
  mapZodIssuesToSkillError,
  readSkillMarkdownSafe,
  type ScannedTreeEntry,
  tryRealpathSync,
  type ValidatedImportItem,
} from './skill-fs-helpers.js';

export interface SkillLocalDiscoveryDeps {
  readonly statePaths: StatePaths;
  readonly skillsRepo: SkillsIndexRepository;
  readonly eventBus: Pick<EventBus, 'publish'>;
  readonly userHomeDir: string;
  readonly defaultScanRoots?: readonly string[];
  readonly idGenerator: () => string;
  readonly now: () => string;
  readonly onNotifyChanged: (skill: Skill, skipAutoSync?: boolean) => void;
}

function inspectCandidateDirectory(
  deps: SkillLocalDiscoveryDeps,
  childPath: string,
  dirEntryName: string,
  rootLabel: string,
  childStat: fs.Stats,
): DiscoveredLocalSkill {
  let name = dirEntryName;
  let description = '';
  let hasTemplates = false;
  let valid = true;
  let validationError: string | null = null;
  let resolvedDir = childPath;

  try {
    assertOwnedByCurrentUid(childStat, childPath);
    resolvedDir = fs.realpathSync(childPath);
    const skillMdPath = path.join(resolvedDir, 'SKILL.md');
    const mdContent = readSkillMarkdownSafe(skillMdPath, true);
    const realMdPath = fs.realpathSync(skillMdPath);
    assertPathContained(resolvedDir, realMdPath);

    const fm = parseSkillFrontmatter(mdContent, dirEntryName);
    name = fm.name ?? dirEntryName;
    description = fm.description;

    const { templateFiles } = inspectNestedSkillTree(resolvedDir, {
      allowIntraRootSymlinkDirs: true,
    });
    hasTemplates = templateFiles.length > 0;
  } catch (err) {
    valid = false;
    if (err instanceof DaemonServiceError || err instanceof StateRootSecurityError) {
      validationError = err.message;
    } else if (err instanceof Error) {
      validationError = err.message;
    } else {
      validationError = String(err);
    }
  }

  const parsedName = SafeSkillNameSchema.safeParse(name);
  const parsedDirName = SafeSkillNameSchema.safeParse(dirEntryName);
  const safeNameCandidate = parsedName.success
    ? parsedName.data
    : parsedDirName.success
      ? parsedDirName.data
      : null;

  if (valid && safeNameCandidate === null) {
    valid = false;
    validationError = `Invalid skill name "${name}": must match SafeSkillNameSchema.`;
  }

  const existing =
    safeNameCandidate !== null ? deps.skillsRepo.findByName(safeNameCandidate) : null;

  return {
    name,
    safeNameCandidate,
    description,
    skillMdPath: path.join(resolvedDir, 'SKILL.md'),
    sourceDir: resolvedDir,
    rootLabel,
    hasTemplates,
    alreadyImported: existing !== null,
    conflictingSkillId: existing?.id ?? null,
    valid,
    validationError: valid ? null : (validationError ?? 'Invalid skill directory.'),
  };
}

function validateImportCandidate(
  deps: SkillLocalDiscoveryDeps,
  rawSourcePath: string,
  nameOverride: string | undefined,
  overwrite: boolean,
): ValidatedImportItem {
  try {
    assertValidPathInput(rawSourcePath, 'sourcePath');
  } catch (err) {
    if (err instanceof StateRootSecurityError) {
      throw mapSecurityErrorToClientError(err);
    }
    throw err;
  }

  const candidatePath = path.resolve(rawSourcePath);
  let sourceDir: string;
  if (path.basename(candidatePath) === 'SKILL.md') {
    try {
      const openedMd = openExistingRegularFileNoFollow(candidatePath);
      if (openedMd === null) {
        throw new DaemonServiceError(
          400,
          'MISSING_SKILL_MD',
          `Skill file SKILL.md does not exist: ${candidatePath}`,
        );
      }
      fs.closeSync(openedMd.fd);
    } catch (err) {
      if (err instanceof StateRootSecurityError) {
        throw mapSecurityErrorToClientError(err);
      }
      throw err;
    }
    sourceDir = path.dirname(candidatePath);
  } else {
    sourceDir = candidatePath;
  }

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(sourceDir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      throw new DaemonServiceError(
        400,
        'INVALID_SKILL',
        `Skill directory does not exist: ${sourceDir}`,
        { cause: err },
      );
    }
    throw err;
  }

  if (dirStat.isSymbolicLink()) {
    throw new DaemonServiceError(
      400,
      'SYMLINK_REJECTED',
      `Skill directory must not be a symlink: ${sourceDir}`,
    );
  }
  if (!dirStat.isDirectory()) {
    throw new DaemonServiceError(
      400,
      'NOT_A_DIRECTORY',
      `Skill path is not a directory: ${sourceDir}`,
    );
  }

  try {
    assertOwnedByCurrentUid(dirStat, sourceDir);
  } catch (err) {
    if (err instanceof StateRootSecurityError) {
      throw mapSecurityErrorToClientError(err);
    }
    throw err;
  }

  const realSourceDir = fs.realpathSync(sourceDir);
  const realStateDir =
    tryRealpathSync(deps.statePaths.stateDir) ?? path.resolve(deps.statePaths.stateDir);
  if (
    isSameOrContained(realStateDir, realSourceDir) ||
    isSameOrContained(realSourceDir, realStateDir)
  ) {
    throw new DaemonServiceError(
      400,
      'SKILL_PATH_ESCAPE',
      `Refusing to import skill from inside daemon stateDir: ${realSourceDir}`,
    );
  }

  const skillMdPath = path.join(realSourceDir, 'SKILL.md');
  let skillMdContent: string;
  try {
    skillMdContent = readSkillMarkdownSafe(skillMdPath, true);
    const realSkillMdPath = fs.realpathSync(skillMdPath);
    assertPathContained(realSourceDir, realSkillMdPath);
  } catch (err) {
    if (err instanceof StateRootSecurityError) {
      throw mapSecurityErrorToClientError(err);
    }
    throw err;
  }

  let entries: ScannedTreeEntry[];
  let templateFiles: string[];
  try {
    const inspected = inspectNestedSkillTree(realSourceDir, {
      allowIntraRootSymlinkDirs: false,
    });
    entries = inspected.entries;
    templateFiles = inspected.templateFiles;
  } catch (err) {
    if (err instanceof StateRootSecurityError) {
      throw mapSecurityErrorToClientError(err);
    }
    throw err;
  }

  const parsedFm = parseSkillFrontmatter(skillMdContent, path.basename(realSourceDir));
  const rawTargetName = nameOverride ?? parsedFm.name ?? path.basename(realSourceDir);
  const parsedTargetName = SafeSkillNameSchema.safeParse(rawTargetName);
  if (!parsedTargetName.success) {
    throw new DaemonServiceError(
      400,
      'INVALID_SKILL_NAME',
      `Invalid skill name "${rawTargetName}": must match SafeSkillNameSchema.`,
      { details: parsedTargetName.error.issues },
    );
  }

  const targetName = parsedTargetName.data;
  const existing = deps.skillsRepo.findByName(targetName);
  if (existing !== null && !overwrite) {
    throw new DaemonServiceError(
      409,
      'SKILL_ALREADY_EXISTS',
      `Skill "${targetName}" already exists.`,
    );
  }

  return {
    targetName,
    description: parsedFm.description,
    realSourceDir,
    hasTemplates: templateFiles.length > 0,
    entries,
    existing,
  };
}

function commitImportedSkill(
  deps: SkillLocalDiscoveryDeps,
  item: ValidatedImportItem,
  opts?: { readonly emitEvents?: boolean; readonly skipAutoSync?: boolean },
): Skill {
  const targetDir = resolveSkillDir(deps.statePaths, item.targetName);
  const targetMdPath = resolveSkillMdPath(deps.statePaths, item.targetName);
  const stagingDir = path.join(deps.statePaths.skillsDir, makeTempSubdirName('.import.tmp'));
  const backupDir = path.join(deps.statePaths.skillsDir, makeTempSubdirName('.import.bak'));
  assertPathContained(deps.statePaths.skillsDir, stagingDir);
  assertPathContained(deps.statePaths.skillsDir, backupDir);

  let stagingMoved = false;
  let backupMoved = false;

  try {
    ensurePrivateDirectory(stagingDir);
    for (const entry of item.entries) {
      const destPath = path.join(stagingDir, ...entry.relativeSegments);
      assertPathContained(stagingDir, destPath);
      if (entry.kind === 'dir') {
        ensurePrivateDirectory(destPath);
      } else if (entry.sourceFilePath !== undefined) {
        copyRegularFilePrivate(entry.sourceFilePath, destPath);
      }
    }

    let targetExists = false;
    try {
      const lst = fs.lstatSync(targetDir);
      if (lst.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing to overwrite symlink skill directory: ${targetDir}`,
          { targetPath: targetDir },
        );
      }
      targetExists = true;
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') {
        throw err;
      }
    }

    if (targetExists) {
      if (item.existing === null) {
        throw new DaemonServiceError(
          409,
          'SKILL_ALREADY_EXISTS',
          `Skill directory for "${item.targetName}" already exists on disk.`,
        );
      }
      fs.renameSync(targetDir, backupDir);
      backupMoved = true;
    }

    fs.renameSync(stagingDir, targetDir);
    stagingMoved = true;

    const timestamp = deps.now();
    let skill: Skill;
    try {
      if (item.existing !== null) {
        const updated = deps.skillsRepo.update(item.existing.id, {
          name: item.targetName,
          description: item.description,
          skillMdPath: targetMdPath,
          source: 'imported',
          originPath: item.realSourceDir,
          hasTemplates: item.hasTemplates,
          updatedAt: timestamp,
        });
        if (updated === null) {
          throw new DaemonServiceError(
            404,
            'SKILL_NOT_FOUND',
            `Skill "${item.existing.id}" disappeared during overwrite.`,
          );
        }
        skill = updated;
      } else {
        skill = deps.skillsRepo.create({
          id: EntityIdSchema.parse(deps.idGenerator()),
          name: item.targetName,
          description: item.description,
          skillMdPath: targetMdPath,
          source: 'imported',
          originPath: item.realSourceDir,
          hasTemplates: item.hasTemplates,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
    } catch (err) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of failed swap.
      }
      if (backupMoved) {
        try {
          fs.renameSync(backupDir, targetDir);
          backupMoved = false;
        } catch {
          // Best-effort restore of previous targetDir.
        }
      }
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'SKILL_ALREADY_EXISTS',
          `Skill "${item.targetName}" already exists.`,
          { cause: err },
        );
      }
      throw err;
    }

    if (backupMoved) {
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of backup dir after successful DB commit.
      }
    }

    if (opts?.emitEvents !== false) {
      deps.eventBus.publish({
        event_type: 'skill.imported',
        workspace_id: null,
        created_at: skill.updatedAt,
        payload: { skill },
      });
    }

    deps.onNotifyChanged(skill, opts?.skipAutoSync);
    return skill;
  } finally {
    if (!stagingMoved) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of staging directory.
      }
    }
  }
}

export function scanLocalSkillRoots(
  deps: SkillLocalDiscoveryDeps,
  rawInput?: unknown,
): ScanLocalSkillsResponse {
  const parsed = ScanLocalSkillsRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid scan local skills request.', {
      details: parsed.error.issues,
    });
  }

  const rawRoots =
    parsed.data?.roots ?? deps.defaultScanRoots ?? getDefaultSkillScanRoots(deps.userHomeDir);
  const rootsScanned: string[] = [];
  const seenRoots = new Set<string>();
  const candidates: DiscoveredLocalSkill[] = [];
  const realStateDir =
    tryRealpathSync(deps.statePaths.stateDir) ?? path.resolve(deps.statePaths.stateDir);

  for (const rawRoot of rawRoots) {
    try {
      assertValidPathInput(rawRoot, 'scanRoot');
    } catch (err) {
      if (err instanceof StateRootSecurityError) {
        throw mapSecurityErrorToClientError(err);
      }
      throw err;
    }

    const resolvedRoot = path.resolve(rawRoot);
    if (seenRoots.has(resolvedRoot)) {
      continue;
    }
    seenRoots.add(resolvedRoot);
    rootsScanned.push(resolvedRoot);

    let rootStat: fs.Stats;
    try {
      rootStat = fs.lstatSync(resolvedRoot);
    } catch {
      continue;
    }

    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      continue;
    }
    try {
      assertOwnedByCurrentUid(rootStat, resolvedRoot);
    } catch {
      continue;
    }

    const realRoot = tryRealpathSync(resolvedRoot);
    if (realRoot === null || isSameOrContained(realStateDir, realRoot)) {
      continue;
    }

    const rootLabel = formatRootLabel(resolvedRoot, deps.userHomeDir);
    let entries: fs.Dirent[];
    try {
      entries = fs
        .readdirSync(realRoot, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const childPath = path.join(realRoot, entry.name);
      let childStat: fs.Stats;
      try {
        childStat = fs.lstatSync(childPath);
      } catch {
        continue;
      }

      if (childStat.isSymbolicLink()) {
        const safeCandidate = SafeSkillNameSchema.safeParse(entry.name);
        const existing = safeCandidate.success
          ? deps.skillsRepo.findByName(safeCandidate.data)
          : null;
        candidates.push({
          name: entry.name,
          safeNameCandidate: safeCandidate.success ? safeCandidate.data : null,
          description: '',
          skillMdPath: path.join(childPath, 'SKILL.md'),
          sourceDir: childPath,
          rootLabel,
          hasTemplates: false,
          alreadyImported: existing !== null,
          conflictingSkillId: existing?.id ?? null,
          valid: false,
          validationError: `Skill directory must not be a symlink: ${childPath}`,
        });
        continue;
      }

      if (!childStat.isDirectory()) {
        continue;
      }

      candidates.push(inspectCandidateDirectory(deps, childPath, entry.name, rootLabel, childStat));
    }
  }

  return { rootsScanned, candidates };
}

export function importLocalSkillBatch(
  deps: SkillLocalDiscoveryDeps,
  rawInput: unknown,
  opts?: { readonly emitEvents?: boolean; readonly skipAutoSync?: boolean },
): ImportLocalSkillsResponse {
  const parsed = ImportLocalSkillsRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw mapZodIssuesToSkillError(parsed.error.issues, 'Invalid import local skills request.');
  }

  const validatedItems: ValidatedImportItem[] = [];
  const seenTargetNames = new Set<string>();

  for (const item of parsed.data.items) {
    const validated = validateImportCandidate(deps, item.sourcePath, item.name, item.overwrite);
    if (seenTargetNames.has(validated.targetName)) {
      throw new DaemonServiceError(
        409,
        'SKILL_ALREADY_EXISTS',
        `Duplicate target skill name "${validated.targetName}" in import batch.`,
      );
    }
    seenTargetNames.add(validated.targetName);
    validatedItems.push(validated);
  }

  ensureSkillsDirectoryHierarchy(deps.statePaths);
  const imported: Skill[] = [];

  for (const item of validatedItems) {
    const skill = commitImportedSkill(deps, item, opts);
    imported.push(skill);
  }

  return { imported };
}
