import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdapterId } from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  StateRootSecurityError,
} from '../config/index.js';
import {
  SandboxError,
  type SkippedAuthFile,
  type SymlinkedAuthFile,
} from './types.js';

export interface AuthSymlinkTargetSpec {
  readonly adapter: 'codex' | 'pi' | 'opencode';
  readonly relativeHomeDirs: readonly string[];
  readonly fileName: string;
  readonly relativeHomePath: string;
  readonly sandboxSubdir: 'codex-home' | 'pi-agent' | 'opencode-data/opencode';
  readonly destFileName: string;
}

export const AUTH_SYMLINK_TARGETS: readonly AuthSymlinkTargetSpec[] = [
  {
    adapter: 'codex',
    relativeHomeDirs: ['.codex'],
    fileName: 'auth.json',
    relativeHomePath: '.codex/auth.json',
    sandboxSubdir: 'codex-home',
    destFileName: 'auth.json',
  },
  {
    adapter: 'codex',
    relativeHomeDirs: ['.codex'],
    fileName: 'magpie-models.json',
    relativeHomePath: '.codex/magpie-models.json',
    sandboxSubdir: 'codex-home',
    destFileName: 'magpie-models.json',
  },
  {
    adapter: 'pi',
    relativeHomeDirs: ['.pi', 'agent'],
    fileName: 'auth.json',
    relativeHomePath: '.pi/agent/auth.json',
    sandboxSubdir: 'pi-agent',
    destFileName: 'auth.json',
  },
  {
    adapter: 'pi',
    relativeHomeDirs: ['.pi', 'agent'],
    fileName: 'models.json',
    relativeHomePath: '.pi/agent/models.json',
    sandboxSubdir: 'pi-agent',
    destFileName: 'models.json',
  },
  {
    adapter: 'pi',
    relativeHomeDirs: ['.pi', 'agent'],
    fileName: 'settings.json',
    relativeHomePath: '.pi/agent/settings.json',
    sandboxSubdir: 'pi-agent',
    destFileName: 'settings.json',
  },
  {
    adapter: 'opencode',
    relativeHomeDirs: ['.local', 'share', 'opencode'],
    fileName: 'auth.json',
    relativeHomePath: '.local/share/opencode/auth.json',
    sandboxSubdir: 'opencode-data/opencode',
    destFileName: 'auth.json',
  },
] as const;

export interface MountAuthSymlinksOptions {
  readonly sandboxDir: string;
  readonly adapterId?: AdapterId;
  readonly userHomeDir?: string;
}

export interface MountAuthSymlinksResult {
  readonly symlinkedAuthFiles: readonly SymlinkedAuthFile[];
  readonly skippedAuthFiles: readonly SkippedAuthFile[];
}

