import path from 'node:path';

export interface FakeLocalFsEntryStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export interface FakeLocalFs {
  readonly files: Map<string, Buffer>;
  readonly dirs: Set<string>;
  readonly symlinks: Map<string, string>;
  readonly deniedAccessPaths: Set<string>;
  readonly errors: Map<string, NodeJS.ErrnoException>;
  addDir(dirPath: string): void;
  addFile(filePath: string, content?: string | Buffer): void;
  addSymlink(linkPath: string, targetPath: string): void;
  setError(targetPath: string, code: string, message?: string): void;
  exists(targetPath: string): boolean;
  stat(targetPath: string): FakeLocalFsEntryStat;
  lstat(targetPath: string): FakeLocalFsEntryStat;
  realpath(targetPath: string): string;
  realpathNative(targetPath: string): string;
  accessReadExecute(targetPath: string): void;
  readFileUtf8(targetPath: string): string;
  readFileBuffer(targetPath: string): Buffer;
  unlink(targetPath: string): void;
  mkdirRecursive(dirPath: string): void;
  rmRecursiveForce(targetPath: string): void;
}

function makeErrnoError(code: string, targetPath: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? `${code}: ${targetPath}`) as NodeJS.ErrnoException;
  err.code = code;
  err.path = targetPath;
  return err;
}

function norm(p: string): string {
  return path.resolve(p);
}

/**
 * In-memory `LocalFsPort`-compatible fake for fast, zero-disk unit tests of purified
 * `packages/daemon/src/application/` modules.
 */
export function createFakeLocalFs(): FakeLocalFs {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>();
  const symlinks = new Map<string, string>();
  const deniedAccessPaths = new Set<string>();
  const errors = new Map<string, NodeJS.ErrnoException>();

  const throwIfConfigured = (key: string): void => {
    const err = errors.get(key);
    if (err !== undefined) {
      throw err;
    }
  };

  const ensureParentDirs = (target: string): void => {
    let cur = path.dirname(target);
    while (true) {
      dirs.add(cur);
      const next = path.dirname(cur);
      if (next === cur) {
        break;
      }
      cur = next;
    }
  };

  const resolveChain = (rawPath: string): string => {
    let cur = norm(rawPath);
    const seen = new Set<string>();
    while (symlinks.has(cur)) {
      if (seen.has(cur)) {
        throw makeErrnoError('ELOOP', cur);
      }
      seen.add(cur);
      cur = norm(symlinks.get(cur)!);
    }
    return cur;
  };

  const addDir = (dirPath: string): void => {
    const key = norm(dirPath);
    dirs.add(key);
    ensureParentDirs(key);
  };

  const addFile = (filePath: string, content: string | Buffer = ''): void => {
    const key = norm(filePath);
    files.set(key, Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8'));
    ensureParentDirs(key);
  };

  const addSymlink = (linkPath: string, targetPath: string): void => {
    const key = norm(linkPath);
    symlinks.set(key, norm(targetPath));
    ensureParentDirs(key);
  };

  const setError = (targetPath: string, code: string, message?: string): void => {
    errors.set(norm(targetPath), makeErrnoError(code, norm(targetPath), message));
  };

  const lstat = (targetPath: string): FakeLocalFsEntryStat => {
    const key = norm(targetPath);
    throwIfConfigured(key);
    if (symlinks.has(key)) {
      return { isFile: false, isDirectory: false, isSymbolicLink: true };
    }
    if (files.has(key)) {
      return { isFile: true, isDirectory: false, isSymbolicLink: false };
    }
    if (dirs.has(key)) {
      return { isFile: false, isDirectory: true, isSymbolicLink: false };
    }
    throw makeErrnoError('ENOENT', key);
  };

  const realpath = (targetPath: string): string => {
    const key = norm(targetPath);
    throwIfConfigured(key);
    const resolved = resolveChain(key);
    throwIfConfigured(resolved);
    if (!files.has(resolved) && !dirs.has(resolved)) {
      throw makeErrnoError('ENOENT', resolved);
    }
    return resolved;
  };

  const stat = (targetPath: string): FakeLocalFsEntryStat => {
    const resolved = realpath(targetPath);
    if (files.has(resolved)) {
      return { isFile: true, isDirectory: false, isSymbolicLink: false };
    }
    if (dirs.has(resolved)) {
      return { isFile: false, isDirectory: true, isSymbolicLink: false };
    }
    throw makeErrnoError('ENOENT', resolved);
  };

  const exists = (targetPath: string): boolean => {
    const key = norm(targetPath);
    try {
      const resolved = resolveChain(key);
      return files.has(resolved) || dirs.has(resolved);
    } catch {
      return false;
    }
  };

  const accessReadExecute = (targetPath: string): void => {
    const key = norm(targetPath);
    if (deniedAccessPaths.has(key)) {
      throw makeErrnoError('EACCES', key);
    }
    throwIfConfigured(key);
    if (!exists(key)) {
      throw makeErrnoError('ENOENT', key);
    }
  };

  const readFileBuffer = (targetPath: string): Buffer => {
    const resolved = realpath(targetPath);
    const data = files.get(resolved);
    if (data === undefined) {
      throw makeErrnoError('EISDIR', resolved);
    }
    return Buffer.from(data);
  };

  const unlink = (targetPath: string): void => {
    const key = norm(targetPath);
    throwIfConfigured(key);
    if (symlinks.delete(key) || files.delete(key)) {
      return;
    }
    throw makeErrnoError('ENOENT', key);
  };

  const rmRecursiveForce = (targetPath: string): void => {
    const key = norm(targetPath);
    const prefix = `${key}${path.sep}`;
    for (const k of [...files.keys()]) {
      if (k === key || k.startsWith(prefix)) files.delete(k);
    }
    for (const k of [...symlinks.keys()]) {
      if (k === key || k.startsWith(prefix)) symlinks.delete(k);
    }
    for (const k of [...dirs]) {
      if (k === key || k.startsWith(prefix)) dirs.delete(k);
    }
  };

  return {
    files,
    dirs,
    symlinks,
    deniedAccessPaths,
    errors,
    addDir,
    addFile,
    addSymlink,
    setError,
    exists,
    stat,
    lstat,
    realpath,
    realpathNative: realpath,
    accessReadExecute,
    readFileUtf8: (targetPath) => readFileBuffer(targetPath).toString('utf8'),
    readFileBuffer,
    unlink,
    mkdirRecursive: addDir,
    rmRecursiveForce,
  };
}
