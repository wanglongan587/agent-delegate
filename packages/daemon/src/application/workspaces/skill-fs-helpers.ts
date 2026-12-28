import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getUtf8ByteLength,
  MAX_MEMORY_MARKDOWN_BYTES,
  type Skill,
  type SkillTemplateFile,
} from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  isPosixPlatform,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  type StatePaths,
  StateRootSecurityError,
  writeAllSync,
  writePrivateFileAtomic,
} from '../../config/index.js';
import { MAX_SKILL_SCAN_DEPTH, MAX_SKILL_SCAN_ENTRIES } from '../../ports/workspace-vcs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';

export interface ScannedTreeEntry {
  readonly relativeSegments: readonly string[];
  readonly kind: 'dir' | 'file';
  readonly sourceFilePath?: string;
}

export interface ValidatedImportItem {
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

export function ensureSkillsDirectoryHierarchy(statePaths: StatePaths): void {
  const stateParent = path.dirname(statePaths.stateDir);
  if (stateParent !== statePaths.stateDir) {
    fs.mkdirSync(stateParent, { recursive: true });
  }
  ensurePrivateDirectory(statePaths.stateDir);
  ensurePrivateDirectory(statePaths.skillsDir);
}

export function isStrictlyContained(parentDir: string, childPath: string): boolean {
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

export function isSameOrContained(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedParent === resolvedCandidate || isStrictlyContained(resolvedParent, resolvedCandidate)
  );
}

export function tryRealpathSync(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

export function mapSecurityErrorToClientError(err: StateRootSecurityError): DaemonServiceError {
  return new DaemonServiceError(400, err.code, err.message, {
    details: err.targetPath !== undefined ? { targetPath: err.targetPath } : undefined,
    cause: err,
  });
}

export function readSkillMarkdownSafe(skillMdPath: string, enforceMaxBytes = true): string {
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

export function inspectNestedSkillTree(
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

    const dirEntries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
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

export function validateTemplatesInput(templates: readonly SkillTemplateFile[]): void {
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

export function writeTemplatesInsideDir(
  skillDir: string,
  templates: readonly SkillTemplateFile[],
): void {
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

export function removeNonSkillMdEntries(skillDir: string): void {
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

export function removeManagedSkillDirectory(skillsRoot: string, skillDir: string): void {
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

export function copyRegularFilePrivate(sourcePath: string, destPath: string): void {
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

export function makeTempSubdirName(prefix: string): string {
  return `${prefix}.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
}

export function formatRootLabel(resolvedRoot: string, homeDir: string): string {
  const resolvedHome = path.resolve(homeDir);
  if (isStrictlyContained(resolvedHome, resolvedRoot)) {
    const rel = path.relative(resolvedHome, resolvedRoot).split(path.sep).join('/');
    return `~/${rel}`;
  }
  return resolvedRoot;
}

export function mapZodIssuesToSkillError(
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
