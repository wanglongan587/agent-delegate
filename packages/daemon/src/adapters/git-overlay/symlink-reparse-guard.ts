import fs from 'node:fs';
import { normalizeAllowPath } from '@agent-delegate/contracts';
import path from 'node:path';
import { getErrnoCode } from '../../config/index.js';
import {
  isGitMetadataPath,
  isPathAllowedByAllowPaths,
  isStrictlyInside,
  toPosixRelative,
} from '../../domain/allow-paths/path-policy.js';
import { execGitRaw } from './git-exec-and-fingerprints.js';
import type { AllowPathViolation } from './types.js';

function resolvePossiblyNonExistentRealPath(
  absPath: string,
): { ok: true; realPath: string } | { ok: false; reason: string } {
  try {
    return { ok: true, realPath: fs.realpathSync(absPath) };
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ELOOP') {
      return { ok: false, reason: 'Symlink loop (ELOOP) detected.' };
    }
    if (code !== 'ENOENT') {
      return { ok: false, reason: `Unable to resolve symlink target (${code ?? 'error'}).` };
    }
  }

  // Handle dangling symlinks by resolving the symlink chain manually with a bounded hop count.
  let current = absPath;
  const maxHops = 40;
  for (let hop = 0; hop < maxHops; hop += 1) {
    // Walk up to longest existing ancestor to resolve any symlinked parent dirs.
    let probe = current;
    const tail: string[] = [];
    let resolvedViaLink = false;

    while (probe !== path.dirname(probe)) {
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(probe);
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          tail.unshift(path.basename(probe));
          probe = path.dirname(probe);
          continue;
        }
        return { ok: false, reason: 'Failed to inspect symlink ancestor.' };
      }

      if (lst.isSymbolicLink()) {
        const target = fs.readlinkSync(probe);
        const expanded = path.isAbsolute(target)
          ? path.resolve(target)
          : path.resolve(path.dirname(probe), target);
        current = tail.length > 0 ? path.resolve(expanded, ...tail) : expanded;
        resolvedViaLink = true;
        break;
      }

      // Existing non-symlink ancestor found: canonicalize it and re-attach tail.
      const realAncestor = fs.realpathSync(probe);
      return {
        ok: true,
        realPath: tail.length > 0 ? path.resolve(realAncestor, ...tail) : realAncestor,
      };
    }

    if (!resolvedViaLink) {
      return { ok: true, realPath: path.resolve(current) };
    }
  }

  return { ok: false, reason: 'Symlink resolution exceeded maximum hop limit.' };
}

export async function queryGitIndexSymlinks(
  gitTopLevel: string,
  paths: readonly string[],
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  if (paths.length === 0) {
    return result;
  }

  const batchSize = 200;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const batch = paths.slice(offset, offset + batchSize);
    const raw = await execGitRaw(gitTopLevel, ['ls-files', '--stage', '-z', '--', ...batch]);
    if (!raw.ok || raw.stdout.length === 0) {
      continue;
    }

    for (const token of raw.stdout.split('\0')) {
      if (token.length === 0) {
        continue;
      }
      const tabIdx = token.indexOf('\t');
      if (tabIdx <= 0) {
        continue;
      }
      const meta = token.slice(0, tabIdx).trim().split(/\s+/);
      const mode = meta[0];
      const sha = meta[1];
      const filePath = token.slice(tabIdx + 1);
      if (mode === '120000' && sha !== undefined && sha.length > 0 && filePath.length > 0) {
        const normalized = normalizeAllowPath(filePath);
        let shas = result.get(normalized);
        if (shas === undefined) {
          shas = new Set<string>();
          result.set(normalized, shas);
        }
        shas.add(sha);
      }
    }
  }

  return result;
}

export async function queryGitTreeSymlinks(
  gitTopLevel: string,
  treeIsh: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (paths.length === 0) {
    return result;
  }

  const batchSize = 200;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const batch = paths.slice(offset, offset + batchSize);
    const raw = await execGitRaw(gitTopLevel, ['ls-tree', '-r', '-z', treeIsh, '--', ...batch]);
    if (!raw.ok || raw.stdout.length === 0) {
      continue;
    }

    for (const token of raw.stdout.split('\0')) {
      if (token.length === 0) {
        continue;
      }
      const tabIdx = token.indexOf('\t');
      if (tabIdx <= 0) {
        continue;
      }
      const meta = token.slice(0, tabIdx).trim().split(/\s+/);
      const mode = meta[0];
      const sha = meta[2];
      const filePath = token.slice(tabIdx + 1);
      if (mode === '120000' && sha !== undefined && sha.length > 0 && filePath.length > 0) {
        result.set(normalizeAllowPath(filePath), sha);
      }
    }
  }

  return result;
}

