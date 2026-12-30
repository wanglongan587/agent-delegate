import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DAEMON_TOKEN_REGEX,
  ensureDaemonToken,
  ensurePrivateDirectory,
  ensureStateDirectories,
  ENV_STATE_DIR,
  getManagedStateDirectories,
  initializeStateRoot,
  isPosixPlatform,
  isValidDaemonToken,
  migrateLegacySandboxesDir,
  openExistingRegularFileNoFollow,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readDaemonInfo,
  readDaemonToken,
  removeDaemonInfo,
  removeDaemonInfoIfMatches,
  resolveAgentMemoryPath,
  resolveCharacterizationDir,
  resolveFolderSnapshotDir,
  resolveHoldoutSandboxDir,
  resolveHoldoutSuitesDir,
  resolveIntegrationWorktreeDir,
  resolveRunLogPaths,
  resolveSessionOverlayDir,
  resolveSkillDir,
  resolveSkillMdPath,
  resolveStatePaths,
  resolveSubtaskWorktreeDir,
  resolveWorkspaceMemoryPath,
  StateRootSecurityError,
  validateSkillName,
  writeDaemonInfo,
} from './index.js';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_INDEX_URL = new URL('./index.js', import.meta.url).href;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getMode(targetPath: string): number {
  return fs.lstatSync(targetPath).mode & 0o777;
}

