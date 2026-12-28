import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import {
  computeLineDiffHunks,
  MAX_FOLDER_FILE_BYTES,
} from '../../adapters/git-overlay/folder-line-diff.js';
import { FolderSnapshotService } from '../../adapters/git-overlay/folder-snapshot-service.js';
import { parseTurnSnapshotMeta } from '../../adapters/git-overlay/snapshot-diff-helpers.js';
import { TurnSnapshotService } from '../../adapters/git-overlay/turn-snapshot-service.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { EMPTY_GIT_TREE_OID } from '../../adapters/git-overlay/worktree-types.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';
import { WorktreeSnapshotService } from '../../adapters/git-overlay/worktree-snapshot-service.js';

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createGitRepo(parentDir: string, name = 'repo'): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'core.autocrlf', 'false']);
  gitSync(repoDir, ['config', 'user.name', 'Tester']);
  gitSync(repoDir, ['config', 'user.email', 'tester@example.com']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'ignored.log\n', 'utf8');
  gitSync(repoDir, ['add', '-A']);
  gitSync(repoDir, ['commit', '-m', 'init']);
  return repoDir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('TurnSnapshotService', () => {
  it('captures pre-turn tree without mutating .git/index, handles untracked/binary/renames, and isolates sequential turns', async () => {
    const root = createTempDir('ts-git-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const repoDir = createGitRepo(root);
      const ws = store.repos.workspaces.create({ id: 'ws_1', name: 'Git WS', repoPath: repoDir });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });

      const indexPath = path.join(repoDir, '.git', 'index');
      const indexBefore = fs.readFileSync(indexPath);

      // Turn 1 pre-turn snapshot
      const snap1 = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        roleCode: 'FE',
        targetDir: repoDir,
      });
      assert.equal(snap1.kind, 'git_tree');
      assert.ok(snap1.treeOid !== null);
      const meta1 = parseTurnSnapshotMeta(snap1);
      assert.equal(meta1?.targetDir, fs.realpathSync.native(repoDir));
      assert.equal(Buffer.compare(indexBefore, fs.readFileSync(indexPath)), 0);

      // Turn 1 edits: modify a.ts, add untracked new.ts, add ignored.log, add binary bin.dat
      fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'src', 'new.ts'), 'export const n = 1;\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'ignored.log'), 'ignored\n', 'utf8');
      const rawBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01]);
      fs.writeFileSync(path.join(repoDir, 'bin.dat'), rawBin);

      const diff1 = await turnSvc.computeGitDiff({
        targetDir: repoDir,
        beforeTreeOid: snap1.treeOid!,
      });
      assert.equal(Buffer.compare(indexBefore, fs.readFileSync(indexPath)), 0);
      assert.deepEqual(
        diff1.files.map((f) => f.filePath),
        ['bin.dat', 'src/a.ts', 'src/new.ts'],
      );
      const binEntry = diff1.files.find((f) => f.filePath === 'bin.dat')!;
      assert.equal(binEntry.isBinary, true);
      assert.equal(binEntry.skippedReason, 'binary');
      assert.deepEqual(binEntry.hunks, []);

      // Verify raw Buffer blob read returns exact binary bytes (zero U+FFFD corruption)
      const blobBuf = await turnSvc.readBlobBuffer(repoDir, diff1.afterTreeOid, 'bin.dat');
      assert.equal(Buffer.compare(blobBuf, rawBin), 0);

      // Turn 2 pre-turn snapshot -> Turn 2 edits only README.md
      const snap2 = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        roleCode: 'BE',
        targetDir: repoDir,
      });
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo Updated\n', 'utf8');

      const diff2 = await turnSvc.computeGitDiff({
        targetDir: repoDir,
        beforeTreeOid: snap2.treeOid!,
      });
      assert.deepEqual(
        diff2.files.map((f) => f.filePath),
        ['README.md'],
        'Turn 2 diff must show only Turn 2 net delta',
      );

      // No leftover tmp-idx-* files in stateDir
      const leftovers = fs.readdirSync(paths.stateDir).filter((n) => n.startsWith('tmp-idx-'));
      assert.deepEqual(leftovers, []);
    } finally {
      store.close();
    }
  });

  it('detects same-size edits matching .git/index mtime without losing racy-git checks across temp index copy', async () => {
    const root = createTempDir('ts-racy-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const repoDir = createGitRepo(root);
      gitSync(repoDir, ['config', 'core.trustctime', 'false']);
      const aPath = path.join(repoDir, 'src', 'a.ts');
      const indexPath = path.join(repoDir, '.git', 'index');
      const t0Sec = 1_700_000_000.5;
      fs.writeFileSync(aPath, 'export const a = 3;\n', 'utf8');
      fs.utimesSync(aPath, t0Sec, t0Sec);
      gitSync(repoDir, ['add', 'src/a.ts']);
      gitSync(repoDir, ['commit', '-m', 'pin-mtime']);
      fs.utimesSync(indexPath, t0Sec, t0Sec);

      const ws = store.repos.workspaces.create({ id: 'ws_r', name: 'Racy WS', repoPath: repoDir });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });

      const snap1 = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        roleCode: 'FE',
        targetDir: repoDir,
      });

      // Same byte length (20 bytes) and identical mtime as committed .git/index entry
      fs.writeFileSync(aPath, 'export const a = 4;\n', 'utf8');
      fs.utimesSync(aPath, t0Sec, t0Sec);

      const diff1 = await turnSvc.computeGitDiff({
        targetDir: repoDir,
        beforeTreeOid: snap1.treeOid!,
      });
      assert.deepEqual(
        diff1.files.map((f) => f.filePath),
        ['src/a.ts'],
      );

      const snap2 = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        roleCode: 'BE',
        targetDir: repoDir,
      });
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo Updated\n', 'utf8');
      const diff2 = await turnSvc.computeGitDiff({
        targetDir: repoDir,
        beforeTreeOid: snap2.treeOid!,
      });
      assert.deepEqual(
        diff2.files.map((f) => f.filePath),
        ['README.md'],
      );
    } finally {
      store.close();
    }
  });

  it('handles unborn HEAD empty repos, renames, and line-shift-invariant hunkKey', async () => {
    const root = createTempDir('ts-empty-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const emptyRepo = path.join(root, 'empty-repo');
      fs.mkdirSync(emptyRepo, { recursive: true });
      gitSync(emptyRepo, ['init', '-b', 'main']);

      const ws = store.repos.workspaces.create({ id: 'ws_e', name: 'Empty', repoPath: emptyRepo });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });

      const snapEmpty = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        targetDir: emptyRepo,
      });
      assert.equal(snapEmpty.treeOid, EMPTY_GIT_TREE_OID);

      fs.writeFileSync(
        path.join(emptyRepo, 'multi.txt'),
        Array.from({ length: 25 }, (_, i) => `line-${i + 1}`).join('\n') + '\n',
        'utf8',
      );
      const diffUnborn = await turnSvc.computeGitDiff({
        targetDir: emptyRepo,
        beforeTreeOid: EMPTY_GIT_TREE_OID,
      });
      assert.equal(diffUnborn.files.length, 1);
      assert.equal(diffUnborn.files[0]?.status, 'added');

      // Verify line-shift-invariant hunkKey
      gitSync(emptyRepo, ['add', '-A']);
      gitSync(emptyRepo, ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-m', 'init']);
      const baseSnap = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        targetDir: emptyRepo,
      });

      const baseLines = Array.from({ length: 25 }, (_, i) => `line-${i + 1}`);
      const edit2Only = [...baseLines];
      edit2Only[21] = 'line-22-edited';
      fs.writeFileSync(path.join(emptyRepo, 'multi.txt'), edit2Only.join('\n') + '\n', 'utf8');
      const dA = await turnSvc.computeGitDiff({
        targetDir: emptyRepo,
        beforeTreeOid: baseSnap.treeOid!,
      });
      const hunkKeyLaterBeforeShift = dA.files[0]!.hunks[0]!.hunkKey;

      // Insert extra lines at the top of the file -> second hunk shifts line numbers, hunkKey must remain identical!
      const editBoth = ['top-added-1', 'top-added-2', ...edit2Only];
      fs.writeFileSync(path.join(emptyRepo, 'multi.txt'), editBoth.join('\n') + '\n', 'utf8');
      const dB = await turnSvc.computeGitDiff({
        targetDir: emptyRepo,
        beforeTreeOid: baseSnap.treeOid!,
      });
      assert.equal(dB.files[0]!.hunks.length, 2);
      assert.equal(dB.files[0]!.hunks[1]!.hunkKey, hunkKeyLaterBeforeShift);
    } finally {
      store.close();
    }
  });
});

