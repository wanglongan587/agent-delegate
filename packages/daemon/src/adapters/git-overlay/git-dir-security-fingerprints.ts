import crypto from 'node:crypto';
import { getErrnoCode } from '../../config/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { scanAlternatesForBlockingEntries } from './git-alternates-and-symref-guard.js';
import { scanGitConfigReferencedPaths } from './git-config-guard.js';
import { fingerprintWorktreePath, hashRegularFileNoFollow } from './git-exec-and-fingerprints.js';
import {
  classifyDirentKind,
  GIT_MODULES_SKIP_SUBDIRS,
  isDaemonManagedDelegateRef,
  MUTATING_PSEUDOREFS,
  NON_REGULAR_HEAD_SENTINEL,
  ROOT_DOT_GIT_META_KEY,
  detectBlockingSpecialEntry,
  readGitHeadRefRaw,
  readSmallRegularFileTrimmed,
  resolveDotGitTargetDir,
  safeReadlink,
} from './git-fs-primitives.js';

export function fingerprintSingleGitSecurityFiles(
  dir: string,
  prefix: string,
  out: Map<string, string>,
): void {
  const recordSingle = (rel: string): void => {
    const abs = path.join(dir, rel);
    try {
      const fp = fingerprintWorktreePath(abs);
      if (fp.kind !== 'missing') {
        out.set(`${prefix}${rel}`, JSON.stringify(fp));
      }
    } catch {
      // Unreadable or non-directory intermediate path.
    }
  };

  recordSingle('config');
  recordSingle('config.worktree');
  recordSingle('commondir');
  recordSingle('gitdir');

  // Guard `objects/info` before inspecting `objects/info/alternates` so symlinked `objects/info` is never followed.
  const objectsInfoDir = path.join(dir, 'objects', 'info');
  try {
    const objInfoStat = fs.lstatSync(objectsInfoDir);
    if (objInfoStat.isSymbolicLink()) {
      out.set(
        `${prefix}objects/info`,
        JSON.stringify({ kind: 'symlink', target: safeReadlink(objectsInfoDir) }),
      );
    } else if (!objInfoStat.isDirectory()) {
      out.set(`${prefix}objects/info`, JSON.stringify(fingerprintWorktreePath(objectsInfoDir)));
    } else {
      recordSingle('objects/info/alternates');
    }
  } catch {
    // No objects/info directory.
  }

  // Guard `info` itself against symlink/non-dir replacement before reading `info/*`.
  const infoDir = path.join(dir, 'info');
  try {
    const infoStat = fs.lstatSync(infoDir);
    if (infoStat.isSymbolicLink()) {
      out.set(`${prefix}info`, JSON.stringify({ kind: 'symlink', target: safeReadlink(infoDir) }));
    } else if (!infoStat.isDirectory()) {
      out.set(`${prefix}info`, JSON.stringify(fingerprintWorktreePath(infoDir)));
    } else {
      recordSingle('info/exclude');
      recordSingle('info/attributes');
      recordSingle('info/grafts');
      recordSingle('info/sparse-checkout');
    }
  } catch {
    // No info directory.
  }
}

function fingerprintHooksInDir(
  dir: string,
  prefix: string,
  out: Map<string, string>,
): void {
  const hooksDir = path.join(dir, 'hooks');
  let hooksStat: fs.Stats;
  try {
    hooksStat = fs.lstatSync(hooksDir);
  } catch {
    return;
  }

  if (hooksStat.isSymbolicLink()) {
    out.set(`${prefix}hooks`, JSON.stringify({ kind: 'symlink', target: safeReadlink(hooksDir) }));
    return;
  }
  if (!hooksStat.isDirectory()) {
    out.set(`${prefix}hooks`, JSON.stringify(fingerprintWorktreePath(hooksDir)));
    return;
  }

  let scanned = 0;
  const walkHooks = (currentDir: string, relBase: string, depth: number): void => {
    if (depth > 4 || scanned >= 500) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > 500) {
        return;
      }
      const abs = path.join(currentDir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      if (isDaemonManagedDelegateRef(rel)) {
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walkHooks(abs, rel, depth + 1);
      } else {
        const fp = fingerprintWorktreePath(abs);
        out.set(`${prefix}${rel}`, JSON.stringify(fp));
      }
    }
  };

  walkHooks(hooksDir, 'hooks', 0);
}

function fingerprintCoreNonRegularGuards(
  dir: string,
  prefix: string,
  out: Map<string, string>,
  opts?: { readonly includeHead?: boolean },
): void {
  const recordIfNonRegularFile = (rel: string): void => {
    const abs = path.join(dir, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (st.isFile()) {
      return;
    }
    if (st.isSymbolicLink()) {
      out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'symlink', target: safeReadlink(abs) }));
    } else if (st.isDirectory()) {
      out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'dir' }));
    } else {
      out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'special' }));
    }
  };

  recordIfNonRegularFile('packed-refs');
  recordIfNonRegularFile('index');
  if (opts?.includeHead === true) {
    recordIfNonRegularFile('HEAD');
  }

  // `objects` must be a non-symlink directory when present.
  const objectsAbs = path.join(dir, 'objects');
  try {
    const objStat = fs.lstatSync(objectsAbs);
    if (objStat.isSymbolicLink()) {
      out.set(`${prefix}objects`, JSON.stringify({ kind: 'symlink', target: safeReadlink(objectsAbs) }));
    } else if (!objStat.isDirectory()) {
      out.set(`${prefix}objects`, JSON.stringify({ kind: objStat.isFile() ? 'file' : 'special' }));
    }
  } catch {
    // Missing objects dir.
  }

  // `refs` and `refs/**`: allow regular reftable stub or regular ref files; flag symlinks & special files only.
  const refsAbs = path.join(dir, 'refs');
  let refsStat: fs.Stats;
  try {
    refsStat = fs.lstatSync(refsAbs);
  } catch {
    return;
  }
  if (refsStat.isSymbolicLink()) {
    out.set(`${prefix}refs`, JSON.stringify({ kind: 'symlink', target: safeReadlink(refsAbs) }));
    return;
  }
  if (refsStat.isFile()) {
    // Git reftable stub file.
    return;
  }
  if (!refsStat.isDirectory()) {
    out.set(`${prefix}refs`, JSON.stringify({ kind: 'special' }));
    return;
  }

  let scanned = 0;
  const walkRefs = (currentDir: string, relBase: string, depth: number): void => {
    if (depth > 16 || scanned >= 5_000) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > 5_000) {
        return;
      }
      const abs = path.join(currentDir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'symlink', target: safeReadlink(abs) }));
      } else if (entry.isDirectory()) {
        walkRefs(abs, rel, depth + 1);
      } else if (!entry.isFile()) {
        out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'special' }));
      }
    }
  };

  walkRefs(refsAbs, 'refs', 0);
}