describe('F4: Private State Root, daemon_token & daemon.json', () => {
  it('resolves StatePaths with strict precedence and validates per-entity path helpers', () => {
    const defaultPaths = resolveStatePaths(undefined, {});
    assert.equal(
      defaultPaths.stateDir,
      path.resolve(os.homedir(), '.local', 'state', 'agent-delegate-v2'),
    );

    const envPaths = resolveStatePaths(undefined, {
      [ENV_STATE_DIR]: '/tmp/ad-env-state-root',
    });
    assert.equal(envPaths.stateDir, path.resolve('/tmp/ad-env-state-root'));
    assert.equal(envPaths.dbPath, path.join(envPaths.stateDir, 'state.sqlite'));
    assert.equal(envPaths.tokenPath, path.join(envPaths.stateDir, 'daemon_token'));
    assert.equal(envPaths.daemonInfoPath, path.join(envPaths.stateDir, 'daemon.json'));
    assert.equal(envPaths.skillsDir, path.join(envPaths.stateDir, 'skills'));
    assert.equal(envPaths.memoriesDir, path.join(envPaths.stateDir, 'memories'));
    assert.equal(
      envPaths.workspaceMemoriesDir,
      path.join(envPaths.stateDir, 'memories', 'workspaces'),
    );
    assert.equal(envPaths.agentMemoriesDir, path.join(envPaths.stateDir, 'memories', 'agents'));
    assert.equal(envPaths.sessionsDir, path.join(envPaths.stateDir, 'sessions'));
    assert.equal(envPaths.folderSnapshotsDir, path.join(envPaths.stateDir, 'folder-snapshots'));
    assert.equal(envPaths.libraryDir, path.join(envPaths.stateDir, 'library'));
    assert.equal(envPaths.librarySkillsDir, path.join(envPaths.stateDir, 'library', 'skills'));
    assert.equal(envPaths.libraryMcpDir, path.join(envPaths.stateDir, 'library', 'mcp'));
    assert.equal(envPaths.libraryMemoryDir, path.join(envPaths.stateDir, 'library', 'memory'));
    assert.equal(envPaths.libraryBackupsDir, path.join(envPaths.stateDir, 'library', 'backups'));
    assert.equal(envPaths.worktreesDir, path.join(envPaths.stateDir, 'worktrees'));
    assert.equal(
      envPaths.integrationWorktreesDir,
      path.join(envPaths.stateDir, 'worktrees', 'integration'),
    );
    assert.equal(
      envPaths.subtaskWorktreesDir,
      path.join(envPaths.stateDir, 'worktrees', 'subtasks'),
    );
    assert.equal(envPaths.holdoutSuitesDir, path.join(envPaths.stateDir, 'holdout-suites'));
    assert.equal(envPaths.holdoutSandboxesDir, path.join(envPaths.stateDir, 'holdout-sandboxes'));
    assert.equal(envPaths.characterizationDir, path.join(envPaths.stateDir, 'characterization'));
    assert.equal(envPaths.logsDir, path.join(envPaths.stateDir, 'logs'));

    // Explicit override beats AGENT_DELEGATE_STATE_DIR
    const overridePaths = resolveStatePaths('/tmp/ad-override-state-root', {
      [ENV_STATE_DIR]: '/tmp/ad-env-state-root',
    });
    assert.equal(overridePaths.stateDir, path.resolve('/tmp/ad-override-state-root'));

    // Blank env falls back to default
    const blankEnvPaths = resolveStatePaths(undefined, { [ENV_STATE_DIR]: '   ' });
    assert.equal(blankEnvPaths.stateDir, defaultPaths.stateDir);

    // Reject invalid overrideDir / NUL bytes
    assert.throws(
      () => resolveStatePaths('', {}),
      (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
    );
    assert.throws(
      () => resolveStatePaths('   \t ', {}),
      (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
    );
    assert.throws(
      () => resolveStatePaths('/tmp/bad\0path', {}),
      (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
    );
    assert.throws(
      () => resolveStatePaths(undefined, { [ENV_STATE_DIR]: '/tmp/bad\0env' }),
      (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
    );

    // Valid per-entity path helpers
    const runLogs = resolveRunLogPaths(overridePaths, 'run_abc-123:01');
    assert.equal(runLogs.runLogDir, path.join(overridePaths.logsDir, 'run_abc-123:01'));
    assert.equal(runLogs.agentJsonlPath, path.join(runLogs.runLogDir, 'agent.jsonl'));
    assert.equal(runLogs.stderrLogPath, path.join(runLogs.runLogDir, 'stderr.log'));
    assert.equal(
      resolveSessionOverlayDir(overridePaths, 'sess_01'),
      path.join(overridePaths.sessionsDir, 'sess_01'),
    );
    assert.equal(
      resolveSessionOverlayDir(overridePaths, 'sess_01', 'sessions'),
      path.join(overridePaths.sessionsDir, 'sess_01'),
    );
    assert.throws(() => resolveSessionOverlayDir(overridePaths, 'sess_01', 'sandboxes' as never));
    assert.equal(
      resolveFolderSnapshotDir(overridePaths, 'snap_01'),
      path.join(overridePaths.folderSnapshotsDir, 'snap_01'),
    );
    assert.equal(
      resolveWorkspaceMemoryPath(overridePaths, 'ws_01'),
      path.join(overridePaths.workspaceMemoriesDir, 'ws_01.md'),
    );
    assert.equal(
      resolveAgentMemoryPath(overridePaths, 'agent_01'),
      path.join(overridePaths.agentMemoriesDir, 'agent_01.md'),
    );
    assert.equal(
      resolveIntegrationWorktreeDir(overridePaths, 'plan_01'),
      path.join(overridePaths.integrationWorktreesDir, 'plan_01'),
    );
    assert.equal(
      resolveSubtaskWorktreeDir(overridePaths, 'plan_01', 'sub_02'),
      path.join(overridePaths.subtaskWorktreesDir, 'plan_01', 'sub_02'),
    );
    assert.equal(
      resolveHoldoutSuitesDir(overridePaths, 'ws_01'),
      path.join(overridePaths.holdoutSuitesDir, 'ws_01'),
    );
    assert.equal(
      resolveHoldoutSandboxDir(overridePaths, 'sb_01'),
      path.join(overridePaths.holdoutSandboxesDir, 'sb_01'),
    );
    assert.equal(
      resolveCharacterizationDir(overridePaths, 'ws_01'),
      path.join(overridePaths.characterizationDir, 'ws_01'),
    );

    // Path traversal / flag-injection rejection on entity helpers
    for (const badId of ['../escape', '-leading-dash', 'a/b', 'a\\b', '..', 'bad\0id', '']) {
      assert.throws(() => resolveRunLogPaths(overridePaths, badId));
      assert.throws(() => resolveSessionOverlayDir(overridePaths, badId));
      assert.throws(() => resolveFolderSnapshotDir(overridePaths, badId));
      assert.throws(() => resolveWorkspaceMemoryPath(overridePaths, badId));
      assert.throws(() => resolveAgentMemoryPath(overridePaths, badId));
      assert.throws(() => resolveIntegrationWorktreeDir(overridePaths, badId));
      assert.throws(() => resolveSubtaskWorktreeDir(overridePaths, 'plan_01', badId));
      assert.throws(() => resolveHoldoutSuitesDir(overridePaths, badId));
      assert.throws(() => resolveHoldoutSandboxDir(overridePaths, badId));
      assert.throws(() => resolveCharacterizationDir(overridePaths, badId));
    }
    assert.throws(() =>
      resolveSessionOverlayDir(overridePaths, 'sess_01', 'invalid-root' as never),
    );
  });

  it('creates all 19 managed dirs at 0700 under umask 0000 and 0077, repairs loose & 0000 modes, and idempotently migrates legacy <stateDir>/sandboxes to sessions', () => {
    const outerTmp = makeTempDir('ad-f4-dirs-');
    try {
      const externalAncestor = path.join(outerTmp, 'ancestor');
      fs.mkdirSync(externalAncestor, { mode: 0o755 });
      if (isPosixPlatform()) {
        fs.chmodSync(externalAncestor, 0o755);
      }

      // Test creation in child processes with extreme umasks (0o000 and 0o077)
      for (const umaskVal of [0o000, 0o077]) {
        const targetStateDir = path.join(externalAncestor, `state-umask-${umaskVal.toString(8)}`);
        execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `process.umask(${umaskVal}); import { initializeStateRoot } from ${JSON.stringify(CONFIG_INDEX_URL)}; initializeStateRoot(${JSON.stringify(targetStateDir)});`,
          ],
          { cwd: THIS_DIR, encoding: 'utf8' },
        );

        const paths = resolveStatePaths(targetStateDir);
        const managedDirs = getManagedStateDirectories(paths);
        assert.equal(managedDirs.length, 19);
        for (const dir of managedDirs) {
          assert.equal(fs.lstatSync(dir).isDirectory(), true, `Expected directory at ${dir}`);
          if (isPosixPlatform()) {
            assert.equal(getMode(dir), PRIVATE_DIR_MODE, `Expected 0700 on ${dir}`);
          }
        }
        assert.equal(fs.lstatSync(paths.tokenPath).isFile(), true);
        if (isPosixPlatform()) {
          assert.equal(getMode(paths.tokenPath), PRIVATE_FILE_MODE);
          // External ancestor MUST remain untouched at 0o755
          assert.equal(getMode(externalAncestor), 0o755);
        }
      }

      if (isPosixPlatform()) {
        // Loose permission repair (0o755) + locked user-owned directory recovery (0o000)
        const repairRoot = path.join(externalAncestor, 'repair-state');
        const repairPaths = resolveStatePaths(repairRoot);
        ensureStateDirectories(repairPaths);

        for (const dir of getManagedStateDirectories(repairPaths)) {
          fs.chmodSync(dir, 0o755);
        }
        // Lock one leaf directory to 0o000
        fs.chmodSync(repairPaths.skillsDir, 0o000);

        ensureStateDirectories(repairPaths);
        for (const dir of getManagedStateDirectories(repairPaths)) {
          assert.equal(getMode(dir), PRIVATE_DIR_MODE, `Expected repaired 0700 on ${dir}`);
        }
        assert.equal(getMode(externalAncestor), 0o755);
      }
    } finally {
      fs.rmSync(outerTmp, { recursive: true, force: true });
    }
  });

  it('refuses symlinks and wrong file types across state directories, daemon_token, and daemon.json', async () => {
    const tmp = makeTempDir('ad-f4-sec-');
    try {
      const dirLinkType = isPosixPlatform() ? 'dir' : 'junction';

      // 1. Symlink / NTFS Junction at stateDir
      const realTarget = path.join(tmp, 'real-dir');
      const symStateDir = path.join(tmp, 'sym-state');
      fs.mkdirSync(realTarget, { mode: 0o700 });
      fs.symlinkSync(realTarget, symStateDir, dirLinkType);
      assert.throws(
        () => ensureStateDirectories(resolveStatePaths(symStateDir)),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
      );

      // 2. Symlink / NTFS Junction at managed subdir (logs)
      const stateWithSymSub = path.join(tmp, 'state-sym-sub');
      const pathsSub = resolveStatePaths(stateWithSymSub);
      fs.mkdirSync(pathsSub.stateDir, { mode: 0o700 });
      fs.symlinkSync(realTarget, pathsSub.logsDir, dirLinkType);
      assert.throws(
        () => ensureStateDirectories(pathsSub),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
      );

      // 3. Regular file where managed dir is expected
      const stateWithFileSub = path.join(tmp, 'state-file-sub');
      const pathsFile = resolveStatePaths(stateWithFileSub);
      fs.mkdirSync(pathsFile.stateDir, { mode: 0o700 });
      fs.writeFileSync(pathsFile.sessionsDir, 'not-a-dir', { mode: 0o600 });
      assert.throws(
        () => ensureStateDirectories(pathsFile),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'NOT_A_DIRECTORY',
      );

      // 3b. Idempotent legacy <stateDir>/sandboxes/<id> -> <stateDir>/sessions/<id> startup migration
      const migStateDir = path.join(tmp, 'state-legacy-sandboxes');
      fs.mkdirSync(path.join(migStateDir, 'sandboxes', 'sess_legacy_a'), {
        recursive: true,
        mode: 0o700,
      });
      fs.writeFileSync(
        path.join(migStateDir, 'sandboxes', 'sess_legacy_a', 'system-prompt.md'),
        '# legacy prompt',
      );
      fs.mkdirSync(path.join(migStateDir, 'sandboxes', 'sess_conflict'), {
        recursive: true,
        mode: 0o700,
      });
      fs.writeFileSync(path.join(migStateDir, 'sandboxes', 'sess_conflict', 'marker.txt'), 'old');
      fs.mkdirSync(path.join(migStateDir, 'sessions', 'sess_conflict'), {
        recursive: true,
        mode: 0o700,
      });
      fs.writeFileSync(path.join(migStateDir, 'sessions', 'sess_conflict', 'marker.txt'), 'newer');

      const { paths: migPaths } = initializeStateRoot(migStateDir);
      assert.equal(
        fs.readFileSync(
          path.join(migPaths.sessionsDir, 'sess_legacy_a', 'system-prompt.md'),
          'utf8',
        ),
        '# legacy prompt',
      );
      assert.equal(fs.existsSync(path.join(migStateDir, 'sandboxes', 'sess_legacy_a')), false);
      // Existing sessions/<id> must never be overwritten, and second run must be a no-op
      assert.equal(
        fs.readFileSync(path.join(migPaths.sessionsDir, 'sess_conflict', 'marker.txt'), 'utf8'),
        'newer',
      );
      assert.deepEqual(migrateLegacySandboxesDir(migPaths), []);

      // 4. Directory at daemon_token (cross-platform) + file symlinks (POSIX)
      const tokenStateDir = path.join(tmp, 'token-sec');
      const tokenPaths = resolveStatePaths(tokenStateDir);
      ensureStateDirectories(tokenPaths);

      // Directory at daemon_token
      fs.mkdirSync(tokenPaths.tokenPath, { mode: 0o700 });
      assert.throws(
        () => ensureDaemonToken(tokenPaths),
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
      );
      fs.rmdirSync(tokenPaths.tokenPath);

      if (isPosixPlatform()) {
        const decoyToken = path.join(tmp, 'decoy-token');
        fs.writeFileSync(decoyToken, 'a'.repeat(64), { mode: 0o600 });
        fs.symlinkSync(decoyToken, tokenPaths.tokenPath);
        assert.throws(
          () => ensureDaemonToken(tokenPaths),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        assert.throws(
          () => readDaemonToken(tokenPaths),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        fs.unlinkSync(tokenPaths.tokenPath);

        // Dangling symlink
        fs.symlinkSync(path.join(tmp, 'does-not-exist'), tokenPaths.tokenPath);
        assert.throws(
          () => ensureDaemonToken(tokenPaths),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        fs.unlinkSync(tokenPaths.tokenPath);

        // 5. Symlink at daemon.json
        const decoyInfo = path.join(tmp, 'decoy.json');
        fs.writeFileSync(decoyInfo, '{}', { mode: 0o600 });
        fs.symlinkSync(decoyInfo, tokenPaths.daemonInfoPath);
        assert.throws(
          () => readDaemonInfo(tokenPaths),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        assert.throws(
          () =>
            writeDaemonInfo(tokenPaths, {
              pid: process.pid,
              host: '127.0.0.1',
              port: 43210,
              startedAt: new Date().toISOString(),
              version: '0.1.0',
            }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
        assert.throws(
          () => removeDaemonInfo(tokenPaths),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );

        // 6. Unix domain socket (default & 0o000), 0o000 FIFO, and 0o000 dir fail fast with NOT_A_REGULAR_FILE
        const sockStateDir = path.join(tmp, 'sock-sec');
        const sockPaths = resolveStatePaths(sockStateDir);
        ensureStateDirectories(sockPaths);
        const sockServer = net.createServer();
        await new Promise<void>((resolve, reject) => {
          sockServer.once('listening', () => resolve());
          sockServer.once('error', reject);
          sockServer.listen(sockPaths.tokenPath);
        });
        const infoSockServer = net.createServer();
        await new Promise<void>((resolve, reject) => {
          infoSockServer.once('listening', () => resolve());
          infoSockServer.once('error', reject);
          infoSockServer.listen(sockPaths.daemonInfoPath);
        });
        try {
          assert.throws(
            () => readDaemonToken(sockPaths),
            (err: unknown) =>
              err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
          );
          assert.throws(
            () => ensureDaemonToken(sockPaths),
            (err: unknown) =>
              err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
          );

          // F4-A regression: 0o000 Unix domain sockets still classify as NOT_A_REGULAR_FILE (not raw EACCES)
          fs.chmodSync(sockPaths.tokenPath, 0o000);
          fs.chmodSync(sockPaths.daemonInfoPath, 0o000);
          assert.throws(
            () => readDaemonToken(sockPaths),
            (err: unknown) =>
              err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
          );
          assert.throws(
            () => readDaemonInfo(sockPaths),
            (err: unknown) =>
              err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
          );
        } finally {
          await new Promise<void>((resolve) => {
            sockServer.close(() => resolve());
          });
          await new Promise<void>((resolve) => {
            infoSockServer.close(() => resolve());
          });
        }

        // F4-A regression: 0o000 FIFO and 0o000 directory on both daemon_token & daemon.json
        const f4aPaths = resolveStatePaths(path.join(tmp, 'f4a-specials'));
        ensureStateDirectories(f4aPaths);
        execFileSync('mkfifo', ['-m', '0000', f4aPaths.tokenPath]);
        execFileSync('mkfifo', ['-m', '0000', f4aPaths.daemonInfoPath]);
        assert.throws(
          () => readDaemonToken(f4aPaths),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
        assert.throws(
          () => readDaemonInfo(f4aPaths),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
        fs.unlinkSync(f4aPaths.tokenPath);
        fs.unlinkSync(f4aPaths.daemonInfoPath);

        fs.mkdirSync(f4aPaths.tokenPath, { mode: 0o000 });
        fs.mkdirSync(f4aPaths.daemonInfoPath, { mode: 0o000 });
        try {
          assert.throws(
            () => readDaemonToken(f4aPaths),
            (err: unknown) =>
              err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
          );
          assert.throws(
            () => readDaemonInfo(f4aPaths),
            (err: unknown) =>
              err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
          );
        } finally {
          fs.chmodSync(f4aPaths.tokenPath, 0o700);
          fs.chmodSync(f4aPaths.daemonInfoPath, 0o700);
          fs.rmdirSync(f4aPaths.tokenPath);
          fs.rmdirSync(f4aPaths.daemonInfoPath);
        }

        // Actual user-owned 0o000 regular file still throws raw EACCES on read-only readers
        fs.writeFileSync(f4aPaths.tokenPath, 'a'.repeat(64), { mode: 0o000 });
        try {
          assert.throws(
            () => readDaemonToken(f4aPaths),
            (err: unknown) =>
              !(err instanceof StateRootSecurityError) &&
              typeof err === 'object' &&
              err !== null &&
              (err as NodeJS.ErrnoException).code === 'EACCES',
          );
        } finally {
          fs.chmodSync(f4aPaths.tokenPath, 0o600);
          fs.unlinkSync(f4aPaths.tokenPath);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('persists 64-char hex daemon_token without newline, repairs loose mode, rejects corrupt tokens, and converges across 8 racing processes', async () => {
    const tmp = makeTempDir('ad-f4-token-');
    try {
      const paths = resolveStatePaths(path.join(tmp, 'single'));
      ensureStateDirectories(paths);

      assert.equal(readDaemonToken(paths), null);

      const tok1 = ensureDaemonToken(paths);
      assert.match(tok1, DAEMON_TOKEN_REGEX);
      assert.equal(isValidDaemonToken(tok1), true);
      if (isPosixPlatform()) {
        assert.equal(getMode(paths.tokenPath), PRIVATE_FILE_MODE);
      }

      // Written without trailing newline (exact 64 bytes)
      const rawBytes = fs.readFileSync(paths.tokenPath);
      assert.equal(rawBytes.byteLength, 64);
      assert.equal(rawBytes.toString('utf8'), tok1);

      if (isPosixPlatform()) {
        // Idempotent reload & loose mode repair (0o644) and locked mode recovery (0o000)
        fs.chmodSync(paths.tokenPath, 0o644);
        const tok2 = ensureDaemonToken(paths);
        assert.equal(tok2, tok1);
        assert.equal(getMode(paths.tokenPath), PRIVATE_FILE_MODE);
        assert.equal(readDaemonToken(paths), tok1);

        fs.chmodSync(paths.tokenPath, 0o000);
        assert.equal(ensureDaemonToken(paths), tok1);
        assert.equal(getMode(paths.tokenPath), PRIVATE_FILE_MODE);
      }

      // Wrong POSIX UID check (when running as non-root, /tmp is owned by uid 0)
      if (isPosixPlatform() && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const rootOwnedStat = fs.lstatSync('/tmp');
        if (rootOwnedStat.uid !== process.getuid()) {
          assert.throws(
            () => ensureStateDirectories(resolveStatePaths('/tmp')),
            (err: unknown) => err instanceof StateRootSecurityError && err.code === 'WRONG_OWNER',
          );
        }
      }

      // Accepts optional single trailing newline on read
      fs.writeFileSync(paths.tokenPath, `${tok1}\n`, { mode: 0o600 });
      assert.equal(readDaemonToken(paths), tok1);

      // Rejects corrupted token formats
      for (const bad of ['SHORT', 'A'.repeat(64), `${tok1}\n\n`, ` ${tok1}`, 'g'.repeat(64)]) {
        fs.writeFileSync(paths.tokenPath, bad, { mode: 0o600 });
        assert.throws(
          () => readDaemonToken(paths),
          (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_TOKEN',
        );
        assert.throws(
          () => ensureDaemonToken(paths),
          (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_TOKEN',
        );
      }

      // 8-process concurrent ensureDaemonToken race
      const raceDir = path.join(tmp, 'race-state');
      const racePaths = resolveStatePaths(raceDir);
      ensureStateDirectories(racePaths);

      const workerCode = `
        import { resolveStatePaths, ensureDaemonToken } from ${JSON.stringify(CONFIG_INDEX_URL)};
        const paths = resolveStatePaths(${JSON.stringify(raceDir)});
        const token = ensureDaemonToken(paths);
        process.stdout.write(token);
      `;

      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode], {
            cwd: THIS_DIR,
            encoding: 'utf8',
          }),
        ),
      );

      const tokens = results.map((r) => r.stdout);
      assert.equal(tokens.length, 8);
      for (const t of tokens) {
        assert.match(t, DAEMON_TOKEN_REGEX);
        assert.equal(t, tokens[0], 'All 8 concurrent initializers must converge on one token');
      }
      if (isPosixPlatform()) {
        assert.equal(getMode(racePaths.tokenPath), PRIVATE_FILE_MODE);
      }
      assert.equal(fs.readFileSync(racePaths.tokenPath, 'utf8'), tokens[0]);

      // Zero leftover .tmp residue
      const entries = fs.readdirSync(racePaths.stateDir);
      const leftoverTmp = entries.filter((name) => name.includes('.tmp.'));
      assert.deepEqual(leftoverTmp, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('manages daemon.json atomically with DaemonInfoSchema validation and conditional removal', () => {
    const tmp = makeTempDir('ad-f4-info-');
    try {
      const { paths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
      assert.match(daemonToken, DAEMON_TOKEN_REGEX);
      assert.equal(readDaemonInfo(paths), null);
      assert.equal(removeDaemonInfo(paths), false);

      const info = {
        pid: process.pid,
        host: '127.0.0.1',
        port: 41234,
        startedAt: '2026-11-26T13:45:00.000Z',
        version: '0.1.0',
      };
      const written = writeDaemonInfo(paths, info);
      assert.deepEqual(written, info);
      if (isPosixPlatform()) {
        assert.equal(getMode(paths.daemonInfoPath), PRIVATE_FILE_MODE);
      }
      assert.deepEqual(readDaemonInfo(paths), info);

      // Zero .tmp residue
      assert.deepEqual(
        fs.readdirSync(paths.stateDir).filter((n) => n.includes('.tmp.')),
        [],
      );

      // Rejects invalid DaemonInfo payloads on write
      assert.throws(
        () =>
          writeDaemonInfo(paths, {
            ...info,
            port: 0,
          }),
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'INVALID_DAEMON_INFO',
      );
      assert.throws(
        () =>
          writeDaemonInfo(paths, {
            ...info,
            startedAt: '2026-02-30T00:00:00.000Z',
          }),
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'INVALID_DAEMON_INFO',
      );

      // Conditional remove: mismatch does NOT delete
      assert.equal(removeDaemonInfoIfMatches(paths, { pid: process.pid + 1 }), false);
      assert.equal(removeDaemonInfoIfMatches(paths, { pid: process.pid, port: 41235 }), false);
      assert.deepEqual(readDaemonInfo(paths), info);

      // Matching criteria deletes cleanly
      assert.equal(
        removeDaemonInfoIfMatches(paths, {
          pid: process.pid,
          port: 41234,
          startedAt: info.startedAt,
        }),
        true,
      );
      assert.equal(readDaemonInfo(paths), null);
      assert.equal(removeDaemonInfo(paths), false);

      // Corrupt JSON / schema mismatch throws INVALID_DAEMON_INFO on read
      fs.writeFileSync(paths.daemonInfoPath, '{corrupt', { mode: 0o600 });
      assert.throws(
        () => readDaemonInfo(paths),
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'INVALID_DAEMON_INFO',
      );
      fs.writeFileSync(paths.daemonInfoPath, JSON.stringify({ pid: -5 }), { mode: 0o600 });
      assert.throws(
        () => readDaemonInfo(paths),
        (err: unknown) =>
          err instanceof StateRootSecurityError && err.code === 'INVALID_DAEMON_INFO',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates skill names and resolves skill dir / SKILL.md paths while rejecting traversal and symlinks', () => {
    const tmp = makeTempDir('ad-m3-skills-');
    try {
      const paths = resolveStatePaths(path.join(tmp, 'state'));
      ensureStateDirectories(paths);

      assert.equal(validateSkillName('code-review'), 'code-review');
      assert.equal(validateSkillName('my.skill_v2'), 'my.skill_v2');
      assert.equal(resolveSkillDir(paths, 'grilling'), path.join(paths.skillsDir, 'grilling'));
      assert.equal(
        resolveSkillMdPath(paths, 'grilling'),
        path.join(paths.skillsDir, 'grilling', 'SKILL.md'),
      );

      for (const badName of [
        '',
        '   ',
        '.',
        '..',
        '../escape',
        'foo..bar',
        'a/b',
        'a\\b',
        '.hidden',
        '-flag',
        'bad\0skill',
        'a'.repeat(129),
      ]) {
        assert.throws(
          () => validateSkillName(badName),
          (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
          `Expected validateSkillName to reject ${JSON.stringify(badName)}`,
        );
        assert.throws(
          () => resolveSkillDir(paths, badName),
          (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
        );
        assert.throws(
          () => resolveSkillMdPath(paths, badName),
          (err: unknown) => err instanceof StateRootSecurityError && err.code === 'INVALID_PATH',
        );
      }

      // Symlinked skill directory or symlinked SKILL.md is rejected by security helpers
      const outsideDir = path.join(tmp, 'outside');
      fs.mkdirSync(outsideDir, { mode: 0o700 });
      const outsideMd = path.join(outsideDir, 'SKILL.md');
      fs.writeFileSync(outsideMd, '# Outside', { mode: 0o600 });

      const symSkillDir = resolveSkillDir(paths, 'sym-dir');
      fs.symlinkSync(outsideDir, symSkillDir, isPosixPlatform() ? 'dir' : 'junction');
      assert.throws(
        () => ensurePrivateDirectory(symSkillDir),
        (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
      );

      if (isPosixPlatform()) {
        const realSkillDir = resolveSkillDir(paths, 'sym-md');
        ensurePrivateDirectory(realSkillDir);
        const symSkillMd = resolveSkillMdPath(paths, 'sym-md');
        fs.symlinkSync(outsideMd, symSkillMd);
        assert.throws(
          () => openExistingRegularFileNoFollow(symSkillMd),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
