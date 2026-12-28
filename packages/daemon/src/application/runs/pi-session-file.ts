import path from 'node:path';
import type { LocalFsPort } from '../../ports/local-fs.js';

function isContainedNonRoot(parentDir: string, childPath: string): boolean {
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

function isRegularNonSymlinkFile(filePath: string, localFs: LocalFsPort): boolean {
  try {
    const st = localFs.lstat(filePath);
    return !st.isSymbolicLink && st.isFile;
  } catch {
    return false;
  }
}

export function hasPiSessionFile(
  sessionDir: string,
  sessionsRootDir: string,
  localFs: LocalFsPort,
): boolean {
  return (
    isContainedNonRoot(sessionsRootDir, sessionDir) &&
    isRegularNonSymlinkFile(path.join(sessionDir, 'pi-agent', 'session.jsonl'), localFs)
  );
}

export function safeUnlinkPiSessionFile(
  sessionDir: string,
  sessionsRootDir: string,
  localFs: LocalFsPort,
): void {
  if (!isContainedNonRoot(sessionsRootDir, sessionDir)) {
    return;
  }
  try {
    const realSessionsRoot = localFs.realpath(path.resolve(sessionsRootDir));
    const resolvedSession = path.resolve(sessionDir);
    const sbStat = localFs.lstat(resolvedSession);
    if (sbStat.isSymbolicLink || !sbStat.isDirectory) {
      return;
    }
    const realSession = localFs.realpath(resolvedSession);
    if (!isContainedNonRoot(realSessionsRoot, realSession)) {
      return;
    }

    const piAgentDir = path.join(realSession, 'pi-agent');
    const piDirStat = localFs.lstat(piAgentDir);
    if (piDirStat.isSymbolicLink || !piDirStat.isDirectory) {
      return;
    }

    const sessionJsonlPath = path.join(piAgentDir, 'session.jsonl');
    const fileStat = localFs.lstat(sessionJsonlPath);
    if (fileStat.isSymbolicLink || !fileStat.isFile) {
      return;
    }
    localFs.unlink(sessionJsonlPath);
  } catch {
    // ENOENT or already removed — safe no-op.
  }
}