function fingerprintModulesInDir(
  dir: string,
  prefix: string,
  out: Map<string, string>,
  maxModuleDepth = 8,
): void {
  const modulesDir = path.join(dir, 'modules');
  let modulesStat: fs.Stats;
  try {
    modulesStat = fs.lstatSync(modulesDir);
  } catch {
    return;
  }

  if (modulesStat.isSymbolicLink()) {
    out.set(`${prefix}modules`, JSON.stringify({ kind: 'symlink', target: safeReadlink(modulesDir) }));
    return;
  }
  if (!modulesStat.isDirectory()) {
    out.set(`${prefix}modules`, JSON.stringify(fingerprintWorktreePath(modulesDir)));
    return;
  }

  let scanned = 0;
  const walkModules = (currentDir: string, relBase: string, depth: number): void => {
    if (depth > maxModuleDepth || scanned >= 1_000) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    if (depth > 0) {
      const subPrefix = `${prefix}${relBase}/`;
      fingerprintSingleGitSecurityFiles(currentDir, subPrefix, out);
      fingerprintHooksInDir(currentDir, subPrefix, out);
      fingerprintCoreNonRegularGuards(currentDir, subPrefix, out, { includeHead: true });
    }

    for (const entry of entries) {
      scanned += 1;
      if (scanned > 1_000) {
        return;
      }
      const abs = path.join(currentDir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        const key = `${prefix}${rel}`;
        if (!out.has(key)) {
          out.set(key, JSON.stringify({ kind: 'symlink', target: safeReadlink(abs) }));
        }
      } else if (entry.isDirectory() && !GIT_MODULES_SKIP_SUBDIRS.has(entry.name)) {
        walkModules(abs, rel, depth + 1);
      }
    }
  };

  walkModules(modulesDir, 'modules', 0);
}

export function fingerprintGitMetadataInDir(
  gitDir: string,
  prefix: string,
  out: Map<string, string>,
  opts?: { readonly includeModules?: boolean; readonly maxModuleDepth?: number },
): void {
  fingerprintSingleGitSecurityFiles(gitDir, prefix, out);
  fingerprintHooksInDir(gitDir, prefix, out);
  fingerprintCoreNonRegularGuards(gitDir, prefix, out, { includeHead: prefix !== '' });
  if (opts?.includeModules !== false) {
    fingerprintModulesInDir(gitDir, prefix, out, opts?.maxModuleDepth ?? 8);
  }
}

export function fingerprintRootDotGit(gitTopLevel: string): string | null {
  const rootDotGit = path.join(gitTopLevel, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(rootDotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) {
    return JSON.stringify({ kind: 'dir' });
  }
  if (st.isSymbolicLink()) {
    return JSON.stringify({ kind: 'symlink', target: safeReadlink(rootDotGit) });
  }
  if (st.isFile()) {
    const hashed = hashRegularFileNoFollow(rootDotGit);
    if (hashed === null) {
      return JSON.stringify({ kind: 'special' });
    }
    return JSON.stringify({
      kind: 'file',
      size: hashed.size,
      execMode: hashed.execMode,
      sha256: hashed.sha256,
    });
  }
  return JSON.stringify({ kind: 'special' });
}

export function fingerprintNestedGitEntry(absPath: string): string {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return JSON.stringify({ kind: 'missing' });
    }
    return JSON.stringify({ kind: 'error', code: code ?? 'unknown' });
  }

  if (st.isSymbolicLink()) {
    return JSON.stringify({ kind: 'symlink', target: safeReadlink(absPath) });
  }

  if (st.isFile()) {
    const hashed = hashRegularFileNoFollow(absPath);
    if (hashed === null) {
      return JSON.stringify({ kind: 'special' });
    }
    return JSON.stringify({
      kind: 'file',
      size: hashed.size,
      execMode: hashed.execMode,
      sha256: hashed.sha256,
    });
  }

  if (st.isDirectory()) {
    const meta = new Map<string, string>();
    fingerprintGitMetadataInDir(absPath, '', meta, { includeModules: true, maxModuleDepth: 4 });
    const headRaw = readGitHeadRefRaw(absPath);
    const sortedMeta = [...meta.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const digest = crypto
      .createHash('sha256')
      .update(JSON.stringify({ headRaw, meta: sortedMeta }), 'utf8')
      .digest('hex');
    return JSON.stringify({ kind: 'git_dir', digest });
  }

  return JSON.stringify({ kind: 'special' });
}
