import path from 'node:path';
import {
  EntityIdSchema,
  SAFE_SKILL_NAME_REGEX,
  SafeSessionIdSchema,
  SafeSkillNameSchema,
} from '@agent-delegate/contracts';

export type StateRootSecurityErrorCode =
  | 'INVALID_PATH'
  | 'SYMLINK_REJECTED'
  | 'NOT_A_DIRECTORY'
  | 'NOT_A_REGULAR_FILE'
  | 'WRONG_OWNER'
  | 'PERMISSION_ENFORCEMENT_FAILED'
  | 'INVALID_TOKEN'
  | 'INVALID_DAEMON_INFO';

export class StateRootSecurityError extends Error {
  readonly code: StateRootSecurityErrorCode;
  readonly targetPath?: string;

  constructor(
    code: StateRootSecurityErrorCode,
    message: string,
    options?: { targetPath?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'StateRootSecurityError';
    this.code = code;
    if (options?.targetPath !== undefined) {
      this.targetPath = options.targetPath;
    }
  }
}

export interface StatePaths {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly tokenPath: string;
  readonly daemonInfoPath: string;
  readonly skillsDir: string;
  readonly memoriesDir: string;
  readonly workspaceMemoriesDir: string;
  readonly agentMemoriesDir: string;
  readonly sessionsDir: string;
  readonly folderSnapshotsDir: string;
  readonly libraryDir: string;
  readonly librarySkillsDir: string;
  readonly libraryMcpDir: string;
  readonly libraryMemoryDir: string;
  readonly libraryBackupsDir: string;
  readonly worktreesDir: string;
  readonly integrationWorktreesDir: string;
  readonly subtaskWorktreesDir: string;
  readonly holdoutSuitesDir: string;
  readonly holdoutSandboxesDir: string;
  readonly characterizationDir: string;
  readonly logsDir: string;
}

export type SessionOverlayRootKind = 'sessions';

export interface RunLogPaths {
  readonly runLogDir: string;
  readonly agentJsonlPath: string;
  readonly stderrLogPath: string;
}

export function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function assertValidPathInput(rawPath: string, label: string): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.trim().length === 0) {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `${label} must be a non-empty path without NUL bytes.`,
    );
  }
  return rawPath;
}

export function assertPathContained(parentDir: string, childPath: string): void {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedParent, resolvedChild);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `Resolved path escapes parent directory: ${resolvedChild}`,
      { targetPath: resolvedChild },
    );
  }
}

export function getManagedStateDirectories(paths: StatePaths): readonly string[] {
  return [
    paths.stateDir,
    paths.skillsDir,
    paths.memoriesDir,
    paths.workspaceMemoriesDir,
    paths.agentMemoriesDir,
    paths.sessionsDir,
    paths.folderSnapshotsDir,
    paths.libraryDir,
    paths.librarySkillsDir,
    paths.libraryMcpDir,
    paths.libraryMemoryDir,
    paths.libraryBackupsDir,
    paths.worktreesDir,
    paths.integrationWorktreesDir,
    paths.subtaskWorktreesDir,
    paths.holdoutSuitesDir,
    paths.holdoutSandboxesDir,
    paths.characterizationDir,
    paths.logsDir,
  ];
}

export function resolveRunLogPaths(paths: StatePaths, runId: string): RunLogPaths {
  const validRunId = EntityIdSchema.parse(runId);
  const runLogDir = path.join(paths.logsDir, validRunId);
  assertPathContained(paths.logsDir, runLogDir);
  return {
    runLogDir,
    agentJsonlPath: path.join(runLogDir, 'agent.jsonl'),
    stderrLogPath: path.join(runLogDir, 'stderr.log'),
  };
}

export function resolveSessionOverlayDir(
  paths: StatePaths,
  sessionId: string,
  rootKind: SessionOverlayRootKind = 'sessions',
): string {
  if (rootKind !== 'sessions') {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `Invalid overlay rootKind "${String(rootKind)}": expected 'sessions'.`,
    );
  }
  const validSessionId = SafeSessionIdSchema.parse(sessionId);
  const overlayDir = path.join(paths.sessionsDir, validSessionId);
  assertPathContained(paths.sessionsDir, overlayDir);
  return overlayDir;
}

