import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CreateSkillRequestSchema,
  type DiscoveredLocalSkill,
  EntityIdSchema,
  getUtf8ByteLength,
  ImportLocalSkillsRequestSchema,
  type ImportLocalSkillsResponse,
  MAX_MEMORY_MARKDOWN_BYTES,
  SafeSkillNameSchema,
  ScanLocalSkillsRequestSchema,
  type ScanLocalSkillsResponse,
  type Skill,
  type SkillDetail,
  SkillDetailSchema,
  type SkillSource,
  type SkillTemplateFile,
  UpdateSkillRequestSchema,
} from '@agent-delegate/contracts';
import type { EventBus } from '../bus/event-bus.js';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  ensurePrivateDirectory,
  getErrnoCode,
  isPosixPlatform,
  openExistingRegularFileNoFollow,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  resolveSkillDir,
  resolveSkillMdPath,
  type StatePaths,
  StateRootSecurityError,
  writeAllSync,
  writePrivateFileAtomic,
} from '../config/index.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import { MAX_SKILL_SCAN_DEPTH, MAX_SKILL_SCAN_ENTRIES } from '../overlay/skill-mounter.js';
import { DaemonServiceError, isSqliteUniqueError } from './service-errors.js';
import {
  formatSkillMarkdown,
  parseSkillFrontmatter,
  updateSkillFrontmatterMetadata,
} from './skill-frontmatter.js';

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

interface ScannedTreeEntry {
  readonly relativeSegments: readonly string[];
  readonly kind: 'dir' | 'file';
  readonly sourceFilePath?: string;
}

interface ValidatedImportItem {
  readonly targetName: string;
  readonly description: string;
  readonly realSourceDir: string;
  readonly hasTemplates: boolean;
  readonly entries: readonly ScannedTreeEntry[];
  readonly existing: Skill | null;
}

/**
 * Returns the canonical local skill discovery directories under `homeDir`:
 * `.claude/skills`, `.agents/skills`, `.codex/skills`, `.opencode/skills`,
 * `.config/opencode/skills`, and `.pi/agent/skills`.
 */
export function getDefaultSkillScanRoots(homeDir: string = os.homedir()): readonly string[] {
  return [
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, '.opencode', 'skills'),
    path.join(homeDir, '.config', 'opencode', 'skills'),
    path.join(homeDir, '.pi', 'agent', 'skills'),
  ];
}

function ensureSkillsDirectoryHierarchy(statePaths: StatePaths): void {
  const stateParent = path.dirname(statePaths.stateDir);
  if (stateParent !== statePaths.stateDir) {
    fs.mkdirSync(stateParent, { recursive: true });
  }
  ensurePrivateDirectory(statePaths.stateDir);
  ensurePrivateDirectory(statePaths.skillsDir);
}

function isStrictlyContained(parentDir: string, childPath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedParent, resolvedChild);
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function isSameOrContained(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedParent === resolvedCandidate || isStrictlyContained(resolvedParent, resolvedCandidate);
}

