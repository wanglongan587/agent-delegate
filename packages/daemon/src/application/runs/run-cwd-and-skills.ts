import path from 'node:path';
import type { CreateDriverRunRequest, RosterAgent } from '@agent-delegate/contracts';
import {
  assertPathContained,
  getErrnoCode,
  type StatePaths,
  StateRootSecurityError,
} from '../../domain/paths/state-paths-policy.js';
import type { LocalFsEntryStat, LocalFsPort } from '../../ports/local-fs.js';
import type { SkillsIndexRepositoryPort } from '../../ports/repositories.js';
import { DriverRunServiceError } from './run-types.js';

/**
 * Bounded wait: resolves when `promise` settles OR after `ms`, whichever comes first.
 * Deliberately keeps the event loop referenced while pending so abort callers always
 * observe a terminal status before process drain.
 */
export function raceWithDeadline(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

function canonicalizeSkillDirPath(rawPath: string, localFs: LocalFsPort): string {
  const resolved = path.resolve(rawPath);
  const dir = path.basename(resolved) === 'SKILL.md' ? path.dirname(resolved) : resolved;
  try {
    return localFs.realpath(dir);
  } catch {
    return dir;
  }
}

function getErrorTargetOrPath(err: object): string | undefined {
  if ('targetPath' in err && typeof err.targetPath === 'string') {
    return err.targetPath;
  }
  if ('path' in err && typeof err.path === 'string') {
    return err.path;
  }
  return undefined;
}

export function isSkillIdMountFault(
  err: unknown,
  resolvedSkillIdDirs: ReadonlySet<string>,
  localFs: LocalFsPort,
): err is Error {
  if (resolvedSkillIdDirs.size === 0 || !(err instanceof Error)) {
    return false;
  }
  if (err.name === 'SandboxError') {
    return false;
  }
  const target = getErrorTargetOrPath(err);
  if (target === undefined || !resolvedSkillIdDirs.has(canonicalizeSkillDirPath(target, localFs))) {
    return false;
  }
  const code = getErrnoCode(err);
  if (err instanceof StateRootSecurityError || err.name === 'StateRootSecurityError') {
    return (
      code === 'INVALID_PATH' ||
      code === 'SYMLINK_REJECTED' ||
      code === 'NOT_A_DIRECTORY' ||
      code === 'NOT_A_REGULAR_FILE' ||
      code === 'WRONG_OWNER'
    );
  }
  return code === 'ENOTDIR' || code === 'ENAMETOOLONG' || code === 'ENOENT';
}

export function assertRunCwdUsable(cwd: string, localFs: LocalFsPort): void {
  if (cwd.includes('\0')) {
    throw new DriverRunServiceError('INVALID_CWD', 'Workspace cwd is not a valid path.');
  }
  const resolved = path.resolve(cwd);
  let stat: LocalFsEntryStat;
  try {
    stat = localFs.stat(resolved);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'EACCES' || code === 'EPERM') {
      throw new DriverRunServiceError(
        'INVALID_CWD',
        `Workspace cwd is not accessible: ${resolved}`,
      );
    }
    if (code === 'ENOENT') {
      throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd does not exist: ${resolved}`);
    }
    if (code === 'ENOTDIR') {
      throw new DriverRunServiceError(
        'INVALID_CWD',
        `Workspace cwd is not a directory: ${resolved}`,
      );
    }
    if (code === 'ELOOP' || code === 'ENAMETOOLONG' || code === 'EINVAL') {
      throw new DriverRunServiceError(
        'INVALID_CWD',
        `Workspace cwd is not a valid directory: ${resolved}`,
      );
    }
    throw err;
  }
  if (!stat.isDirectory) {
    throw new DriverRunServiceError('INVALID_CWD', `Workspace cwd is not a directory: ${resolved}`);
  }
  try {
    localFs.accessReadExecute(resolved);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT' || code === 'ENOTDIR') {
      throw new DriverRunServiceError(
        'INVALID_CWD',
        `Workspace cwd is not accessible: ${resolved}`,
      );
    }
    throw err;
  }
}

export function resolveMergedSkillPaths(params: {
  readonly req: CreateDriverRunRequest;
  readonly agent: RosterAgent | null;
  readonly skillsIndexRepo: SkillsIndexRepositoryPort | undefined;
  readonly statePaths: StatePaths | undefined;
  readonly localFs: LocalFsPort;
}): {
  readonly combinedSkillPaths: readonly string[];
  readonly resolvedSkillIdCanonicalSet: ReadonlySet<string>;
} {
  const mergedSkillIds = Array.from(
    new Set([...(params.agent?.skillIds ?? []), ...(params.req.skillIds ?? [])]),
  );
  const resolvedSkillIdDirs: string[] = [];

  if (mergedSkillIds.length > 0) {
    if (params.skillsIndexRepo === undefined) {
      throw new DriverRunServiceError(
        'UNKNOWN_SKILL',
        'SkillsIndexRepository is not configured to resolve skillIds.',
      );
    }
    for (const skillId of mergedSkillIds) {
      const skill = params.skillsIndexRepo.findById(skillId);
      if (skill === null) {
        throw new DriverRunServiceError('UNKNOWN_SKILL', `Unknown skill id "${skillId}".`, {
          details: { skillId },
        });
      }
      if (skill.enabled === false) {
        continue;
      }
      const skillDir = path.dirname(skill.skillMdPath);
      if (params.statePaths !== undefined) {
        const resolvedSkillsRoot = path.resolve(params.statePaths.skillsDir);
        const resolvedSkillDir = path.resolve(skillDir);
        const rel = path.relative(resolvedSkillsRoot, resolvedSkillDir);
        if (
          rel !== '' &&
          rel !== '..' &&
          !rel.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(rel)
        ) {
          assertPathContained(params.statePaths.skillsDir, skillDir);
        }
      }
      resolvedSkillIdDirs.push(skillDir);
    }
  }

  const explicitSkillPaths = params.req.skillPaths ?? [];
  const canonicalExplicitSkillPaths = new Set(
    explicitSkillPaths.map((p) => canonicalizeSkillDirPath(p, params.localFs)),
  );
  const dedupedSkillIdDirs = resolvedSkillIdDirs.filter(
    (dir) => !canonicalExplicitSkillPaths.has(canonicalizeSkillDirPath(dir, params.localFs)),
  );
  return {
    combinedSkillPaths: [...dedupedSkillIdDirs, ...explicitSkillPaths],
    resolvedSkillIdCanonicalSet: new Set(
      dedupedSkillIdDirs.map((p) => canonicalizeSkillDirPath(p, params.localFs)),
    ),
  };
}

export function canonicalizeFilesystemPathForMatch(
  targetPath: string,
  localFs: LocalFsPort,
): string {
  const resolved = path.resolve(targetPath);
  let real = resolved;
  try {
    real = localFs.realpathNative(resolved);
  } catch {
    // Path may already be deleted or unmounted; compare resolved path.
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