function removeStaleSymlinkIfPresent(destPath: string): void {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(destPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (lst.isSymbolicLink() || (process.platform === 'win32' && lst.isFile())) {
    if (process.platform === 'win32' && lst.isFile()) {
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
    `Refusing to overwrite non-symlink entry at auth destination: ${destPath}`,
    { targetPath: destPath },
  );
}

function atomicReplaceSymlink(sourcePath: string, destPath: string): void {
  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(destPath);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }

  if (existing !== null) {
    if (!existing.isSymbolicLink()) {
      if (process.platform === 'win32' && existing.isFile()) {
        try {
          fs.chmodSync(destPath, 0o600);
        } catch {
          // Best-effort clear read-only attribute before replace on Windows.
        }
        fs.unlinkSync(destPath);
      } else {
        throw new SandboxError(
          'SANDBOX_CORRUPTED',
          `Refusing to overwrite non-symlink entry at auth destination: ${destPath}`,
          { targetPath: destPath },
        );
      }
    } else if (path.resolve(fs.readlinkSync(destPath)) === path.resolve(sourcePath)) {
      return;
    }
  }

  const destDir = path.dirname(destPath);
  const tmpName = `.auth.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  const tmpLink = path.join(destDir, tmpName);
  try {
    try {
      fs.symlinkSync(sourcePath, tmpLink);
    } catch (symErr) {
      if (process.platform !== 'win32' || getErrnoCode(symErr) !== 'EPERM') {
        throw symErr;
      }
      // On Windows without Developer Mode, fall back to NTFS hardlink (zero-copy) or private read-only copy.
      try {
        fs.linkSync(sourcePath, tmpLink);
      } catch {
        fs.copyFileSync(sourcePath, tmpLink);
        try {
          fs.chmodSync(tmpLink, 0o400);
        } catch {
          // Best-effort read-only mark on Windows.
        }
      }
    }
    if (process.platform === 'win32' && existing !== null) {
      try {
        fs.unlinkSync(destPath);
      } catch {
        // Ignore if already removed.
      }
    }
    fs.renameSync(tmpLink, destPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpLink);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

/**
 * Symlinks existing user auth/models files read-only into adapter overlay directories without
 * copying credential content or mutating source file permissions/mtimes.
 */
export function mountAuthSymlinks(options: MountAuthSymlinksOptions): MountAuthSymlinksResult {
  const rawHome = options.userHomeDir ?? os.homedir();
  const resolvedHome = path.resolve(assertValidPathInput(rawHome, 'userHomeDir'));
  const resolvedSandbox = path.resolve(assertValidPathInput(options.sandboxDir, 'sandboxDir'));

  const symlinkedAuthFiles: SymlinkedAuthFile[] = [];
  const skippedAuthFiles: SkippedAuthFile[] = [];

  for (const target of AUTH_SYMLINK_TARGETS) {
    const sourcePath = path.join(resolvedHome, ...target.relativeHomeDirs, target.fileName);
    const destPath = path.join(
      resolvedSandbox,
      ...target.sandboxSubdir.split('/'),
      target.destFileName,
    );
    assertPathContained(resolvedHome, sourcePath);
    assertPathContained(resolvedSandbox, destPath);

    // Least-privilege adapter scoping: only mount credentials applicable to adapterId.
    if (options.adapterId !== undefined && options.adapterId !== target.adapter) {
      removeStaleSymlinkIfPresent(destPath);
      skippedAuthFiles.push({
        adapter: target.adapter,
        relativeHomePath: target.relativeHomePath,
        sourcePath,
        reason: 'not_applicable_for_adapter',
      });
      continue;
    }

    // Validate each intermediate directory under resolvedHome against symlinks & wrong owner.
    let missingIntermediate = false;
    let currentDir = resolvedHome;
    for (const seg of target.relativeHomeDirs) {
      currentDir = path.join(currentDir, seg);
      let dirStat: fs.Stats;
      try {
        dirStat = fs.lstatSync(currentDir);
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          missingIntermediate = true;
          break;
        }
        throw err;
      }

      if (dirStat.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing to traverse symlinked auth parent directory: ${currentDir}`,
          { targetPath: currentDir },
        );
      }
      if (!dirStat.isDirectory()) {
        throw new StateRootSecurityError(
          'NOT_A_DIRECTORY',
          `Expected auth parent directory to be a real directory: ${currentDir}`,
          { targetPath: currentDir },
        );
      }
      assertOwnedByCurrentUid(dirStat, currentDir);
    }

    if (missingIntermediate) {
      removeStaleSymlinkIfPresent(destPath);
      skippedAuthFiles.push({
        adapter: target.adapter,
        relativeHomePath: target.relativeHomePath,
        sourcePath,
        reason: 'missing',
      });
      continue;
    }

    // Validate source file using O_RDONLY | O_NOFOLLOW | O_NONBLOCK WITHOUT mutating permissions.
    const opened = openExistingRegularFileNoFollow(sourcePath);
    if (opened === null) {
      removeStaleSymlinkIfPresent(destPath);
      skippedAuthFiles.push({
        adapter: target.adapter,
        relativeHomePath: target.relativeHomePath,
        sourcePath,
        reason: 'missing',
      });
      continue;
    }

    try {
      // Validated regular file, non-symlink, non-FIFO, owned by current UID.
    } finally {
      fs.closeSync(opened.fd);
    }

    atomicReplaceSymlink(sourcePath, destPath);
    symlinkedAuthFiles.push({
      adapter: target.adapter,
      relativeHomePath: target.relativeHomePath,
      sourcePath,
      symlinkPath: destPath,
    });
  }

  return {
    symlinkedAuthFiles,
    skippedAuthFiles,
  };
}
