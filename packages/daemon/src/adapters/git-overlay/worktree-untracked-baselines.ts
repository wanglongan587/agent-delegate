import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EntityIdSchema, normalizeAllowPath } from '@agent-delegate/contracts';
import {
  assertPathContained,
  getErrnoCode,
  resolveIntegrationWorktreeDir,
  type StatePaths,
} from '../../config/index.js';
import {
  extractPlanIdFromIntegrationBranch,
  isSameOrInsideDir,
  parsePorcelainStatusZ,
  safeRealpath,
  validateGitBranchName,
  validateSafeEntityId,
} from './worktree-git-parsers.js';
import type { ParsedStatusRecord, WorktreeRuntimeContext } from './worktree-types.js';

const FILE_HASH_CHUNK_BYTES = 64 * 1024;
const GIT_ADD_PATHSPEC_CHUNK_SIZE = 200;

type WorktreeEntryFingerprint =
  | { readonly kind: 'missing' }
  | { readonly kind: 'special' }
  | { readonly kind: 'symlink'; readonly target: string }
  | { readonly kind: 'dir'; readonly nestedGitHead?: string | null }
  | {
      readonly kind: 'file';
      readonly size: number;
      readonly execMode: number;
      readonly sha256: string;
    };

interface SubtaskUntrackedBaselineFile {
  readonly version: 1;
  readonly planId: string;
  readonly subtaskId: string;
  readonly entries: Record<string, WorktreeEntryFingerprint>;
}

function hashRegularFileNoFollow(
  absPath: string,
): { readonly size: number; readonly execMode: number; readonly sha256: string } | null {
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollowFlag);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR') {
      return null;
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return null;
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(FILE_HASH_CHUNK_BYTES);
    for (;;) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.byteLength, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buf.subarray(0, bytesRead));
    }
    return {
      size: st.size,
      execMode: st.mode & 0o111,
      sha256: hash.digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function fingerprintWorktreePath(absPath: string): WorktreeEntryFingerprint {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return { kind: 'missing' };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    return {
      kind: 'symlink',
      target: fs.readlinkSync(absPath),
    };
  }

  if (st.isDirectory()) {
    const nestedGitPath = path.join(absPath, '.git');
    let nestedGitHead: string | null | undefined;
    try {
      const nestedStat = fs.lstatSync(nestedGitPath);
      if (nestedStat.isDirectory()) {
        const headHash = hashRegularFileNoFollow(path.join(nestedGitPath, 'HEAD'));
        nestedGitHead = headHash ? headHash.sha256 : null;
      } else if (nestedStat.isFile()) {
        const dotGitHash = hashRegularFileNoFollow(nestedGitPath);
        nestedGitHead = dotGitHash ? dotGitHash.sha256 : null;
      }
    } catch {
      // No nested .git marker.
    }
    return nestedGitHead !== undefined ? { kind: 'dir', nestedGitHead } : { kind: 'dir' };
  }

  if (st.isFile()) {
    const hashed = hashRegularFileNoFollow(absPath);
    if (hashed === null) {
      return { kind: 'special' };
    }
    return {
      kind: 'file',
      size: hashed.size,
      execMode: hashed.execMode,
      sha256: hashed.sha256,
    };
  }

  return { kind: 'special' };
}

function worktreeFingerprintsEqual(
  a: WorktreeEntryFingerprint,
  b: WorktreeEntryFingerprint,
): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'missing':
    case 'special':
      return true;
    case 'symlink':
      return b.kind === 'symlink' && a.target === b.target;
    case 'dir':
      return b.kind === 'dir' && a.nestedGitHead === b.nestedGitHead;
    case 'file':
      return (
        b.kind === 'file' && a.size === b.size && a.execMode === b.execMode && a.sha256 === b.sha256
      );
  }
}

function isValidWorktreeEntryFingerprint(value: unknown): value is WorktreeEntryFingerprint {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  switch (obj['kind']) {
    case 'missing':
    case 'special':
      return true;
    case 'symlink':
      return typeof obj['target'] === 'string';
    case 'dir':
      return (
        obj['nestedGitHead'] === undefined ||
        obj['nestedGitHead'] === null ||
        typeof obj['nestedGitHead'] === 'string'
      );
    case 'file':
      return (
        typeof obj['size'] === 'number' &&
        typeof obj['execMode'] === 'number' &&
        typeof obj['sha256'] === 'string'
      );
    default:
      return false;
  }
}

function getBaselinesRootDir(statePaths: StatePaths): string {
  const dir = path.join(statePaths.worktreesDir, '.baselines');
  assertPathContained(statePaths.worktreesDir, dir);
  return dir;
}

function getSubtaskBaselineFilePath(
  statePaths: StatePaths,
  planId: string,
  subtaskId: string,
): string {
  const validPlanId = validateSafeEntityId(planId, 'planId');
  const validSubtaskId = validateSafeEntityId(subtaskId, 'subtaskId');
  const root = getBaselinesRootDir(statePaths);
  const filePath = path.join(root, validPlanId, `${validSubtaskId}.json`);
  assertPathContained(root, filePath);
  return filePath;
}