function tryRealpathSync(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function mapSecurityErrorToClientError(err: StateRootSecurityError): DaemonServiceError {
  return new DaemonServiceError(400, err.code, err.message, {
    details: err.targetPath !== undefined ? { targetPath: err.targetPath } : undefined,
    cause: err,
  });
}

function readSkillMarkdownSafe(skillMdPath: string, enforceMaxBytes = true): string {
  const opened = openExistingRegularFileNoFollow(skillMdPath);
  if (opened === null) {
    throw new DaemonServiceError(
      400,
      'MISSING_SKILL_MD',
      `Skill file SKILL.md does not exist: ${skillMdPath}`,
    );
  }
  try {
    const stat = fs.fstatSync(opened.fd);
    if (enforceMaxBytes && stat.size > MAX_MEMORY_MARKDOWN_BYTES) {
      throw new DaemonServiceError(
        400,
        'MEMORY_TOO_LARGE',
        `SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes): ${skillMdPath}`,
        { details: { maxBytes: MAX_MEMORY_MARKDOWN_BYTES, actualBytes: stat.size } },
      );
    }
    const content = readFileFromFdUtf8(opened.fd);
    if (enforceMaxBytes) {
      const byteLength = getUtf8ByteLength(content);
      if (byteLength > MAX_MEMORY_MARKDOWN_BYTES) {
        throw new DaemonServiceError(
          400,
          'MEMORY_TOO_LARGE',
          `SKILL.md exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes): ${skillMdPath}`,
          { details: { maxBytes: MAX_MEMORY_MARKDOWN_BYTES, actualBytes: byteLength } },
        );
      }
    }
    return content;
  } finally {
    fs.closeSync(opened.fd);
  }
}

function inspectNestedSkillTree(
  realSkillDir: string,
  options?: { readonly allowIntraRootSymlinkDirs?: boolean },
): { readonly entries: ScannedTreeEntry[]; readonly templateFiles: string[] } {
  let scannedEntries = 0;
  const entries: ScannedTreeEntry[] = [];
  const templateFiles: string[] = [];

  const walk = (currentDir: string, relPrefix: readonly string[], depth: number): void => {
    if (depth > MAX_SKILL_SCAN_DEPTH) {
      throw new DaemonServiceError(
        400,
        'INVALID_SKILL',
        `Skill directory exceeds maximum nesting depth (${MAX_SKILL_SCAN_DEPTH}): ${realSkillDir}`,
      );
    }

    const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of dirEntries) {
      scannedEntries += 1;
      if (scannedEntries > MAX_SKILL_SCAN_ENTRIES) {
        throw new DaemonServiceError(
          400,
          'INVALID_SKILL',
          `Skill directory exceeds maximum entry count (${MAX_SKILL_SCAN_ENTRIES}): ${realSkillDir}`,
        );
      }

      const entryPath = path.join(currentDir, entry.name);
      const relSegments = [...relPrefix, entry.name];

      if (entry.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(entryPath);
        } catch (err) {
          throw new DaemonServiceError(
            400,
            'SKILL_PATH_ESCAPE',
            `Rejected dangling or cyclic symlink inside skill directory: ${entryPath}`,
            { cause: err },
          );
        }

        if (!isStrictlyContained(realSkillDir, realTarget)) {
          throw new DaemonServiceError(
            400,
            'SKILL_PATH_ESCAPE',
            `Nested symlink inside skill directory escapes skill root: ${entryPath} -> ${realTarget}`,
          );
        }

        const targetStat = fs.statSync(realTarget);
        assertOwnedByCurrentUid(targetStat, realTarget);
        if (targetStat.isFile()) {
          entries.push({
            relativeSegments: relSegments,
            kind: 'file',
            sourceFilePath: realTarget,
          });
          const posixRel = relSegments.join('/');
          if (posixRel !== 'SKILL.md') {
            templateFiles.push(posixRel);
          }
          continue;
        }
        if (targetStat.isDirectory() && options?.allowIntraRootSymlinkDirs) {
          continue;
        }
        throw new DaemonServiceError(
          400,
          'NOT_A_REGULAR_FILE',
          `Nested symlink inside skill directory must target a regular file: ${entryPath}`,
        );
      }

      const st = fs.lstatSync(entryPath);
      assertOwnedByCurrentUid(st, entryPath);

      if (st.isDirectory()) {
        entries.push({ relativeSegments: relSegments, kind: 'dir' });
        walk(entryPath, relSegments, depth + 1);
      } else if (st.isFile()) {
        entries.push({
          relativeSegments: relSegments,
          kind: 'file',
          sourceFilePath: entryPath,
        });
        const posixRel = relSegments.join('/');
        if (posixRel !== 'SKILL.md') {
          templateFiles.push(posixRel);
        }
      } else {
        throw new DaemonServiceError(
          400,
          'NOT_A_REGULAR_FILE',
          `Skill directory contains special non-regular file (FIFO/socket/device): ${entryPath}`,
        );
      }
    }
  };

  walk(realSkillDir, [], 0);
  templateFiles.sort();
  return { entries, templateFiles };
}

