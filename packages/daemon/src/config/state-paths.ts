import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SafeSessionIdSchema } from '@agent-delegate/contracts';
import {
  getManagedStateDirectories,
  resolveAgentMemoryPath,
  resolveAttachmentsRootDir,
  resolveChannelAttachmentsDir,
  resolveCharacterizationDir,
  resolveFolderSnapshotDir,
  resolveHoldoutSandboxDir,
  resolveHoldoutSuitesDir,
  resolveIntegrationWorktreeDir,
  resolveRunLogPaths,
  resolveSessionOverlayDir,
  resolveSkillDir,
  resolveSkillMdPath,
  resolveSubtaskWorktreeDir,
  resolveWorkspaceMemoryPath,
  type RunLogPaths,
  type SessionOverlayRootKind,
  type StatePaths,
  validateSkillName,
} from '../domain/paths/state-paths-policy.js';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  ensurePrivateDirectory,
  getErrnoCode,
  StateRootSecurityError,
} from './fs-security.js';

export {
  getManagedStateDirectories,
  resolveAgentMemoryPath,
  resolveAttachmentsRootDir,
  resolveChannelAttachmentsDir,
  resolveCharacterizationDir,
  resolveFolderSnapshotDir,
  resolveHoldoutSandboxDir,
  resolveHoldoutSuitesDir,
  resolveIntegrationWorktreeDir,
  resolveRunLogPaths,
  resolveSessionOverlayDir,
  resolveSkillDir,
  resolveSkillMdPath,
  resolveSubtaskWorktreeDir,
  resolveWorkspaceMemoryPath,
  type RunLogPaths,
  type SessionOverlayRootKind,
  type StatePaths,
  validateSkillName,
};

export const ENV_STATE_DIR = 'AGENT_DELEGATE_STATE_DIR';
export const DEFAULT_STATE_DIR_SEGMENTS = ['.local', 'state', 'agent-delegate-v2'] as const;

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
    holdoutSuitesDir: path.join(baseDir, 'holdout-suites'),
    holdoutSandboxesDir: path.join(baseDir, 'holdout-sandboxes'),
    characterizationDir: path.join(baseDir, 'characterization'),
    logsDir: path.join(baseDir, 'logs'),
  };
}

/**
 * Creates (if absent) and enforces `0o700` permissions on `stateDir` and all 19 managed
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
