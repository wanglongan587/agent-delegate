import path from 'node:path';
import {
  isValidRelativeAllowPath,
  normalizeAllowPath,
  RelativeAllowPathSchema,
} from '@agent-delegate/contracts';

/**
 * macOS HFS+ default-ignorable Unicode characters that filesystems may silently ignore
 * (CVE-2014-9390), matching `@agent-delegate/contracts`'s `isValidRelativeAllowPath`.
 */
const HFS_IGNORABLE_CHAR_REGEX =
  /(?:\u00ad|\u034f|\u061c|\u115f|\u1160|\u17b4|\u17b5|\u180e|\u200b|\u200c|\u200d|\u200e|\u200f|[\u202a-\u202e]|[\u2060-\u206f]|\u3164|\ufeff|\uffa0)/g;

/**
 * Checks whether any segment of `relPath` targets Git repository metadata (`.git`,
 * case-variants, NTFS trailing dot/space aliases, NTFS ADS `.git::$DATA`, HFS+
 * default-ignorable obfuscations, or `GIT~1` shortnames).
 * Permits `.gitignore`, `.gitattributes`, `.github/**`, and `.gitmodules`.
 */
export function isGitMetadataPath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    return false;
  }
  const normalized = relPath.replace(/\\/g, '/');
  for (const seg of normalized.split('/')) {
    if (seg.length === 0) {
      continue;
    }
    const segNoIgnorable = seg.replace(HFS_IGNORABLE_CHAR_REGEX, '');
    const baseBeforeAds = segNoIgnorable.split(':')[0]!;
    const lowerBase = baseBeforeAds.replace(/[. ]+$/, '').toLowerCase();
    if (lowerBase === '.git' || /^git~\d+$/.test(lowerBase)) {
      return true;
    }
  }
  return false;
}

export function isGitMetadataSegmentFast(name: string): boolean {
  if (name.length === 0) {
    return false;
  }
  const c0 = name.charCodeAt(0);
  if (c0 < 0x80 && c0 !== 46 /* '.' */ && c0 !== 103 /* 'g' */ && c0 !== 71 /* 'G' */) {
    return false;
  }
  return isGitMetadataPath(name);
}

/**
 * Validates and normalizes an `allowPaths` list using `@agent-delegate/contracts`
 * `RelativeAllowPathSchema` (rejecting `.git`, traversal, absolute paths, control chars).
 */
export function normalizeAndValidateAllowPaths(allowPaths: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of allowPaths) {
    const parsed = RelativeAllowPathSchema.parse(raw);
    if (!seen.has(parsed)) {
      seen.add(parsed);
      normalized.push(parsed);
    }
  }
  return normalized;
}

/**
 * Exact segment-boundary `allowPaths` match (`src` matches `src` and `src/a.ts`,
 * NOT `src-other/a.ts`). Empty `normalizedAllowPaths` denies all paths.
 */
export function isPathAllowedByAllowPaths(
  relPath: string,
  normalizedAllowPaths: readonly string[],
): boolean {
  const normalized = normalizeAllowPath(relPath);
  if (!isValidRelativeAllowPath(normalized)) {
    return false;
  }
  if (normalizedAllowPaths.length === 0) {
    return false;
  }
  return normalizedAllowPaths.some((rawAllow) => {
    const allow = normalizeAllowPath(rawAllow);
    return normalized === allow || normalized.startsWith(`${allow}/`);
  });
}

/**
 * Pure check evaluating a list of changed workspace-relative paths against `allowPaths`,
 * `readOnly`, and `disableAllTools`.
 */
export function checkPathsAgainstAllowPaths(
  changedPaths: readonly string[],
  opts: {
    readonly allowPaths: readonly string[];
    readonly readOnly?: boolean;
    readonly disableAllTools?: boolean;
  },
): { readonly ok: boolean; readonly outOfScopePaths: readonly string[] } {
  const normalizedAllowPaths =
    opts.allowPaths.length > 0 ? normalizeAndValidateAllowPaths(opts.allowPaths) : [];
  const outOfScope: string[] = [];

  for (const raw of changedPaths) {
    const normalized = normalizeAllowPath(raw);
    if (opts.readOnly === true || opts.disableAllTools === true) {
      outOfScope.push(normalized);
      continue;
    }
    if (!isValidRelativeAllowPath(normalized) || isGitMetadataPath(normalized)) {
      outOfScope.push(normalized);
      continue;
    }
    if (
      normalizedAllowPaths.length > 0 &&
      !isPathAllowedByAllowPaths(normalized, normalizedAllowPaths)
    ) {
      outOfScope.push(normalized);
    }
  }

  return {
    ok: outOfScope.length === 0,
    outOfScopePaths: [...new Set(outOfScope)].sort(),
  };
}

export function toPosixRelative(rootDir: string, targetPath: string): string {
  const rel = path.relative(rootDir, targetPath);
  return rel.split(path.sep).join('/');
}