function validateTemplatesInput(templates: readonly SkillTemplateFile[]): void {
  if (templates.length + 1 > MAX_SKILL_SCAN_ENTRIES) {
    throw new DaemonServiceError(
      400,
      'INVALID_BODY',
      `Template file count exceeds maximum (${MAX_SKILL_SCAN_ENTRIES - 1}).`,
    );
  }
  const seen = new Set<string>();
  for (const tpl of templates) {
    if (tpl.relativePath.toLowerCase() === 'skill.md') {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        'Template relativePath cannot overwrite SKILL.md.',
      );
    }
    const depth = tpl.relativePath.split('/').length - 1;
    if (depth > MAX_SKILL_SCAN_DEPTH) {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        `Template path "${tpl.relativePath}" exceeds maximum nesting depth (${MAX_SKILL_SCAN_DEPTH}).`,
      );
    }
    if (seen.has(tpl.relativePath)) {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        `Duplicate template relativePath "${tpl.relativePath}".`,
      );
    }
    seen.add(tpl.relativePath);
    const bytes = getUtf8ByteLength(tpl.content);
    if (bytes > MAX_MEMORY_MARKDOWN_BYTES) {
      throw new DaemonServiceError(
        400,
        'MEMORY_TOO_LARGE',
        `Template "${tpl.relativePath}" exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
      );
    }
  }
}

function writeTemplatesInsideDir(skillDir: string, templates: readonly SkillTemplateFile[]): void {
  for (const tpl of templates) {
    const segments = tpl.relativePath.split('/');
    let current = skillDir;
    for (let i = 0; i < segments.length - 1; i += 1) {
      current = path.join(current, segments[i]!);
      assertPathContained(skillDir, current);
      ensurePrivateDirectory(current);
    }
    const filePath = path.join(skillDir, ...segments);
    assertPathContained(skillDir, filePath);
    writePrivateFileAtomic(filePath, tpl.content, { mode: PRIVATE_FILE_MODE });
  }
}

function removeNonSkillMdEntries(skillDir: string): void {
  const realSkillDir = fs.realpathSync(skillDir);
  const children = fs.readdirSync(realSkillDir);
  for (const child of children) {
    if (child === 'SKILL.md') {
      continue;
    }
    const childPath = path.join(realSkillDir, child);
    assertPathContained(realSkillDir, childPath);
    const lst = fs.lstatSync(childPath);
    if (lst.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink inside managed skill directory: ${childPath}`,
        { targetPath: childPath },
      );
    }
    assertOwnedByCurrentUid(lst, childPath);
    fs.rmSync(childPath, { recursive: true, force: true });
  }
}

function removeManagedSkillDirectory(skillsRoot: string, skillDir: string): void {
  assertPathContained(skillsRoot, skillDir);

  let rootStat: fs.Stats | null = null;
  try {
    rootStat = fs.lstatSync(skillsRoot);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }
  if (rootStat !== null) {
    if (rootStat.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink skills root directory: ${skillsRoot}`,
        { targetPath: skillsRoot },
      );
    }
    if (!rootStat.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected skills root directory: ${skillsRoot}`,
        { targetPath: skillsRoot },
      );
    }
  }

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(skillDir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return;
    }
    throw err;
  }
  if (dirStat.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing to remove symlink skill directory: ${skillDir}`,
      { targetPath: skillDir },
    );
  }
  if (!dirStat.isDirectory()) {
    throw new StateRootSecurityError(
      'NOT_A_DIRECTORY',
      `Refusing to remove non-directory skill path: ${skillDir}`,
      { targetPath: skillDir },
    );
  }
  assertOwnedByCurrentUid(dirStat, skillDir);

  const realRoot = fs.realpathSync(skillsRoot);
  const realDir = fs.realpathSync(skillDir);
  assertPathContained(realRoot, realDir);
  fs.rmSync(skillDir, { recursive: true, force: true });
}

function copyRegularFilePrivate(sourcePath: string, destPath: string): void {
  const opened = openExistingRegularFileNoFollow(sourcePath);
  if (opened === null) {
    throw new DaemonServiceError(
      400,
      'INVALID_SKILL',
      `Skill source file disappeared during import: ${sourcePath}`,
    );
  }
  let data: Buffer;
  try {
    const stat = fs.fstatSync(opened.fd);
    if (stat.size > 16 * 1024 * 1024) {
      throw new DaemonServiceError(
        400,
        'INVALID_SKILL',
        `Skill asset file exceeds 16 MiB limit: ${sourcePath}`,
      );
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(8192);
    for (;;) {
      const n = fs.readSync(opened.fd, scratch, 0, scratch.length, null);
      if (n === 0) {
        break;
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    data = Buffer.concat(chunks);
  } finally {
    fs.closeSync(opened.fd);
  }

  const createFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const destFd = fs.openSync(destPath, createFlags, PRIVATE_FILE_MODE);
  try {
    if (isPosixPlatform()) {
      fs.fchmodSync(destFd, PRIVATE_FILE_MODE);
    }
    writeAllSync(destFd, data);
    fs.fsyncSync(destFd);
  } finally {
    fs.closeSync(destFd);
  }
}

function makeTempSubdirName(prefix: string): string {
  return `${prefix}.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
}

function formatRootLabel(resolvedRoot: string, homeDir: string): string {
  const resolvedHome = path.resolve(homeDir);
  if (isStrictlyContained(resolvedHome, resolvedRoot)) {
    const rel = path.relative(resolvedHome, resolvedRoot).split(path.sep).join('/');
    return `~/${rel}`;
  }
  return resolvedRoot;
}