describe('FolderSnapshotService', () => {
  it('captures folder snapshots without polluting targetDir, computes pure-JS LCS diffs, handles binary/>2MiB/5000-line files, and prunes to 50 keeping protected baselines', () => {
    const root = createTempDir('fs-svc-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const docDir = path.join(root, 'docs');
      fs.mkdirSync(path.join(docDir, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(docDir, 'node_modules', 'pkg', 'x.js'), 'ignored\n', 'utf8');
      fs.writeFileSync(path.join(docDir, 'notes.md'), 'alpha\r\nbeta\r\ngamma\r\n', 'utf8');
      fs.writeFileSync(path.join(docDir, 'keep.txt'), 'unchanged\n', 'utf8');
      const bigBuf = Buffer.alloc(MAX_FOLDER_FILE_BYTES + 64, 0x41);
      fs.writeFileSync(path.join(docDir, 'huge.bin'), bigBuf);

      const ws = store.repos.workspaces.create({
        id: 'ws_folder',
        name: 'Folder WS',
        kind: 'folder',
        repoPath: docDir,
      });

      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });

      const initSnap = folderSvc.captureFolderSnapshot({
        workspaceId: ws.id,
        targetDir: docDir,
        isInitialBaseline: true,
        confirmedBaseline: true,
      });
      // Zero hidden files/dirs created inside targetDir
      assert.equal(fs.existsSync(path.join(docDir, '.git')), false);
      assert.equal(fs.existsSync(path.join(docDir, '.agent-delegate')), false);

      // Modify notes.md (CRLF), add binary, modify huge.bin, delete keep.txt
      fs.writeFileSync(path.join(docDir, 'notes.md'), 'alpha\r\nbeta-edited\r\ngamma\r\n', 'utf8');
      fs.writeFileSync(path.join(docDir, 'img.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
      fs.writeFileSync(
        path.join(docDir, 'huge.bin'),
        Buffer.alloc(MAX_FOLDER_FILE_BYTES + 128, 0x42),
      );
      fs.rmSync(path.join(docDir, 'keep.txt'));

      const diff = folderSvc.computeFolderDiff({
        baselineSnapshot: initSnap,
        targetDir: docDir,
      });
      assert.deepEqual(
        diff.files.map((f) => ({
          path: f.filePath,
          status: f.status,
          isBinary: f.isBinary,
          tooLarge: f.tooLarge,
        })),
        [
          { path: 'huge.bin', status: 'modified', isBinary: false, tooLarge: true },
          { path: 'img.png', status: 'added', isBinary: true, tooLarge: false },
          { path: 'keep.txt', status: 'deleted', isBinary: false, tooLarge: false },
          { path: 'notes.md', status: 'modified', isBinary: false, tooLarge: false },
        ],
      );
      const notesEntry = diff.files.find((f) => f.filePath === 'notes.md')!;
      assert.equal(notesEntry.additions, 1);
      assert.equal(notesEntry.deletions, 1);
      assert.equal(notesEntry.hunks.length, 1);

      // Large (>5000 line) LCS completes cleanly without O(N*M) memory blowup
      const old6k = Array.from({ length: 6000 }, (_, i) => `row-${i}`);
      const new6k = [...old6k];
      new6k[3000] = 'row-3000-edited';
      const largeRes = computeLineDiffHunks('big.txt', old6k, new6k);
      assert.equal(largeRes.additions, 1);
      assert.equal(largeRes.deletions, 1);
      assert.equal(largeRes.hunks.length, 1);

      // 50-snapshot pruning protects initialBaseline, confirmedBaseline, all_plan baseline, and latest per roleCode
      const allPlanStart = folderSvc.captureFolderSnapshot({
        workspaceId: ws.id,
        targetDir: docDir,
      });
      const roleSnap = folderSvc.captureFolderSnapshot({
        workspaceId: ws.id,
        roleCode: 'DOC',
        targetDir: docDir,
      });
      for (let i = 0; i < 55; i += 1) {
        folderSvc.captureFolderSnapshot({
          workspaceId: ws.id,
          targetDir: docDir,
        });
      }
      const remaining = store.repos.turnSnapshots.listByWorkspace(ws.id);
      assert.equal(remaining.length, 50);
      assert.ok(
        remaining.some((s) => s.id === initSnap.id),
        'initialBaseline must be protected',
      );
      assert.ok(
        remaining.some((s) => s.id === roleSnap.id),
        'latest per roleCode must be protected',
      );
      assert.ok(
        remaining.some((s) => s.id === allPlanStart.id),
        'earliest unconfirmed all_plan baseline must be protected',
      );
    } finally {
      store.close();
    }
  });

  it('AD-03 & AD-05: emits folder DiffFileEntry on EOL/trailing-newline changes, populates diskSha256, and isolates post-turn folder/git snapshots', async () => {
    const root = createTempDir('fs-ad03-ad05-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const docDir = path.join(root, 'docs');
      fs.mkdirSync(docDir, { recursive: true });
      fs.writeFileSync(path.join(docDir, 'eol.dat'), 'line 1\nline 2\n', 'utf8');
      fs.writeFileSync(path.join(docDir, 'tail.dat'), 'alpha\nbeta\n', 'utf8');

      const ws = store.repos.workspaces.create({
        id: 'ws_ad03',
        name: 'AD03 WS',
        kind: 'folder',
        repoPath: docDir,
      });
      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });

      const baseSnap = folderSvc.captureFolderSnapshot({
        workspaceId: ws.id,
        driverRunId: 'run_ad03_1',
        targetDir: docDir,
      });

      // Change ONLY EOL (LF -> CRLF) in eol.dat and ONLY remove trailing LF in tail.dat
      fs.writeFileSync(path.join(docDir, 'eol.dat'), 'line 1\r\nline 2\r\n', 'utf8');
      fs.writeFileSync(path.join(docDir, 'tail.dat'), 'alpha\nbeta', 'utf8');

      const diff = folderSvc.computeFolderDiff({
        baselineSnapshot: baseSnap,
        targetDir: docDir,
      });
      assert.deepEqual(
        diff.files.map((f) => f.filePath),
        ['eol.dat', 'tail.dat'],
      );
      const eolEntry = diff.files.find((f) => f.filePath === 'eol.dat')!;
      assert.equal(eolEntry.status, 'modified');
      assert.equal(eolEntry.eolChanged, true);
      assert.equal(eolEntry.trailingNewlineChanged, false);
      assert.equal(eolEntry.hunks.length, 1);
      assert.ok(eolEntry.hunks[0]!.hunkKey.length > 0);
      assert.ok(typeof eolEntry.diskSha256 === 'string' && eolEntry.diskSha256.length === 64);

      const tailEntry = diff.files.find((f) => f.filePath === 'tail.dat')!;
      assert.equal(tailEntry.status, 'modified');
      assert.equal(tailEntry.eolChanged, false);
      assert.equal(tailEntry.trailingNewlineChanged, true);
      assert.equal(tailEntry.hunks.length, 1);
      assert.ok(typeof tailEntry.diskSha256 === 'string' && tailEntry.diskSha256.length === 64);

      // Post-turn folder snapshot captures changedFiles and isolates from subsequent unrelated.txt
      const afterSnap = folderSvc.captureFolderPostTurnSnapshot({
        workspaceId: ws.id,
        driverRunId: 'run_ad03_1',
        targetDir: docDir,
        changedFiles: ['eol.dat'],
      });
      fs.writeFileSync(path.join(docDir, 'unrelated.txt'), 'manual edit\n', 'utf8');
      const scopedDiff = folderSvc.computeFolderDiff({
        baselineSnapshot: baseSnap,
        afterSnapshot: afterSnap,
        allowedPaths: ['eol.dat'],
        targetDir: docDir,
      });
      assert.deepEqual(
        scopedDiff.files.map((f) => f.filePath),
        ['eol.dat'],
      );

      // Post-turn git snapshot captures afterTreeOid & excludes unrelated.txt
      const repoDir = createGitRepo(root, 'git-ad05');
      const wsGit = store.repos.workspaces.create({
        id: 'ws_git_ad05',
        name: 'Git AD05',
        repoPath: repoDir,
      });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });
      await turnSvc.captureGitSnapshot({
        workspaceId: wsGit.id,
        driverRunId: 'run_git_1',
        targetDir: repoDir,
      });
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'from turn 1\n', 'utf8');
      const gitAfter = await turnSvc.captureGitPostTurnSnapshot({
        workspaceId: wsGit.id,
        driverRunId: 'run_git_1',
        targetDir: repoDir,
        changedFiles: ['a.txt'],
      });
      fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'manual\n', 'utf8');
      const gitMeta = parseTurnSnapshotMeta(gitAfter)!;
      assert.equal(gitMeta.phase, 'after');
      assert.ok(gitMeta.beforeTreeOid && gitMeta.afterTreeOid);
      const gitScoped = await turnSvc.computeGitDiff({
        targetDir: repoDir,
        beforeTreeOid: gitMeta.beforeTreeOid!,
        afterTreeOid: gitMeta.afterTreeOid!,
        allowedPaths: ['a.txt'],
        liveDiskDir: repoDir,
      });
      assert.deepEqual(
        gitScoped.files.map((f) => f.filePath),
        ['a.txt'],
      );
      assert.ok(
        typeof gitScoped.files[0]!.diskSha256 === 'string' &&
          gitScoped.files[0]!.diskSha256.length === 64,
      );
    } finally {
      store.close();
    }
  });

  it('captures a Git working tree snapshot without crashing when an untracked unborn nested Git repo exists', async () => {
    const root = createTempDir('tfs-unborn-nested-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const repoDir = createGitRepo(root);
      const nestedDir = path.join(repoDir, 'ora-space', 'empty-subrepo');
      fs.mkdirSync(nestedDir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: nestedDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(repoDir, 'normal.txt'), 'hello\n', 'utf8');

      const ws = store.repos.workspaces.create({
        id: 'ws_unborn_nested',
        name: 'Unborn Nested',
        repoPath: repoDir,
      });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });

      const snap = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        targetDir: repoDir,
      });
      assert.equal(snap.kind, 'git_tree');
      assert.ok(typeof snap.treeOid === 'string' && snap.treeOid.length === 40);
      const blob = await turnSvc.readBlobBuffer(repoDir, snap.treeOid!, 'normal.txt');
      assert.equal(blob.toString('utf8'), 'hello\n');
    } finally {
      store.close();
    }
  });

  it('fast-paths Git snapshots via tracked + turn-changed files when repo has >5000 untracked artifacts', async () => {
    const root = createTempDir('tfs-bulk-untracked-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const repoDir = createGitRepo(root);
      const bulkDir = path.join(repoDir, 'junk');
      fs.mkdirSync(bulkDir, { recursive: true });
      for (let i = 0; i < 5010; i += 1) {
        fs.writeFileSync(path.join(bulkDir, `u_${i}.txt`), 'x', 'utf8');
      }

      const ws = store.repos.workspaces.create({
        id: 'ws_bulk_snap',
        name: 'Bulk Snap',
        repoPath: repoDir,
      });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });

      const pre = await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        driverRunId: 'run_bulk_1',
        targetDir: repoDir,
      });
      assert.ok(typeof pre.treeOid === 'string' && pre.treeOid.length === 40);

      // Agent modifies a tracked file and creates a new file during the turn.
      fs.writeFileSync(path.join(repoDir, 'README.md'), 'updated by agent\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'agent-created.txt'), 'brand new\n', 'utf8');

      const post = await turnSvc.captureGitPostTurnSnapshot({
        workspaceId: ws.id,
        driverRunId: 'run_bulk_1',
        targetDir: repoDir,
        changedFiles: ['README.md', 'agent-created.txt'],
      });
      const meta = parseTurnSnapshotMeta(post)!;
      assert.ok(meta.beforeTreeOid && meta.afterTreeOid);
      const diff = await turnSvc.computeGitDiff({
        targetDir: repoDir,
        beforeTreeOid: meta.beforeTreeOid!,
        afterTreeOid: meta.afterTreeOid!,
        allowedPaths: ['README.md', 'agent-created.txt'],
        liveDiskDir: repoDir,
      });
      assert.deepEqual(diff.files.map((f) => f.filePath).sort(), [
        'README.md',
        'agent-created.txt',
      ]);
    } finally {
      store.close();
    }
  });
});

