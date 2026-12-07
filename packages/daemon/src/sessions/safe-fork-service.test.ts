import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import { DeltaEnvelopeRunner } from '../group/delta-envelope.js';
import { GroupRouter } from '../group/group-router.js';
import { GroupService } from '../group/group-service.js';
import { buildDirectSpecialistSessionId } from '../planner/dag-orchestrator.js';
import { WorktreeManager } from '../planner/worktree-manager.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { NativeSessionIndexer, SafeForkService } from './index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function createGitRepo(parentDir: string, name: string): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function collectFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(full);
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return out;
}

function setupHarness(homeDir: string, options?: { readonly now?: () => string; readonly idGenerator?: () => string }) {
  const tmp = path.dirname(homeDir);
  const state = initializeStateRoot(path.join(tmp, 'state'));
  const repoPath = createGitRepo(tmp, 'target-repo');
  const store = new SqliteStore({ dbPath: state.paths.dbPath });
  const bus = new EventBus({ eventsLog: store.repos.eventsLog });
  const registry = new DriverRegistry();
  const mounter = new SandboxMounter({ statePaths: state.paths, daemonToken: state.daemonToken });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const driverRunService = new DriverRunService({
    registry,
    mounter,
    permissionBroker: broker,
    mcpServer: new McpPermissionServer({ permissionBroker: broker, daemonToken: state.daemonToken }),
    eventBus: bus,
    getBaseUrl: () => 'http://127.0.0.1:0',
    daemonToken: state.daemonToken,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    processRunsRepo: store.repos.processRuns,
    statePaths: state.paths,
  });
  const worktreeManager = new WorktreeManager({ statePaths: state.paths });
  const router = new GroupRouter({ driverRunService, statePaths: state.paths });
  const envelopeRunner = new DeltaEnvelopeRunner({
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    messagesRepo: store.repos.messages,
    driverRunService,
    statePaths: state.paths,
  });
  const groupService = new GroupService({
    withTransaction: (fn) => store.withTransaction(fn),
    workspacesRepo: store.repos.workspaces,
    channelsRepo: store.repos.channels,
    channelMembersRepo: store.repos.channelMembers,
    messagesRepo: store.repos.messages,
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    eventBus: bus,
    driverRunService,
    envelopeRunner,
    router,
  });
  const indexer = new NativeSessionIndexer({
    statePaths: state.paths,
    nativeSessionsRepo: store.repos.nativeSessions,
    eventBus: bus,
    env: {
      APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
      XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    },
    userHomeDir: homeDir,
  });
  const wsGit = store.repos.workspaces.create({
    id: 'ws_target',
    name: 'Target Repo',
    kind: 'git',
    repoPath,
    defaultBranch: 'main',
  });
  const agCodex = store.repos.rosterAgents.create({
    id: 'ag_codex_spec',
    displayName: 'Codex Specialist',
    adapterId: 'codex',
    canDelegate: false,
    enabled: true,
  });
  const agOpencode = store.repos.rosterAgents.create({
    id: 'ag_oc_spec',
    displayName: 'OpenCode Specialist',
    adapterId: 'opencode',
    canDelegate: false,
    enabled: true,
  });

  const safeFork = new SafeForkService({
    statePaths: state.paths,
    nativeSessionIndexer: indexer,
    workspacesRepo: store.repos.workspaces,
    channelsRepo: store.repos.channels,
    rosterAgentsRepo: store.repos.rosterAgents,
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    groupService,
    worktreeManager,
    driverRunService,
    env: {},
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.idGenerator ? { idGenerator: options.idGenerator } : {}),
  });

  return {
    state,
    repoPath,
    store,
    driverRunService,
    indexer,
    wsGit,
    agCodex,
    agOpencode,
    safeFork,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe('M1 Track M1-D: SafeForkService AD-12 & AD-13 regressions', () => {
  it('AD-12: Codex safe fork writes canonical rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl and aligns all UUIDs while preserving source SHA-256', async () => {
    const tmp = makeTempDir('ad-m1-codex-fork-');
    const home = path.join(tmp, 'home');
    const codexSessDir = path.join(home, '.codex', 'sessions', '2026', '12', '06');
    fs.mkdirSync(codexSessDir, { recursive: true });

    const sourceUuid = '01a24bc6-86f8-75a2-bea0-b2af8996f3f2';
    const sourceRollout = path.join(
      codexSessDir,
      `rollout-2026-12-06T14-30-00-${sourceUuid}.jsonl`,
    );
    fs.writeFileSync(
      sourceRollout,
      [
        JSON.stringify({
          timestamp: '2026-12-06T14:30:00.000Z',
          type: 'session_meta',
          payload: {
            id: sourceUuid,
            timestamp: '2026-12-06T14:30:00.000Z',
            cwd: 'D:\\source-repo',
            cli_version: '0.174.0',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-06T14:30:01.000Z',
          type: 'turn_context',
          payload: {
            cwd: 'D:\\source-repo',
            model: 'gpt-5.1-codex',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-06T14:30:02.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Remember marker QA-CODEX-FORK-42' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sourceHashBefore = sha256File(sourceRollout);

    const fixedUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const h = setupHarness(home, {
      now: () => '2026-12-06T17:15:42.789Z',
      idGenerator: () => fixedUuid.toUpperCase(),
    });

    try {
      await h.indexer.reindex();
      const codexRow = h.indexer.listSessions().sessions.find((s) => s.source === 'codex');
      assert.ok(codexRow, 'Expected codex session to be indexed');

      const res = await h.safeFork.forkSession(codexRow.id, {
        targetWorkspaceId: h.wsGit.id,
        rosterAgentId: h.agCodex.id,
        isolationMode: 'worktree',
      });

      assert.equal(res.forkedNativeSessionId, fixedUuid);
      assert.equal(res.resumeCommand, `codex exec resume ${fixedUuid}`);

      const overlayId = buildDirectSpecialistSessionId(res.channel.id, h.agCodex.id);
      const overlayDir = path.join(h.state.paths.sandboxesDir, overlayId);

      // 1. Canonical path & filename matching Codex 0.174.0 regex
      const expectedFile = path.join(
        overlayDir,
        'codex-home',
        'sessions',
        '2026',
        '12',
        '06',
        `rollout-2026-12-06T17-15-42-${fixedUuid}.jsonl`,
      );
      assert.equal(fs.existsSync(expectedFile), true);
      assert.match(
        path.basename(expectedFile),
        /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f-]+\.jsonl$/,
      );

      // Verify NO non-canonical rollout-migrated-* file exists anywhere in overlay
      const allOverlayFiles = collectFiles(overlayDir);
      assert.equal(
        allOverlayFiles.some((f) => path.basename(f).startsWith('rollout-migrated-')),
        false,
      );

      // 2. session_meta.payload.id, session_meta.payload.cwd, turn_context.payload.cwd aligned
      const lines = fs
        .readFileSync(expectedFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
      const meta = lines.find((l) => l.type === 'session_meta');
      const turnCtx = lines.find((l) => l.type === 'turn_context');
      assert.ok(meta);
      assert.equal(meta.payload['id'], fixedUuid);
      assert.equal(meta.payload['cwd'], res.targetCwd);
      assert.equal(meta.payload['cli_version'], '0.174.0');
      assert.ok(turnCtx);
      assert.equal(turnCtx.payload['cwd'], res.targetCwd);

      // 3. pending-fork.json aligned on clonedNativeId
      const pendingFork = JSON.parse(
        fs.readFileSync(path.join(overlayDir, 'pending-fork.json'), 'utf8'),
      ) as { nativeSessionId: string };
      assert.equal(pendingFork.nativeSessionId, fixedUuid);

      // 4. roomAgentSessionsRepo aligned on clonedNativeId
      const roomSession = h.store.repos.roomAgentSessions.find(res.channel.id, h.agCodex.id);
      assert.ok(roomSession);
      assert.equal(roomSession.cliSessionId, fixedUuid);

      // 5. Source rollout SHA-256 unchanged
      assert.equal(sha256File(sourceRollout), sourceHashBefore);
    } finally {
      await h.driverRunService.disposeAll();
      await h.indexer.dispose();
      h.store.close();
    }
  });

  it('AD-12: falls back to a valid UUIDv4 when injected idGenerator yields a non-UUID', async () => {
    const tmp = makeTempDir('ad-m1-codex-uuid-fallback-');
    const home = path.join(tmp, 'home');
    const codexSessDir = path.join(home, '.codex', 'sessions', '2026', '12', '06');
    fs.mkdirSync(codexSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexSessDir, 'rollout-2026-12-06-legacy_id.jsonl'),
      JSON.stringify({
        timestamp: '2026-12-06T10:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Headerless legacy codex session' },
      }) + '\n',
      'utf8',
    );

    const h = setupHarness(home, {
      now: () => '2026-12-06T08:09:10.000Z',
      idGenerator: () => 'not-a-valid-uuid',
    });

    try {
      await h.indexer.reindex();
      const codexRow = h.indexer.listSessions().sessions.find((s) => s.source === 'codex')!;
      const res = await h.safeFork.forkSession(codexRow.id, {
        targetWorkspaceId: h.wsGit.id,
        rosterAgentId: h.agCodex.id,
        isolationMode: 'local',
      });

      assert.match(
        res.forkedNativeSessionId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      const overlayId = buildDirectSpecialistSessionId(res.channel.id, h.agCodex.id);
      const expectedFile = path.join(
        h.state.paths.sandboxesDir,
        overlayId,
        'codex-home',
        'sessions',
        '2026',
        '12',
        '06',
        `rollout-2026-12-06T08-09-10-${res.forkedNativeSessionId}.jsonl`,
      );
      assert.equal(fs.existsSync(expectedFile), true);
      const firstLine = JSON.parse(fs.readFileSync(expectedFile, 'utf8').split('\n')[0]!) as {
        type: string;
        payload: { id: string; cwd: string };
      };
      assert.equal(firstLine.type, 'session_meta');
      assert.equal(firstLine.payload.id, res.forkedNativeSessionId);
      assert.equal(firstLine.payload.cwd, h.repoPath);
    } finally {
      await h.driverRunService.disposeAll();
      await h.indexer.dispose();
      h.store.close();
    }
  });

  it('AD-13: OpenCode safe fork clones full schema (tables/indexes/triggers/views), migration/project/workspace rows, enforces FKs, and keeps source SHA-256 unchanged', async () => {
    const tmp = makeTempDir('ad-m1-opencode-fork-');
    const home = path.join(tmp, 'home');
    const ocDir = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const sourceDbPath = path.join(ocDir, 'opencode.db');

    const srcDb = new DatabaseSync(sourceDbPath);
    try {
      srcDb.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE migration (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          applied_at INTEGER NOT NULL
        );
        CREATE TABLE project (
          id TEXT PRIMARY KEY,
          worktree TEXT NOT NULL,
          vcs TEXT,
          name TEXT,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL
        );
        CREATE TABLE workspace (
          id TEXT PRIMARY KEY,
          branch TEXT,
          name TEXT,
          directory TEXT NOT NULL,
          project_id TEXT NOT NULL,
          CONSTRAINT fk_workspace_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
        );
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          workspace_id TEXT,
          parent_id TEXT,
          slug TEXT NOT NULL,
          directory TEXT NOT NULL,
          title TEXT NOT NULL,
          version TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          CONSTRAINT fk_session_project_id_project_id_fk FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
          CONSTRAINT fk_session_workspace_id_workspace_id_fk FOREIGN KEY (workspace_id) REFERENCES workspace(id) ON DELETE SET NULL,
          CONSTRAINT fk_session_parent FOREIGN KEY (parent_id) REFERENCES session(id) ON DELETE SET NULL
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL,
          CONSTRAINT fk_message_session FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
        );
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          data TEXT NOT NULL,
          CONSTRAINT fk_part_message FOREIGN KEY (message_id) REFERENCES message(id) ON DELETE CASCADE,
          CONSTRAINT fk_part_session FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
        );
        CREATE TABLE permission (
          project_id TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          CONSTRAINT fk_permission_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_session_project ON session(project_id);
        CREATE INDEX idx_message_session ON message(session_id);
        CREATE INDEX idx_part_message ON part(message_id);
        CREATE VIEW v_session_summary AS
          SELECT s.id, s.title, p.worktree FROM session s JOIN project p ON s.project_id = p.id;
        CREATE TRIGGER trg_message_touch AFTER INSERT ON message
        BEGIN
          UPDATE session SET time_updated = NEW.time_created WHERE id = NEW.session_id;
        END;
      `);

      srcDb.prepare('INSERT INTO migration (name, applied_at) VALUES (?, ?)').run('0001_init', 1000);
      srcDb.prepare('INSERT INTO migration (name, applied_at) VALUES (?, ?)').run('0002_workspace', 1001);

      srcDb
        .prepare('INSERT INTO project VALUES (?, ?, ?, ?, ?, ?)')
        .run('proj_target', 'D:\\old-opencode-repo', 'git', 'TargetProj', 1000, 1000);
      srcDb
        .prepare('INSERT INTO project VALUES (?, ?, ?, ?, ?, ?)')
        .run('proj_other', 'D:\\unrelated-repo', 'git', 'OtherProj', 1000, 1000);

      srcDb
        .prepare('INSERT INTO workspace VALUES (?, ?, ?, ?, ?)')
        .run('ws_oc_target', 'feat/x', 'TargetWS', 'D:\\old-opencode-repo', 'proj_target');
      srcDb
        .prepare('INSERT INTO workspace VALUES (?, ?, ?, ?, ?)')
        .run('ws_oc_other', 'main', 'OtherWS', 'D:\\unrelated-repo', 'proj_other');

      srcDb
        .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          'ses_parent_0',
          'proj_target',
          'ws_oc_target',
          null,
          'parent-slug',
          'D:\\old-opencode-repo',
          'Parent Session',
          '1.19.6',
          1100,
          1100,
        );
      srcDb
        .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          'ses_target_1',
          'proj_target',
          'ws_oc_target',
          'ses_parent_0',
          'target-slug',
          'D:\\old-opencode-repo',
          'Real OpenCode 1.19.6 Task',
          '1.19.6',
          1200,
          1250,
        );
      srcDb
        .prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          'ses_other_2',
          'proj_other',
          'ws_oc_other',
          null,
          'other-slug',
          'D:\\unrelated-repo',
          'Other Session',
          '1.19.6',
          1300,
          1300,
        );

      srcDb
        .prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
        .run('msg_1', 'ses_target_1', 1201, JSON.stringify({ role: 'user' }));
      srcDb
        .prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
        .run('msg_other', 'ses_other_2', 1301, JSON.stringify({ role: 'user' }));

      srcDb
        .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
        .run('part_1', 'msg_1', 'ses_target_1', 1201, JSON.stringify({ type: 'text', text: 'QA-OC-MARKER' }));
      srcDb
        .prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)')
        .run('part_other', 'msg_other', 'ses_other_2', 1301, JSON.stringify({ type: 'text', text: 'OTHER' }));
    } finally {
      srcDb.close();
    }

    const sourceHashBefore = sha256File(sourceDbPath);
    const h = setupHarness(home);

    try {
      await h.indexer.reindex();
      const ocRow = h.indexer
        .listSessions()
        .sessions.find((s) => s.source === 'opencode' && s.nativeSessionId === 'ses_target_1');
      assert.ok(ocRow, 'Expected OpenCode target session to be indexed');

      const res = await h.safeFork.forkSession(ocRow.id, {
        targetWorkspaceId: h.wsGit.id,
        rosterAgentId: h.agOpencode.id,
        isolationMode: 'worktree',
      });

      assert.equal(res.forkedNativeSessionId, 'ses_target_1');
      assert.equal(res.resumeCommand, 'opencode run --session ses_target_1 --fork');

      const overlayId = buildDirectSpecialistSessionId(res.channel.id, h.agOpencode.id);
      const overlayDir = path.join(h.state.paths.sandboxesDir, overlayId);
      const clonedDbPath = path.join(overlayDir, 'opencode-data', 'opencode', 'opencode.db');
      assert.equal(fs.existsSync(clonedDbPath), true);

      const pendingFork = JSON.parse(
        fs.readFileSync(path.join(overlayDir, 'pending-fork.json'), 'utf8'),
      ) as { nativeSessionId: string };
      assert.equal(pendingFork.nativeSessionId, 'ses_target_1');

      const verifyDb = new DatabaseSync(clonedDbPath, { readOnly: true });
      try {
        // 1. Full schema cloned (tables, indexes, views, triggers) excluding sqlite_%
        const masterRows = verifyDb
          .prepare(
            "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
          )
          .all() as Array<{ type: string; name: string }>;
        const byType = (t: string) =>
          masterRows.filter((r) => r.type === t).map((r) => r.name);

        assert.deepEqual(byType('table'), [
          'message',
          'migration',
          'part',
          'permission',
          'project',
          'session',
          'workspace',
        ]);
        assert.deepEqual(byType('index'), [
          'idx_message_session',
          'idx_part_message',
          'idx_session_project',
        ]);
        assert.deepEqual(byType('view'), ['v_session_summary']);
        assert.deepEqual(byType('trigger'), ['trg_message_touch']);

        // 2. All migration rows preserved
        const migrations = verifyDb
          .prepare('SELECT name FROM migration ORDER BY id ASC')
          .all() as Array<{ name: string }>;
        assert.deepEqual(
          migrations.map((m) => m.name),
          ['0001_init', '0002_workspace'],
        );

        // 3. Only referenced project & workspace copied, repointed to targetCwd
        const projects = (
          verifyDb.prepare('SELECT id, worktree FROM project').all() as Array<{
            id: string;
            worktree: string;
          }>
        ).map((r) => ({ ...r }));
        assert.deepEqual(projects, [{ id: 'proj_target', worktree: res.targetCwd }]);

        const workspaces = (
          verifyDb.prepare('SELECT id, directory, project_id FROM workspace').all() as Array<{
            id: string;
            directory: string;
            project_id: string;
          }>
        ).map((r) => ({ ...r }));
        assert.deepEqual(workspaces, [
          { id: 'ws_oc_target', directory: res.targetCwd, project_id: 'proj_target' },
        ]);

        // 4. Only target session, message, and part copied
        const sessions = (
          verifyDb
            .prepare('SELECT id, project_id, workspace_id, parent_id, directory FROM session')
            .all() as Array<{
            id: string;
            project_id: string;
            workspace_id: string;
            parent_id: string | null;
            directory: string;
          }>
        ).map((r) => ({ ...r }));
        assert.deepEqual(sessions, [
          {
            id: 'ses_target_1',
            project_id: 'proj_target',
            workspace_id: 'ws_oc_target',
            parent_id: null,
            directory: res.targetCwd,
          },
        ]);

        const messages = (
          verifyDb.prepare('SELECT id FROM message').all() as Array<{ id: string }>
        ).map((r) => ({ ...r }));
        assert.deepEqual(messages, [{ id: 'msg_1' }]);

        const parts = (
          verifyDb.prepare('SELECT id FROM part').all() as Array<{ id: string }>
        ).map((r) => ({ ...r }));
        assert.deepEqual(parts, [{ id: 'part_1' }]);

        // 5. View works and foreign_key_check is clean
        const viewRows = (
          verifyDb.prepare('SELECT id, worktree FROM v_session_summary').all() as Array<{
            id: string;
            worktree: string;
          }>
        ).map((r) => ({ ...r }));
        assert.deepEqual(viewRows, [{ id: 'ses_target_1', worktree: res.targetCwd }]);

        const fkViolations = verifyDb.prepare('PRAGMA foreign_key_check;').all();
        assert.deepEqual(fkViolations, []);
      } finally {
        verifyDb.close();
      }

      // 6. Source opencode.db SHA-256 unchanged
      assert.equal(sha256File(sourceDbPath), sourceHashBefore);
    } finally {
      await h.driverRunService.disposeAll();
      await h.indexer.dispose();
      h.store.close();
    }
  });

  it('AD-13 hardening: removes stale -wal/-shm sidecars when reusing targetChannelId overlay directory', async () => {
    const tmp = makeTempDir('ad-m1-opencode-wal-cleanup-');
    const home = path.join(tmp, 'home');
    const ocDir = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const sourceDbPath = path.join(ocDir, 'opencode.db');

    const srcDb = new DatabaseSync(sourceDbPath);
    try {
      srcDb.exec(`
        CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL);
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES project(id),
          directory TEXT NOT NULL,
          title TEXT NOT NULL
        );
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id), data TEXT NOT NULL);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES message(id), session_id TEXT NOT NULL REFERENCES session(id), data TEXT NOT NULL);
      `);
      srcDb.prepare('INSERT INTO project VALUES (?, ?)').run('p1', 'D:\\old');
      srcDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run('ses_wal_1', 'p1', 'D:\\old', 'WAL test');
      srcDb.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m1', 'ses_wal_1', '{"role":"user"}');
      srcDb.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('pt1', 'm1', 'ses_wal_1', '{"type":"text","text":"hi"}');
    } finally {
      srcDb.close();
    }

    const h = setupHarness(home);
    try {
      await h.indexer.reindex();
      const ocRow = h.indexer.listSessions().sessions.find((s) => s.source === 'opencode')!;

      const first = await h.safeFork.forkSession(ocRow.id, {
        targetWorkspaceId: h.wsGit.id,
        rosterAgentId: h.agOpencode.id,
        isolationMode: 'local',
      });

      const overlayId = buildDirectSpecialistSessionId(first.channel.id, h.agOpencode.id);
      const targetDbPath = path.join(
        h.state.paths.sandboxesDir,
        overlayId,
        'opencode-data',
        'opencode',
        'opencode.db',
      );
      // Seed corrupt/stale -wal and -shm sidecars in the reused overlay directory
      fs.writeFileSync(`${targetDbPath}-wal`, Buffer.from('CORRUPT_STALE_WAL_BYTES'));
      fs.writeFileSync(`${targetDbPath}-shm`, Buffer.from('CORRUPT_STALE_SHM_BYTES'));

      const second = await h.safeFork.forkSession(ocRow.id, {
        targetWorkspaceId: h.wsGit.id,
        targetChannelId: first.channel.id,
        rosterAgentId: h.agOpencode.id,
        isolationMode: 'local',
      });
      assert.equal(second.channel.id, first.channel.id);
      assert.equal(fs.existsSync(`${targetDbPath}-wal`), false);
      assert.equal(fs.existsSync(`${targetDbPath}-shm`), false);

      const verifyDb = new DatabaseSync(targetDbPath, { readOnly: true });
      try {
        const integrity = verifyDb.prepare('PRAGMA integrity_check;').get() as {
          integrity_check: string;
        };
        assert.equal(integrity.integrity_check, 'ok');
        const rows = verifyDb.prepare('SELECT id FROM session').all() as Array<{ id: string }>;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.id, 'ses_wal_1');
      } finally {
        verifyDb.close();
      }
    } finally {
      await h.driverRunService.disposeAll();
      await h.indexer.dispose();
      h.store.close();
    }
  });

  it('AD-13 hardening: cleans up partial targetDbPath and sidecars if clone throws mid-way on dangling FK', async () => {
    const tmp = makeTempDir('ad-m1-opencode-fk-cleanup-');
    const home = path.join(tmp, 'home');
    const ocDir = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const sourceDbPath = path.join(ocDir, 'opencode.db');

    const srcDb = new DatabaseSync(sourceDbPath);
    try {
      srcDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = OFF;
        CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL);
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES project(id),
          directory TEXT NOT NULL,
          title TEXT NOT NULL
        );
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id), data TEXT NOT NULL);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES message(id), session_id TEXT NOT NULL REFERENCES session(id), data TEXT NOT NULL);
      `);
      // Insert session referencing missing project_id 'proj_missing'
      srcDb
        .prepare('INSERT INTO session VALUES (?, ?, ?, ?)')
        .run('ses_dangling_1', 'proj_missing', 'D:\\old', 'Dangling FK');
    } finally {
      srcDb.close();
    }

    const h = setupHarness(home);
    try {
      await h.indexer.reindex();
      const ocRow = h.indexer.listSessions().sessions.find((s) => s.source === 'opencode')!;

      await assert.rejects(
        () =>
          h.safeFork.forkSession(ocRow.id, {
            targetWorkspaceId: h.wsGit.id,
            rosterAgentId: h.agOpencode.id,
            isolationMode: 'local',
          }),
        /FOREIGN KEY constraint failed/i,
      );

      // Verify zero partial opencode.db or -wal/-shm files remain in any sandbox overlay
      const allSandboxFiles = collectFiles(h.state.paths.sandboxesDir);
      assert.equal(
        allSandboxFiles.some((f) => path.basename(f).startsWith('opencode.db')),
        false,
        `Expected no leftover opencode.db files, found: ${allSandboxFiles.join(', ')}`,
      );
    } finally {
      await h.driverRunService.disposeAll();
      await h.indexer.dispose();
      h.store.close();
    }
  });
});
