import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  type StatePaths,
  StateRootSecurityError,
} from '../config/index.js';
import {
  type MountedSkill,
  type OverlaySkillInput,
  SandboxError,
} from './types.js';

export const SAFE_SKILL_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MAX_SKILL_SCAN_DEPTH = 16;
export const MAX_SKILL_SCAN_ENTRIES = 1_000;

export interface MountSkillsOptions {
  readonly statePaths: StatePaths;
  readonly sandboxDir: string;
  readonly skillInputs?: readonly OverlaySkillInput[];
  readonly allowedSkillRoots?: readonly string[];
  readonly mirrorTargetDirs: readonly string[];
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

function unlinkFileClearReadOnlyOnWin32(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      fs.chmodSync(filePath, 0o600);
      fs.unlinkSync(filePath);
      return;
    }
    throw err;
  }
}

/**
 * Safely removes an overlay or sandbox directory without ever following or recursing into
 * NTFS Junctions (`win32`) or POSIX symlinks. Whenever `fs.lstatSync(entry).isSymbolicLink()`
 * is true (including NTFS Junctions on Windows), calls `fs.unlinkSync(entry)` directly so
 * source skill library directories and auth targets are never touched.
 * Returns `false` if `targetDir` does not exist.
 */
export function safeRemoveOverlayDir(targetDir: string): boolean {
  assertValidPathInput(targetDir, 'targetDir');
  const resolved = path.resolve(targetDir);

  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(resolved);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return false;
    }
    throw err;
  }

  if (rootStat.isSymbolicLink()) {
    fs.unlinkSync(resolved);
    return true;
  }
  if (!rootStat.isDirectory()) {
    unlinkFileClearReadOnlyOnWin32(resolved);
    return true;
  }

  const removeEntry = (entryPath: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(entryPath);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return;
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      // NTFS Junctions and POSIX symlinks: unlink immediately without recursing.
      fs.unlinkSync(entryPath);
      return;
    }

    if (st.isDirectory()) {
      const children = fs.readdirSync(entryPath);
      for (const child of children) {
        removeEntry(path.join(entryPath, child));
      }
      fs.rmdirSync(entryPath);
      return;
    }

    unlinkFileClearReadOnlyOnWin32(entryPath);
  };

  removeEntry(resolved);
  return true;
}

function validateNestedSkillTree(realSkillDir: string): void {
  let scannedEntries = 0;

  const walk = (currentDir: string, depth: number): void => {
    if (depth > MAX_SKILL_SCAN_DEPTH) {
      throw new SandboxError(
        'INVALID_SKILL',
        `Skill directory exceeds maximum nesting depth (${MAX_SKILL_SCAN_DEPTH}): ${realSkillDir}`,
        { targetPath: currentDir },
      );
    }

    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      scannedEntries += 1;
      if (scannedEntries > MAX_SKILL_SCAN_ENTRIES) {
        throw new SandboxError(
          'INVALID_SKILL',
          `Skill directory exceeds maximum file count (${MAX_SKILL_SCAN_ENTRIES}): ${realSkillDir}`,
          { targetPath: realSkillDir },
        );
      }

      const entryPath = path.join(currentDir, entry.name);

      if (entry.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(entryPath);
        } catch (err) {
          throw new SandboxError(
            'SKILL_PATH_ESCAPE',
            `Rejected dangling or cyclic symlink inside skill directory: ${entryPath}`,
            { targetPath: entryPath, cause: err },
          );
        }

        if (!isStrictlyContained(realSkillDir, realTarget)) {
          throw new SandboxError(
            'SKILL_PATH_ESCAPE',
            `Nested symlink inside skill directory escapes skill root: ${entryPath} -> ${realTarget}`,
            { targetPath: entryPath },
          );
        }

        const targetStat = fs.statSync(realTarget);
        assertOwnedByCurrentUid(targetStat, realTarget);
        if (!targetStat.isFile() && !targetStat.isDirectory()) {
          throw new StateRootSecurityError(
            'NOT_A_REGULAR_FILE',
            `Nested symlink target inside skill directory is not a regular file or directory: ${entryPath}`,
            { targetPath: entryPath },
          );
        }
        // Do not recurse into symlinked directories to prevent cycles; internal real dirs are visited directly.
        continue;
      }

      const st = fs.lstatSync(entryPath);
      assertOwnedByCurrentUid(st, entryPath);

      if (st.isDirectory()) {
        walk(entryPath, depth + 1);
      } else if (!st.isFile()) {
        throw new StateRootSecurityError(
          'NOT_A_REGULAR_FILE',
          `Skill directory contains special non-regular file (FIFO/socket/device): ${entryPath}`,
          { targetPath: entryPath },
        );
      }
    }
  };

  walk(realSkillDir, 0);
}