describe('WorktreeSnapshotService', () => {
  it('enforces 15-slot LRU retention, protects running/pinned snapshots, archives to refs/delegate/snapshots/*, and restores cleanly', async () => {
    const root = createTempDir('wts-lru-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const repoDir = createGitRepo(root);
      fs.writeFileSync(path.join(repoDir, '.worktreeinclude'), '.env.local\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, '.env.local'), 'SECRET=ok\n', 'utf8');

      const ws = store.repos.workspaces.create({
        id: 'ws_lru',
        name: 'LRU WS',
        repoPath: repoDir,
        worktreeInclude: ['.env.local'],
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_pln',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const pinnedCh = store.repos.channels.create({
        id: 'ch_pinned',
        workspaceId: ws.id,
        type: 'group',
        title: 'Pinned Room',
        pinned: true,
      });
      const runningPlanCh = store.repos.channels.create({
        id: 'ch_plan',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Plan Room',
        plannerAgentId: planner.id,
      });
      const runningPlan = store.repos.executionPlans.create({
        id: 'plan_running',
        workspaceId: ws.id,
        plannerChannelId: runningPlanCh.id,
        plannerAgentId: planner.id,
        title: 'Active Plan',
        summary: 'Running',
        status: 'running',
      });

      const wt = new WorktreeManager({ statePaths: paths });
      let seq = 0;
      const snapSvc = new WorktreeSnapshotService({
        statePaths: paths,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        worktreeManager: wt,
        workspacesRepo: store.repos.workspaces,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        channelsRepo: store.repos.channels,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus,
        isStoreOpen: () => store.isOpen,
        now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++seq)).toISOString(),
      });

      const baseCommit = gitSync(repoDir, ['rev-parse', 'HEAD']).trim();

      // 1. Oldest snapshot is pinned (must NOT be evicted!)
      const pinnedWt = await wt.ensureDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: pinnedCh.id,
        repoPath: repoDir,
      });
      const pinnedSnap = snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: pinnedCh.id,
        worktreePath: pinnedWt.worktreePath,
        baseCommit: pinnedWt.baseCommit,
      });

      // 2. Second oldest snapshot belongs to running plan (must NOT be evicted!)
      const integWt = await wt.createIntegrationWorktree({
        planId: runningPlan.id,
        repoPath: repoDir,
        baselineMode: 'dirty_snapshot',
      });
      const runningSnap = snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        planId: runningPlan.id,
        worktreePath: integWt.integrationWorktreePath,
        baseCommit: integWt.baseCommit,
        branchName: integWt.integrationBranch,
      });

      // 3. Oldest unprotected direct channel worktree with untracked + tracked edits
      const evictCh = store.repos.channels.create({
        id: 'ch_evict',
        workspaceId: ws.id,
        type: 'group',
        title: 'Evictable',
      });
      const evictWt = await wt.ensureDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: evictCh.id,
        repoPath: repoDir,
      });
      fs.writeFileSync(
        path.join(evictWt.worktreePath, 'src', 'a.ts'),
        'export const a = 777;\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(evictWt.worktreePath, 'untracked-edit.txt'),
        'preserved in archive\n',
        'utf8',
      );
      const evictSnap = snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: evictCh.id,
        worktreePath: evictWt.worktreePath,
        baseCommit: evictWt.baseCommit,
      });

      // Create 14 more unprotected active worktrees -> total active = 17 > 15
      for (let i = 0; i < DEFAULT_WORKTREE_MAX_SLOTS - 1; i += 1) {
        const ch = store.repos.channels.create({
          id: `ch_extra_${i}`,
          workspaceId: ws.id,
          type: 'group',
          title: `Extra ${i}`,
        });
        const extraWt = await wt.ensureDirectChannelWorktree({
          workspaceId: ws.id,
          channelId: ch.id,
          repoPath: repoDir,
          baseCommit,
        });
        snapSvc.registerOrTouchWorktreeSnapshot({
          workspaceId: ws.id,
          channelId: ch.id,
          worktreePath: extraWt.worktreePath,
          baseCommit,
        });
      }

      const lruRes = await snapSvc.enforceRollingRetentionLimit(ws.id, DEFAULT_WORKTREE_MAX_SLOTS);
      assert.equal(lruRes.activeCount, 15);
      assert.equal(lruRes.archivedSnapshotIds.length, 2);
      assert.equal(lruRes.archivedSnapshotIds[0], evictSnap.id);

      // Pinned and running remain active on disk
      assert.equal(store.repos.worktreeSnapshots.findById(pinnedSnap.id)?.state, 'active');
      assert.equal(store.repos.worktreeSnapshots.findById(runningSnap.id)?.state, 'active');
      assert.equal(fs.existsSync(pinnedWt.worktreePath), true);
      assert.equal(fs.existsSync(integWt.integrationWorktreePath), true);

      // Evicted snapshot is pruned and archived into refs/delegate/snapshots/<id>
      const archivedEvict = store.repos.worktreeSnapshots.findById(evictSnap.id)!;
      assert.equal(archivedEvict.state, 'pruned');
      assert.equal(archivedEvict.snapshotRef, `refs/delegate/snapshots/${evictSnap.id}`);
      assert.equal(fs.existsSync(evictWt.worktreePath), false);

      // Restore archived snapshot -> creates detached worktree with tracked + untracked edits + .env.local
      const restored = await snapSvc.restoreWorktreeSnapshot(ws.id, evictSnap.id);
      assert.equal(restored.snapshot.state, 'active');
      assert.equal(restored.activeCount, 15);
      assert.equal(fs.existsSync(restored.worktreePath), true);
      assert.equal(
        fs.readFileSync(path.join(restored.worktreePath, 'src', 'a.ts'), 'utf8'),
        'export const a = 777;\n',
      );
      assert.equal(
        fs.readFileSync(path.join(restored.worktreePath, 'untracked-edit.txt'), 'utf8'),
        'preserved in archive\n',
      );
      assert.equal(
        fs.readFileSync(path.join(restored.worktreePath, '.env.local'), 'utf8'),
        'SECRET=ok\n',
      );

      const listRes = await snapSvc.listWorkspaceWorktrees(ws.id);
      assert.equal(listRes.activeCount, 15);
      const pinnedItem = listRes.snapshots.find((s) => s.id === pinnedSnap.id)!;
      assert.equal(pinnedItem.protected, true);
      assert.equal(pinnedItem.protectedReason, 'pinned');
      const runningItem = listRes.snapshots.find((s) => s.id === runningSnap.id)!;
      assert.equal(runningItem.protected, true);
      assert.equal(runningItem.protectedReason, 'running');
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('emits worktree.snapshot_updated on registration & state transitions and awaits onBeforeArchiveWorktree before archiving', async () => {
    const root = createTempDir('wt-hook-events-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });

    const repoDir = createGitRepo(root);
    const ws = store.repos.workspaces.create({
      id: 'ws_hook_events',
      name: 'Hook Events',
      repoPath: repoDir,
    });
    const planner = store.repos.rosterAgents.create({
      id: 'ag_hook_pln',
      displayName: 'Planner',
      adapterId: 'claude-code',
    });
    const planCh = store.repos.channels.create({
      id: 'ch_hook_plan',
      workspaceId: ws.id,
      type: 'planner',
      title: 'Plan Channel',
      plannerAgentId: planner.id,
    });
    const manager = new WorktreeManager({ statePaths: paths });

    let seq = 0;
    const hookCalls: Array<{ id: string; worktreePath: string; existedDuringHook: boolean }> = [];
    const snapSvc = new WorktreeSnapshotService({
      statePaths: paths,
      worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
      worktreeManager: manager,
      workspacesRepo: store.repos.workspaces,
      executionPlansRepo: store.repos.executionPlans,
      subtasksRepo: store.repos.subtasks,
      channelsRepo: store.repos.channels,
      rosterAgentsRepo: store.repos.rosterAgents,
      eventBus,
      isStoreOpen: () => store.isOpen,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++seq)).toISOString(),
      onBeforeArchiveWorktree: async (snap) => {
        hookCalls.push({
          id: snap.id,
          worktreePath: snap.worktreePath,
          existedDuringHook: fs.existsSync(snap.worktreePath),
        });
      },
    });

    const getSnapshotEvents = () =>
      store.repos.eventsLog
        .listAfterSeq(0)
        .filter((ev) => ev.event_type === 'worktree.snapshot_updated')
        .map(
          (ev) =>
            ev.payload as {
              workspaceId: string;
              snapshotId?: string;
              activeCount: number;
              state?: string;
            },
        );

    try {
      const ch1 = store.repos.channels.create({
        id: 'ch_hook_1',
        workspaceId: ws.id,
        type: 'group',
        title: 'Channel 1',
      });
      const wt1 = await manager.ensureDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: ch1.id,
        repoPath: repoDir,
      });
      const s1 = snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: ch1.id,
        worktreePath: wt1.worktreePath,
        baseCommit: wt1.baseCommit,
      });
      assert.equal(getSnapshotEvents().length, 1);
      assert.deepEqual(getSnapshotEvents()[0], {
        workspaceId: ws.id,
        snapshotId: s1.id,
        activeCount: 1,
        state: 'active',
      });

      // Mark s1 merged via markWorktreeStateByPath -> emits state: 'merged', activeCount: 0
      snapSvc.markWorktreeStateByPath(ws.id, wt1.worktreePath, 'merged');
      assert.equal(getSnapshotEvents().length, 2);
      assert.deepEqual(getSnapshotEvents()[1], {
        workspaceId: ws.id,
        snapshotId: s1.id,
        activeCount: 0,
        state: 'merged',
      });

      // Reactivate s1 via registerOrTouchWorktreeSnapshot -> emits state: 'active', activeCount: 1
      snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: ch1.id,
        worktreePath: wt1.worktreePath,
        baseCommit: wt1.baseCommit,
      });
      assert.equal(getSnapshotEvents().length, 3);
      assert.deepEqual(getSnapshotEvents()[2], {
        workspaceId: ws.id,
        snapshotId: s1.id,
        activeCount: 1,
        state: 'active',
      });

      // Register a plan worktree and mark plan abandoned -> emits state: 'abandoned'
      store.repos.executionPlans.create({
        id: 'plan_abandon',
        workspaceId: ws.id,
        plannerChannelId: planCh.id,
        plannerAgentId: planner.id,
        title: 'Abandon Plan',
        summary: 'To abandon',
        status: 'paused',
      });
      const wtPlan = await manager.createIntegrationWorktree({
        planId: 'plan_abandon',
        repoPath: repoDir,
        baselineMode: 'dirty_snapshot',
      });
      const sPlan = snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        planId: 'plan_abandon',
        worktreePath: wtPlan.integrationWorktreePath,
        baseCommit: wtPlan.baseCommit,
        branchName: wtPlan.integrationBranch,
      });
      snapSvc.markPlanWorktreesState(ws.id, 'plan_abandon', 'abandoned');
      const lastPlanEv = getSnapshotEvents()[getSnapshotEvents().length - 1]!;
      assert.equal(lastPlanEv.snapshotId, sPlan.id);
      assert.equal(lastPlanEv.state, 'abandoned');
      assert.equal(lastPlanEv.activeCount, 1);

      // Test onBeforeArchiveWorktree via setOnBeforeArchiveWorktree when LRU retention (2) overflows
      const hookOrder: string[] = [];
      snapSvc.setOnBeforeArchiveWorktree(async (snap) => {
        hookOrder.push(`hook:${snap.id}`);
        hookCalls.push({
          id: snap.id,
          worktreePath: snap.worktreePath,
          existedDuringHook: fs.existsSync(snap.worktreePath),
        });
      });

      // Create 2 more real git worktrees so s1 (oldest active) gets evicted when count hits 3 > 2
      const ch2 = store.repos.channels.create({
        id: 'ch_hook_2',
        workspaceId: ws.id,
        type: 'group',
        title: 'Channel 2',
      });
      const wt2 = await manager.ensureDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: ch2.id,
        repoPath: repoDir,
      });
      snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: ch2.id,
        worktreePath: wt2.worktreePath,
        baseCommit: wt2.baseCommit,
      });

      fs.writeFileSync(
        path.join(wt1.worktreePath, 'keep-check.txt'),
        'present before hook\n',
        'utf8',
      );
      const ch3 = store.repos.channels.create({
        id: 'ch_hook_3',
        workspaceId: ws.id,
        type: 'group',
        title: 'Channel 3',
      });
      const wt3 = await manager.ensureDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: ch3.id,
        repoPath: repoDir,
      });
      snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: ch3.id,
        worktreePath: wt3.worktreePath,
        baseCommit: wt3.baseCommit,
      });

      const lruRes = await snapSvc.enforceRollingRetentionLimit(ws.id, 2);
      assert.equal(lruRes.activeCount, 2);
      assert.deepEqual(lruRes.archivedSnapshotIds, [s1.id]);

      assert.equal(hookCalls.length, 1);
      assert.equal(hookCalls[0]!.id, s1.id);
      assert.equal(hookCalls[0]!.existedDuringHook, true);
      assert.equal(
        fs.existsSync(wt1.worktreePath),
        false,
        's1 worktree should be removed after hook & archive',
      );
      assert.deepEqual(hookOrder, [`hook:${s1.id}`]);

      const prunedEv = getSnapshotEvents().find(
        (ev) => ev.snapshotId === s1.id && ev.state === 'pruned',
      );
      assert.ok(prunedEv, 'Expected pruned worktree.snapshot_updated event for evicted s1');
      assert.equal(prunedEv.activeCount, 2);
    } finally {
      await eventBus.close();
      store.close();
    }
  });
});