function resolveBaselineIdentity(
  statePaths: StatePaths,
  subtaskWorktreePath: string,
  explicitPlanId?: string,
  explicitSubtaskId?: string,
): { readonly planId: string; readonly subtaskId: string } | null {
  if (explicitPlanId !== undefined && explicitSubtaskId !== undefined) {
    return {
      planId: validateSafeEntityId(explicitPlanId, 'planId'),
      subtaskId: validateSafeEntityId(explicitSubtaskId, 'subtaskId'),
    };
  }
  const baseCandidates = [
    path.resolve(statePaths.subtaskWorktreesDir),
    safeRealpath(statePaths.subtaskWorktreesDir),
  ];
  const targetCandidates = [path.resolve(subtaskWorktreePath), safeRealpath(subtaskWorktreePath)];
  for (const baseDir of baseCandidates) {
    for (const targetDir of targetCandidates) {
      if (!isSameOrInsideDir(baseDir, targetDir)) {
        continue;
      }
      const rel = path.relative(baseDir, targetDir);
      const parts = rel.split(path.sep).filter((p) => p.length > 0);
      if (parts.length !== 2) {
        continue;
      }
      const planParsed = EntityIdSchema.safeParse(parts[0]);
      const subtaskParsed = EntityIdSchema.safeParse(parts[1]);
      if (planParsed.success && subtaskParsed.success) {
        return { planId: planParsed.data, subtaskId: subtaskParsed.data };
      }
    }
  }
  return null;
}

export function deleteSubtaskUntrackedBaseline(
  statePaths: StatePaths,
  planId: string,
  subtaskId: string,
): void {
  const baselinesRoot = getBaselinesRootDir(statePaths);
  const filePath = getSubtaskBaselineFilePath(statePaths, planId, subtaskId);
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore best-effort cleanup errors.
  }
  const planDir = path.dirname(filePath);
  for (const dir of [planDir, baselinesRoot]) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      // Ignore non-empty or concurrently modified directory.
    }
  }
}

export function deletePlanUntrackedBaselines(statePaths: StatePaths, planId: string): void {
  const validPlanId = validateSafeEntityId(planId, 'planId');
  const baselinesRoot = getBaselinesRootDir(statePaths);
  const planDir = path.join(baselinesRoot, validPlanId);
  assertPathContained(baselinesRoot, planDir);
  try {
    fs.rmSync(planDir, { recursive: true, force: true });
  } catch {
    // Ignore best-effort cleanup errors.
  }
  try {
    if (fs.existsSync(baselinesRoot) && fs.readdirSync(baselinesRoot).length === 0) {
      fs.rmdirSync(baselinesRoot);
    }
  } catch {
    // Ignore non-empty or concurrently modified directory.
  }
}

