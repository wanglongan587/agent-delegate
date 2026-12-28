import fs from 'node:fs';
import path from 'node:path';
import {
  EntityIdSchema,
  type FilePreviewSourceRoot,
  type Workspace,
} from '@agent-delegate/contracts';
import type { StatePaths } from '../../config/index.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type {
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtaskRunsRepositoryPort as SubtaskRunsRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { WorktreeSnapshotsRepositoryPort as WorktreeSnapshotsRepository } from '../../ports/repositories.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import {
  assertNoSymlinksAlongAbsolutePath,
  assertNoSymlinksAlongSegments,
  findMatchingRootPrefix,
  isAbsoluteInput,
  isPathInsideRoot,
  isSensitiveDeniedPath,
  normalizeComparablePath,
  resolveCanonicalPath,
  stripFileScheme,
  stripWindowsVerbatimPrefix,
  toPosixPath,
  toRelativePosixPath,
} from './workspace-file-security.js';

const DRIVER_PROCESS_RUN_ID_SUFFIXES = ['', '_appsrv', '_serve'] as const;

export interface EffectiveRootContext {
  readonly effectiveRoot: string | null;
  readonly sourceRoot?: FilePreviewSourceRoot;
  readonly degraded?: boolean;
}

export interface WorkspaceFileResolverDeps {
  readonly statePaths: StatePaths;
  readonly channelsRepo?: ChannelsRepository;
  readonly messagesRepo?: MessagesRepository;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: Pick<SubtasksRepository, 'findById'>;
  readonly subtaskRunsRepo?: Pick<SubtaskRunsRepository, 'listByProcessRunIds'>;
  readonly worktreeSnapshotsRepo?: WorktreeSnapshotsRepository;
  readonly getActiveReferencedPaths?: (input: {
    readonly workspaceId: string;
    readonly channelId: string;
  }) => ReadonlySet<string>;
  readonly userHomeDir?: string;
}

export interface ResolvedWorkspaceTargetFile {
  readonly effectiveRoot: string | null;
  readonly resolvedPath: string;
  readonly relativePath: string | null;
  readonly displayPath: string;
  readonly isExternal: boolean;
  readonly sourceRoot?: FilePreviewSourceRoot;
  readonly degraded?: boolean;
}

