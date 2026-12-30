import path from 'node:path';
import type { LocalFsPort } from '../../ports/local-fs.js';
import { assertPathContained } from '../../config/index.js';
export function consumePendingForkMarker(
  sessionsDir: string,
  sandboxDir: string,
  localFs: LocalFsPort,
): { nativeSessionId?: string } | null {
  try {
    const resolvedRoot = localFs.realpath(path.resolve(sessionsDir));
    const resolvedSandbox = path.resolve(sandboxDir);
    const sbStat = localFs.lstat(resolvedSandbox);
    if (sbStat.isSymbolicLink || !sbStat.isDirectory) {
      return null;
    }
    const realSandbox = localFs.realpath(resolvedSandbox);
    assertPathContained(resolvedRoot, realSandbox);
    const markerPath = path.join(realSandbox, 'pending-fork.json');
    const markerStat = localFs.lstat(markerPath);
    if (markerStat.isSymbolicLink || !markerStat.isFile) {
      return null;
    }
    const raw = localFs.readFileUtf8(markerPath);
    localFs.unlink(markerPath);
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      return typeof rec['nativeSessionId'] === 'string' && rec['nativeSessionId'].trim().length > 0
        ? { nativeSessionId: rec['nativeSessionId'].trim() }
        : {};
    }
    return {};
  } catch {
    return null;
  }
}
