import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  assertPathContained,
  assertValidPathInput,
  getErrnoCode,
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
  type StatePaths,
  StateRootSecurityError,
  validateSkillName,
} from './state-paths-policy.js';

function makeFixturePaths(root: string): StatePaths {
  const baseDir = path.resolve(root);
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

describe('domain/paths/state-paths-policy', () => {
  it('constructs StateRootSecurityError with code, targetPath, and cause', () => {
    const cause = new Error('inner');
    const err = new StateRootSecurityError('INVALID_PATH', 'bad path', {
      targetPath: '/tmp/x',
      cause,
    });
    assert.equal(err.name, 'StateRootSecurityError');
    assert.equal(err.code, 'INVALID_PATH');
    assert.equal(err.targetPath, '/tmp/x');
    assert.equal(err.cause, cause);

    const plain = new StateRootSecurityError('WRONG_OWNER', 'wrong uid');
    assert.equal(plain.targetPath, undefined);
    assert.equal(plain.cause, undefined);
  });

  it('extracts string errno codes safely across error shapes', () => {
    assert.equal(getErrnoCode(Object.assign(new Error('missing'), { code: 'ENOENT' })), 'ENOENT');
    assert.equal(getErrnoCode({ code: 42 }), undefined);
    assert.equal(getErrnoCode(null), undefined);
    assert.equal(getErrnoCode('ENOENT'), undefined);
    assert.equal(getErrnoCode({}), undefined);
  });

  it('validates path inputs and rejects empty, whitespace-only, non-string, or NUL bytes', () => {
    assert.equal(assertValidPathInput('/valid/path', 'dir'), '/valid/path');
    for (const bad of ['', '   ', 'bad\0path', null as unknown as string]) {
      assert.throws(
        () => assertValidPathInput(bad, 'myLabel'),
        (e: unknown) =>
          e instanceof StateRootSecurityError &&
          e.code === 'INVALID_PATH' &&
          e.message.includes('myLabel'),
      );
    }
  });

  it('enforces strict parent containment (rejects self, dot, traversal, and sibling prefixes)', () => {
    const parent = path.resolve('/tmp/state-root/sessions');
    assert.doesNotThrow(() => assertPathContained(parent, path.join(parent, 'sess_1')));
    assert.doesNotThrow(() => assertPathContained(parent, path.join(parent, 'nested', 'file.txt')));

    for (const bad of [
      parent,
      path.join(parent, '.'),
      path.join(parent, '..'),
      path.join(parent, '..', 'sessions-evil'),
      path.resolve('/tmp/other/file'),
    ]) {
      assert.throws(
        () => assertPathContained(parent, bad),
        (e: unknown) =>
          e instanceof StateRootSecurityError &&
          e.code === 'INVALID_PATH' &&
          e.message.includes('Resolved path escapes parent directory:') &&
          e.targetPath === path.resolve(bad),
      );
    }
  });

  it('lists all 19 managed directories and resolves entity subpaths deterministically', () => {
    const p = makeFixturePaths('/tmp/ad-policy-test');
    const dirs = getManagedStateDirectories(p);
    assert.equal(dirs.length, 19);
    assert.equal(dirs[0], p.stateDir);
    assert.equal(dirs[18], p.logsDir);

    const logs = resolveRunLogPaths(p, 'run_1');
    assert.equal(logs.runLogDir, path.join(p.logsDir, 'run_1'));
    assert.equal(logs.agentJsonlPath, path.join(p.logsDir, 'run_1', 'agent.jsonl'));
    assert.equal(logs.stderrLogPath, path.join(p.logsDir, 'run_1', 'stderr.log'));

    assert.equal(resolveSessionOverlayDir(p, 'sess_1'), path.join(p.sessionsDir, 'sess_1'));
    assert.throws(
      () => resolveSessionOverlayDir(p, 'sess_1', 'sandboxes' as 'sessions'),
      (e: unknown) =>
        e instanceof StateRootSecurityError &&
        e.code === 'INVALID_PATH' &&
        e.message.includes("expected 'sessions'"),
    );

    assert.equal(resolveFolderSnapshotDir(p, 'snap_1'), path.join(p.folderSnapshotsDir, 'snap_1'));
    assert.equal(
      resolveWorkspaceMemoryPath(p, 'ws_1'),
      path.join(p.workspaceMemoriesDir, 'ws_1.md'),
    );
    assert.equal(resolveAgentMemoryPath(p, 'ag_1'), path.join(p.agentMemoriesDir, 'ag_1.md'));
    assert.equal(resolveSkillDir(p, 'code-review'), path.join(p.skillsDir, 'code-review'));
    assert.equal(
      resolveSkillMdPath(p, 'code-review'),
      path.join(p.skillsDir, 'code-review', 'SKILL.md'),
    );
    assert.throws(
      () => validateSkillName('../escape'),
      (e: unknown) =>
        e instanceof StateRootSecurityError &&
        e.code === 'INVALID_PATH' &&
        e.message.includes('Invalid skill name'),
    );

    assert.equal(
      resolveIntegrationWorktreeDir(p, 'plan_1'),
      path.join(p.integrationWorktreesDir, 'plan_1'),
    );
    assert.equal(
      resolveSubtaskWorktreeDir(p, 'plan_1', 'st_1'),
      path.join(p.subtaskWorktreesDir, 'plan_1', 'st_1'),
    );
    assert.equal(resolveAttachmentsRootDir(p), path.join(p.stateDir, 'attachments'));
    assert.equal(
      resolveChannelAttachmentsDir(p, 'ch_1'),
      path.join(p.stateDir, 'attachments', 'ch_1'),
    );
    assert.equal(resolveHoldoutSuitesDir(p, 'ws_1'), path.join(p.holdoutSuitesDir, 'ws_1'));
    assert.equal(resolveHoldoutSandboxDir(p, 'sb_1'), path.join(p.holdoutSandboxesDir, 'sb_1'));
    assert.equal(resolveCharacterizationDir(p, 'ws_1'), path.join(p.characterizationDir, 'ws_1'));
    assert.equal(p.holdoutSuitesDir.startsWith(p.worktreesDir), false);
    assert.equal(p.holdoutSandboxesDir.startsWith(p.worktreesDir), false);
    assert.equal(p.characterizationDir.startsWith(p.worktreesDir), false);
  });
});