export async function readGitBlobTarget(gitTopLevel: string, sha: string): Promise<string | null> {
  const raw = await execGitRaw(gitTopLevel, ['cat-file', 'blob', sha]);
  if (!raw.ok) {
    return null;
  }
  return raw.stdout;
}

export function validateSymlinkTarget(params: {
  readonly realRoot: string;
  readonly gitDir: string | null;
  readonly normalizedRelPath: string;
  readonly linkAbsPath: string;
  readonly probeAbsPath: string;
  readonly rawTarget: string;
  readonly normalizedAllowPaths: readonly string[];
  readonly normalizedReadonlyPaths?: readonly string[];
  readonly allowWholeWorkspace: boolean;
  readonly sourcePrefix?: string;
}): AllowPathViolation | null {
  const label = params.sourcePrefix ? `${params.sourcePrefix} symlink` : 'Symlink';

  if (params.rawTarget.length === 0 || params.rawTarget.includes('\0')) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" has an empty or NUL-containing target.`,
    };
  }

  const lexicalTarget = path.isAbsolute(params.rawTarget)
    ? path.resolve(params.rawTarget)
    : path.resolve(path.dirname(params.linkAbsPath), params.rawTarget);

  if (!isStrictlyInside(params.realRoot, lexicalTarget)) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" points outside workspace root ("${params.rawTarget}").`,
    };
  }

  const canonical = resolvePossiblyNonExistentRealPath(params.probeAbsPath);
  if (!canonical.ok) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" failed safe resolution: ${canonical.reason}`,
    };
  }

  if (!isStrictlyInside(params.realRoot, canonical.realPath)) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" canonically escapes workspace root ("${params.rawTarget}").`,
    };
  }

  if (
    params.gitDir !== null &&
    (canonical.realPath === params.gitDir || isStrictlyInside(params.gitDir, canonical.realPath))
  ) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" targets protected Git metadata ("${params.rawTarget}").`,
    };
  }

  const targetRel = toPosixRelative(params.realRoot, canonical.realPath);
  if (isGitMetadataPath(targetRel)) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" targets protected .git metadata ("${params.rawTarget}").`,
    };
  }
  if (
    params.normalizedReadonlyPaths?.length &&
    isPathAllowedByAllowPaths(targetRel, params.normalizedReadonlyPaths)
  ) {
    return {
      path: params.normalizedRelPath,
      reason: 'readonly_path_locked',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" targets locked readonlyPath "${targetRel}".`,
    };
  }

  if (
    !params.allowWholeWorkspace &&
    !isPathAllowedByAllowPaths(targetRel, params.normalizedAllowPaths)
  ) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" targets "${targetRel}" outside allowPaths.`,
    };
  }

  // Reject dangling symlinks (target does not exist on disk) even when pointing inside allowPaths.
  try {
    const resolvedExisting = fs.realpathSync(params.probeAbsPath);
    if (!isStrictlyInside(params.realRoot, resolvedExisting)) {
      return {
        path: params.normalizedRelPath,
        reason: 'symlink_escape',
        symlinkTarget: params.rawTarget,
        message: `${label} "${params.normalizedRelPath}" resolved outside workspace root ("${params.rawTarget}").`,
      };
    }
  } catch (err) {
    const code = getErrnoCode(err);
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message:
        code === 'ENOENT'
          ? `${label} "${params.normalizedRelPath}" is dangling (target "${params.rawTarget}" does not exist).`
          : `${label} "${params.normalizedRelPath}" target could not be resolved (${code ?? 'error'}).`,
    };
  }

  return null;
}

export function checkSymlinkEscapeForChangedPath(params: {
  readonly realRoot: string;
  readonly gitDir: string | null;
  readonly normalizedRelPath: string;
  readonly normalizedAllowPaths: readonly string[];
  readonly normalizedReadonlyPaths?: readonly string[];
  readonly allowWholeWorkspace: boolean;
}): AllowPathViolation | null {
  const segments = params.normalizedRelPath.split('/');
  let currentAbs = params.realRoot;

  for (const seg of segments) {
    currentAbs = path.join(currentAbs, seg);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(currentAbs);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return null;
      }
      throw err;
    }

    if (!lst.isSymbolicLink()) {
      continue;
    }

    const rawTarget = fs.readlinkSync(currentAbs);
    const violation = validateSymlinkTarget({
      realRoot: params.realRoot,
      gitDir: params.gitDir,
      normalizedRelPath: params.normalizedRelPath,
      linkAbsPath: currentAbs,
      probeAbsPath: currentAbs,
      rawTarget,
      normalizedAllowPaths: params.normalizedAllowPaths,
      ...(params.normalizedReadonlyPaths
        ? { normalizedReadonlyPaths: params.normalizedReadonlyPaths }
        : {}),
      allowWholeWorkspace: params.allowWholeWorkspace,
    });
    if (violation !== null) {
      return violation;
    }
  }

  return null;
}