export function loadSubtaskUntrackedBaseline(
  statePaths: StatePaths,
  subtaskWorktreePath: string,
  explicitPlanId?: string,
  explicitSubtaskId?: string,
): Map<string, WorktreeEntryFingerprint> {
  const identity = resolveBaselineIdentity(
    statePaths,
    subtaskWorktreePath,
    explicitPlanId,
    explicitSubtaskId,
  );
  if (identity === null) {
    return new Map();
  }
  const filePath = getSubtaskBaselineFilePath(statePaths, identity.planId, identity.subtaskId);
  if (!fs.existsSync(filePath)) {
    return new Map();
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SubtaskUntrackedBaselineFile>;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      parsed.entries === null ||
      typeof parsed.entries !== 'object'
    ) {
      return new Map();
    }
    const map = new Map<string, WorktreeEntryFingerprint>();
    for (const [key, fp] of Object.entries(parsed.entries)) {
      if (typeof key === 'string' && key.length > 0 && isValidWorktreeEntryFingerprint(fp)) {
        map.set(normalizeAllowPath(key), fp);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

export async function captureSubtaskUntrackedBaseline(
  ctx: WorktreeRuntimeContext,
  planId: string,
  subtaskId: string,
  subtaskWorktreePath: string,
): Promise<void> {
  deleteSubtaskUntrackedBaseline(ctx.statePaths, planId, subtaskId);
  const statusStdout = await ctx.execGitOrThrow(subtaskWorktreePath, [
    'status',
    '--porcelain=v1',
    '-z',
    '-uall',
  ]);
  const statusRecords = parsePorcelainStatusZ(statusStdout);
  const realWorktreeRoot = safeRealpath(subtaskWorktreePath);
  const entries: Record<string, WorktreeEntryFingerprint> = {};
  let count = 0;

  for (const rec of statusRecords) {
    if (rec.xy !== '??' || rec.path.length === 0) {
      continue;
    }
    const absPath = path.join(realWorktreeRoot, rec.path);
    entries[rec.path] = fingerprintWorktreePath(absPath);
    count += 1;
  }

  if (count === 0) {
    return;
  }

  const filePath = getSubtaskBaselineFilePath(ctx.statePaths, planId, subtaskId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload: SubtaskUntrackedBaselineFile = {
    version: 1,
    planId,
    subtaskId,
    entries,
  };
  const tmpPath = `${filePath}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function partitionUntrackedBaselineStatus(
  realWorktreeRoot: string,
  statusRecords: readonly ParsedStatusRecord[],
  baselineEntries: ReadonlyMap<string, WorktreeEntryFingerprint>,
): {
  readonly unchangedBaselinePaths: Set<string>;
  readonly nonBaselineUntrackedPaths: string[];
  readonly hasNonBaselineChanges: boolean;
} {
  const unchangedBaselinePaths = new Set<string>();
  const nonBaselineUntrackedPaths: string[] = [];
  let hasNonBaselineChanges = false;

  for (const rec of statusRecords) {
    if (rec.xy === '??' && rec.path.length > 0) {
      const baselineFp = baselineEntries.get(rec.path);
      if (baselineFp !== undefined) {
        const currentFp = fingerprintWorktreePath(path.join(realWorktreeRoot, rec.path));
        if (worktreeFingerprintsEqual(currentFp, baselineFp)) {
          unchangedBaselinePaths.add(rec.path);
          continue;
        }
      }
      hasNonBaselineChanges = true;
      nonBaselineUntrackedPaths.push(rec.path);
    } else {
      hasNonBaselineChanges = true;
    }
  }

  return {
    unchangedBaselinePaths,
    nonBaselineUntrackedPaths,
    hasNonBaselineChanges,
  };
}

export async function resolveEffectiveSubtaskBaseCommit(
  ctx: WorktreeRuntimeContext,
  worktreeDir: string,
  baseCommit: string,
  integrationBranch?: string,
  planId?: string,
): Promise<string> {
  const resolvedPlanId =
    planId ??
    extractPlanIdFromIntegrationBranch(integrationBranch) ??
    resolveBaselineIdentity(ctx.statePaths, worktreeDir)?.planId ??
    null;

  if (
    resolvedPlanId === null &&
    (integrationBranch === undefined || integrationBranch.trim().length === 0)
  ) {
    return baseCommit;
  }

  const candidateRefs: string[] = [];
  let preferredIntDir: string | null = null;
  if (resolvedPlanId !== null) {
    const validPlanId = validateSafeEntityId(resolvedPlanId, 'planId');
    candidateRefs.push(`refs/delegate/plans/${validPlanId}/integration`);
    preferredIntDir = resolveIntegrationWorktreeDir(ctx.statePaths, validPlanId);
  }
  if (integrationBranch !== undefined && integrationBranch.trim().length > 0) {
    const validIntBranch = validateGitBranchName(
      integrationBranch,
      'integrationBranch',
      'INVALID_PATH',
    );
    candidateRefs.push(`refs/heads/${validIntBranch}`);
  }

  const intTip = await ctx.resolvePlanRefOrHead(worktreeDir, preferredIntDir, candidateRefs);
  if (intTip === null) {
    return baseCommit;
  }
  const headRes = await ctx.execGit(worktreeDir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headRes.ok) {
    return baseCommit;
  }
  const headSha = headRes.stdout.trim();
  const mergeBaseRes = await ctx.execGit(worktreeDir, ['merge-base', intTip, headSha]);
  if (!mergeBaseRes.ok) {
    return baseCommit;
  }
  const mergeBase = mergeBaseRes.stdout.trim();
  if (mergeBase.length === 0 || mergeBase === baseCommit || mergeBase === headSha) {
    return baseCommit;
  }
  const ancestorRes = await ctx.execGit(worktreeDir, [
    'merge-base',
    '--is-ancestor',
    baseCommit,
    mergeBase,
  ]);
  return ancestorRes.ok ? mergeBase : baseCommit;
}

export async function stageNonBaselineChanges(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly worktreeDir: string;
    readonly gitArgsPrefix?: readonly string[];
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
    readonly unchangedBaselinePaths: ReadonlySet<string>;
    readonly nonBaselineUntrackedPaths: readonly string[];
  },
): Promise<void> {
  const prefix = input.gitArgsPrefix ?? [];
  if (input.unchangedBaselinePaths.size === 0) {
    await ctx.execGitOrThrow(
      input.worktreeDir,
      [...prefix, 'add', '-A'],
      'GIT_COMMAND_FAILED',
      400,
      input.envOverrides,
    );
    return;
  }

  await ctx.execGitOrThrow(
    input.worktreeDir,
    [...prefix, 'add', '-u'],
    'GIT_COMMAND_FAILED',
    400,
    input.envOverrides,
  );

  for (let i = 0; i < input.nonBaselineUntrackedPaths.length; i += GIT_ADD_PATHSPEC_CHUNK_SIZE) {
    const chunk = input.nonBaselineUntrackedPaths.slice(i, i + GIT_ADD_PATHSPEC_CHUNK_SIZE);
    if (chunk.length === 0) {
      continue;
    }
    await ctx.execGitOrThrow(
      input.worktreeDir,
      [...prefix, '--literal-pathspecs', 'add', '--', ...chunk],
      'GIT_COMMAND_FAILED',
      400,
      input.envOverrides,
    );
  }
}
