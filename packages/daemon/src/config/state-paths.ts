import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EntityIdSchema,
  SAFE_SKILL_NAME_REGEX,
  SafeSessionIdSchema,
  SafeSkillNameSchema,
} from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  ensurePrivateDirectory,
  getErrnoCode,
  StateRootSecurityError,
} from './fs-security.js';

export const ENV_STATE_DIR = 'AGENT_DELEGATE_STATE_DIR';
export const DEFAULT_STATE_DIR_SEGMENTS = ['.local', 'state', 'agent-delegate-v2'] as const;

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
  readonly logsDir: string;
}

export type SessionOverlayRootKind = 'sessions';

export interface RunLogPaths {
  readonly runLogDir: string;
  readonly agentJsonlPath: string;
  readonly stderrLogPath: string;
}

/**
 * Resolves the canonical private state root and all managed subpaths.
 * Precedence:
 * 1. Explicit `overrideDir` (rejects empty, whitespace-only, or NUL-containing values)
 * 2. Non-blank `AGENT_DELEGATE_STATE_DIR` environment variable (rejects NUL)
 * 3. `~/.local/state/agent-delegate-v2`
 */
export function resolveStatePaths(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): StatePaths {
  let baseDir: string;
  if (overrideDir !== undefined) {
    baseDir = path.resolve(assertValidPathInput(overrideDir, 'overrideDir'));
  } else {
    const envRaw = env[ENV_STATE_DIR];
    if (envRaw !== undefined) {
      if (envRaw.includes('\0')) {
        throw new StateRootSecurityError(
          'INVALID_PATH',
          `${ENV_STATE_DIR} must not contain NUL bytes.`,
        );
      }
      if (envRaw.trim().length > 0) {
        baseDir = path.resolve(envRaw);
      } else {
        baseDir = path.resolve(os.homedir(), ...DEFAULT_STATE_DIR_SEGMENTS);
      }
    } else {
      baseDir = path.resolve(os.homedir(), ...DEFAULT_STATE_DIR_SEGMENTS);
    }
  }

  const memoriesDir = path.join(baseDir, 'memories');
  const libraryDir = path.join(baseDir, 'library');
  const worktreesDir = path.join(baseDir, 'worktrees');

  return {
    stateDir: baseDir,
    dbPath: path.join(baseDir, 'state.sqlite'),
    tokenPath: path.join(baseDir, 'daemon_token'),
    daemonInfoPath: path.join(baseDir, 'daemon.json'),
    skillsDir: path.join(baseDir, 'skills'),
    memoriesDir,
    workspaceMemoriesDir: path.join(memoriesDir, 'workspaces'),
    agentMemoriesDir: path.join(memoriesDir, 'agents'),
    sessionsDir: path.join(baseDir, 'sessions'),
    folderSnapshotsDir: path.join(baseDir, 'folder-snapshots'),
    libraryDir,
    librarySkillsDir: path.join(libraryDir, 'skills'),
    libraryMcpDir: path.join(libraryDir, 'mcp'),
    libraryMemoryDir: path.join(libraryDir, 'memory'),
    libraryBackupsDir: path.join(libraryDir, 'backups'),
    worktreesDir,
    integrationWorktreesDir: path.join(worktreesDir, 'integration'),
    subtaskWorktreesDir: path.join(worktreesDir, 'subtasks'),
    logsDir: path.join(baseDir, 'logs'),
  };
}

/**
 * Lists all 16 managed private directories in strict parent-before-child order.
 */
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
    paths.logsDir,
  ];
}

/**
 * Creates (if absent) and enforces `0o700` permissions on `stateDir` and all 16 managed
 * subdirectories without modifying permissions of ancestor directories outside `stateDir`.
 */
export function ensureStateDirectories(paths: StatePaths): StatePaths {
  const parentDir = path.dirname(paths.stateDir);
  if (parentDir !== paths.stateDir) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  for (const dir of getManagedStateDirectories(paths)) {
    ensurePrivateDirectory(dir);
  }
  migrateLegacySandboxesDir(paths);
  return paths;
}

/**
 * Idempotently migrates legacy `<stateDir>/sandboxes/<sessionId>` overlay directories
 * into `<stateDir>/sessions/<sessionId>` on startup, preserving any already-migrated
 * `sessions/<sessionId>` directory and removing `<stateDir>/sandboxes` once drained.
 */
export function migrateLegacySandboxesDir(paths: StatePaths): readonly string[] {
  const legacySandboxesDir = path.join(paths.stateDir, 'sandboxes');
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(legacySandboxesDir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return [];
    }
    throw err;
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }
  assertOwnedByCurrentUid(rootStat, legacySandboxesDir);
  ensurePrivateDirectory(paths.sessionsDir);

  const migrated: string[] = [];
  for (const entry of fs.readdirSync(legacySandboxesDir).sort()) {
    if (!SafeSessionIdSchema.safeParse(entry).success) {
      continue;
    }
    const srcDir = path.join(legacySandboxesDir, entry);
    let entryStat: fs.Stats;
    try {
      entryStat = fs.lstatSync(srcDir);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        continue;
      }
      throw err;
    }
    if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
      continue;
    }
    assertOwnedByCurrentUid(entryStat, srcDir);

    const destDir = path.join(paths.sessionsDir, entry);
    assertPathContained(paths.sessionsDir, destDir);
    if (fs.existsSync(destDir)) {
      continue;
    }

    try {
      fs.renameSync(srcDir, destDir);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'EXDEV' || code === 'EPERM') {
        fs.cpSync(srcDir, destDir, { recursive: true, verbatimSymlinks: true });
        fs.rmSync(srcDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
    ensurePrivateDirectory(destDir);
    migrated.push(entry);
  }

  try {
    if (fs.readdirSync(legacySandboxesDir).length === 0) {
      fs.rmdirSync(legacySandboxesDir);
    }
  } catch {
    // Keep non-empty directory untouched if unmigrated custom files exist.
  }

  return migrated;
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