export function resolveWorkspaceEffectiveRootContext(
  deps: WorkspaceFileResolverDeps,
  workspace: Workspace,
  options?: {
    readonly channelId?: string;
    readonly subtaskId?: string;
    readonly runId?: string;
  },
): EffectiveRootContext {
  if (workspace.kind === 'virtual' || workspace.repoPath === null) {
    return { effectiveRoot: null };
  }

  const channelId = options?.channelId;
  const subtaskId = options?.subtaskId;
  const runId = options?.runId;

  if (subtaskId !== undefined) {
    const parsedSubtask = EntityIdSchema.safeParse(subtaskId);
    if (!parsedSubtask.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid subtask id "${String(subtaskId)}".`);
    }
  }
  if (runId !== undefined) {
    const parsedRun = EntityIdSchema.safeParse(runId);
    if (!parsedRun.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid run id "${String(runId)}".`);
    }
  }

  let degradedAttempt = false;

  if (workspace.kind === 'git') {
    if (subtaskId !== undefined) {
      if (deps.subtasksRepo !== undefined && deps.executionPlansRepo !== undefined) {
        const subtask = deps.subtasksRepo.findById(subtaskId);
        if (subtask !== null) {
          const plan = deps.executionPlansRepo.findById(subtask.planId);
          if (plan !== null && plan.workspaceId === workspace.id) {
            const wtPath = subtask.subtaskWorktreePath;
            if (wtPath !== null && wtPath.trim().length > 0) {
              if (fs.existsSync(wtPath)) {
                return {
                  effectiveRoot: resolveCanonicalPath(wtPath),
                  sourceRoot: 'subtask_worktree',
                };
              }
              degradedAttempt = true;
            }
          }
        }
      }
    } else if (runId !== undefined) {
      if (
        deps.subtaskRunsRepo !== undefined &&
        deps.subtasksRepo !== undefined &&
        deps.executionPlansRepo !== undefined
      ) {
        const candidates = DRIVER_PROCESS_RUN_ID_SUFFIXES.map((suffix) => `${runId}${suffix}`);
        const runs = deps.subtaskRunsRepo.listByProcessRunIds(candidates);
        for (const run of runs) {
          const subtask = deps.subtasksRepo.findById(run.subtaskId);
          if (subtask === null) {
            continue;
          }
          const plan = deps.executionPlansRepo.findById(subtask.planId);
          if (plan === null || plan.workspaceId !== workspace.id) {
            continue;
          }
          const wtPath = subtask.subtaskWorktreePath;
          if (wtPath !== null && wtPath.trim().length > 0) {
            if (fs.existsSync(wtPath)) {
              return {
                effectiveRoot: resolveCanonicalPath(wtPath),
                sourceRoot: 'subtask_worktree',
              };
            }
            degradedAttempt = true;
          }
          break;
        }
      }
    }

    if (channelId !== undefined) {
      if (deps.worktreeSnapshotsRepo !== undefined) {
        const activeSnapshots = deps.worktreeSnapshotsRepo.listByWorkspace(workspace.id, {
          state: 'active',
        });
        const directSnapshots = activeSnapshots.filter(
          (s) => s.channelId === channelId && s.planId === null,
        );
        const existingDirect = directSnapshots.find(
          (s) => s.worktreePath.trim().length > 0 && fs.existsSync(s.worktreePath),
        );
        if (existingDirect !== undefined) {
          return {
            effectiveRoot: resolveCanonicalPath(existingDirect.worktreePath),
            sourceRoot: 'channel_worktree',
            ...(degradedAttempt ? { degraded: true } : {}),
          };
        }
        if (directSnapshots.some((s) => s.worktreePath.trim().length > 0)) {
          degradedAttempt = true;
        }
      }

      if (deps.executionPlansRepo !== undefined) {
        let plan = null;
        if (deps.channelsRepo !== undefined) {
          const ch = deps.channelsRepo.findById(channelId);
          if (ch !== null && ch.type === 'planner' && ch.activePlanId !== null) {
            const candidate = deps.executionPlansRepo.findById(ch.activePlanId);
            if (
              candidate !== null &&
              candidate.workspaceId === workspace.id &&
              isPlanNonTerminalActiveStatus(candidate.status)
            ) {
              plan = candidate;
            }
          }
        }
        if (plan === null) {
          const channelPlans = deps.executionPlansRepo
            .listByChannel(channelId)
            .filter((p) => p.workspaceId === workspace.id);
          plan =
            [...channelPlans].reverse().find((p) => isPlanNonTerminalActiveStatus(p.status)) ??
            null;
        }
        if (
          plan !== null &&
          plan.integrationWorktreePath !== null &&
          plan.integrationWorktreePath.trim().length > 0
        ) {
          if (fs.existsSync(plan.integrationWorktreePath)) {
            return {
              effectiveRoot: resolveCanonicalPath(plan.integrationWorktreePath),
              sourceRoot: 'plan_integration_worktree',
              ...(degradedAttempt ? { degraded: true } : {}),
            };
          }
          degradedAttempt = true;
        }
      }
    }
  }

  return {
    effectiveRoot: resolveCanonicalPath(workspace.repoPath),
    sourceRoot: 'workspace_repo',
    ...(degradedAttempt ? { degraded: true } : {}),
  };
}

