import fs from 'node:fs';
import path from 'node:path';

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

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function hasPiSessionFile(sessionDir: string, sessionsRootDir: string): boolean {
  return (
    isContainedNonRoot(sessionsRootDir, sessionDir) &&
    isRegularNonSymlinkFile(path.join(sessionDir, 'pi-agent', 'session.jsonl'))
  );
}

export function safeUnlinkPiSessionFile(sessionDir: string, sessionsRootDir: string): void {
  if (!isContainedNonRoot(sessionsRootDir, sessionDir)) {
    return;
  }
  try {
    const realSessionsRoot = fs.realpathSync(path.resolve(sessionsRootDir));
    const resolvedSession = path.resolve(sessionDir);
    const sbStat = fs.lstatSync(resolvedSession);
    if (sbStat.isSymbolicLink() || !sbStat.isDirectory()) {
      return;
    }
    const realSession = fs.realpathSync(resolvedSession);
    if (!isContainedNonRoot(realSessionsRoot, realSession)) {
      return;
    }

    const piAgentDir = path.join(realSession, 'pi-agent');
    const piDirStat = fs.lstatSync(piAgentDir);
    if (piDirStat.isSymbolicLink() || !piDirStat.isDirectory()) {
      return;
    }

    const sessionJsonlPath = path.join(piAgentDir, 'session.jsonl');
    const fileStat = fs.lstatSync(sessionJsonlPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return;
    }
    fs.unlinkSync(sessionJsonlPath);
  } catch {
    // ENOENT or already removed — safe no-op.
  }
}
