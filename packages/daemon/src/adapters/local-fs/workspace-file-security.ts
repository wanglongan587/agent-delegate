import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getErrnoCode, type StatePaths } from '../../config/index.js';
import { DaemonServiceError } from '../../ports/service-errors.js';

export const MAX_FULL_READ_BYTES = 1024 * 1024; // 1 MiB
export const TRUNCATED_TEXT_BYTES = 256 * 1024; // 256 KiB
export const BINARY_SNIFF_BYTES = 8 * 1024; // 8 KiB
export const MAX_HASH_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_RAW_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const FOLDER_SEARCH_MAX_ENTRIES = 20_000;
export const FOLDER_SEARCH_BUDGET_MS = 1_500;

export const BUILTIN_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
  'coverage',
  '.venv',
  '__pycache__',
  '.cache',
]);

export const SAFE_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const KNOWN_TEXT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.mts': 'text/typescript; charset=utf-8',
  '.cts': 'text/typescript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'application/json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.bash': 'text/x-shellscript; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

export const KNOWN_BINARY_EXTS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.sqlite',
  '.db',
  '.mp4',
  '.mp3',
  '.mov',
  '.avi',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
]);

const SENSITIVE_EXTERNAL_FILENAMES: ReadonlySet<string> = new Set([
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  'credentials',
  'credentials.json',
  'service-account.json',
]);