function validateSkillInput(
  input: OverlaySkillInput,
  statePaths: StatePaths,
  resolvedAllowedRoots: readonly string[] | undefined,
): { name: string; realSourceDir: string; skillMdPath: string } {
  const rawPath = typeof input === 'string' ? input : input.sourcePath;
  const explicitName = typeof input === 'string' ? undefined : input.name;

  assertValidPathInput(rawPath, 'skillPath');
  const candidatePath = path.resolve(rawPath);

  let skillDir: string;
  if (path.basename(candidatePath) === 'SKILL.md') {
    const openedSkillMd = openExistingRegularFileNoFollow(candidatePath);
    if (openedSkillMd === null) {
      throw new SandboxError(
        'MISSING_SKILL_MD',
        `Skill file SKILL.md does not exist: ${candidatePath}`,
        { targetPath: candidatePath },
      );
    }
    fs.closeSync(openedSkillMd.fd);
    skillDir = path.dirname(candidatePath);
  } else {
    skillDir = candidatePath;
  }

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(skillDir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      throw new SandboxError(
        'INVALID_SKILL',
        `Skill directory does not exist: ${skillDir}`,
        { targetPath: skillDir, cause: err },
      );
    }
    throw err;
  }

  if (dirStat.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Skill directory must not be a symlink: ${skillDir}`,
      { targetPath: skillDir },
    );
  }
  if (!dirStat.isDirectory()) {
    throw new StateRootSecurityError(
      'NOT_A_DIRECTORY',
      `Skill path is not a directory: ${skillDir}`,
      { targetPath: skillDir },
    );
  }
  assertOwnedByCurrentUid(dirStat, skillDir);

  const realSkillDir = fs.realpathSync(skillDir);

  // Enforce explicit allowedSkillRoots if provided (fail-closed when empty).
  if (resolvedAllowedRoots !== undefined) {
    const allowed = resolvedAllowedRoots.some((root) => isStrictlyContained(root, realSkillDir));
    if (!allowed) {
      throw new SandboxError(
        'SKILL_PATH_ESCAPE',
        `Skill directory "${realSkillDir}" is outside allowedSkillRoots.`,
        { targetPath: realSkillDir },
      );
    }
  }

  // Even when allowedSkillRoots is omitted, block intermediate symlink escapes out of statePaths.skillsDir.
  if (isStrictlyContained(statePaths.skillsDir, skillDir)) {
    const realSkillsRoot = tryRealpathSync(statePaths.skillsDir);
    if (realSkillsRoot === null || !isStrictlyContained(realSkillsRoot, realSkillDir)) {
      throw new SandboxError(
        'SKILL_PATH_ESCAPE',
        `Skill directory escapes managed skills root via intermediate symlink: ${skillDir} -> ${realSkillDir}`,
        { targetPath: skillDir },
      );
    }
  }

  // Defense-in-depth: never allow mounting stateDir, sandboxesDir, or sessionsDir (or an ancestor) as a skill.
  const realStateDir = tryRealpathSync(statePaths.stateDir) ?? path.resolve(statePaths.stateDir);
  const realSandboxesDir =
    tryRealpathSync(statePaths.sandboxesDir) ?? path.resolve(statePaths.sandboxesDir);
  const realSessionsDir =
    tryRealpathSync(statePaths.sessionsDir) ?? path.resolve(statePaths.sessionsDir);
  if (
    isSameOrContained(realSkillDir, realStateDir) ||
    isSameOrContained(realSkillDir, realSandboxesDir) ||
    isSameOrContained(realSandboxesDir, realSkillDir) ||
    isSameOrContained(realSkillDir, realSessionsDir) ||
    isSameOrContained(realSessionsDir, realSkillDir)
  ) {
    throw new SandboxError(
      'SKILL_PATH_ESCAPE',
      `Refusing to mount state root or session overlay directory as a skill: ${realSkillDir}`,
      { targetPath: realSkillDir },
    );
  }

  // Validate SKILL.md inside realSkillDir.
  const skillMdPath = path.join(realSkillDir, 'SKILL.md');
  const openedMd = openExistingRegularFileNoFollow(skillMdPath);
  if (openedMd === null) {
    throw new SandboxError(
      'MISSING_SKILL_MD',
      `Skill directory is missing regular file SKILL.md: ${realSkillDir}`,
      { targetPath: skillMdPath },
    );
  }
  try {
    const realSkillMdPath = fs.realpathSync(skillMdPath);
    assertPathContained(realSkillDir, realSkillMdPath);
  } finally {
    fs.closeSync(openedMd.fd);
  }

  // Scan nested files/subdirectories for symlink escapes or special files.
  validateNestedSkillTree(realSkillDir);

  // Validate safe skill name.
  const skillName = explicitName !== undefined ? explicitName : path.basename(realSkillDir);
  if (
    typeof skillName !== 'string' ||
    !SAFE_SKILL_NAME_REGEX.test(skillName) ||
    skillName.includes('..')
  ) {
    throw new SandboxError(
      'INVALID_SKILL_NAME',
      `Invalid skill name "${String(skillName)}": must match ${SAFE_SKILL_NAME_REGEX.source} without "..".`,
      { targetPath: realSkillDir },
    );
  }

  return {
    name: skillName,
    realSourceDir: realSkillDir,
    skillMdPath,
  };
}

/**
 * Atomically mirrors validated skill directories into `targetDir` using NTFS Junctions
 * (`'junction'`) on `win32` and directory symlinks (`'dir'`) on POSIX, removing stale mounts.
 */
export function syncSkillDirectoryMirrors(
  targetDir: string,
  skills: readonly { readonly name: string; readonly realSourceDir: string }[],
): void {
  const desiredNames = new Set(skills.map((s) => s.name));

  // 1. Remove stale symlinks/junctions no longer in desired set; reject non-symlink entries.
  const existingEntries = fs.readdirSync(targetDir);
  for (const existingName of existingEntries) {
    if (desiredNames.has(existingName)) {
      continue;
    }
    const existingPath = path.join(targetDir, existingName);
    assertPathContained(targetDir, existingPath);
    const lst = fs.lstatSync(existingPath);
    if (!lst.isSymbolicLink()) {
      throw new SandboxError(
        'SANDBOX_CORRUPTED',
        `Unexpected non-symlink entry inside overlay skills directory: ${existingPath}`,
        { targetPath: existingPath },
      );
    }
    fs.unlinkSync(existingPath);
  }

  // 2. Atomically create/replace junctions (win32) or dir symlinks (POSIX) for all desired skills.
  for (const skill of skills) {
    const linkPath = path.join(targetDir, skill.name);
    assertPathContained(targetDir, linkPath);

    let existingStat: fs.Stats | null = null;
    try {
      existingStat = fs.lstatSync(linkPath);
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') {
        throw err;
      }
    }

    if (existingStat !== null) {
      if (!existingStat.isSymbolicLink()) {
        throw new SandboxError(
          'SANDBOX_CORRUPTED',
          `Refusing to overwrite non-symlink entry at skill mount target: ${linkPath}`,
          { targetPath: linkPath },
        );
      }
      if (path.resolve(fs.readlinkSync(linkPath)) === path.resolve(skill.realSourceDir)) {
        continue;
      }
    }

    const tmpName = `.link.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
    const tmpLink = path.join(targetDir, tmpName);
    try {
      if (process.platform === 'win32') {
        fs.symlinkSync(skill.realSourceDir, tmpLink, 'junction');
        if (existingStat !== null) {
          fs.unlinkSync(linkPath);
        }
      } else {
        fs.symlinkSync(skill.realSourceDir, tmpLink, 'dir');
      }
      fs.renameSync(tmpLink, linkPath);
    } catch (err) {
      try {
        fs.unlinkSync(tmpLink);
      } catch {
        // Ignore temp cleanup failure.
      }
      throw err;
    }
  }
}