function collectExternalProvenanceSet(
  deps: WorkspaceFileResolverDeps,
  workspaceId: string,
  channelId: string | undefined,
  realRoot: string | null,
): ReadonlySet<string> {
  const allowed = new Set<string>();
  if (channelId === undefined) {
    return allowed;
  }

  const addCandidate = (rawPath: string): void => {
    const clean = stripFileScheme(rawPath);
    if (clean.length === 0 || /[\x00-\x1F\x7F]/.test(clean)) {
      return;
    }
    const abs = isAbsoluteInput(clean)
      ? stripWindowsVerbatimPrefix(path.resolve(clean))
      : realRoot !== null
        ? stripWindowsVerbatimPrefix(path.resolve(realRoot, clean))
        : null;
    if (abs === null) {
      return;
    }
    if (realRoot === null || !isPathInsideRoot(abs, realRoot)) {
      allowed.add(normalizeComparablePath(abs));
    }
    let real: string;
    try {
      real = stripWindowsVerbatimPrefix(fs.realpathSync.native(abs));
    } catch {
      return;
    }
    if (realRoot !== null && isPathInsideRoot(real, realRoot)) {
      return;
    }
    allowed.add(normalizeComparablePath(real));
  };

  if (deps.messagesRepo !== undefined) {
    const ch = deps.channelsRepo?.findById(channelId);
    if (ch === undefined || ch === null || ch.workspaceId === workspaceId) {
      const msgs = deps.messagesRepo.listByChannel(channelId);
      for (const msg of msgs) {
        if (msg.senderType !== 'agent') {
          continue;
        }
        for (const p of msg.metadata.inspectedFiles ?? []) {
          addCandidate(p);
        }
        for (const changed of msg.metadata.changedFiles ?? []) {
          addCandidate(changed.path);
        }
        for (const item of msg.metadata.timeline ?? []) {
          if (item.kind === 'tool_call' && item.targetPaths !== undefined) {
            for (const p of item.targetPaths) {
              addCandidate(p);
            }
          }
        }
      }
    }
  }

  if (deps.getActiveReferencedPaths !== undefined) {
    const livePaths = deps.getActiveReferencedPaths({ workspaceId, channelId });
    for (const p of livePaths) {
      addCandidate(p);
    }
  }

  return allowed;
}