const SENSITIVE_EXTERNAL_EXTS: ReadonlySet<string> = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.kdbx',
]);

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function stripWindowsVerbatimPrefix(rawPath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(rawPath)) {
    return `\\\\${rawPath.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (rawPath.startsWith('\\\\?\\')) {
    return rawPath.slice('\\\\?\\'.length);
  }
  return rawPath;
}

export function stripFileScheme(raw: string): string {
  const trimmed = raw.trim();
  if (!/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    let pathname = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:\//.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname;
  } catch {
    return trimmed.replace(/^file:\/\/\/?/i, '');
  }
}

function isWindowsLikeAbsolute(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

export function isAbsoluteInput(p: string): boolean {
  return path.isAbsolute(p) || isWindowsLikeAbsolute(p);
}

export function resolveCanonicalPath(targetPath: string): string {
  const resolved = stripWindowsVerbatimPrefix(path.resolve(targetPath));
  try {
    return stripWindowsVerbatimPrefix(fs.realpathSync.native(resolved));
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = stripWindowsVerbatimPrefix(fs.realpathSync.native(current));
        return stripWindowsVerbatimPrefix(path.join(realAncestor, ...trailing));
      } catch {
        // Keep walking upward.
      }
    }
  }
}

export function normalizeComparablePath(p: string): string {
  const normalized = toPosixPath(stripWindowsVerbatimPrefix(path.resolve(p))).replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeComparablePath(candidatePath);
  const normRoot = normalizeComparablePath(rootPath);
  if (normCandidate === normRoot) {
    return true;
  }
  return normCandidate.startsWith(`${normRoot}/`);
}

export function toRelativePosixPath(candidatePath: string, rootPath: string): string {
  const rel = path.relative(rootPath, candidatePath);
  return toPosixPath(rel).replace(/^\.\//, '');
}

export function isSensitiveDeniedPath(
  canonicalPath: string,
  options: { readonly statePaths: StatePaths; readonly userHomeDir?: string },
): boolean {
  const norm = normalizeComparablePath(canonicalPath);
  const stateDirNorm = normalizeComparablePath(resolveCanonicalPath(options.statePaths.stateDir));
  const worktreesDirNorm = normalizeComparablePath(
    resolveCanonicalPath(options.statePaths.worktreesDir),
  );

  if (
    (norm === stateDirNorm || norm.startsWith(`${stateDirNorm}/`)) &&
    norm !== worktreesDirNorm &&
    !norm.startsWith(`${worktreesDirNorm}/`)
  ) {
    return true;
  }

  const homeDir = options.userHomeDir ?? os.homedir();
  if (homeDir) {
    const homeNorm = normalizeComparablePath(resolveCanonicalPath(homeDir));
    const deniedHomeSubdirs = [
      `${homeNorm}/.ssh`,
      `${homeNorm}/.aws`,
      `${homeNorm}/.gnupg`,
      `${homeNorm}/.kube`,
      `${homeNorm}/.docker`,
      `${homeNorm}/appdata/roaming/microsoft/credentials`,
      `${homeNorm}/appdata/roaming/microsoft/protect`,
      `${homeNorm}/appdata/local/google/chrome/user data`,
      `${homeNorm}/appdata/local/microsoft/edge/user data`,
      `${homeNorm}/library/keychains`,
    ];
    for (const sub of deniedHomeSubdirs) {
      if (norm === sub || norm.startsWith(`${sub}/`)) {
        return true;
      }
    }
  }

  const systemDeniedPrefixes = [
    '/etc/shadow',
    '/etc/sudoers',
    '/etc/gshadow',
    '/etc/ssl/private',
    'c:/windows/system32/config/sam',
    'c:/windows/system32/config/security',
    'c:/windows/system32/config/system',
  ];
  for (const prefix of systemDeniedPrefixes) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  const segments = norm.split('/').filter((s) => s.length > 0);
  const basename = segments[segments.length - 1]?.toLowerCase() ?? '';
  if (/^\.env(\..+)?$/i.test(basename)) {
    return true;
  }
  if (SENSITIVE_EXTERNAL_FILENAMES.has(basename)) {
    return true;
  }
  const ext = path.extname(basename).toLowerCase();
  if (SENSITIVE_EXTERNAL_EXTS.has(ext)) {
    return true;
  }

  return false;
}

export function detectMimeType(filePath: string, isBinary: boolean): string {
  const ext = path.extname(filePath).toLowerCase();
  if (SAFE_IMAGE_MIME_BY_EXT[ext] !== undefined) {
    return SAFE_IMAGE_MIME_BY_EXT[ext];
  }
  if (!isBinary && KNOWN_TEXT_MIME_BY_EXT[ext] !== undefined) {
    return KNOWN_TEXT_MIME_BY_EXT[ext];
  }
  return isBinary ? 'application/octet-stream' : 'text/plain; charset=utf-8';
}

export function hasNullByte(buf: Buffer): boolean {
  return buf.includes(0);
}

export function countLinesInBuffer(buf: Buffer): number {
  if (buf.length === 0) {
    return 0;
  }
  let newlines = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      newlines += 1;
    }
  }
  return buf[buf.length - 1] === 0x0a ? newlines : newlines + 1;
}

export function countLinesFromFd(fd: number, sizeBytes: number): number {
  if (sizeBytes <= 0) {
    return 0;
  }
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let newlines = 0;
  let lastByte = -1;
  let position = 0;
  while (position < sizeBytes) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, sizeBytes - position), position);
    if (n <= 0) {
      break;
    }
    for (let i = 0; i < n; i += 1) {
      if (chunk[i] === 0x0a) {
        newlines += 1;
      }
    }
    lastByte = chunk[n - 1]!;
    position += n;
  }
  if (position === 0) {
    return 0;
  }
  return lastByte === 0x0a ? newlines : newlines + 1;
}

export function mapFsErrorToDaemonError(err: unknown, contextLabel: string): DaemonServiceError {
  if (err instanceof DaemonServiceError) {
    return err;
  }
  const code = getErrnoCode(err);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new DaemonServiceError(404, 'FILE_NOT_FOUND', `${contextLabel} does not exist.`);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new DaemonServiceError(
      403,
      'FILE_PERMISSION_DENIED',
      `Permission denied accessing ${contextLabel}.`,
    );
  }
  if (code === 'ELOOP') {
    return new DaemonServiceError(
      400,
      'SYMLINK_REJECTED',
      `Symlink loop encountered for ${contextLabel}.`,
    );
  }
  return new DaemonServiceError(400, 'INVALID_PATH', `Failed to access ${contextLabel}.`);
}

export function assertNoSymlinksAlongSegments(
  rootDir: string,
  segments: readonly string[],
  displayLabel: string,
): void {
  let cur = rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new DaemonServiceError(
          400,
          'SYMLINK_REJECTED',
          `Symlink or junction segment is not allowed: "${displayLabel}".`,
        );
      }
    } catch (err) {
      if (err instanceof DaemonServiceError) {
        throw err;
      }
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw mapFsErrorToDaemonError(err, `"${displayLabel}"`);
    }
  }
}

export function assertNoSymlinksAlongAbsolutePath(rawAbs: string, displayLabel: string): void {
  const resolvedAbs = stripWindowsVerbatimPrefix(path.resolve(rawAbs));
  const tempRoot = stripWindowsVerbatimPrefix(path.resolve(os.tmpdir()));
  const canonicalTempRoot = resolveCanonicalPath(tempRoot);
  if (isPathInsideRoot(resolvedAbs, tempRoot)) {
    const rel = toRelativePosixPath(resolvedAbs, tempRoot);
    const segs = rel.split('/').filter((s) => s.length > 0);
    assertNoSymlinksAlongSegments(tempRoot, segs, displayLabel);
    return;
  }
  if (isPathInsideRoot(resolvedAbs, canonicalTempRoot)) {
    const rel = toRelativePosixPath(resolvedAbs, canonicalTempRoot);
    const segs = rel.split('/').filter((s) => s.length > 0);
    assertNoSymlinksAlongSegments(canonicalTempRoot, segs, displayLabel);
    return;
  }

  const parsed = path.parse(resolvedAbs);
  const rest = resolvedAbs.slice(parsed.root.length);
  const segs = rest.split(/[\\/]+/).filter((s) => s.length > 0);
  let cur = parsed.root;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    if (process.platform === 'darwin' && (cur === '/tmp' || cur === '/var' || cur === '/etc')) {
      continue;
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new DaemonServiceError(
          400,
          'SYMLINK_REJECTED',
          `Symlink or junction segment is not allowed: "${displayLabel}".`,
        );
      }
    } catch (err) {
      if (err instanceof DaemonServiceError) {
        throw err;
      }
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw mapFsErrorToDaemonError(err, `"${displayLabel}"`);
    }
  }
}

export function findMatchingRootPrefix(
  rawAbs: string,
  effectiveRoot: string,
): { readonly prefix: string; readonly tailSegments: readonly string[] } | null {
  if (isPathInsideRoot(rawAbs, effectiveRoot)) {
    const rawRel = toRelativePosixPath(rawAbs, effectiveRoot);
    const tailSegments = rawRel.split('/').filter((s) => s.length > 0);
    return { prefix: effectiveRoot, tailSegments };
  }

  const normRoot = normalizeComparablePath(effectiveRoot);
  const parsed = path.parse(rawAbs);
  const rest = rawAbs.slice(parsed.root.length);
  const segs = rest.split(/[\\/]+/).filter((s) => s.length > 0);
  let cur = parsed.root;
  for (let i = 0; i <= segs.length; i += 1) {
    if (i > 0) {
      cur = path.join(cur, segs[i - 1]!);
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return null;
      }
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null;
      }
      throw mapFsErrorToDaemonError(err, `"${rawAbs}"`);
    }
    if (normalizeComparablePath(resolveCanonicalPath(cur)) === normRoot) {
      return { prefix: cur, tailSegments: segs.slice(i) };
    }
  }
  return null;
}

export function computeFileSha256(filePath: string, stat: fs.Stats): string {
  const hash = createHash('sha256');
  if (stat.size <= MAX_HASH_BYTES) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        hash.update(chunk.subarray(0, bytesRead));
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest('hex');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.allocUnsafe(TRUNCATED_TEXT_BYTES);
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    hash.update(head.subarray(0, bytesRead));
    hash.update(`:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function scoreSearchMatch(relativePath: string, queryLower: string): number {
  if (queryLower.length === 0) {
    return 1;
  }
  const lower = relativePath.toLowerCase();
  const base = path.posix.basename(lower);
  if (base === queryLower) {
    return 1000;
  }
  if (base.startsWith(queryLower)) {
    return 800 - base.length;
  }
  if (base.includes(queryLower)) {
    return 600 - base.indexOf(queryLower);
  }
  const pathIdx = lower.indexOf(queryLower);
  if (pathIdx >= 0) {
    return 400 - pathIdx;
  }
  let qi = 0;
  let score = 200;
  for (let i = 0; i < lower.length && qi < queryLower.length; i += 1) {
    if (lower[i] === queryLower[qi]) {
      qi += 1;
    } else {
      score -= 1;
    }
  }
  return qi === queryLower.length ? Math.max(1, score) : 0;
}
