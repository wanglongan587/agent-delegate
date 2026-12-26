import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdapterId } from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  ensurePrivateDirectory,
  getErrnoCode,
  isPosixPlatform,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
} from '../../config/index.js';
import { syncSkillDirectoryMirrors } from './skill-mounter.js';
import {
  type ClaudeConfigOverlayResult,
  type MountedSkill,
  SandboxError,
} from './types.js';

export const CLAUDE_CONFIG_DIR_NAME = 'claude-config';
export const CLAUDE_AUTH_FILE_NAMES = [
  '.credentials.json',
  'credentials.json',
  'settings.json',
] as const;

export interface BuildClaudeConfigOverlayOptions {
  readonly overlayDir: string;
  readonly adapterId?: AdapterId;
  readonly userHomeDir?: string;
  readonly mountedSkills?: readonly MountedSkill[];
}

function removeStaleDestIfPresent(destPath: string): void {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(destPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (lst.isSymbolicLink()) {
    fs.unlinkSync(destPath);
    return;
  }
  if (lst.isFile()) {
    if (process.platform === 'win32') {
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {
        // Best-effort clear read-only attribute before unlink on Windows.
      }
    }
    fs.unlinkSync(destPath);
    return;
  }

  throw new SandboxError(
    'SANDBOX_CORRUPTED',
    `Refusing to overwrite non-file entry at claude-config destination: ${destPath}`,
    { targetPath: destPath },
  );
}

function hydrateClaudeFile(sourcePath: string, destPath: string): void {
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(destPath);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }

  if (existing !== null) {
    if (existing.isDirectory() && !existing.isSymbolicLink()) {
      throw new SandboxError(
        'SANDBOX_CORRUPTED',
        `Refusing to overwrite directory at claude-config destination: ${destPath}`,
        { targetPath: destPath },
      );
    }
    if (existing.isFile() && process.platform === 'win32') {
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {
        // Best-effort clear read-only attribute before replace on Windows.
      }
    }
  }

  const destDir = path.dirname(destPath);
  const tmpName = `.claude.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  const tmpPath = path.join(destDir, tmpName);

  try {
    let hydrated = false;

    // 1. Try zero-copy hardlink first (works without elevation on same volume).
    try {
      fs.linkSync(sourcePath, tmpPath);
      hydrated = true;
    } catch (linkErr) {
      const code = getErrnoCode(linkErr);
      if (
        code !== 'EPERM' &&
        code !== 'EXDEV' &&
        code !== 'ENOTSUP' &&
        code !== 'ENOSYS' &&
        code !== 'EACCES'
      ) {
        throw linkErr;
      }
    }

    // 2. Try symlink fallback (e.g. cross-volume EXDEV on POSIX or Developer Mode Windows).
    if (!hydrated) {
      try {
        fs.symlinkSync(sourcePath, tmpPath);
        hydrated = true;
      } catch (symErr) {
        const code = getErrnoCode(symErr);
        if (
          code !== 'EPERM' &&
          code !== 'EXDEV' &&
          code !== 'ENOTSUP' &&
          code !== 'ENOSYS'
        ) {
          throw symErr;
        }
      }
    }

    // 3. Fall back to private copy (mode 0o600) on EPERM / EXDEV.
    if (!hydrated) {
      fs.copyFileSync(sourcePath, tmpPath);
      if (isPosixPlatform()) {
        fs.chmodSync(tmpPath, PRIVATE_FILE_MODE);
      } else {
        try {
          fs.chmodSync(tmpPath, PRIVATE_FILE_MODE);
        } catch {
          // Best-effort on Windows NTFS.
        }
      }
    }

    if (process.platform === 'win32' && existing !== null) {
      try {
        fs.unlinkSync(destPath);
      } catch {
        // Ignore if already absent.
      }
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

/**
 * Builds `<overlayDir>/claude-config/` (`0o700` on POSIX), hydrates `.credentials.json`,
 * `credentials.json`, and `settings.json` from `<userHomeDir>/.claude` via `lstatSync`
 * (rejecting symlinks and non-regular files), and mounts validated skill directories into
 * `<overlayDir>/claude-config/skills/<skillName>` using NTFS Junctions on `win32` and
 * `'dir'` symlinks on POSIX.
 *
 * Credential contents are never read, logged, or copied into child environment variables.
 */
export function buildClaudeConfigOverlay(
  options: BuildClaudeConfigOverlayOptions,
): ClaudeConfigOverlayResult {
  const resolvedOverlay = path.resolve(assertValidPathInput(options.overlayDir, 'overlayDir'));
  const rawHome = options.userHomeDir ?? os.homedir();
  const resolvedHome = path.resolve(assertValidPathInput(rawHome, 'userHomeDir'));

  const claudeConfigDir = path.join(resolvedOverlay, CLAUDE_CONFIG_DIR_NAME);
  const skillsDir = path.join(claudeConfigDir, 'skills');
  assertPathContained(resolvedOverlay, claudeConfigDir);
  assertPathContained(claudeConfigDir, skillsDir);

  ensurePrivateDirectory(claudeConfigDir);
  ensurePrivateDirectory(skillsDir);

  const hydratedAuthFiles: string[] = [];
  const skippedAuthFiles: string[] = [];

  // Hydrate auth/settings files only for claude-code (or unspecified adapterId).
  if (options.adapterId === undefined || options.adapterId === 'claude-code') {
    const claudeHomeDir = path.join(resolvedHome, '.claude');
    assertPathContained(resolvedHome, claudeHomeDir);

    let homeDirMissing = false;
    try {
      const dirStat = fs.lstatSync(claudeHomeDir);
      if (dirStat.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing to traverse symlinked Claude config directory: ${claudeHomeDir}`,
          { targetPath: claudeHomeDir },
        );
      }
      if (!dirStat.isDirectory()) {
        throw new StateRootSecurityError(
          'NOT_A_DIRECTORY',
          `Expected Claude config directory to be a real directory: ${claudeHomeDir}`,
          { targetPath: claudeHomeDir },
        );
      }
      assertOwnedByCurrentUid(dirStat, claudeHomeDir);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        homeDirMissing = true;
      } else {
        throw err;
      }
    }

    for (const fileName of CLAUDE_AUTH_FILE_NAMES) {
      const destPath = path.join(claudeConfigDir, fileName);
      assertPathContained(claudeConfigDir, destPath);

      if (homeDirMissing) {
        removeStaleDestIfPresent(destPath);
        skippedAuthFiles.push(fileName);
        continue;
      }

      const sourcePath = path.join(claudeHomeDir, fileName);
      assertPathContained(claudeHomeDir, sourcePath);

      let srcStat: fs.Stats;
      try {
        srcStat = fs.lstatSync(sourcePath);
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          removeStaleDestIfPresent(destPath);
          skippedAuthFiles.push(fileName);
          continue;
        }
        throw err;
      }

      if (srcStat.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing symlinked Claude credential/config file: ${sourcePath}`,
          { targetPath: sourcePath },
        );
      }
      if (!srcStat.isFile()) {
        throw new StateRootSecurityError(
          'NOT_A_REGULAR_FILE',
          `Refusing non-regular Claude credential/config file: ${sourcePath}`,
          { targetPath: sourcePath },
        );
      }
      assertOwnedByCurrentUid(srcStat, sourcePath);

      const opened = openExistingRegularFileNoFollow(sourcePath);
      if (opened === null) {
        removeStaleDestIfPresent(destPath);
        skippedAuthFiles.push(fileName);
        continue;
      }
      fs.closeSync(opened.fd);

      hydrateClaudeFile(sourcePath, destPath);
      hydratedAuthFiles.push(fileName);
    }
  }

  // Mount skills into <overlayDir>/claude-config/skills/<skillName>.
  const mountedSkills = options.mountedSkills ?? [];
  syncSkillDirectoryMirrors(
    skillsDir,
    mountedSkills.map((skill) => ({
      name: skill.name,
      realSourceDir: skill.sourceDir,
    })),
  );

  return {
    claudeConfigDir,
    skillsDir,
    hydratedAuthFiles,
    skippedAuthFiles,
  };
}