function mapZodIssuesToSkillError(
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[],
  fallbackMessage: string,
): DaemonServiceError {
  const isNameOnly = issues.length > 0 && issues.every((i) => i.path[0] === 'name');
  return new DaemonServiceError(
    400,
    isNameOnly ? 'INVALID_SKILL_NAME' : 'INVALID_BODY',
    fallbackMessage,
    { details: issues },
  );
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
    this.idGenerator = options.idGenerator ?? (() => `skill_${randomUUIDFallback()}`);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  setLifecycleHooks(hooks: SkillServiceLifecycleHooks): void {
    this.onSkillChanged = hooks.onSkillChanged;
    this.onBeforeDeleteSkill = hooks.onBeforeDeleteSkill;
  }

  private notifySkillChanged(skill: Skill, opts?: MutateSkillServiceOptions): void {
    if (opts?.skipAutoSync !== true && this.onSkillChanged !== undefined && skill.enabled !== false) {
      this.onSkillChanged(skill);
    }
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

      this.notifySkillChanged(skill, opts);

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
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected skill directory: ${oldDir}`,
        { targetPath: oldDir },
      );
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

      this.notifySkillChanged(updated, opts);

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
    const parsed = ScanLocalSkillsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid scan local skills request.', {
        details: parsed.error.issues,
      });
    }

    const rawRoots =
      parsed.data?.roots ?? this.defaultScanRoots ?? getDefaultSkillScanRoots(this.userHomeDir);
    const rootsScanned: string[] = [];
    const seenRoots = new Set<string>();
    const candidates: DiscoveredLocalSkill[] = [];
    const realStateDir =
      tryRealpathSync(this.statePaths.stateDir) ?? path.resolve(this.statePaths.stateDir);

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
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          continue;
        }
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

      const rootLabel = formatRootLabel(resolvedRoot, this.userHomeDir);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(realRoot, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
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
            ? this.skillsRepo.findByName(safeCandidate.data)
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

        candidates.push(this.inspectCandidateDirectory(childPath, entry.name, rootLabel, childStat));
      }
    }

    return { rootsScanned, candidates };
  }

  importLocalSkills(
    rawInput: unknown,
    opts?: MutateSkillServiceOptions,
  ): ImportLocalSkillsResponse {
    const parsed = ImportLocalSkillsRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw mapZodIssuesToSkillError(parsed.error.issues, 'Invalid import local skills request.');
    }

    // Phase 1: Validate every item strictly BEFORE mutating disk or SQLite.
    const validatedItems: ValidatedImportItem[] = [];
    const seenTargetNames = new Set<string>();

    for (const item of parsed.data.items) {
      const validated = this.validateImportCandidate(item.sourcePath, item.name, item.overwrite);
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

    // Phase 2: Atomic deep-copy + DB upsert per validated skill.
    ensureSkillsDirectoryHierarchy(this.statePaths);
    const imported: Skill[] = [];

    for (const item of validatedItems) {
      const skill = this.commitImportedSkill(item, opts);
      imported.push(skill);
    }

    return { imported };
  }

  private inspectCandidateDirectory(
    childPath: string,
    dirEntryName: string,
    rootLabel: string,
    childStat: fs.Stats,
  ): DiscoveredLocalSkill {
    const expectedSkillMdPath = path.join(childPath, 'SKILL.md');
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
      safeNameCandidate !== null ? this.skillsRepo.findByName(safeNameCandidate) : null;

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

  private validateImportCandidate(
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
      tryRealpathSync(this.statePaths.stateDir) ?? path.resolve(this.statePaths.stateDir);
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
    const existing = this.skillsRepo.findByName(targetName);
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

  private commitImportedSkill(
    item: ValidatedImportItem,
    opts?: MutateSkillServiceOptions,
  ): Skill {
    const targetDir = resolveSkillDir(this.statePaths, item.targetName);
    const targetMdPath = resolveSkillMdPath(this.statePaths, item.targetName);
    const stagingDir = path.join(this.statePaths.skillsDir, makeTempSubdirName('.import.tmp'));
    const backupDir = path.join(this.statePaths.skillsDir, makeTempSubdirName('.import.bak'));
    assertPathContained(this.statePaths.skillsDir, stagingDir);
    assertPathContained(this.statePaths.skillsDir, backupDir);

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

      const timestamp = this.now();
      let skill: Skill;
      try {
        if (item.existing !== null) {
          const updated = this.skillsRepo.update(item.existing.id, {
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
          skill = this.skillsRepo.create({
            id: EntityIdSchema.parse(this.idGenerator()),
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
        this.eventBus.publish({
          event_type: 'skill.imported',
          workspace_id: null,
          created_at: skill.updatedAt,
          payload: { skill },
        });
      }

      this.notifySkillChanged(skill, opts);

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
}

function randomUUIDFallback(): string {
  return crypto.randomUUID();
}
