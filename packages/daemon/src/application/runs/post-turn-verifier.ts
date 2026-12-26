import fs from 'node:fs';
import path from 'node:path';
import {
  type AllowPathsVerifierLike,
  evaluatePostTurnAllowPathsWithFs,
  type PostTurnFsProbe,
} from '../../domain/allow-paths/path-policy.js';
import { getErrnoCode } from '../../domain/paths/state-paths-policy.js';

export type { AllowPathsVerifierLike } from '../../domain/allow-paths/path-policy.js';

const nodePostTurnFsProbe: PostTurnFsProbe = {
  resolveRealDirectory(absPath: string): string | null {
    try {
      const canonical = fs.realpathSync(absPath);
      return fs.statSync(canonical).isDirectory() ? canonical : null;
    } catch {
      return null;
    }
  },
  inspectEntry(absPath: string) {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(absPath);
    } catch (err) {
      return getErrnoCode(err) === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
    }
    if (lst.isSymbolicLink()) {
      try {
        return { kind: 'symlink', realTarget: fs.realpathSync(absPath) };
      } catch {
        return { kind: 'symlink', realTarget: null };
      }
    }
    if (lst.isDirectory()) {
      let hasDotGit: boolean;
      try {
        fs.lstatSync(path.join(absPath, '.git'));
        hasDotGit = true;
      } catch {
        hasDotGit = false;
      }
      return { kind: 'directory', hasDotGit };
    }
    return { kind: 'other' };
  },
};

export function evaluatePostTurnAllowPaths<TBaseline>(opts: {
  readonly cwd: string | null | undefined;
  readonly baseline: TBaseline;
  readonly allowPaths: readonly string[];
  readonly readOnly?: boolean;
  readonly disableAllTools?: boolean;
  readonly verifier: AllowPathsVerifierLike<TBaseline>;
}): Promise<{
  readonly ok: boolean;
  readonly changedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
}> {
  return evaluatePostTurnAllowPathsWithFs(opts, nodePostTurnFsProbe);
}