export function resolveWorkspaceTargetFile(
  deps: WorkspaceFileResolverDeps,
  workspace: Workspace,
  options: {
    readonly channelId?: string;
    readonly subtaskId?: string;
    readonly runId?: string;
  },
  rawRequestedPath: string,
): ResolvedWorkspaceTargetFile {
  const cleaned = stripFileScheme(rawRequestedPath);
  if (cleaned.length === 0 || /[\x00-\x1F\x7F]/.test(cleaned)) {
    throw new DaemonServiceError(400, 'INVALID_PATH', 'Requested path is empty or invalid.');
  }

  const afterDrivePrefix = /^[A-Za-z]:(?=[\\/])/.test(cleaned) ? cleaned.slice(2) : cleaned;
  if (afterDrivePrefix.includes(':')) {
    throw new DaemonServiceError(
      400,
      'INVALID_PATH',
      'Requested path contains a forbidden colon or NTFS alternate data stream.',
    );
  }

  const rootCtx = resolveWorkspaceEffectiveRootContext(deps, workspace, options);
  const effectiveRoot = rootCtx.effectiveRoot;

  if (isAbsoluteInput(cleaned)) {
    const rawAbs = stripWindowsVerbatimPrefix(path.resolve(cleaned));
    const canonicalTarget = resolveCanonicalPath(rawAbs);

    if (effectiveRoot !== null && isPathInsideRoot(canonicalTarget, effectiveRoot)) {
      const rootMatch = findMatchingRootPrefix(rawAbs, effectiveRoot);
      if (rootMatch !== null) {
        assertNoSymlinksAlongSegments(
          effectiveRoot,
          rootMatch.tailSegments,
          rootMatch.tailSegments.join('/') || rawAbs,
        );
      } else {
        assertNoSymlinksAlongAbsolutePath(rawAbs, cleaned);
      }
      const rel = toRelativePosixPath(canonicalTarget, effectiveRoot);
      if (rel === '.git' || rel.startsWith('.git/')) {
        throw new DaemonServiceError(
          403,
          'PATH_FORBIDDEN',
          'Access to .git metadata is forbidden.',
        );
      }
      const relSegs = rel.split('/').filter((s) => s.length > 0);
      assertNoSymlinksAlongSegments(effectiveRoot, relSegs, rel || canonicalTarget);
      return {
        effectiveRoot,
        resolvedPath: stripWindowsVerbatimPrefix(canonicalTarget),
        relativePath: rel,
        displayPath: rel || path.basename(effectiveRoot),
        isExternal: false,
        ...(rootCtx.sourceRoot !== undefined ? { sourceRoot: rootCtx.sourceRoot } : {}),
        ...(rootCtx.degraded === true ? { degraded: true } : {}),
      };
    }

    if (effectiveRoot !== null) {
      const rootMatch = findMatchingRootPrefix(rawAbs, effectiveRoot);
      if (rootMatch !== null) {
        assertNoSymlinksAlongSegments(
          effectiveRoot,
          rootMatch.tailSegments,
          rootMatch.tailSegments.join('/') || rawAbs,
        );
      }
    }

    if (
      isSensitiveDeniedPath(canonicalTarget, {
        statePaths: deps.statePaths,
        userHomeDir: deps.userHomeDir,
      }) ||
      isSensitiveDeniedPath(rawAbs, {
        statePaths: deps.statePaths,
        userHomeDir: deps.userHomeDir,
      })
    ) {
      throw new DaemonServiceError(
        403,
        'PATH_FORBIDDEN',
        'Access to sensitive or protected path is forbidden.',
      );
    }

    const provenance = collectExternalProvenanceSet(
      deps,
      workspace.id,
      options.channelId,
      effectiveRoot,
    );
    const normTarget = normalizeComparablePath(canonicalTarget);
    const normRawAbs = normalizeComparablePath(rawAbs);
    if (!provenance.has(normTarget) && !provenance.has(normRawAbs)) {
      throw new DaemonServiceError(
        403,
        'PATH_NOT_AUTHORIZED',
        'External path was not accessed by an Agent tool in this channel.',
      );
    }

    assertNoSymlinksAlongAbsolutePath(rawAbs, cleaned);

    return {
      effectiveRoot,
      resolvedPath: stripWindowsVerbatimPrefix(canonicalTarget),
      relativePath: null,
      displayPath: toPosixPath(stripWindowsVerbatimPrefix(canonicalTarget)),
      isExternal: true,
      sourceRoot: 'inspected_external',
    };
  }

  if (/^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('\\\\') || cleaned.startsWith('//')) {
    throw new DaemonServiceError(
      400,
      'INVALID_PATH',
      'Relative paths cannot contain drive or UNC prefixes.',
    );
  }

  if (effectiveRoot === null) {
    throw new DaemonServiceError(
      409,
      'WORKSPACE_HAS_NO_FILES',
      'Virtual workspaces do not have a local directory for relative paths.',
    );
  }

  const normalizedRel = toPosixPath(cleaned).replace(/^\/+/, '').replace(/^\.\//, '');
  const segments = normalizedRel.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === '.')) {
    throw new DaemonServiceError(400, 'INVALID_PATH', `Invalid relative path "${cleaned}".`);
  }
  if (segments.some((s) => s === '..')) {
    throw new DaemonServiceError(
      403,
      'PATH_FORBIDDEN',
      'Path traversal outside workspace is forbidden.',
    );
  }
  if (segments[0] === '.git') {
    throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Access to .git metadata is forbidden.');
  }

  assertNoSymlinksAlongSegments(effectiveRoot, segments, normalizedRel);

  const candidateAbs = path.resolve(effectiveRoot, ...segments);
  const canonicalTarget = resolveCanonicalPath(candidateAbs);
  if (!isPathInsideRoot(canonicalTarget, effectiveRoot)) {
    throw new DaemonServiceError(
      403,
      'PATH_FORBIDDEN',
      'Symlink or path resolves outside workspace root.',
    );
  }

  const rel = toRelativePosixPath(canonicalTarget, effectiveRoot);
  return {
    effectiveRoot,
    resolvedPath: stripWindowsVerbatimPrefix(canonicalTarget),
    relativePath: rel,
    displayPath: rel || path.basename(effectiveRoot),
    isExternal: false,
    ...(rootCtx.sourceRoot !== undefined ? { sourceRoot: rootCtx.sourceRoot } : {}),
    ...(rootCtx.degraded === true ? { degraded: true } : {}),
  };
}