/**
 * Validates all requested `SKILL.md` directories and atomically mirrors junctions/symlinks into
 * all adapter skill directories inside the overlay, cleaning up any stale skill mounts.
 */
export function mountSkills(options: MountSkillsOptions): readonly MountedSkill[] {
  const inputs = options.skillInputs ?? [];

  let resolvedAllowedRoots: string[] | undefined;
  if (options.allowedSkillRoots !== undefined) {
    resolvedAllowedRoots = [];
    for (const root of options.allowedSkillRoots) {
      assertValidPathInput(root, 'allowedSkillRoot');
      const realRoot = tryRealpathSync(path.resolve(root));
      if (realRoot !== null) {
        resolvedAllowedRoots.push(realRoot);
      }
    }
  }

  const validated: { name: string; realSourceDir: string; skillMdPath: string }[] = [];
  const seenNames = new Set<string>();

  for (const input of inputs) {
    const skill = validateSkillInput(input, options.statePaths, resolvedAllowedRoots);
    if (seenNames.has(skill.name)) {
      throw new SandboxError(
        'DUPLICATE_SKILL_NAME',
        `Duplicate skill name "${skill.name}" in overlay mount specification.`,
        { targetPath: skill.realSourceDir },
      );
    }
    seenNames.add(skill.name);
    validated.push(skill);
  }

  for (const targetDir of options.mirrorTargetDirs) {
    syncSkillDirectoryMirrors(targetDir, validated);
  }

  const canonicalSkillsDir = path.join(options.sandboxDir, 'skills');
  return validated.map((skill) => {
    const sandboxSkillDir = path.join(canonicalSkillsDir, skill.name);
    return {
      name: skill.name,
      sourceDir: skill.realSourceDir,
      skillMdPath: skill.skillMdPath,
      sandboxSkillDir,
      sandboxSkillMdPath: path.join(sandboxSkillDir, 'SKILL.md'),
    };
  });
}
