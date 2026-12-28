import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { workspaceGitProbeAdapter } from '../../adapters/git-overlay/workspace-git-probe.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  EventEnvelopeSchema,
  M3DomainEventSchema,
  MAX_MEMORY_MARKDOWN_BYTES,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import {
  ensureStateDirectories,
  isPosixPlatform,
  PRIVATE_FILE_MODE,
  resolveAgentMemoryPath,
  resolveStatePaths,
  resolveWorkspaceMemoryPath,
  type StatePaths,
  StateRootSecurityError,
} from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import {
  initializeEmptyMarkdownMemory,
  readMarkdownMemory,
  removeMemoryFileIfPresent,
  writeMarkdownMemory,
} from '../../adapters/local-fs/memory-files.js';
import { RosterService } from './roster-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorkspaceService } from './workspace-service.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';

const DIR_SYMLINK_TYPE: 'dir' | 'junction' = isPosixPlatform() ? 'dir' : 'junction';

function canCreateFileSymlinks(): boolean {
  if (isPosixPlatform()) {
    return true;
  }
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-sym-probe-'));
  try {
    fs.writeFileSync(path.join(probeDir, 'target'), '1', 'utf8');
    fs.symlinkSync(path.join(probeDir, 'target'), path.join(probeDir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function getPosixMode(targetPath: string): number {
  return fs.lstatSync(targetPath).mode & 0o777;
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

describe('W2-M3: MemoryFiles, WorkspaceService & RosterService', () => {
  let rootDir: string;
  let statePaths: StatePaths;
  let store: SqliteStore;
  let eventBus: EventBus;
  let seqTick: number;

  const fixedNow = (): string => {
    seqTick += 1;
    const sec = String(seqTick % 60).padStart(2, '0');
    const min = String(Math.floor(seqTick / 60) % 60).padStart(2, '0');
    return `2026-11-29T15:${min}:${sec}.000Z`;
  };

  beforeEach(() => {
    seqTick = 0;
    rootDir = makeTempDir('ad-w2-m3-test-');
    statePaths = resolveStatePaths(path.join(rootDir, 'state'));
    ensureStateDirectories(statePaths);
    store = new SqliteStore({ dbPath: statePaths.dbPath });
    eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
  });

  afterEach(async () => {
    await eventBus.close();
    store.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  describe('memory-files.ts', () => {
    it('returns empty content and null updatedAt on ENOENT, and writes/reads 0600 UTF-8 files', () => {
      const memPath = resolveWorkspaceMemoryPath(statePaths, 'ws_mem_1');
      const missing = readMarkdownMemory(memPath);
      assert.deepEqual(missing, { contentMarkdown: '', updatedAt: null });

      const content = '# Architecture\n\n中文与 emoji 🚀 conventions.\n';
      const writtenAt = writeMarkdownMemory(memPath, content);
      assert.ok(Date.parse(writtenAt) > 0);

      if (isPosixPlatform()) {
        assert.equal(getPosixMode(memPath), PRIVATE_FILE_MODE);
      }

      const loaded = readMarkdownMemory(memPath);
      assert.equal(loaded.contentMarkdown, content);
      assert.equal(loaded.updatedAt, writtenAt);
    });

    it('initializeEmptyMarkdownMemory uses noOverwrite and preserves existing content', () => {
      const memPath = resolveAgentMemoryPath(statePaths, 'agent_init_1');
      initializeEmptyMarkdownMemory(memPath);
      assert.equal(fs.existsSync(memPath), true);
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(memPath), PRIVATE_FILE_MODE);
      }
      assert.equal(readMarkdownMemory(memPath).contentMarkdown, '');

      writeMarkdownMemory(memPath, 'Keep me');
      initializeEmptyMarkdownMemory(memPath);
      assert.equal(readMarkdownMemory(memPath).contentMarkdown, 'Keep me');
    });

    it('enforces 1 MiB UTF-8 byte limit on both write and read', () => {
      const memPath = resolveWorkspaceMemoryPath(statePaths, 'ws_limit_1');
      // 1 MiB exact succeeds
      const exactOneMib = 'a'.repeat(MAX_MEMORY_MARKDOWN_BYTES);
      writeMarkdownMemory(memPath, exactOneMib);
      assert.equal(readMarkdownMemory(memPath).contentMarkdown.length, MAX_MEMORY_MARKDOWN_BYTES);

      // Multi-byte UTF-8 > 1 MiB fails on write (even when JS string.length < 1 MiB)
      const overByEmoji = '🚀'.repeat(MAX_MEMORY_MARKDOWN_BYTES / 4 + 1);
      assert.ok(overByEmoji.length < MAX_MEMORY_MARKDOWN_BYTES);
      assert.throws(
        () => writeMarkdownMemory(memPath, overByEmoji),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'MEMORY_TOO_LARGE',
      );

      // Oversized file written directly on disk fails on read
      fs.writeFileSync(memPath, 'x'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 1), 'utf8');
      assert.throws(
        () => readMarkdownMemory(memPath),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'MEMORY_TOO_LARGE',
      );
    });

    it('rejects symlinks (O_NOFOLLOW) and non-regular files on read, write, and remove', () => {
      const targetFile = path.join(rootDir, 'outside.md');
      fs.writeFileSync(targetFile, 'secret outside', 'utf8');
      if (canCreateFileSymlinks()) {
        const symlinkPath = resolveWorkspaceMemoryPath(statePaths, 'ws_sym_1');
        fs.symlinkSync(targetFile, symlinkPath);

        assert.throws(
          () => readMarkdownMemory(symlinkPath),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        assert.throws(
          () => writeMarkdownMemory(symlinkPath, 'overwrite attempt'),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        assert.throws(
          () => removeMemoryFileIfPresent(symlinkPath, statePaths.workspaceMemoriesDir),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
      }

      // Escaping expectedParentDir is rejected
      assert.throws(
        () => removeMemoryFileIfPresent(targetFile, statePaths.workspaceMemoriesDir),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
      );

      // Directory instead of regular file is rejected
      const dirMemPath = resolveWorkspaceMemoryPath(statePaths, 'ws_dir_1');
      fs.mkdirSync(dirMemPath);
      assert.throws(
        () => readMarkdownMemory(dirMemPath),
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
      );

      // Valid remove + idempotent ENOENT
      const realMemPath = resolveWorkspaceMemoryPath(statePaths, 'ws_rm_1');
      writeMarkdownMemory(realMemPath, 'bye');
      removeMemoryFileIfPresent(realMemPath, statePaths.workspaceMemoriesDir);
      assert.equal(fs.existsSync(realMemPath), false);
      removeMemoryFileIfPresent(realMemPath, statePaths.workspaceMemoriesDir);
    });
  });

  describe('WorkspaceService', () => {
    let wsIdSeq: number;
    let service: WorkspaceService;

    beforeEach(() => {
      wsIdSeq = 0;
      service = new WorkspaceService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        gitProbe: workspaceGitProbeAdapter,
        statePaths,
        workspacesRepo: store.repos.workspaces,
        eventBus,
        idGenerator: () => `ws_test_${++wsIdSeq}`,
        now: fixedNow,
      });
    });

    it('creates, lists, gets, updates, and deletes a repo-less Workspace with 0600 memory & events', async () => {
      const ws = service.createWorkspace({ name: 'Design Space' });
      assert.equal(ws.id, 'ws_test_1');
      assert.equal(ws.name, 'Design Space');
      assert.equal(ws.repoPath, null);
      assert.equal(ws.defaultBranch, null);
      assert.equal(ws.worktreeInitHook, null);
      assert.deepEqual(ws.linkedRepoDocPaths, []);
      assert.equal(ws.memoryPath, resolveWorkspaceMemoryPath(statePaths, ws.id));
      assert.equal(fs.existsSync(ws.memoryPath!), true);
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(ws.memoryPath!), PRIVATE_FILE_MODE);
      }

      // Rejects repo-specific fields on repo-less workspace
      assert.throws(
        () => service.createWorkspace({ name: 'Bad', defaultBranch: 'main' }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );
      assert.throws(
        () => service.createWorkspace({ name: 'Bad2', linkedRepoDocPaths: ['AGENTS.md'] }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );

      assert.equal(service.listWorkspaces().length, 1);
      assert.equal(service.getWorkspace(ws.id).name, 'Design Space');
      assert.throws(
        () => service.getWorkspace('ws_missing'),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 404 &&
          err.code === 'WORKSPACE_NOT_FOUND',
      );

      const updated = service.updateWorkspace(ws.id, {
        name: 'Design Space v2',
        defaultTrustMode: 'full_trust',
      });
      assert.equal(updated.name, 'Design Space v2');
      assert.equal(updated.defaultTrustMode, 'full_trust');

      // Delete removes DB row and memory file
      const deleted = await service.deleteWorkspace(ws.id);
      assert.deepEqual(deleted, { id: ws.id, deleted: true });
      assert.equal(fs.existsSync(ws.memoryPath!), false);
      assert.throws(
        () => service.getWorkspace(ws.id),
        (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 404,
      );

      const events = eventBus.listEventsAfter(0).events;
      assert.equal(events.length, 3);
      assert.deepEqual(
        events.map((e) => e.event_type),
        ['workspace.created', 'workspace.updated', 'workspace.deleted'],
      );
      for (const env of events) {
        EventEnvelopeSchema.parse(env);
        M3DomainEventSchema.parse({ event_type: env.event_type, payload: env.payload });
        assert.equal(env.workspace_id, ws.id);
      }
    });

    it('creates Git-bound Workspaces with branch auto-detection (including unborn HEAD) and rejects invalid/non-git repos', () => {
      const repoMain = initGitRepo(path.join(rootDir, 'repo-main'), { branch: 'develop' });
      const ws1 = service.createWorkspace({
        name: 'Repo Develop',
        repoPath: repoMain,
        worktreeInitHook: 'pnpm install --frozen-lockfile',
      });
      assert.equal(ws1.repoPath, repoMain);
      assert.equal(ws1.defaultBranch, 'develop');
      assert.equal(ws1.worktreeInitHook, 'pnpm install --frozen-lockfile');

      const repoUnborn = initGitRepo(path.join(rootDir, 'repo-unborn'), {
        unborn: true,
        branch: 'trunk',
      });
      // Unborn repo has symbolic ref refs/heads/trunk -> symbolic-ref --short HEAD returns 'trunk'
      const ws2 = service.createWorkspace({
        name: 'Repo Unborn',
        repoPath: repoUnborn,
      });
      assert.equal(ws2.defaultBranch, 'trunk');

      // Detached HEAD falls back to 'main'
      const commitSha = runGit(repoMain, ['rev-parse', 'HEAD']);
      runGit(repoMain, ['checkout', '--detach', commitSha]);
      const ws3 = service.createWorkspace({
        name: 'Repo Detached',
        repoPath: repoMain,
      });
      assert.equal(ws3.defaultBranch, 'main');

      const origWrite = process.stderr.write;
      const capturedDiag: string[] = [];
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        capturedDiag.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;
      try {
        // Non-existent path
        assert.throws(
          () => service.createWorkspace({ name: 'Missing', repoPath: path.join(rootDir, 'nope') }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_REPO',
        );

        // File instead of directory
        const filePath = path.join(rootDir, 'not-a-dir.txt');
        fs.writeFileSync(filePath, 'hi', 'utf8');
        assert.throws(
          () => service.createWorkspace({ name: 'File', repoPath: filePath }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_REPO',
        );

        // Broken symlink (directory junction on Windows works unprivileged)
        const brokenLink = path.join(rootDir, 'broken-repo-link');
        fs.symlinkSync(path.join(rootDir, 'missing-target'), brokenLink, DIR_SYMLINK_TYPE);
        assert.throws(
          () => service.createWorkspace({ name: 'BrokenLink', repoPath: brokenLink }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_REPO',
        );

        // Real directory that is NOT a git repo (legacy { name, repoPath } without path or kind: 'folder') -> 400 NOT_A_GIT_REPO
        const plainDir = path.join(rootDir, 'plain-dir');
        fs.mkdirSync(plainDir);
        assert.throws(
          () => service.createWorkspace({ name: 'PlainDir', repoPath: plainDir }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'NOT_A_GIT_REPO' &&
            !err.message.includes(rootDir) &&
            !JSON.stringify(err.details ?? {}).includes(rootDir),
        );

        // AD-27: Verify INVALID_REPO errors also redact absolute host paths from message & details
        assert.throws(
          () =>
            service.createWorkspace({
              name: 'MissingRedacted',
              repoPath: path.join(rootDir, 'secret-missing'),
            }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'INVALID_REPO' &&
            err.message.includes('secret-missing') &&
            !err.message.includes(rootDir) &&
            !JSON.stringify(err.details ?? {}).includes(rootDir),
        );
      } finally {
        process.stderr.write = origWrite;
      }
      assert.match(capturedDiag.join(''), /code=INVALID_REPO/);
      assert.match(capturedDiag.join(''), /code=NOT_A_GIT_REPO/);
    });

    it('supports zero-config { path } import for Git repos (.worktreeinclude + docs) and non-Git folder workspaces', () => {
      // 1. Zero-config Git repo import with .worktreeinclude + AGENTS.md + CLAUDE.md
      const gitRepoDir = initGitRepo(path.join(rootDir, 'zero-git-repo'), { branch: 'main' });
      fs.writeFileSync(
        path.join(gitRepoDir, '.worktreeinclude'),
        '# Local env\r\n.env.local\r\n\r\npackages/app/.env\r\n',
        'utf8',
      );
      fs.writeFileSync(path.join(gitRepoDir, 'AGENTS.md'), '# Agents\n', 'utf8');
      fs.writeFileSync(path.join(gitRepoDir, 'CLAUDE.md'), '# Claude\n', 'utf8');

      const gitWs = service.createWorkspace({ path: gitRepoDir });
      assert.equal(gitWs.kind, 'git');
      assert.equal(gitWs.name, 'zero-git-repo');
      assert.equal(gitWs.repoPath, gitRepoDir);
      assert.equal(gitWs.defaultBranch, 'main');
      assert.deepEqual(gitWs.worktreeInclude, ['.env.local', 'packages/app/.env']);
      assert.deepEqual(gitWs.linkedRepoDocPaths, ['AGENTS.md', 'CLAUDE.md']);

      // Rejects traversal in .worktreeinclude
      const badIncludeRepo = initGitRepo(path.join(rootDir, 'bad-include-repo'), {
        branch: 'main',
      });
      fs.writeFileSync(path.join(badIncludeRepo, '.worktreeinclude'), '../secret.env\n', 'utf8');
      assert.throws(
        () => service.createWorkspace({ path: badIncludeRepo }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_PATH',
      );

      // 2. Zero-config non-Git office folder import
      const officeDirRaw = path.join(rootDir, 'office-docs');
      fs.mkdirSync(officeDirRaw, { recursive: true });
      const officeDir = fs.realpathSync.native(officeDirRaw);
      fs.writeFileSync(path.join(officeDir, 'CLAUDE.md'), '# Office Guidelines\n', 'utf8');

      const folderWs = service.createWorkspace({ path: officeDir });
      assert.equal(folderWs.kind, 'folder');
      assert.equal(folderWs.name, 'office-docs');
      assert.equal(folderWs.repoPath, officeDir);
      assert.equal(folderWs.defaultBranch, null);
      assert.equal(folderWs.worktreeInitHook, null);
      assert.deepEqual(folderWs.worktreeInclude, []);
      assert.deepEqual(folderWs.linkedRepoDocPaths, ['CLAUDE.md']);

      // Name-only PATCH on folder workspace succeeds cleanly
      const renamedFolder = service.updateWorkspace(folderWs.id, { name: 'Q4 Specs' });
      assert.equal(renamedFolder.kind, 'folder');
      assert.equal(renamedFolder.name, 'Q4 Specs');
      assert.equal(renamedFolder.defaultBranch, null);

      const origDiagWrite = process.stderr.write;
      const capturedDiag2: string[] = [];
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        capturedDiag2.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;
      try {
        // syncWorkspaceMemory still rejects folder workspace with NOT_A_GIT_REPO
        assert.throws(
          () => service.syncWorkspaceMemory(folderWs.id, { direction: 'from_repo' }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'NOT_A_GIT_REPO',
        );

        // Explicit kind: 'git' on non-Git folder rejects with 400 NOT_A_GIT_REPO
        assert.throws(
          () => service.createWorkspace({ path: officeDir, kind: 'git' }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'NOT_A_GIT_REPO',
        );
      } finally {
        process.stderr.write = origDiagWrite;
      }
      assert.match(capturedDiag2.join(''), /code=NOT_A_GIT_REPO/);
    });

    it('validates PATCH repo-less invariants when clearing or keeping repoPath null', () => {
      const repoDir = initGitRepo(path.join(rootDir, 'repo-patch'), { branch: 'main' });
      const ws = service.createWorkspace({
        name: 'Patchable',
        repoPath: repoDir,
        worktreeInitHook: 'echo hi',
        linkedRepoDocPaths: ['AGENTS.md'],
      });

      // Clearing repoPath without clearing defaultBranch/worktreeInitHook/linkedRepoDocPaths fails
      assert.throws(
        () => service.updateWorkspace(ws.id, { repoPath: null }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );

      // Clearing all repo-bound fields together succeeds
      const cleared = service.updateWorkspace(ws.id, {
        repoPath: null,
        defaultBranch: null,
        worktreeInitHook: null,
        linkedRepoDocPaths: [],
      });
      assert.equal(cleared.repoPath, null);
      assert.equal(cleared.defaultBranch, null);
      assert.equal(cleared.worktreeInitHook, null);
      assert.deepEqual(cleared.linkedRepoDocPaths, []);

      // Re-attaching a valid git repo auto-detects branch
      const reattached = service.updateWorkspace(ws.id, { repoPath: repoDir });
      assert.equal(reattached.repoPath, repoDir);
      assert.equal(reattached.defaultBranch, 'main');
      assert.equal(reattached.kind, 'git');

      // Enforces kind === 'virtual' <=> repoPath === null consistently when patch.kind is passed
      assert.throws(
        () => service.updateWorkspace(ws.id, { kind: 'virtual' }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );
      assert.throws(
        () => service.updateWorkspace(ws.id, { kind: 'virtual', repoPath: repoDir }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );
      assert.throws(
        () =>
          service.updateWorkspace(ws.id, {
            kind: 'git',
            repoPath: null,
            defaultBranch: null,
            worktreeInitHook: null,
            linkedRepoDocPaths: [],
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );

      const virtualized = service.updateWorkspace(ws.id, {
        kind: 'virtual',
        repoPath: null,
        defaultBranch: null,
        worktreeInitHook: null,
        linkedRepoDocPaths: [],
      });
      assert.equal(virtualized.kind, 'virtual');
      assert.equal(virtualized.repoPath, null);
      assert.throws(
        () => service.updateWorkspace(ws.id, { kind: 'folder' }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );
      assert.throws(
        () => service.updateWorkspace(ws.id, { kind: 'git' }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_BODY',
      );
    });

    it('reads, updates, and syncs WorkspaceMemory (from_repo & to_repo) with symlink containment & 1 MiB checks', () => {
      const repoLess = service.createWorkspace({ name: 'RepoLess Mem' });
      assert.throws(
        () =>
          service.updateWorkspaceMemory(repoLess.id, {
            contentMarkdown: 'hello',
            syncedRepoDocPath: 'AGENTS.md',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'NOT_GIT_BOUND',
      );
      assert.throws(
        () => service.syncWorkspaceMemory(repoLess.id, { direction: 'from_repo' }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'NOT_GIT_BOUND',
      );

      const repoDir = initGitRepo(path.join(rootDir, 'repo-sync'), { branch: 'main' });
      const ws = service.createWorkspace({ name: 'Repo Sync', repoPath: repoDir });

      // Initial GET returns empty
      const initialMem = service.getWorkspaceMemory(ws.id);
      assert.equal(initialMem.contentMarkdown, '');
      assert.equal(initialMem.syncedRepoDocPath, null);

      // PUT updates memory with 0600 and rejects > 1 MiB
      const updatedMem = service.updateWorkspaceMemory(ws.id, {
        contentMarkdown: '# Workspace Rules\n\nUse strict TS.\n',
      });
      assert.equal(updatedMem.contentMarkdown, '# Workspace Rules\n\nUse strict TS.\n');
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(updatedMem.filePath), PRIVATE_FILE_MODE);
      }

      assert.throws(
        () =>
          service.updateWorkspaceMemory(ws.id, {
            contentMarkdown: 'x'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 1),
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'MEMORY_TOO_LARGE',
      );

      // Sync to_repo into nested path (creates parent dir safely)
      const toRepo = service.syncWorkspaceMemory(ws.id, {
        direction: 'to_repo',
        repoDocPath: 'docs/AGENTS.md',
        linkPath: true,
      });
      assert.equal(toRepo.direction, 'to_repo');
      assert.equal(toRepo.repoDocPath, 'docs/AGENTS.md');
      assert.deepEqual(toRepo.workspace.linkedRepoDocPaths, ['docs/AGENTS.md']);
      assert.equal(
        fs.readFileSync(path.join(repoDir, 'docs/AGENTS.md'), 'utf8'),
        '# Workspace Rules\n\nUse strict TS.\n',
      );

      // Modify repo doc on disk and sync from_repo using default linked path
      fs.writeFileSync(path.join(repoDir, 'docs/AGENTS.md'), '# Updated From Repo\n', 'utf8');
      const fromRepo = service.syncWorkspaceMemory(ws.id, {
        direction: 'from_repo',
      });
      assert.equal(fromRepo.repoDocPath, 'docs/AGENTS.md');
      assert.equal(fromRepo.memory.contentMarkdown, '# Updated From Repo\n');
      assert.equal(service.getWorkspaceMemory(ws.id).contentMarkdown, '# Updated From Repo\n');

      // Missing repo doc -> 404 REPO_DOC_NOT_FOUND
      assert.throws(
        () =>
          service.syncWorkspaceMemory(ws.id, {
            direction: 'from_repo',
            repoDocPath: 'NONEXISTENT.md',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 404 &&
          err.code === 'REPO_DOC_NOT_FOUND',
      );

      // linkPath: false does not add path to linkedRepoDocPaths
      fs.writeFileSync(path.join(repoDir, 'UNLINKED.md'), '# Unlinked\n', 'utf8');
      const unlinkedSync = service.syncWorkspaceMemory(ws.id, {
        direction: 'from_repo',
        repoDocPath: 'UNLINKED.md',
        linkPath: false,
      });
      assert.deepEqual(unlinkedSync.workspace.linkedRepoDocPaths, ['docs/AGENTS.md']);
      assert.equal(unlinkedSync.memory.contentMarkdown, '# Unlinked\n');

      // Oversized repo doc > 1 MiB -> 400 MEMORY_TOO_LARGE
      fs.writeFileSync(
        path.join(repoDir, 'HUGE.md'),
        'x'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 1),
        'utf8',
      );
      assert.throws(
        () =>
          service.syncWorkspaceMemory(ws.id, {
            direction: 'from_repo',
            repoDocPath: 'HUGE.md',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'MEMORY_TOO_LARGE',
      );

      // Symlink file escape rejection (requires file symlink privilege on Windows)
      if (canCreateFileSymlinks()) {
        const outsideSecret = path.join(rootDir, 'outside-secret.md');
        fs.writeFileSync(outsideSecret, 'TOP SECRET', 'utf8');
        fs.symlinkSync(outsideSecret, path.join(repoDir, 'ESCAPE.md'));
        assert.throws(
          () =>
            service.syncWorkspaceMemory(ws.id, {
              direction: 'from_repo',
              repoDocPath: 'ESCAPE.md',
            }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'SYMLINK_REJECTED',
        );
        assert.throws(
          () =>
            service.syncWorkspaceMemory(ws.id, {
              direction: 'to_repo',
              repoDocPath: 'ESCAPE.md',
            }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 400 &&
            err.code === 'SYMLINK_REJECTED',
        );
      }

      // Symlink intermediate dir escape rejection
      const outsideDir = path.join(rootDir, 'outside-dir');
      fs.mkdirSync(outsideDir);
      fs.writeFileSync(path.join(outsideDir, 'AGENTS.md'), 'escaped', 'utf8');
      fs.symlinkSync(outsideDir, path.join(repoDir, 'symdir'), DIR_SYMLINK_TYPE);
      assert.throws(
        () =>
          service.syncWorkspaceMemory(ws.id, {
            direction: 'from_repo',
            repoDocPath: 'symdir/AGENTS.md',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'SYMLINK_REJECTED',
      );
      assert.throws(
        () =>
          service.syncWorkspaceMemory(ws.id, {
            direction: 'to_repo',
            repoDocPath: 'symdir/AGENTS.md',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'SYMLINK_REJECTED',
      );

      const memEvents = eventBus
        .listEventsAfter(0)
        .events.filter((e) => e.event_type === 'workspace.memory_updated');
      assert.equal(memEvents.length, 4);
      assert.deepEqual(
        memEvents.map((e) => (e.payload as { action: string }).action),
        ['updated', 'synced_to_repo', 'synced_from_repo', 'synced_from_repo'],
      );
      for (const env of memEvents) {
        M3DomainEventSchema.parse({ event_type: env.event_type, payload: env.payload });
      }
    });

    it('AUD-P1-05: guards active plans with 409 WORKSPACE_IN_USE, cleans leftover plan worktrees/branches on terminal plans, and tolerates missing repoPath on disk', async () => {
      const repoDir = initGitRepo(path.join(rootDir, 'repo-del-guard'), { branch: 'main' });
      const worktreeManager = new WorktreeManager({ statePaths });
      let hookCalled = 0;
      const guardedService = new WorkspaceService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        gitProbe: workspaceGitProbeAdapter,
        statePaths,
        workspacesRepo: store.repos.workspaces,
        eventBus,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        worktreeManager,
        onBeforeDeleteWorkspace: () => {
          hookCalled += 1;
        },
        idGenerator: () => `ws_g_${++wsIdSeq}`,
        now: fixedNow,
      });

      const ws = guardedService.createWorkspace({ name: 'Guarded WS', repoPath: repoDir });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_del_1',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_del_pln',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Del Planner',
        plannerAgentId: ag.id,
      });
      const wtInt = await worktreeManager.createIntegrationWorktree({
        planId: 'plan_del_1',
        repoPath: repoDir,
      });
      const wtSub = await worktreeManager.createSubtaskWorktree({
        planId: 'plan_del_1',
        subtaskId: 'st_del_1',
        repoPath: repoDir,
        integrationWorktreePath: wtInt.integrationWorktreePath,
        integrationBranch: wtInt.integrationBranch,
      });

      store.repos.executionPlans.create({
        id: 'plan_del_1',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Active Plan',
        summary: 'Blocks delete',
        status: 'running',
        targetBranch: 'main',
        baseRef: wtInt.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: wtInt.integrationBranch,
        integrationWorktreePath: wtInt.integrationWorktreePath,
      });
      store.repos.subtasks.create({
        id: 'st_del_1',
        planId: 'plan_del_1',
        title: 'Subtask',
        prompt: 'Work',
        assigneeRosterId: ag.id,
        baseCommit: wtSub.baseCommit,
        subtaskBranch: wtSub.subtaskBranch,
        subtaskWorktreePath: wtSub.subtaskWorktreePath,
        status: 'running',
      });

      await assert.rejects(
        () => guardedService.deleteWorkspace(ws.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'WORKSPACE_IN_USE',
      );
      assert.equal(hookCalled, 0);
      assert.equal(fs.existsSync(wtInt.integrationWorktreePath), true);

      // Once plan transitions to terminal ('cancelled'), deleteWorkspace cleans worktrees, branches, and DB row.
      store.repos.executionPlans.update('plan_del_1', { status: 'cancelled' });
      const delRes = await guardedService.deleteWorkspace(ws.id);
      assert.deepEqual(delRes, { id: ws.id, deleted: true });
      assert.equal(hookCalled, 1);
      assert.equal(fs.existsSync(wtInt.integrationWorktreePath), false);
      assert.equal(fs.existsSync(wtSub.subtaskWorktreePath), false);
      assert.equal(runGit(repoDir, ['branch', '--list', '*plan_del_1*']).trim(), '');

      // Also verify deleting a workspace whose repoPath was externally removed from disk succeeds cleanly!
      const missingRepoDir = initGitRepo(path.join(rootDir, 'repo-gone'), { branch: 'main' });
      const wsGone = guardedService.createWorkspace({
        name: 'Gone Repo WS',
        repoPath: missingRepoDir,
      });
      const chGone = store.repos.channels.create({
        id: 'ch_gone_pln',
        workspaceId: wsGone.id,
        type: 'planner',
        title: '# Gone Planner',
        plannerAgentId: ag.id,
      });
      const wtGone = await worktreeManager.createIntegrationWorktree({
        planId: 'plan_gone_1',
        repoPath: missingRepoDir,
      });
      store.repos.executionPlans.create({
        id: 'plan_gone_1',
        workspaceId: wsGone.id,
        plannerChannelId: chGone.id,
        plannerAgentId: ag.id,
        title: 'Failed Plan',
        summary: 'Repo deleted on disk',
        status: 'failed',
        targetBranch: 'main',
        baseRef: wtGone.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: wtGone.integrationBranch,
        integrationWorktreePath: wtGone.integrationWorktreePath,
      });
      fs.rmSync(missingRepoDir, { recursive: true, force: true });

      const delGoneRes = await guardedService.deleteWorkspace(wsGone.id);
      assert.deepEqual(delGoneRes, { id: wsGone.id, deleted: true });
      assert.equal(fs.existsSync(wtGone.integrationWorktreePath), false);
    });
  });

  describe('RosterService', () => {
    let agentIdSeq: number;
    let rosterService: RosterService;

    beforeEach(() => {
      agentIdSeq = 0;
      rosterService = new RosterService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        statePaths,
        rosterRepo: store.repos.rosterAgents,
        skillsRepo: store.repos.skillsIndex,
        eventBus,
        idGenerator: () => `agent_test_${++agentIdSeq}`,
        now: fixedNow,
      });
    });

    it('creates, lists, gets, updates, and deletes RosterAgents with skillIds & mcpRefs validation', () => {
      const skillA = store.repos.skillsIndex.create({
        id: 'skill_a',
        name: 'tdd',
        description: 'TDD skill',
        skillMdPath: path.join(statePaths.skillsDir, 'tdd', 'SKILL.md'),
        source: 'builtin',
      });

      // Unknown skillId rejected
      assert.throws(
        () =>
          rosterService.createAgent({
            displayName: 'Coder',
            adapterId: 'codex',
            skillIds: ['skill_missing'],
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'UNKNOWN_SKILL',
      );

      // Reserved mcpRef id 'agent-delegate' rejected
      assert.throws(
        () =>
          rosterService.createAgent({
            displayName: 'Coder',
            adapterId: 'codex',
            mcpRefs: [
              {
                id: 'agent-delegate',
                transport: 'streamable_http',
                url: 'https://example.com/mcp',
              },
            ],
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_MCP_REF',
      );

      // Duplicate mcpRef id rejected
      assert.throws(
        () =>
          rosterService.createAgent({
            displayName: 'Coder',
            adapterId: 'codex',
            mcpRefs: [
              { id: 'github', transport: 'stdio', command: 'npx', args: ['mcp-github'] },
              {
                id: 'github',
                transport: 'streamable_http',
                url: 'https://example.com/mcp',
              },
            ],
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'INVALID_MCP_REF',
      );

      // Valid creation deduplicates skillIds, persists v4 metadata, and initializes 0600 memo
      const created = rosterService.createAgent({
        displayName: 'Lead Coder',
        monogram: 'LC',
        domain: 'office',
        canDelegate: true,
        reasoningEffort: 'high',
        adapterId: 'codex',
        model: 'gpt-5',
        specialtySummary: 'Backend & SQLite',
        personaPrompt: 'Write clean TypeScript.',
        skillIds: [skillA.id, skillA.id],
        mcpRefs: [
          { id: 'docs', transport: 'streamable_http', url: 'https://docs.example.com/mcp' },
        ],
      });
      assert.equal(created.id, 'agent_test_1');
      assert.equal(created.monogram, 'LC');
      assert.equal(created.domain, 'office');
      assert.equal(created.canDelegate, true);
      assert.equal(created.reasoningEffort, 'high');
      assert.deepEqual(created.skillIds, [skillA.id]);
      assert.equal(created.memoPath, resolveAgentMemoryPath(statePaths, created.id));
      assert.equal(fs.existsSync(created.memoPath!), true);
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(created.memoPath!), PRIVATE_FILE_MODE);
      }

      const second = rosterService.createAgent({
        displayName: 'Reviewer',
        adapterId: 'claude-code',
        enabled: false,
      });

      assert.equal(rosterService.listAgents().length, 2);
      assert.equal(rosterService.listAgents({ enabledOnly: 'true' }).length, 1);
      assert.equal(rosterService.listAgents({ adapterId: 'claude-code' }).length, 1);
      assert.throws(
        () => rosterService.listAgents({ adapterId: 'invalid-adapter' }),
        (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 400,
      );

      const updated = rosterService.updateAgent(created.id, {
        displayName: 'Principal Coder',
        monogram: 'PC',
        domain: 'engineering',
        canDelegate: false,
        reasoningEffort: 'medium',
        enabled: false,
      });
      assert.equal(updated.displayName, 'Principal Coder');
      assert.equal(updated.monogram, 'PC');
      assert.equal(updated.domain, 'engineering');
      assert.equal(updated.canDelegate, false);
      assert.equal(updated.reasoningEffort, 'medium');
      assert.equal(updated.enabled, false);

      const deleted = rosterService.deleteAgent(second.id);
      assert.deepEqual(deleted, { id: second.id, deleted: true });
      assert.equal(fs.existsSync(second.memoPath!), false);
      assert.throws(
        () => rosterService.getAgent(second.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 404 &&
          err.code === 'ROSTER_AGENT_NOT_FOUND',
      );

      const events = eventBus.listEventsAfter(0).events;
      assert.deepEqual(
        events.map((e) => e.event_type),
        [
          'roster_agent.created',
          'roster_agent.created',
          'roster_agent.updated',
          'roster_agent.deleted',
        ],
      );
      for (const env of events) {
        EventEnvelopeSchema.parse(env);
        M3DomainEventSchema.parse({ event_type: env.event_type, payload: env.payload });
        assert.equal(env.workspace_id, null);
      }

      // Supports explicit preset id, isBuiltinPreset, emitEvents: false, and 409 conflict on duplicate id
      const countBeforePreset = eventBus.listEventsAfter(0).events.length;
      const preset = rosterService.createAgent(
        { displayName: 'Preset Coder', adapterId: 'codex' },
        { id: 'preset_coder', isBuiltinPreset: true, emitEvents: false },
      );
      assert.equal(preset.id, 'preset_coder');
      assert.equal(preset.isBuiltinPreset, true);
      assert.equal(eventBus.listEventsAfter(0).events.length, countBeforePreset);
      assert.throws(
        () =>
          rosterService.createAgent(
            { displayName: 'Duplicate Preset', adapterId: 'codex' },
            { id: 'preset_coder', isBuiltinPreset: true, emitEvents: false },
          ),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'ROSTER_AGENT_CONFLICT',
      );
    });

    it('returns 409 ROSTER_AGENT_IN_USE when deleting an agent referenced by messages, execution_plans, or subtasks', () => {
      const ws = store.repos.workspaces.create({ id: 'ws_fk', name: 'FK Workspace' });
      const groupCh = store.repos.channels.create({
        id: 'ch_group',
        workspaceId: ws.id,
        type: 'group',
        title: 'Group',
      });
      const plannerCh = store.repos.channels.create({
        id: 'ch_planner',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Planner',
      });

      const msgAgent = rosterService.createAgent({ displayName: 'MsgAgent', adapterId: 'codex' });
      const plannerAgent = rosterService.createAgent({
        displayName: 'PlannerAgent',
        adapterId: 'claude-code',
      });
      const workerAgent = rosterService.createAgent({
        displayName: 'WorkerAgent',
        adapterId: 'opencode',
      });

      // 1. Referenced by messages.sender_agent_id
      const msg = store.repos.messages.create({
        channelId: groupCh.id,
        senderType: 'agent',
        senderAgentId: msgAgent.id,
        content: 'Hello',
      });
      assert.throws(
        () => rosterService.deleteAgent(msgAgent.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'ROSTER_AGENT_IN_USE',
      );
      assert.equal(fs.existsSync(msgAgent.memoPath!), true);

      // 2. Referenced by execution_plans.planner_agent_id
      const plan = store.repos.executionPlans.create({
        id: 'plan_fk',
        workspaceId: ws.id,
        plannerChannelId: plannerCh.id,
        plannerAgentId: plannerAgent.id,
        title: 'Plan',
        summary: 'Summary',
      });
      assert.throws(
        () => rosterService.deleteAgent(plannerAgent.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'ROSTER_AGENT_IN_USE',
      );

      // 3. Referenced by subtasks.assignee_roster_id
      const subtask = store.repos.subtasks.create({
        id: 'sub_fk',
        planId: plan.id,
        title: 'Subtask',
        prompt: 'Do work',
        assigneeRosterId: workerAgent.id,
      });
      assert.throws(
        () => rosterService.deleteAgent(workerAgent.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'ROSTER_AGENT_IN_USE',
      );

      // Deleting referencing records allows deletion afterwards
      store.repos.messages.delete(msg.id);
      assert.deepEqual(rosterService.deleteAgent(msgAgent.id), {
        id: msgAgent.id,
        deleted: true,
      });
      store.repos.subtasks.delete(subtask.id);
      assert.deepEqual(rosterService.deleteAgent(workerAgent.id), {
        id: workerAgent.id,
        deleted: true,
      });
      store.repos.executionPlans.delete(plan.id);
      assert.deepEqual(rosterService.deleteAgent(plannerAgent.id), {
        id: plannerAgent.id,
        deleted: true,
      });
    });

    it('reads and updates AgentMemo with 0600, O_NOFOLLOW, 1 MiB limit, and memo_updated event', () => {
      const agent = rosterService.createAgent({
        displayName: 'MemoAgent',
        adapterId: 'pi',
        canDelegate: false,
      });
      const initial = rosterService.getAgentMemo(agent.id);
      assert.equal(initial.contentMarkdown, '');

      const updated = rosterService.updateAgentMemo(agent.id, {
        contentMarkdown: '# Agent Memo\n\nPrefers concise diffs.\n',
      });
      assert.equal(updated.rosterAgentId, agent.id);
      assert.equal(updated.contentMarkdown, '# Agent Memo\n\nPrefers concise diffs.\n');
      if (isPosixPlatform()) {
        assert.equal(getPosixMode(updated.filePath), PRIVATE_FILE_MODE);
      }
      assert.equal(
        rosterService.getAgentMemo(agent.id).contentMarkdown,
        '# Agent Memo\n\nPrefers concise diffs.\n',
      );

      // 1 MiB limit check
      assert.throws(
        () =>
          rosterService.updateAgentMemo(agent.id, {
            contentMarkdown: '中'.repeat(Math.floor(MAX_MEMORY_MARKDOWN_BYTES / 3) + 1),
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'MEMORY_TOO_LARGE',
      );

      // Missing agent -> 404
      assert.throws(
        () => rosterService.getAgentMemo('agent_missing'),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 404 &&
          err.code === 'ROSTER_AGENT_NOT_FOUND',
      );

      // Symlink replacement rejected on getAgentMemo & updateAgentMemo
      if (canCreateFileSymlinks()) {
        fs.unlinkSync(updated.filePath);
        const outside = path.join(rootDir, 'outside-memo.md');
        fs.writeFileSync(outside, 'leak', 'utf8');
        fs.symlinkSync(outside, updated.filePath);
        assert.throws(
          () => rosterService.getAgentMemo(agent.id),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        assert.throws(
          () => rosterService.updateAgentMemo(agent.id, { contentMarkdown: 'bad' }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
      }

      const memoEvents = eventBus
        .listEventsAfter(0)
        .events.filter((e) => e.event_type === 'roster_agent.memo_updated');
      assert.equal(memoEvents.length, 1);
      M3DomainEventSchema.parse({
        event_type: memoEvents[0]!.event_type,
        payload: memoEvents[0]!.payload,
      });
    });

    it('persists and updates defaultStance (pro/con/neutral) on roster agents via V11 migration', () => {
      const neutralAgent = rosterService.createAgent({
        displayName: 'Neutral Advisor',
        adapterId: 'codex',
      });
      assert.equal(neutralAgent.defaultStance, 'neutral');

      const proAgent = rosterService.createAgent({
        displayName: 'Pro Advocate',
        adapterId: 'codex',
        defaultStance: 'pro',
      });
      assert.equal(proAgent.defaultStance, 'pro');
      assert.equal(store.repos.rosterAgents.findById(proAgent.id)?.defaultStance, 'pro');

      const flipped = rosterService.updateAgent(proAgent.id, { defaultStance: 'con' });
      assert.equal(flipped.defaultStance, 'con');
      assert.equal(store.repos.rosterAgents.findById(proAgent.id)?.defaultStance, 'con');
    });
  });
});