export function isStrictlyInside(parentDir: string, childPath: string): boolean {
  const rel = path.relative(parentDir, childPath);
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export function selectCrossPlatformPathImpl(
  root: string,
  hostPlatform: NodeJS.Platform = process.platform,
): {
  readonly pathImpl: typeof path.posix | typeof path.win32;
  readonly isForeignSyntheticPath: boolean;
} {
  const isWinDriveOrUnc = /^[A-Za-z]:(?:[\\/]|$)/.test(root) || root.startsWith('\\\\');
  if (isWinDriveOrUnc) {
    return {
      pathImpl: path.win32,
      isForeignSyntheticPath: hostPlatform !== 'win32',
    };
  }
  if (hostPlatform === 'win32' && root.startsWith('/')) {
    return {
      pathImpl: path.posix,
      isForeignSyntheticPath: true,
    };
  }
  return {
    pathImpl: path,
    isForeignSyntheticPath: false,
  };
}

export interface AllowPathsVerifierLike<TBaseline = unknown> {
  (
    cwd: string | null | undefined,
    baseline: TBaseline,
    allowPaths: readonly string[],
    opts?: { readonly readOnly?: boolean; readonly allowWholeWorkspace?: boolean },
  ): Promise<{
    readonly ok: boolean;
    readonly changedPaths: readonly string[];
    readonly outOfScopePaths: readonly string[];
    readonly violations?: readonly { readonly path: string; readonly reason: string }[];
  }>;
}

export interface PostTurnFsProbe {
  resolveRealDirectory(absPath: string): string | null;
  inspectEntry(
    absPath: string,
  ):
    | { readonly kind: 'missing' }
    | { readonly kind: 'error' }
    | { readonly kind: 'symlink'; readonly realTarget: string | null }
    | { readonly kind: 'directory'; readonly hasDotGit: boolean }
    | { readonly kind: 'other' };
}

export async function evaluatePostTurnAllowPathsWithFs<TBaseline>(
  opts: {
    readonly cwd: string | null | undefined;
    readonly baseline: TBaseline;
    readonly allowPaths: readonly string[];
    readonly readOnly?: boolean;
    readonly disableAllTools?: boolean;
    readonly verifier: AllowPathsVerifierLike<TBaseline>;
  },
  fsProbe: PostTurnFsProbe,
): Promise<{
  readonly ok: boolean;
  readonly changedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
}> {
  const effectiveReadOnly = opts.readOnly === true || opts.disableAllTools === true;
  const allowWholeWorkspace = !effectiveReadOnly && opts.allowPaths.length === 0;
  const result = await opts.verifier(opts.cwd, opts.baseline, opts.allowPaths, {
    readOnly: effectiveReadOnly,
    allowWholeWorkspace,
  });

  if (!allowWholeWorkspace) {
    return {
      ok: result.ok,
      changedPaths: result.changedPaths,
      outOfScopePaths: result.outOfScopePaths,
    };
  }

  const normalizedChanged = [
    ...new Set(result.changedPaths.map((p) => normalizeAllowPath(p))),
  ].sort();
  const checked = checkPathsAgainstAllowPaths(normalizedChanged, {
    allowPaths: [],
    readOnly: false,
    disableAllTools: false,
  });

  const authoritativeViolationPaths: string[] = [];
  let hasUnnamedAuthoritativeViolation = false;
  if (Array.isArray(result.violations)) {
    for (const violation of result.violations) {
      if (violation.reason !== 'outside_allow_paths') {
        const normPath = normalizeAllowPath(violation.path);
        if (normPath.length > 0) {
          authoritativeViolationPaths.push(normPath);
        } else {
          hasUnnamedAuthoritativeViolation = true;
        }
      }
    }
  }

  const baselineGitTopLevel = (opts.baseline as { gitTopLevel?: unknown } | null | undefined)
    ?.gitTopLevel;
  const effectiveRoot =
    typeof baselineGitTopLevel === 'string' && baselineGitTopLevel.length > 0
      ? baselineGitTopLevel
      : opts.cwd;

  const extraPathViolations: string[] = [];
  if (typeof effectiveRoot === 'string' && effectiveRoot.length > 0) {
    const { pathImpl, isForeignSyntheticPath } = selectCrossPlatformPathImpl(effectiveRoot);
    const resolvedRoot = pathImpl.resolve(effectiveRoot);
    const canonicalRoot = isForeignSyntheticPath
      ? null
      : fsProbe.resolveRealDirectory(resolvedRoot);

    if (canonicalRoot !== null) {
      for (const changedPath of normalizedChanged) {
        if (!isValidRelativeAllowPath(changedPath) || isGitMetadataPath(changedPath)) {
          continue;
        }
        const segments = changedPath.split('/');
        let currentAbs = canonicalRoot;
        for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
          currentAbs = path.join(currentAbs, segments[segIdx]!);
          const inspected = fsProbe.inspectEntry(currentAbs);
          if (inspected.kind === 'missing') {
            break;
          }
          if (inspected.kind === 'error') {
            extraPathViolations.push(changedPath);
            break;
          }
          if (inspected.kind === 'symlink') {
            const realTarget = inspected.realTarget;
            if (
              realTarget === null ||
              !isStrictlyInside(canonicalRoot, realTarget) ||
              isGitMetadataPath(toPosixRelative(canonicalRoot, realTarget))
            ) {
              extraPathViolations.push(changedPath);
              break;
            }
          } else if (inspected.kind === 'directory' && inspected.hasDotGit) {
            const prefixRel = segments.slice(0, segIdx + 1).join('/');
            extraPathViolations.push(`${prefixRel}/.git`);
          }
        }
      }
    }
  }

  const normalizedChangedSet = new Set(normalizedChanged);
  const extraViolations = result.outOfScopePaths
    .map((p) => normalizeAllowPath(p))
    .filter((p) => !normalizedChangedSet.has(p) || isGitMetadataPath(p));

  const merged = [
    ...new Set([
      ...checked.outOfScopePaths,
      ...authoritativeViolationPaths,
      ...extraPathViolations,
      ...extraViolations,
    ]),
  ].sort();

  return {
    ok: merged.length === 0 && !hasUnnamedAuthoritativeViolation,
    changedPaths: normalizedChanged,
    outOfScopePaths: merged,
  };
}
