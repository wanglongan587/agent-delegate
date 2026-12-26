import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PermissionRequest, ToolCategory } from '@agent-delegate/contracts';
import { getErrnoCode } from '../../../config/index.js';
import {
  extractCwdPathsFromRawInput,
  extractToolTargets,
} from '../../../domain/tools/tool-categorizer.js';
import { sanitizePlainJson } from './event-stream.js';

function canonicalSerializePlainJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerializePlainJson(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const sortedKeys = Object.keys(rec).sort();
  const pairs = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${canonicalSerializePlainJson(rec[key])}`,
  );
  return `{${pairs.join(',')}}`;
}

function hashCanonicalRawInput(rawInput: unknown): string {
  const sanitized = sanitizePlainJson(rawInput);
  if (sanitized === undefined) {
    return 'none';
  }
  const canonical = canonicalSerializePlainJson(sanitized);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

const MAX_GRANT_SYMLINK_HOPS = 40;

function canonicalizeAbsolutePathForGrant(rawAbsPath: string): string {
  const fallbackLexical = path.resolve(rawAbsPath);
  try {
    return fs.realpathSync(rawAbsPath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return fallbackLexical;
    }
  }

  const root = path.parse(fallbackLexical).root;
  const rawRoot = path.parse(rawAbsPath).root;
  const queue = rawAbsPath
    .slice(rawRoot.length)
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0);

  let resolved = root;
  let existingPrefix = true;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '.') {
      continue;
    }
    if (seg === '..') {
      if (existingPrefix) {
        resolved = path.dirname(resolved);
      } else {
        resolved = resolved.endsWith(path.sep) ? `${resolved}..` : `${resolved}${path.sep}..`;
      }
      continue;
    }

    if (!existingPrefix) {
      resolved = resolved.endsWith(path.sep) ? `${resolved}${seg}` : `${resolved}${path.sep}${seg}`;
      continue;
    }

    const candidate = path.join(resolved, seg);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        existingPrefix = false;
        resolved = candidate;
        continue;
      }
      return fallbackLexical;
    }

    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_GRANT_SYMLINK_HOPS) {
        return fallbackLexical;
      }
      let target: string;
      try {
        target = fs.readlinkSync(candidate);
      } catch {
        return fallbackLexical;
      }
      const cleanTarget =
        process.platform === 'win32' && target.startsWith('\\\\?\\')
          ? target.startsWith('\\\\?\\UNC\\')
            ? `\\\\${target.slice(8)}`
            : target.slice(4)
          : target;
      let targetParts: string[];
      if (path.isAbsolute(cleanTarget)) {
        const targetRoot = path.parse(cleanTarget).root;
        resolved =
          process.platform === 'win32' && (targetRoot === '\\' || targetRoot === '/')
            ? root
            : targetRoot;
        targetParts = cleanTarget
          .slice(targetRoot.length)
          .split(/[\\/]+/)
          .filter((part) => part.length > 0);
      } else {
        targetParts = cleanTarget.split(/[\\/]+/).filter((part) => part.length > 0);
      }
      queue.unshift(...targetParts);
      continue;
    }

    resolved = candidate;
    if (!lst.isDirectory()) {
      existingPrefix = false;
    }
  }

  return resolved;
}

/**
 * Canonicalizes a filesystem path (`cwd` or `targetPath`) for session grant caching using
 * kernel-exact `fs.realpathSync` with a bounded left-to-right POSIX symlink walker on
 * `ENOENT`/`ENOTDIR` (resolving dangling-symlink relative targets against the physical parent
 * realpath and preserving POSIX symlink-before-`..` semantics without ever throwing).
 */
export function canonicalizeCwdPathForGrant(rawCwd: string, baseDir?: string): string {
  const trimmed = rawCwd.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (trimmed.startsWith('~')) {
    return trimmed;
  }

  if (path.isAbsolute(trimmed)) {
    return canonicalizeAbsolutePathForGrant(trimmed);
  }

  if (typeof baseDir === 'string' && baseDir.trim().length > 0 && !baseDir.trim().startsWith('~')) {
    const trimmedBase = baseDir.trim();
    const canonicalBase = canonicalizeAbsolutePathForGrant(
      path.isAbsolute(trimmedBase) ? trimmedBase : path.resolve(trimmedBase),
    );
    const rawCombined = canonicalBase.endsWith(path.sep)
      ? `${canonicalBase}${trimmed}`
      : `${canonicalBase}${path.sep}${trimmed}`;
    return canonicalizeAbsolutePathForGrant(rawCombined);
  }

  return trimmed;
}

function canonicalizeTargetPathsForGrant(
  category: ToolCategory,
  targetPaths: readonly string[],
  absNormCwds: readonly string[],
): string[] {
  const trimmedPaths = targetPaths.map((p) => p.trim()).filter((p) => p.length > 0);
  if (trimmedPaths.length === 0) {
    return [];
  }
  if (category === 'mcp' || category === 'other') {
    return [...new Set(trimmedPaths)];
  }

  const out = new Set<string>();
  for (const tp of trimmedPaths) {
    if (tp.startsWith('~')) {
      out.add(tp);
      continue;
    }
    if (path.isAbsolute(tp)) {
      const canonical = canonicalizeCwdPathForGrant(tp);
      if (canonical.length > 0) {
        out.add(canonical);
      }
      continue;
    }
    if (absNormCwds.length > 0) {
      for (const baseCwd of absNormCwds) {
        const canonical = canonicalizeCwdPathForGrant(tp, baseCwd);
        if (canonical.length > 0) {
          out.add(canonical);
        }
      }
      continue;
    }
    out.add(tp);
  }
  return [...out];
}

interface ComputedGrantSnapshot {
  readonly grantKey: string;
  readonly persistedTargetPaths: string[];
  readonly normCwds: string[];
}

export function computeGrantSnapshot(input: {
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly targetPaths?: readonly string[];
  readonly cwdPaths?: readonly string[];
  readonly command?: string | null;
  readonly rawInput?: unknown;
}): ComputedGrantSnapshot {
  const normTool = input.toolName.trim().toLowerCase();
  const normCwds = [
    ...new Set(
      [...(input.cwdPaths ?? []), ...extractCwdPathsFromRawInput(input.rawInput)]
        .map((p) => canonicalizeCwdPathForGrant(p))
        .filter((p) => p.length > 0),
    ),
  ].sort();
  const absNormCwds = normCwds.filter((p) => path.isAbsolute(p));

  const explicitTargetPaths = (input.targetPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const persistedTargetPaths = canonicalizeTargetPathsForGrant(
    input.category,
    explicitTargetPaths,
    absNormCwds,
  );

  const normPaths =
    explicitTargetPaths.length > 0 || input.category === 'mcp' || input.category === 'other'
      ? [...persistedTargetPaths].sort()
      : canonicalizeTargetPathsForGrant(
          input.category,
          extractToolTargets(input.toolName, input.rawInput).targetPaths,
          absNormCwds,
        ).sort();

  const normCommand =
    typeof input.command === 'string' ? input.command.trim().replace(/\s+/g, ' ') : '';

  const mustBindRawInput =
    input.category === 'mcp' ||
    input.category === 'other' ||
    (explicitTargetPaths.length === 0 && normCommand.length === 0);

  let grantKey: string;
  if (!mustBindRawInput && normCwds.length === 0) {
    grantKey = JSON.stringify([input.category, normTool, normPaths, normCommand]);
  } else if (mustBindRawInput && normCwds.length === 0) {
    const inputDigest =
      input.rawInput !== undefined ? hashCanonicalRawInput(input.rawInput) : 'none';
    grantKey = JSON.stringify([input.category, normTool, normPaths, normCommand, inputDigest]);
  } else {
    const inputDigest = mustBindRawInput
      ? input.rawInput !== undefined
        ? hashCanonicalRawInput(input.rawInput)
        : 'none'
      : null;
    grantKey = JSON.stringify([
      input.category,
      normTool,
      normPaths,
      normCommand,
      inputDigest,
      normCwds,
    ]);
  }

  return { grantKey, persistedTargetPaths, normCwds };
}

export function computeSessionGrantKey(input: {
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly targetPaths?: readonly string[];
  readonly cwdPaths?: readonly string[];
  readonly command?: string | null;
  readonly rawInput?: unknown;
}): string {
  return computeGrantSnapshot(input).grantKey;
}

const GRANT_SNAPSHOT_MARKER_KEY = '__agentDelegateGrantSnapshotV1' as const;

interface PersistedGrantSnapshotEnvelope {
  readonly [GRANT_SNAPSHOT_MARKER_KEY]: 1;
  readonly grantKey: string;
  readonly customGrantKey: boolean;
  readonly hasRawInput: boolean;
  readonly rawInput?: unknown;
}

interface UnwrappedPermissionRequest {
  readonly request: PermissionRequest;
  readonly frozenGrantKey: string | null;
  readonly corruptedEnvelope: boolean;
}

export function wrapPersistedRawInput(
  grantKey: string,
  customGrantKey: boolean,
  sanitizedRawInput: unknown,
): PersistedGrantSnapshotEnvelope {
  if (sanitizedRawInput === undefined) {
    return {
      [GRANT_SNAPSHOT_MARKER_KEY]: 1,
      grantKey,
      customGrantKey,
      hasRawInput: false,
    };
  }
  return {
    [GRANT_SNAPSHOT_MARKER_KEY]: 1,
    grantKey,
    customGrantKey,
    hasRawInput: true,
    rawInput: sanitizedRawInput,
  };
}

function isPersistedGrantSnapshotEnvelope(value: unknown): value is PersistedGrantSnapshotEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (
    !Object.prototype.hasOwnProperty.call(rec, GRANT_SNAPSHOT_MARKER_KEY) ||
    !Object.prototype.hasOwnProperty.call(rec, 'grantKey') ||
    !Object.prototype.hasOwnProperty.call(rec, 'customGrantKey') ||
    !Object.prototype.hasOwnProperty.call(rec, 'hasRawInput')
  ) {
    return false;
  }
  if (rec[GRANT_SNAPSHOT_MARKER_KEY] !== 1) {
    return false;
  }
  if (typeof rec['grantKey'] !== 'string' || rec['grantKey'].trim().length === 0) {
    return false;
  }
  if (typeof rec['customGrantKey'] !== 'boolean' || typeof rec['hasRawInput'] !== 'boolean') {
    return false;
  }
  const keys = Object.keys(rec);
  if (rec['hasRawInput'] === false) {
    return keys.length === 4 && !Object.prototype.hasOwnProperty.call(rec, 'rawInput');
  }
  return keys.length === 5 && Object.prototype.hasOwnProperty.call(rec, 'rawInput');
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function isSortedUniqueNonEmptyStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      return false;
    }
    if (i > 0 && !(value[i - 1] < item)) {
      return false;
    }
  }
  return true;
}

function isValidFrozenGrantKeyForRequest(
  envelope: PersistedGrantSnapshotEnvelope,
  request: PermissionRequest,
): boolean {
  if (envelope.grantKey.trim().length === 0) {
    return false;
  }
  if (envelope.customGrantKey) {
    return true;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.grantKey);
  } catch {
    return false;
  }
  if (
    !Array.isArray(parsed) ||
    (parsed.length !== 4 && parsed.length !== 5 && parsed.length !== 6)
  ) {
    return false;
  }

  const normTool = request.toolName.trim().toLowerCase();
  const normCommand =
    typeof request.command === 'string' ? request.command.trim().replace(/\s+/g, ' ') : '';

  if (parsed[0] !== request.category || parsed[1] !== normTool || parsed[3] !== normCommand) {
    return false;
  }

  if (!isSortedUniqueNonEmptyStringArray(parsed[2])) {
    return false;
  }
  const frozenPaths = parsed[2];

  if (request.targetPaths.length > 0) {
    const expectedExplicitPaths = [...new Set(request.targetPaths)].sort();
    if (!arraysEqual(frozenPaths, expectedExplicitPaths)) {
      return false;
    }
  } else if (request.category === 'mcp' || request.category === 'other') {
    if (frozenPaths.length !== 0) {
      return false;
    }
  } else {
    const rawExtractedTargets = extractToolTargets(request.toolName, request.rawInput).targetPaths;
    if (rawExtractedTargets.length === 0 && frozenPaths.length !== 0) {
      return false;
    }
  }

  const expectedMustBindRawInput =
    request.category === 'mcp' ||
    request.category === 'other' ||
    (request.targetPaths.length === 0 && normCommand.length === 0);

  const expectedDigest = expectedMustBindRawInput
    ? request.rawInput !== undefined
      ? hashCanonicalRawInput(request.rawInput)
      : 'none'
    : null;

  if (parsed.length === 4) {
    return !expectedMustBindRawInput && extractCwdPathsFromRawInput(request.rawInput).length === 0;
  }
  if (parsed.length === 5) {
    return (
      expectedMustBindRawInput &&
      parsed[4] === expectedDigest &&
      extractCwdPathsFromRawInput(request.rawInput).length === 0
    );
  }

  if (parsed[4] !== expectedDigest) {
    return false;
  }
  return isSortedUniqueNonEmptyStringArray(parsed[5]) && parsed[5].length > 0;
}

export function unwrapPersistedPermissionRequest(
  persisted: PermissionRequest,
): UnwrappedPermissionRequest {
  if (!isPersistedGrantSnapshotEnvelope(persisted.rawInput)) {
    return { request: persisted, frozenGrantKey: null, corruptedEnvelope: false };
  }

  const envelope = persisted.rawInput;
  const { rawInput: _wrapped, ...rest } = persisted;
  const cleanRequest: PermissionRequest = envelope.hasRawInput
    ? ({ ...rest, rawInput: envelope.rawInput } as PermissionRequest)
    : (rest as PermissionRequest);

  if (!isValidFrozenGrantKeyForRequest(envelope, cleanRequest)) {
    return { request: persisted, frozenGrantKey: null, corruptedEnvelope: true };
  }

  return { request: cleanRequest, frozenGrantKey: envelope.grantKey, corruptedEnvelope: false };
}
