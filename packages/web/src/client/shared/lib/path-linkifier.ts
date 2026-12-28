interface ParsedFileTarget {
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly column?: number;
}

const KNOWN_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'md',
  'mdx',
  'txt',
  'rst',
  'adoc',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'lock',
  'rs',
  'py',
  'go',
  'java',
  'kt',
  'rb',
  'php',
  'cs',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'swift',
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'vue',
  'svelte',
  'astro',
  'sql',
  'graphql',
  'gql',
  'prisma',
  'proto',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'cmd',
  'bat',
  'xml',
  'csv',
  'tsv',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'pdf',
]);

const KNOWN_EXTENSIONLESS_FILENAMES: ReadonlySet<string> = new Set([
  'dockerfile',
  'makefile',
  'procfile',
  'license',
  'readme',
  'changelog',
  'gemfile',
  'rakefile',
  'jenkinsfile',
  'vagrantfile',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  '.prettierrc',
  '.eslintrc',
]);

const COMMON_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/octet-stream',
  'application/pdf',
  'application/xml',
  'application/javascript',
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain',
  'text/html',
  'text/css',
  'text/csv',
  'text/javascript',
  'text/markdown',
  'text/xml',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'audio/mpeg',
  'video/mp4',
]);

export function toPosixSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

function isWindowsAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

export function isAbsoluteFilePath(p: string): boolean {
  return p.startsWith('/') || isWindowsAbsolutePath(p);
}

/**
 * Strips `file://` scheme and parses trailing `#L10-L20`, `#L10`, `:42:5`, or `:42` anchors.
 */
export function parseFileTarget(raw: string): ParsedFileTarget {
  let working = raw.trim();
  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  let column: number | undefined;

  if (/^file:\/\//i.test(working)) {
    const hashIdx = working.indexOf('#');
    const hashPart = hashIdx >= 0 ? working.slice(hashIdx) : '';
    const beforeHash = hashIdx >= 0 ? working.slice(0, hashIdx) : working;
    try {
      const url = new URL(beforeHash);
      let pathname = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) {
        pathname = pathname.slice(1);
      }
      working = pathname + hashPart;
    } catch {
      working = working.replace(/^file:\/\/\/?/i, '');
    }
  }

  // Match #L10-L20 or #L10
  const hashLineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(working);
  if (hashLineMatch !== null) {
    lineStart = Number.parseInt(hashLineMatch[1]!, 10);
    if (hashLineMatch[2] !== undefined) {
      lineEnd = Number.parseInt(hashLineMatch[2], 10);
    }
    working = working.slice(0, hashLineMatch.index);
  } else {
    // Strip non-line #anchor if present on a file link (e.g. README.md#section)
    const plainHashIdx = working.indexOf('#');
    if (plainHashIdx > 0) {
      working = working.slice(0, plainHashIdx);
    }
  }

  // Match :line:col or :line (careful not to confuse with Windows drive letter C:)
  const colonMatch = /:(\d+)(?::(\d+))?$/.exec(working);
  if (colonMatch !== null && colonMatch.index > 1) {
    lineStart = lineStart ?? Number.parseInt(colonMatch[1]!, 10);
    if (colonMatch[2] !== undefined) {
      column = Number.parseInt(colonMatch[2], 10);
    }
    working = working.slice(0, colonMatch.index);
  }

  working = toPosixSlashes(working).replace(/^\.\//, '');
  return {
    path: working,
    ...(lineStart !== undefined && Number.isFinite(lineStart) && lineStart > 0
      ? { lineStart }
      : {}),
    ...(lineEnd !== undefined && Number.isFinite(lineEnd) && lineEnd > 0 ? { lineEnd } : {}),
    ...(column !== undefined && Number.isFinite(column) && column > 0 ? { column } : {}),
  };
}

/**
 * Folds an absolute path that lies inside `effectiveRoot` into a clean relative POSIX path.
 * Case-insensitive comparison when either path is a Windows drive path.
 */
