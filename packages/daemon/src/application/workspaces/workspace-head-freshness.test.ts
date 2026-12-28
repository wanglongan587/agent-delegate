import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { workspaceGitProbeAdapter } from '../../adapters/git-overlay/workspace-git-probe.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { ensureStateDirectories, resolveStatePaths, type StatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { WorkspaceService } from './workspace-service.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(repoDir: string, options?: { unborn?: boolean; branch?: string }): string {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', repoDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  runGit(repoDir, ['config', 'core.autocrlf', 'false']);
  runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(repoDir, ['config', 'user.name', 'Test User']);
  const branch = options?.branch ?? 'main';
  runGit(repoDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  if (!options?.unborn) {
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
    runGit(repoDir, ['add', 'README.md']);
    runGit(repoDir, ['commit', '-m', 'Initial commit']);
  }
  return fs.realpathSync.native(repoDir);
}

describe('WorkspaceService live Git HEAD freshness', () => {
  let rootDir: string;
  let statePaths: StatePaths;
  let store: SqliteStore;
  let eventBus: EventBus;
  let service: WorkspaceService;

  beforeEach(() => {
    rootDir = makeTempDir('ad-ws-head-');
    statePaths = resolveStatePaths(path.join(rootDir, 'state'));
    ensureStateDirectories(statePaths);
    store = new SqliteStore({ dbPath: statePaths.dbPath });
    eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    service = new WorkspaceService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      gitProbe: workspaceGitProbeAdapter,
      statePaths,
      workspacesRepo: store.repos.workspaces,
      eventBus,
    });
  });

  afterEach(async () => {
    await eventBus.close();
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('tracks live branch switches, detached HEAD, unborn repo, folder, and missing repo error honestly', () => {
    const repoDir = initGitRepo(path.join(rootDir, 'repo'), { branch: 'main' });
    const ws = service.createWorkspace({ path: repoDir, name: 'Live Repo' });
    assert.equal(ws.defaultBranch, 'main');
    assert.equal(ws.gitHeadState, 'branch');
    assert.equal(ws.currentBranch, 'main');
    assert.ok(ws.gitHeadSha && ws.gitHeadSha.length >= 4);

    // Switch branch on disk -> live HEAD updates while defaultBranch stays persisted
    runGit(repoDir, ['checkout', '-b', 'feat/live-test']);
    const afterSwitch = service.getWorkspace(ws.id);
    assert.equal(afterSwitch.defaultBranch, 'main');
    assert.equal(afterSwitch.gitHeadState, 'branch');
    assert.equal(afterSwitch.currentBranch, 'feat/live-test');

    // Detached HEAD
    const fullSha = runGit(repoDir, ['rev-parse', 'HEAD']);
    runGit(repoDir, ['checkout', '--detach', fullSha]);
    const afterDetach = service.getWorkspace(ws.id);
    assert.equal(afterDetach.gitHeadState, 'detached');
    assert.equal(afterDetach.currentBranch, null);
    assert.ok(afterDetach.gitHeadSha && fullSha.startsWith(afterDetach.gitHeadSha));

    // Switch back to main
    runGit(repoDir, ['checkout', 'main']);
    const listed = service.listWorkspaces().find((w) => w.id === ws.id);
    assert.equal(listed?.gitHeadState, 'branch');
    assert.equal(listed?.currentBranch, 'main');

    // Unborn repo (zero commits)
    const unbornDir = initGitRepo(path.join(rootDir, 'unborn'), { unborn: true, branch: 'trunk' });
    const unbornWs = service.createWorkspace({ path: unbornDir, name: 'Unborn Repo' });
    assert.equal(unbornWs.defaultBranch, 'trunk');
    // Unborn repo with symbolic HEAD still reports branch name (symbolic-ref succeeds) or unborn without commit sha
    assert.ok(unbornWs.gitHeadState === 'branch' || unbornWs.gitHeadState === 'unborn');
    assert.equal(unbornWs.gitHeadSha, null);

    // Folder workspace -> not_git
    const folderDir = path.join(rootDir, 'plain-folder');
    fs.mkdirSync(folderDir, { recursive: true });
    const folderWs = service.createWorkspace({
      path: folderDir,
      kind: 'folder',
      name: 'Plain Folder',
    });
    assert.equal(folderWs.gitHeadState, 'not_git');
    assert.equal(folderWs.currentBranch, null);

    // Removed repo directory -> error (must NOT falsely report stale defaultBranch as live branch)
    const removedDir = initGitRepo(path.join(rootDir, 'removed-repo'), { branch: 'main' });
    const removedWs = service.createWorkspace({ path: removedDir, name: 'Removed Repo' });
    assert.equal(removedWs.currentBranch, 'main');
    fs.rmSync(removedDir, { recursive: true, force: true });
    const afterDelete = service.getWorkspace(removedWs.id);
    assert.equal(afterDelete.gitHeadState, 'error');
    assert.equal(afterDelete.currentBranch, null);
    assert.equal(afterDelete.gitHeadSha, null);
  });
});