export function resolveFolderSnapshotDir(paths: StatePaths, snapshotId: string): string {
  const validSnapshotId = EntityIdSchema.parse(snapshotId);
  const snapshotDir = path.join(paths.folderSnapshotsDir, validSnapshotId);
  assertPathContained(paths.folderSnapshotsDir, snapshotDir);
  return snapshotDir;
}

export function resolveWorkspaceMemoryPath(paths: StatePaths, workspaceId: string): string {
  const validWorkspaceId = EntityIdSchema.parse(workspaceId);
  const filePath = path.join(paths.workspaceMemoriesDir, `${validWorkspaceId}.md`);
  assertPathContained(paths.workspaceMemoriesDir, filePath);
  return filePath;
}

export function resolveAgentMemoryPath(paths: StatePaths, rosterAgentId: string): string {
  const validAgentId = EntityIdSchema.parse(rosterAgentId);
  const filePath = path.join(paths.agentMemoriesDir, `${validAgentId}.md`);
  assertPathContained(paths.agentMemoriesDir, filePath);
  return filePath;
}

export function validateSkillName(name: string): string {
  const parsed = SafeSkillNameSchema.safeParse(name);
  if (!parsed.success) {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `Invalid skill name "${String(name)}": must match ${SAFE_SKILL_NAME_REGEX.source} without "..".`,
    );
  }
  return parsed.data;
}

export function resolveSkillDir(paths: StatePaths, skillName: string): string {
  const validName = validateSkillName(skillName);
  const skillDir = path.join(paths.skillsDir, validName);
  assertPathContained(paths.skillsDir, skillDir);
  return skillDir;
}

export function resolveSkillMdPath(paths: StatePaths, skillName: string): string {
  const skillDir = resolveSkillDir(paths, skillName);
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  assertPathContained(skillDir, skillMdPath);
  return skillMdPath;
}

export function resolveIntegrationWorktreeDir(paths: StatePaths, planId: string): string {
  const validPlanId = EntityIdSchema.parse(planId);
  const worktreeDir = path.join(paths.integrationWorktreesDir, validPlanId);
  assertPathContained(paths.integrationWorktreesDir, worktreeDir);
  return worktreeDir;
}

export function resolveSubtaskWorktreeDir(
  paths: StatePaths,
  planId: string,
  subtaskId: string,
): string {
  const validPlanId = EntityIdSchema.parse(planId);
  const validSubtaskId = EntityIdSchema.parse(subtaskId);
  const planDir = path.join(paths.subtaskWorktreesDir, validPlanId);
  assertPathContained(paths.subtaskWorktreesDir, planDir);
  const subtaskDir = path.join(planDir, validSubtaskId);
  assertPathContained(planDir, subtaskDir);
  return subtaskDir;
}

export function resolveAttachmentsRootDir(paths: StatePaths): string {
  const dir = path.join(paths.stateDir, 'attachments');
  assertPathContained(paths.stateDir, dir);
  return dir;
}

export function resolveChannelAttachmentsDir(paths: StatePaths, channelId: string): string {
  const validChannelId = EntityIdSchema.parse(channelId);
  const rootDir = resolveAttachmentsRootDir(paths);
  const channelDir = path.join(rootDir, validChannelId);
  assertPathContained(rootDir, channelDir);
  return channelDir;
}

export function resolveHoldoutSuitesDir(paths: StatePaths, workspaceId: string): string {
  const validWorkspaceId = EntityIdSchema.parse(workspaceId);
  const suiteDir = path.join(paths.holdoutSuitesDir, validWorkspaceId);
  assertPathContained(paths.holdoutSuitesDir, suiteDir);
  return suiteDir;
}

export function resolveHoldoutSandboxDir(paths: StatePaths, sandboxId: string): string {
  const validSandboxId = EntityIdSchema.parse(sandboxId);
  const sandboxDir = path.join(paths.holdoutSandboxesDir, validSandboxId);
  assertPathContained(paths.holdoutSandboxesDir, sandboxDir);
  return sandboxDir;
}

export function resolveCharacterizationDir(paths: StatePaths, workspaceId: string): string {
  const validWorkspaceId = EntityIdSchema.parse(workspaceId);
  const charDir = path.join(paths.characterizationDir, validWorkspaceId);
  assertPathContained(paths.characterizationDir, charDir);
  return charDir;
}