export function foldPathToWorkspaceRelative(
  rawPath: string,
  effectiveRoot: string | null | undefined,
): string {
  const normalized = toPosixSlashes(rawPath.trim()).replace(/^\.\//, '');
  if (!effectiveRoot || effectiveRoot.trim().length === 0) {
    return normalized;
  }
  const cleanRoot = toPosixSlashes(effectiveRoot.trim()).replace(/\/+$/, '');
  if (cleanRoot.length === 0) {
    return normalized;
  }
  const isWin = isWindowsAbsolutePath(cleanRoot) || isWindowsAbsolutePath(normalized);
  const cmpPath = isWin ? normalized.toLowerCase() : normalized;
  const cmpRoot = isWin ? cleanRoot.toLowerCase() : cleanRoot;
  if (cmpPath === cmpRoot) {
    return '';
  }
  if (cmpPath.startsWith(`${cmpRoot}/`)) {
    return normalized.slice(cleanRoot.length + 1);
  }
  return normalized;
}

/**
 * Resolves a relative link (e.g. `./img/arch.png` or `../SPEC.md`) against a base file's path.
 */
export function resolveRelativeFilePath(baseFilePath: string, relativeHref: string): string {
  const cleanHref = toPosixSlashes(relativeHref.trim());
  if (isAbsoluteFilePath(cleanHref) || /^file:\/\//i.test(cleanHref)) {
    return cleanHref;
  }
  const basePosix = toPosixSlashes(baseFilePath.trim());
  const slashIdx = basePosix.lastIndexOf('/');
  const baseDir = slashIdx >= 0 ? basePosix.slice(0, slashIdx) : '';
  const combined = baseDir.length > 0 ? `${baseDir}/${cleanHref}` : cleanHref;

  const isLeadingSlash = combined.startsWith('/');
  const winDriveMatch = /^([A-Za-z]:)\/(.*)$/.exec(combined);
  const prefix = winDriveMatch ? `${winDriveMatch[1]}/` : isLeadingSlash ? '/' : '';
  const body = winDriveMatch ? winDriveMatch[2]! : isLeadingSlash ? combined.slice(1) : combined;

  const stack: string[] = [];
  for (const part of body.split('/')) {
    if (part.length === 0 || part === '.') {
      continue;
    }
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (prefix.length === 0) {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }
  return `${prefix}${stack.join('/')}`;
}

/**
 * Determines whether a Markdown href should be intercepted as a local workbench file link
 * (as opposed to an external http/https/mailto URL or pure in-document #anchor).
 */
export function isLocalFileHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0 || trimmed.startsWith('#')) {
    return false;
  }
  if (/^file:\/\//i.test(trimmed)) {
    return true;
  }
  if (isWindowsAbsolutePath(trimmed)) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('mailto:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('//')
  ) {
    return false;
  }
  // Reject unknown URI schemes like `ftp:` or `tel:`
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 1 && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    // Allow file.ts:42 (colon followed by digits)
    const afterColon = trimmed.slice(colonIdx + 1);
    if (!/^\d+(?::\d+)?$/.test(afterColon)) {
      return false;
    }
  }
  return !/[\x00-\x1F\x7F]/.test(trimmed);
}

/**
 * High-accuracy backtick inline code chip detector (Section 4.2):
 * - Excludes URI schemes, common MIME types, whitespace, CLI flags, and unscoped @pkg names
 * - Matches Condition A: path with `/` or `\` ending in a known code/doc extension or known engineering filename
 * - Matches Condition B: single-segment root filename present in `knownFiles` index
 */
export function isClickableBacktickPath(
  rawToken: string,
  knownFiles?: ReadonlySet<string>,
  knownTopLevelDirs?: ReadonlySet<string>,
): boolean {
  const trimmed = rawToken.trim();
  if (trimmed.length < 2 || trimmed.length > 320) {
    return false;
  }
  if (/[\s\r\n\t]/.test(trimmed)) {
    return false;
  }
  if (/["'|<>&$;]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('-')) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  // Exclude URI schemes (except file://)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^file:\/\//i.test(trimmed)) {
    return false;
  }
  if (
    lower.startsWith('mailto:') ||
    lower.startsWith('data:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('blob:')
  ) {
    return false;
  }
  // Exclude common MIME types
  if (COMMON_MIME_TYPES.has(lower)) {
    return false;
  }

  const parsed = parseFileTarget(trimmed);
  const p = parsed.path;
  if (p.length === 0) {
    return false;
  }

  const inKnownFiles =
    knownFiles !== undefined &&
    knownFiles.size > 0 &&
    (knownFiles.has(p) || knownFiles.has(p.toLowerCase()));

  // Reject `/` leading paths (e.g. HTTP routes `/api/workspaces`, `/token`) unless stripped target is in `knownFiles`
  if (trimmed.startsWith('/')) {
    return inKnownFiles;
  }

  // Condition B: exact match in current channel known files index (covers root AGENTS.md, package.json, etc.)
  if (inKnownFiles) {
    return true;
  }

  const hasSeparator = p.includes('/');
  if (!hasSeparator) {
    return false;
  }

  // Reject npm scoped package names like `@agent-delegate/web` unless `@scope` is a known top-level workspace dir
  if (p.startsWith('@')) {
    const firstSeg = p.split('/')[0] ?? '';
    if (knownTopLevelDirs === undefined || !knownTopLevelDirs.has(firstSeg)) {
      return false;
    }
  }

  // Condition A: multi-segment path ending with known file extension or engineering filename (Unicode-safe)
  const segments = p.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return false;
  }
  const validSegmentRe = /^[\p{L}\p{N}._@()+\[\]-]+$/u;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) {
      continue;
    }
    if (!validSegmentRe.test(seg)) {
      return false;
    }
  }
  const base = segments[segments.length - 1]!;
  const baseLower = base.toLowerCase();
  if (KNOWN_EXTENSIONLESS_FILENAMES.has(baseLower)) {
    return true;
  }
  const dotIdx = baseLower.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < baseLower.length - 1) {
    const ext = baseLower.slice(dotIdx + 1);
    return KNOWN_FILE_EXTENSIONS.has(ext);
  }

  return false;
}

export function isImageFilePath(filePath: string): boolean {
  const clean = filePath.trim().toLowerCase();
  return /\.(png|jpe?g|gif|webp|svg|ico)$/.test(clean);
}

export function isMarkdownFilePath(filePath: string): boolean {
  const clean = filePath.trim().toLowerCase();
  return /\.(md|mdx)$/.test(clean);
}

export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}
