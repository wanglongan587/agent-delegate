import type { FileGitStatus } from '@agent-delegate/contracts';
import type { WorkspaceGitCommandPort } from '../../ports/workspace-vcs.js';
import { toPosixPath } from './workspace-file-security.js';

export function parseGitPorcelainStatusMap(stdout: string): ReadonlyMap<string, FileGitStatus> {
  const map = new Map<string, FileGitStatus>();
  if (stdout.length === 0) {
    return map;
  }
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.length < 4 || tok[2] !== ' ') {
      continue;
    }
    const x = tok[0]!;
    const y = tok[1]!;
    const rel = toPosixPath(tok.slice(3)).replace(/^\.\//, '');
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
    if (rel.length === 0 || (x === 'A' && y === 'D')) {
      continue;
    }
    const status: FileGitStatus =
      x === '?' && y === '?'
        ? map.get(rel) === 'deleted'
          ? 'modified'
          : 'added'
        : x === 'D' || y === 'D'
          ? 'deleted'
          : x === 'R' || y === 'R'
            ? 'renamed'
            : x === 'A' || x === 'C' || y === 'C'
              ? 'added'
              : 'modified';
    map.set(rel, status);
  }
  return map;
}

export async function readGitPorcelainStatusMap(
  worktreeManager: WorkspaceGitCommandPort,
  effectiveRoot: string,
  targetRelPath?: string,
): Promise<ReadonlyMap<string, FileGitStatus> | null> {
  try {
    const hasTarget = targetRelPath !== undefined && targetRelPath.length > 0;
    const args = [
      ...(hasTarget ? ['--literal-pathspecs'] : []),
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
      ...(hasTarget ? ['--', targetRelPath] : []),
    ];
    const res = await worktreeManager.runGit(effectiveRoot, args);
    if (!res.ok) {
      return null;
    }
    return parseGitPorcelainStatusMap(res.stdout);
  } catch {
    return null;
  }
}
