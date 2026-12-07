import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { EventEnvelopeSchema } from '@agent-delegate/shared';
import { PRIVATE_FILE_MODE, isPosixPlatform, StateRootSecurityError } from '../config/fs-security.js';
import {
  DEFAULT_MIGRATIONS,
  MigrationChecksumMismatchError,
  SqliteStore,
  V1_INITIAL_SCHEMA_MIGRATION,
  V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
  V3_UNIFIED_WORKBENCH_MIGRATION,
  V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION,
  V5_SKILLS_ENABLED_MIGRATION,
} from './index.js';

const execFileAsync = promisify(execFile);
const DB_INDEX_URL = new URL('./index.js', import.meta.url).href;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const EXPECTED_TABLES = [
  'asset_sync_ledger',
  'asset_sync_settings',
  'assets_mcp_servers',
  'assets_memory_blocks',
  'channel_members',
  'channel_turn_queue',
  'channels',
  'diff_review_marks',
  'events_log',
  'execution_plans',
  'messages',
  'native_sessions_fts',
  'native_sessions_fts_config',
  'native_sessions_fts_content',
  'native_sessions_fts_data',
  'native_sessions_fts_docsize',
  'native_sessions_fts_idx',
  'native_sessions_index',
  'permission_requests',
  'process_runs',
  'requirement_cards',
  'room_agent_sessions',
  'roster_agents',
  'scenario_profiles',
  'schema_migrations',
  'skills_index',
  'subtask_runs',
  'subtasks',
  'turn_fs_snapshots',
  'workspaces',
  'worktree_snapshots',
] as const;

describe('F5: node:sqlite WAL Engine, 14-Table Schema & Typed Repositories', () => {
  it('configures WAL, foreign_keys, busy_timeout=5000, synchronous=NORMAL, 0600 mode, refuses symlink DB, and supports 2-connection WAL concurrency', () => {
    const tmp = makeTempDir('ad-f5-wal-');
    try {
      const dbPath = path.join(tmp, 'state.sqlite');
      const store1 = new SqliteStore({ dbPath });
      try {
        assert.equal(store1.sqliteWal, true);
        assert.equal(store1.journalMode, 'wal');
        assert.equal(store1.foreignKeysEnabled, true);
        assert.equal(store1.busyTimeoutMs, 5000);
        assert.equal(store1.synchronousMode, 1);
        if (isPosixPlatform()) {
          assert.equal(fs.lstatSync(dbPath).mode & 0o777, PRIVATE_FILE_MODE);
        }

        // Verify exact 31 tables exist (14 v0.1 + schema_migrations + 9 v3 + 1 v4 + native_sessions_fts + 5 FTS5 shadow tables)
        const tableRows = store1.queryAll<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
        );
        assert.deepEqual(
          tableRows.map((r) => r.name),
          [...EXPECTED_TABLES],
        );

        // Concurrent WAL snapshot isolation across 2 connections
        const e1 = store1.repos.eventsLog.append({
          event_type: 'run.started',
          run_id: 'run_1',
          payload: { step: 1 },
        });
        assert.equal(e1.seq_id, 1);

        const store2 = new SqliteStore({ dbPath });
        try {
          store1.withTransaction(() => {
            store1.repos.eventsLog.append({
              event_type: 'run.progress',
              run_id: 'run_1',
              payload: { step: 2 },
            });
            // Inside store1's uncommitted transaction, WAL reader store2 reads committed snapshot without blocking
            assert.equal(store2.repos.eventsLog.getLatestSeqId(), 1);
          });

          // Once committed, store2 sees seq 2 and can immediately append seq 3
          assert.equal(store2.repos.eventsLog.getLatestSeqId(), 2);
          const e3 = store2.repos.eventsLog.append({
            event_type: 'run.completed',
            run_id: 'run_1',
            payload: { step: 3 },
          });
          assert.equal(e3.seq_id, 3);
          assert.equal(store1.repos.eventsLog.getLatestSeqId(), 3);
        } finally {
          store2.close();
          // Closing twice is idempotent
          store2.close();
        }
      } finally {
        store1.close();
      }

      if (isPosixPlatform()) {
        // Loose 0o644 mode on existing SQLite file is repaired to 0o600 on reopen
        fs.chmodSync(dbPath, 0o644);
        const storeRepair = new SqliteStore({ dbPath });
        try {
          assert.equal(fs.lstatSync(dbPath).mode & 0o777, PRIVATE_FILE_MODE);
        } finally {
          storeRepair.close();
        }

        // Symlink DB path must be refused
        const symDb = path.join(tmp, 'sym.sqlite');
        fs.symlinkSync(dbPath, symDb);
        assert.throws(
          () => new SqliteStore({ dbPath: symDb }),
          (err: unknown) => err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('normalizes node:sqlite null-prototype rows into clean Object.prototype plain objects', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const raw = store.database.prepare('SELECT 42 AS answer, ? AS label').get('ok') as Record<
        string,
        unknown
      >;
      assert.equal(Object.getPrototypeOf(raw), null);

      const one = store.queryOne<{ answer: number; label: string }>(
        'SELECT 42 AS answer, ? AS label',
        'ok',
      );
      assert.ok(one !== null);
      assert.equal(Object.getPrototypeOf(one), Object.prototype);
      assert.equal(typeof one.hasOwnProperty, 'function');
      assert.deepStrictEqual(one, { answer: 42, label: 'ok' });

      const all = store.queryAll<{ n: number }>('SELECT 1 AS n UNION ALL SELECT 2 AS n');
      assert.equal(all.length, 2);
      for (const row of all) {
        assert.equal(Object.getPrototypeOf(row), Object.prototype);
      }
      assert.deepStrictEqual(all, [{ n: 1 }, { n: 2 }]);
    } finally {
      store.close();
    }
  });

  it('enforces schema_migrations idempotency, SHA-256 checksum verification, and atomic rollback on failure', () => {
    const tmp = makeTempDir('ad-f5-mig-');
    try {
      const dbPath = path.join(tmp, 'mig.sqlite');
      const store1 = new SqliteStore({ dbPath });
      try {
        const applied = store1.listAppliedMigrations();
        assert.equal(applied.length, DEFAULT_MIGRATIONS.length);
        assert.equal(applied[0]?.version, 1);
        assert.equal(applied[0]?.name, V1_INITIAL_SCHEMA_MIGRATION.name);
        assert.equal(applied[1]?.version, 2);
        assert.equal(applied[1]?.name, V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION.name);
        assert.equal(applied[2]?.version, 3);
        assert.equal(applied[2]?.name, V3_UNIFIED_WORKBENCH_MIGRATION.name);

        // Re-running migrations is a safe no-op
        const newlyApplied = store1.runMigrations(DEFAULT_MIGRATIONS);
        assert.deepEqual(newlyApplied, []);

        // Failing migration v(N+1) rolls back atomically (no leftover table or schema_migrations row)
        const nextVersion = DEFAULT_MIGRATIONS.length + 1;
        assert.throws(() => {
          store1.runMigrations([
            ...DEFAULT_MIGRATIONS,
            {
              version: nextVersion,
              name: `000${nextVersion}_broken`,
              sql: 'CREATE TABLE should_rollback (id INTEGER PRIMARY KEY); INVALID SQL SYNTAX;',
            },
          ]);
        });
        assert.equal(store1.listAppliedMigrations().length, DEFAULT_MIGRATIONS.length);
        assert.equal(
          store1.queryOne("SELECT name FROM sqlite_master WHERE name = 'should_rollback'"),
          null,
        );
      } finally {
        store1.close();
      }

      // Upgrading an existing V1-only database applies V2+V3 non-destructively and preserves rows.
      const upgradeDbPath = path.join(tmp, 'upgrade-v1-to-v2.sqlite');
      const v1Only = new SqliteStore({ dbPath: upgradeDbPath, migrations: [V1_INITIAL_SCHEMA_MIGRATION] });
      try {
        assert.equal(v1Only.listAppliedMigrations().length, 1);
        // Insert directly against v1 schema (before v3 columns exist)
        const ts = new Date().toISOString();
        v1Only.run(
          `INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('ws_mig', 'Mig WS', ?, ?)`,
          ts,
          ts,
        );
      } finally {
        v1Only.close();
      }
      const upgraded = new SqliteStore({ dbPath: upgradeDbPath });
      try {
        assert.equal(upgraded.listAppliedMigrations().length, DEFAULT_MIGRATIONS.length);
        assert.equal(upgraded.repos.workspaces.findById('ws_mig')?.name, 'Mig WS');
        assert.equal(upgraded.repos.workspaces.findById('ws_mig')?.kind, 'virtual');
      } finally {
        upgraded.close();
      }

      // Tampering with migration SQL triggers MigrationChecksumMismatchError
      assert.throws(
        () =>
          new SqliteStore({
            dbPath,
            migrations: [
              {
                version: 1,
                name: V1_INITIAL_SCHEMA_MIGRATION.name,
                sql: `${V1_INITIAL_SCHEMA_MIGRATION.sql}\n-- tampered`,
              },
            ],
          }),
        (err: unknown) => err instanceof MigrationChecksumMismatchError && err.version === 1,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports withTransaction() commit, rollback, nested savepoints, and synchronous-only Promise rejection', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      // Outer rollback
      assert.throws(() => {
        store.withTransaction(() => {
          store.repos.eventsLog.append({ event_type: 'tx.outer', payload: { a: 1 } });
          throw new Error('boom-outer');
        });
      }, /boom-outer/);
      assert.equal(store.repos.eventsLog.getLatestSeqId(), 0);

      // Nested savepoint: inner throws and rolls back ONLY inner work while outer commits
      const outerResult = store.withTransaction(() => {
        const eOuter = store.repos.eventsLog.append({
          event_type: 'tx.outer.keep',
          payload: { kept: true },
        });

        assert.throws(() => {
          store.withTransaction(() => {
            store.repos.eventsLog.append({
              event_type: 'tx.inner.drop',
              payload: { kept: false },
            });
            throw new Error('boom-inner');
          });
        }, /boom-inner/);

        // Nested savepoint that succeeds
        const eInnerOk = store.withTransaction(() =>
          store.repos.eventsLog.append({
            event_type: 'tx.inner.keep',
            payload: { nested: true },
          }),
        );

        return [eOuter.event_type, eInnerOk.event_type];
      });

      assert.deepEqual(outerResult, ['tx.outer.keep', 'tx.inner.keep']);
      const rows = store.repos.eventsLog.listAfterSeq(0);
      assert.deepEqual(
        rows.map((r) => r.event_type),
        ['tx.outer.keep', 'tx.inner.keep'],
      );

      // Rejects async/Promise callback with TypeError AND rolls back writes made before returning Promise
      assert.throws(() => {
        store.withTransaction(async () => {
          store.repos.eventsLog.append({ event_type: 'tx.async.drop', payload: null });
          return 'never';
        });
      }, TypeError);

      assert.equal(
        store.repos.eventsLog.listAfterSeq(0).some((e) => e.event_type === 'tx.async.drop'),
        false,
      );
    } finally {
      store.close();
    }
  });

  it('preserves events_log AUTOINCREMENT monotonicity across max-row deletion and rejects non-plain JSON payloads', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      // Empty table bounds on brand-new store
      assert.deepEqual(store.repos.eventsLog.getSequenceBounds(), {
        earliestSeqId: null,
        latestSeqId: null,
        count: 0,
        highWaterSeqId: 0,
      });

      const e1 = store.repos.eventsLog.append({
        event_type: 'agent.text_delta',
        workspace_id: 'ws_1',
        channel_id: 'ch_1',
        run_id: 'run_1',
        payload: { delta: 'hello' },
      });
      const e2 = store.repos.eventsLog.append({
        event_type: 'agent.text_delta',
        workspace_id: 'ws_1',
        channel_id: 'ch_1',
        run_id: 'run_2',
        payload: { delta: 'world' },
      });
      const e3 = store.repos.eventsLog.append({
        event_type: 'run.completed',
        workspace_id: 'ws_2',
        run_id: 'run_2',
        payload: null,
      });
      assert.deepEqual([e1.seq_id, e2.seq_id, e3.seq_id], [1, 2, 3]);

      // Delete the current maximum row (seq 3)
      assert.equal(store.repos.eventsLog.deleteBySeqId(3), true);
      assert.equal(store.repos.eventsLog.getBySeqId(3), null);
      assert.equal(store.repos.eventsLog.getLatestSeqId(), 2);

      // Next insert MUST advance strictly to seq 4 (NOT reuse 3!)
      const e4 = store.repos.eventsLog.append({
        event_type: 'run.completed',
        workspace_id: 'ws_1',
        run_id: 'run_1',
        payload: { ok: true },
      });
      assert.equal(e4.seq_id, 4);
      EventEnvelopeSchema.parse(e4);

      // Prune before seq 2 and inspect bounds
      assert.equal(store.repos.eventsLog.pruneBeforeSeq(2), 1);
      assert.deepEqual(store.repos.eventsLog.getSequenceBounds(), {
        earliestSeqId: 2,
        latestSeqId: 4,
        count: 2,
        highWaterSeqId: 4,
      });

      // Filtered replay queries
      assert.deepEqual(
        store.repos.eventsLog.listAfterSeq(0, { runId: 'run_1' }).map((e) => e.seq_id),
        [4],
      );
      assert.deepEqual(
        store.repos.eventsLog.listAfterSeq(1, { limit: 1 }).map((e) => e.seq_id),
        [2],
      );

      // Reject undefined keys, NaN, Infinity, BigInt, circular objects
      const circular: Record<string, unknown> = {};
      circular['self'] = circular;
      for (const badPayload of [
        undefined,
        { key: undefined },
        { nested: [1, Number.NaN] },
        { inf: Number.POSITIVE_INFINITY },
        { big: 1n },
        circular,
      ]) {
        assert.throws(
          () => store.repos.eventsLog.append({ event_type: 'bad.payload', payload: badPayload }),
          TypeError,
        );
      }

      // deleteFromSeq
      assert.equal(store.repos.eventsLog.deleteFromSeq(4), 1);
      assert.equal(store.repos.eventsLog.getSequenceBounds().highWaterSeqId, 4);
    } finally {
      store.close();
    }
  });

  it('enforces FK cascades (including workspace delete with handed_off requirement_card), ON DELETE RESTRICT, and SQL CHECK constraints', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_1',
        name: 'Main Repo',
        repoPath: '/tmp/repo',
        defaultBranch: 'main',
        linkedRepoDocPaths: ['README.md'],
      });
      const agent = store.repos.rosterAgents.create({
        id: 'agent_1',
        displayName: 'Lead Planner',
        adapterId: 'codex',
        model: 'gpt-5',
      });
      const plannerCh = store.repos.channels.create({
        id: 'ch_planner',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Delivery Planner',
        plannerAgentId: agent.id,
      });
      const groupCh = store.repos.channels.create({
        id: 'ch_group',
        workspaceId: ws.id,
        type: 'group',
        title: 'Architecture Room',
        roomMode: 'debate',
        maxAutoTurns: 6,
        autoTurnsRemaining: 4,
      });
      store.repos.channelMembers.add({
        channelId: groupCh.id,
        rosterAgentId: agent.id,
        roleInRoom: 'architect',
      });
      const msg = store.repos.messages.append({
        channelId: groupCh.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: 'Proposal ready.',
      });
      store.repos.roomAgentSessions.upsert({
        channelId: groupCh.id,
        rosterAgentId: agent.id,
        cliSessionId: 'sess_123',
        sandboxPath: '/tmp/sb/sess_123',
        lastSeenMsgId: msg.id,
      });
      const card = store.repos.requirementCards.create({
        id: 'card_1',
        workspaceId: ws.id,
        sourceGroupRoomId: groupCh.id,
        targetPlannerChannelId: plannerCh.id,
        sourceMessageIds: [msg.id],
        title: 'Add M2',
        backgroundGoal: 'Implement WAL storage and process supervisor.',
        status: 'handed_off',
      });
      const plan = store.repos.executionPlans.create({
        id: 'plan_1',
        workspaceId: ws.id,
        plannerChannelId: plannerCh.id,
        requirementCardId: card.id,
        plannerAgentId: agent.id,
        title: 'M2 Plan',
        summary: 'Deliver F4-F8',
        status: 'running',
        baselineMode: 'dirty_snapshot',
        dirtySnapshotCommit: 'deadbeef',
      });
      const subtask = store.repos.subtasks.create({
        id: 'sub_1',
        planId: plan.id,
        title: 'SQLite Store',
        prompt: 'Implement store',
        assigneeRosterId: agent.id,
        allowPaths: ['packages/daemon/src/db'],
        status: 'running',
      });
      const procRun = store.repos.processRuns.create({
        id: 'prun_1',
        backend: 'subreaper',
        command: ['node', '-v'],
        cwd: '/tmp/repo',
        logPath: '/tmp/logs/prun_1/agent.jsonl',
        stderrPath: '/tmp/logs/prun_1/stderr.log',
      });
      store.repos.subtaskRuns.create({
        id: 'srun_1',
        subtaskId: subtask.id,
        processRunId: procRun.id,
        attemptNumber: 1,
        adapterId: 'codex',
      });
      store.repos.permissionRequests.create({
        id: 'perm_1',
        runId: 'run_1',
        sessionId: 'sess_123',
        processRunId: procRun.id,
        workspaceId: ws.id,
        channelId: plannerCh.id,
        subtaskId: subtask.id,
        agentId: agent.id,
        adapterId: 'codex',
        toolName: 'bash',
        category: 'bash',
        description: 'Run tests',
      });

      // ON DELETE RESTRICT protects roster_agent while referenced by messages / plans / subtasks
      assert.throws(() => store.repos.rosterAgents.delete(agent.id));

      // DEFERRABLE NO ACTION protects standalone deletion of planner channel while handed_off card references it
      assert.throws(() => store.repos.channels.delete(plannerCh.id));

      // Deferred FK failing at withTransaction() COMMIT must cleanly ROLLBACK so subsequent transactions succeed
      assert.throws(() => {
        store.withTransaction(() => {
          store.repos.channels.delete(plannerCh.id);
        });
      });
      assert.ok(store.repos.channels.findById(plannerCh.id) !== null);
      const afterDeferredRollback = store.withTransaction(() =>
        store.repos.eventsLog.append({ event_type: 'tx.recovered', payload: { ok: true } }),
      );
      assert.equal(afterDeferredRollback.seq_id, 1);

      // Deleting the ENTIRE workspace cascades cleanly across channels + handed_off card + plans + subtasks + subtask_runs + permissions!
      assert.equal(store.repos.workspaces.delete(ws.id), true);
      assert.equal(store.repos.channels.findById(plannerCh.id), null);
      assert.equal(store.repos.channels.findById(groupCh.id), null);
      assert.equal(store.repos.requirementCards.findById(card.id), null);
      assert.equal(store.repos.executionPlans.findById(plan.id), null);
      assert.equal(store.repos.subtasks.findById(subtask.id), null);
      assert.equal(store.repos.subtaskRuns.findById('srun_1'), null);
      assert.equal(store.repos.permissionRequests.findById('perm_1'), null);
      // process_runs is NOT cascaded by workspace deletion, and now roster_agent can be deleted!
      assert.ok(store.repos.processRuns.findById(procRun.id) !== null);
      assert.equal(store.repos.rosterAgents.delete(agent.id), true);

      // Direct SQL CHECK constraint parity checks
      const now = new Date().toISOString();
      // Repo-less workspace with default_branch -> rejected
      assert.throws(() =>
        store.run(
          `INSERT INTO workspaces (id, name, repo_path, default_branch, created_at, updated_at)
           VALUES ('ws_bad', 'Bad', NULL, 'main', ?, ?)`,
          now,
          now,
        ),
      );
      // Channel type='group' with auto_turns_remaining > max_auto_turns -> rejected
      store.repos.workspaces.create({ id: 'ws_chk', name: 'Check' });
      assert.throws(() =>
        store.run(
          `INSERT INTO channels (id, workspace_id, type, title, room_mode, max_auto_turns, auto_turns_remaining, is_paused_for_user, created_at, updated_at)
           VALUES ('ch_bad', 'ws_chk', 'group', 'Bad Room', 'consensus', 3, 5, 0, ?, ?)`,
          now,
          now,
        ),
      );
      // Permission request pending with non-null decision -> rejected
      assert.throws(() =>
        store.run(
          `INSERT INTO permission_requests (id, run_id, session_id, adapter_id, tool_name, category, description, status, decision, created_at)
           VALUES ('p_bad', 'r1', 's1', 'codex', 'bash', 'bash', 'desc', 'pending', 'allow_once', ?)`,
          now,
        ),
      );
      // Permission request session_id starting with '-' -> rejected
      assert.throws(() =>
        store.run(
          `INSERT INTO permission_requests (id, run_id, session_id, adapter_id, tool_name, category, description, status, created_at)
           VALUES ('p_dash', 'r1', '-bad', 'codex', 'bash', 'bash', 'desc', 'pending', ?)`,
          now,
        ),
      );
    } finally {
      store.close();
    }
  });

  it('exercises full CRUD across all 14 repositories including monotonic process_runs and atomic permission_requests resolution', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      // 1. workspaces
      const ws = store.repos.workspaces.create({ id: 'ws_crud', name: 'Initial' });
      assert.equal(store.repos.workspaces.findById(ws.id)?.name, 'Initial');
      assert.equal(store.repos.workspaces.list().length, 1);
      const wsUpdated = store.repos.workspaces.update(ws.id, { name: 'Renamed' });
      assert.equal(wsUpdated?.name, 'Renamed');

      // 2. skills_index
      const skill = store.repos.skillsIndex.create({
        id: 'skill_1',
        name: 'code-review',
        skillMdPath: '/tmp/skills/code-review/SKILL.md',
        source: 'user',
      });
      assert.equal(store.repos.skillsIndex.findByName('code-review')?.id, skill.id);
      assert.equal(
        store.repos.skillsIndex.update(skill.id, { hasTemplates: true })?.hasTemplates,
        true,
      );
      assert.equal(store.repos.skillsIndex.list().length, 1);

      // 3. roster_agents
      const agent = store.repos.rosterAgents.create({
        id: 'ag_1',
        displayName: 'Reviewer',
        adapterId: 'claude-code',
        skillIds: [skill.id],
        mcpRefs: [{ id: 'mcp_1', transport: 'streamable_http', url: 'https://example.com/mcp' }],
      });
      assert.equal(store.repos.rosterAgents.list({ enabledOnly: true }).length, 1);
      assert.equal(
        store.repos.rosterAgents.update(agent.id, { enabled: false })?.enabled,
        false,
      );
      assert.equal(store.repos.rosterAgents.list({ enabledOnly: true }).length, 0);

      // 4. channels
      const chPlanner = store.repos.channels.create({
        id: 'ch_p1',
        workspaceId: ws.id,
        type: 'planner',
        title: 'P1',
        plannerAgentId: agent.id,
      });
      const chGroup = store.repos.channels.create({
        id: 'ch_g1',
        workspaceId: ws.id,
        type: 'group',
        title: 'G1',
      });
      assert.equal(store.repos.channels.listByWorkspace(ws.id).length, 2);
      assert.equal(store.repos.channels.listByWorkspace(ws.id, 'group').length, 1);
      assert.equal(
        store.repos.channels.update(chGroup.id, { isPausedForUser: true })?.type,
        'group',
      );

      // 5. channel_members
      store.repos.channelMembers.add({
        channelId: chGroup.id,
        rosterAgentId: agent.id,
        roleInRoom: 'critic',
      });
      assert.equal(store.repos.channelMembers.listByChannel(chGroup.id).length, 1);
      assert.equal(store.repos.channelMembers.listByAgent(agent.id).length, 1);
      assert.equal(
        store.repos.channelMembers.updateRole(chGroup.id, agent.id, 'lead')?.roleInRoom,
        'lead',
      );

      // 6. messages
      const m1 = store.repos.messages.create({
        channelId: chGroup.id,
        senderType: 'user',
        content: 'Hello',
      });
      const m2 = store.repos.messages.append({
        channelId: chGroup.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: 'Hi!',
        metadata: { adapterId: 'claude-code' },
      });
      assert.equal(store.repos.messages.findById(m2.id)?.content, 'Hi!');
      assert.deepEqual(
        store.repos.messages.listAfterId(chGroup.id, m1.id).map((m) => m.id),
        [m2.id],
      );

      // 7. room_agent_sessions
      store.repos.roomAgentSessions.upsert({
        channelId: chGroup.id,
        rosterAgentId: agent.id,
        cliSessionId: 'cli_sess_1',
        lastSeenMsgId: m1.id,
      });
      assert.equal(
        store.repos.roomAgentSessions.updateLastSeenMsgId(chGroup.id, agent.id, m2.id)
          ?.lastSeenMsgId,
        m2.id,
      );
      assert.equal(store.repos.roomAgentSessions.listByChannel(chGroup.id).length, 1);

      // 8. requirement_cards
      const card = store.repos.requirementCards.create({
        id: 'rc_1',
        workspaceId: ws.id,
        sourceGroupRoomId: chGroup.id,
        title: 'Card 1',
        backgroundGoal: 'Goal 1',
      });
      assert.equal(store.repos.requirementCards.listBySourceRoom(chGroup.id).length, 1);
      assert.equal(
        store.repos.requirementCards.update(card.id, {
          status: 'handed_off',
          targetPlannerChannelId: chPlanner.id,
        })?.status,
        'handed_off',
      );

      // 9. execution_plans
      const plan = store.repos.executionPlans.create({
        id: 'ep_1',
        workspaceId: ws.id,
        plannerChannelId: chPlanner.id,
        requirementCardId: card.id,
        plannerAgentId: agent.id,
        title: 'Plan 1',
        summary: 'Summary',
      });
      assert.equal(store.repos.executionPlans.listByChannel(chPlanner.id).length, 1);
      assert.equal(
        store.repos.executionPlans.update(plan.id, { status: 'awaiting_approval' })?.status,
        'awaiting_approval',
      );

      // 10. subtasks (ephemeral agent variant!)
      const st = store.repos.subtasks.create({
        id: 'st_1',
        planId: plan.id,
        title: 'Ephemeral Task',
        prompt: 'Do work',
        ephemeralSpec: {
          displayName: 'Temp Worker',
          adapterId: 'pi',
          personaPrompt: 'Focused worker',
          skillIds: [],
        },
        allowPaths: ['packages/daemon/'],
      });
      assert.deepEqual(st.allowPaths, ['packages/daemon']); // trailing '/' normalized!
      assert.equal(store.repos.subtasks.listByPlan(plan.id).length, 1);
      assert.equal(store.repos.subtasks.update(st.id, { status: 'ready' })?.status, 'ready');

      // 11. process_runs (monotonic state transitions!)
      const pr = store.repos.processRuns.create({
        id: 'pr_mono',
        backend: 'subreaper',
        command: ['echo', 'hi'],
        cwd: '/tmp',
        logPath: '/tmp/a.jsonl',
        stderrPath: '/tmp/e.log',
      });
      assert.equal(pr.status, 'starting');
      assert.equal(store.repos.processRuns.listNonTerminal().length, 1);

      const running = store.repos.processRuns.markRunning(pr.id, {
        pid: 4321,
        pgid: 4321,
        bootId: 'boot-uuid-1',
        processStartTicks: '98765',
      });
      assert.equal(running?.status, 'running');
      assert.equal(running?.pid, 4321);

      const stopping = store.repos.processRuns.markStopping(pr.id);
      assert.equal(stopping?.status, 'stopping');
      assert.equal(stopping?.stopRequested, true);

      // Late markRunning must NOT regress 'stopping' back to 'running'
      const lateIdentity = store.repos.processRuns.markRunning(pr.id, { pid: 4321 });
      assert.equal(lateIdentity?.status, 'stopping');

      const finished = store.repos.processRuns.markFinished(pr.id, {
        status: 'completed',
        exitCode: 0,
      });
      assert.equal(finished?.status, 'completed');
      assert.equal(store.repos.processRuns.listNonTerminal().length, 0);

      // Terminal row MUST NEVER be overwritten by late markRunning / markStopping / markFinished
      assert.equal(store.repos.processRuns.markRunning(pr.id, { pid: 9999 }), null);
      assert.equal(store.repos.processRuns.markStopping(pr.id), null);
      assert.equal(
        store.repos.processRuns.markFinished(pr.id, { status: 'failed', exitCode: 1 }),
        null,
      );
      assert.equal(store.repos.processRuns.findById(pr.id)?.status, 'completed');
      assert.equal(store.repos.processRuns.findById(pr.id)?.exitCode, 0);

      // 12. subtask_runs
      const sr = store.repos.subtaskRuns.create({
        id: 'sr_1',
        subtaskId: st.id,
        processRunId: pr.id,
        attemptNumber: 1,
        adapterId: 'pi',
      });
      assert.equal(store.repos.subtaskRuns.listBySubtask(st.id).length, 1);
      assert.equal(
        store.repos.subtaskRuns.update(sr.id, { status: 'completed', verifyExitCode: 0 })?.status,
        'completed',
      );
      // Duplicate attemptNumber for same subtask violates UNIQUE constraint
      assert.throws(() =>
        store.repos.subtaskRuns.create({
          id: 'sr_dup',
          subtaskId: st.id,
          attemptNumber: 1,
          adapterId: 'pi',
        }),
      );

      // 13. permission_requests (rawInput omission + atomic resolve & expire)
      const permNoRaw = store.repos.permissionRequests.create({
        id: 'perm_noraw',
        runId: 'run_perm',
        sessionId: 'sess_perm',
        processRunId: pr.id,
        adapterId: 'claude-code',
        toolName: 'Edit',
        category: 'edit',
        description: 'Edit file',
      });
      const fetchedNoRaw = store.repos.permissionRequests.findById(permNoRaw.id);
      assert.ok(fetchedNoRaw !== null);
      assert.equal('rawInput' in fetchedNoRaw, false, 'rawInput key must be omitted when NULL');

      const permWithRaw = store.repos.permissionRequests.create({
        id: 'perm_raw',
        runId: 'run_perm',
        sessionId: 'sess_perm',
        adapterId: 'claude-code',
        toolName: 'Bash',
        category: 'bash',
        description: 'Run command',
        rawInput: { cmd: 'ls -la', nested: [1, 2] },
      });
      assert.deepEqual(store.repos.permissionRequests.findById(permWithRaw.id)?.rawInput, {
        cmd: 'ls -la',
        nested: [1, 2],
      });

      // Atomic resolve
      const res1 = store.repos.permissionRequests.resolve(permNoRaw.id, {
        decision: 'allow_once',
        resolutionReason: 'Approved by user',
      });
      assert.equal(res1.outcome, 'resolved');
      assert.equal(res1.request?.status, 'approved');
      assert.equal(res1.request?.decision, 'allow_once');

      // Second resolve MUST report already_resolved and preserve first decision
      const res2 = store.repos.permissionRequests.resolve(permNoRaw.id, {
        decision: 'deny',
      });
      assert.equal(res2.outcome, 'already_resolved');
      assert.equal(res2.request?.decision, 'allow_once');

      // Unknown ID -> not_found
      assert.equal(
        store.repos.permissionRequests.resolve('perm_missing', { decision: 'deny' }).outcome,
        'not_found',
      );

      // Expire remaining pending requests for run
      assert.equal(
        store.repos.permissionRequests.expirePendingForRun('run_perm', {
          resolutionReason: 'Run aborted',
        }),
        1,
      );
      assert.equal(store.repos.permissionRequests.findById(permWithRaw.id)?.status, 'expired');
      assert.equal(store.repos.permissionRequests.findById(permWithRaw.id)?.decision, null);

      // 14. Clean deletes
      assert.equal(store.repos.permissionRequests.delete(permNoRaw.id), true);
      assert.equal(store.repos.permissionRequests.delete(permWithRaw.id), true);
      assert.equal(store.repos.subtaskRuns.delete(sr.id), true);
      assert.equal(store.repos.subtasks.delete(st.id), true);
      assert.equal(store.repos.executionPlans.delete(plan.id), true);
      assert.equal(store.repos.requirementCards.delete(card.id), true);
      assert.equal(store.repos.roomAgentSessions.delete(chGroup.id, agent.id), true);
      assert.equal(store.repos.channelMembers.remove(chGroup.id, agent.id), true);
      assert.equal(store.repos.messages.delete(m1.id), true);
      assert.equal(store.repos.messages.delete(m2.id), true);
      assert.equal(store.repos.skillsIndex.delete(skill.id), true);
      assert.equal(store.repos.processRuns.delete(pr.id), true);
      assert.equal(store.repos.workspaces.delete(ws.id), true);
      assert.equal(store.repos.rosterAgents.delete(agent.id), true);
    } finally {
      store.close();
    }
  });

  it('F5-A & F5-D regression: handles 8-process open/write/close WAL concurrency without SIGBUS/SQLITE_PROTOCOL, recovers 0o000 DB, and enforces 0o600 DB/WAL/SHM under umask 0000', async () => {
    const tmp = makeTempDir('ad-f5-mp-wal-');
    try {
      // 1. 8 parallel child processes each looping 5 times: open -> txn append -> close
      const dbPath = path.join(tmp, 'concurrent.sqlite');
      const initStore = new SqliteStore({ dbPath });
      initStore.close();

      const loopWorker = `
        import { SqliteStore } from ${JSON.stringify(DB_INDEX_URL)};
        const workerId = Number(process.argv[1]);
        const dbPath = process.argv[2];
        for (let iter = 0; iter < 5; iter += 1) {
          const store = new SqliteStore({ dbPath });
          try {
            store.withTransaction(() => {
              store.repos.eventsLog.append({
                event_type: 'mp.wal.loop',
                run_id: 'w_' + workerId,
                payload: { workerId, iter },
              });
            });
          } finally {
            store.close();
          }
        }
      `;

      const loopResults = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          execFileAsync(
            process.execPath,
            [
              '--disable-warning=ExperimentalWarning',
              '--input-type=module',
              '-e',
              loopWorker,
              String(idx),
              dbPath,
            ],
            { encoding: 'utf8' },
          ),
        ),
      );
      for (const res of loopResults) {
        assert.equal(res.stderr, '');
      }

      const verifyStore = new SqliteStore({ dbPath });
      try {
        const events = verifyStore.repos.eventsLog.listAfterSeq(0);
        assert.equal(events.length, 40, 'All 8 * 5 concurrent open/write/close events must persist');
        const seqIds = events.map((e) => e.seq_id);
        assert.equal(new Set(seqIds).size, 40);
        for (let i = 1; i < seqIds.length; i += 1) {
          assert.ok(seqIds[i]! > seqIds[i - 1]!, 'seq_id must be strictly monotonic');
        }
        if (isPosixPlatform()) {
          assert.equal(fs.lstatSync(dbPath).mode & 0o777, PRIVATE_FILE_MODE);
        }
      } finally {
        verifyStore.close();
      }

      if (isPosixPlatform()) {
        // 2. Pre-existing user-owned 0o000 state.sqlite recovers to 0o600 with existing data intact
        fs.chmodSync(dbPath, 0o000);
        assert.equal(fs.lstatSync(dbPath).mode & 0o777, 0o000);
        const recoveredStore = new SqliteStore({ dbPath });
        try {
          assert.equal(fs.lstatSync(dbPath).mode & 0o777, PRIVATE_FILE_MODE);
          assert.equal(recoveredStore.repos.eventsLog.listAfterSeq(0).length, 40);
        } finally {
          recoveredStore.close();
        }

        // 3. Under umask(0o000), newly created state.sqlite, -wal, and -shm all have exact mode 0o600
        const umaskDbPath = path.join(tmp, 'umask000.sqlite');
        const umaskWorker = `
          import fs from 'node:fs';
          import { SqliteStore } from ${JSON.stringify(DB_INDEX_URL)};
          process.umask(0o000);
          const dbPath = process.argv[1];
          const store = new SqliteStore({ dbPath });
          try {
            store.withTransaction(() => {
              store.repos.eventsLog.append({ event_type: 'umask.check', payload: { ok: true } });
            });
            const modes = {
              db: fs.lstatSync(dbPath).mode & 0o777,
              wal: fs.lstatSync(dbPath + '-wal').mode & 0o777,
              shm: fs.lstatSync(dbPath + '-shm').mode & 0o777,
            };
            process.stdout.write(JSON.stringify(modes));
          } finally {
            store.close();
          }
        `;
        const umaskRes = await execFileAsync(
          process.execPath,
          [
            '--disable-warning=ExperimentalWarning',
            '--input-type=module',
            '-e',
            umaskWorker,
            umaskDbPath,
          ],
          { encoding: 'utf8' },
        );
        assert.equal(umaskRes.stderr, '');
        const modes = JSON.parse(umaskRes.stdout) as { db: number; wal: number; shm: number };
        assert.equal(modes.db, PRIVATE_FILE_MODE);
        assert.equal(modes.wal, PRIVATE_FILE_MODE);
        assert.equal(modes.shm, PRIVATE_FILE_MODE);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F5-B regression: 8 parallel cold-starting processes converge cleanly on brand-new state.sqlite without migration TOCTOU', async () => {
    const tmp = makeTempDir('ad-f5-cold-');
    try {
      const dbPath = path.join(tmp, 'brand-new.sqlite');
      const goAt = Date.now() + 250;
      const coldWorker = `
        import { SqliteStore } from ${JSON.stringify(DB_INDEX_URL)};
        const workerId = Number(process.argv[1]);
        const dbPath = process.argv[2];
        const goAt = Number(process.argv[3]);
        const waitMs = goAt - Date.now();
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        const store = new SqliteStore({ dbPath });
        try {
          store.withTransaction(() => {
            store.repos.eventsLog.append({
              event_type: 'cold.start',
              run_id: 'cold_' + workerId,
              payload: { workerId },
            });
          });
        } finally {
          store.close();
        }
      `;

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          execFileAsync(
            process.execPath,
            [
              '--disable-warning=ExperimentalWarning',
              '--input-type=module',
              '-e',
              coldWorker,
              String(idx),
              dbPath,
              String(goAt),
            ],
            { encoding: 'utf8' },
          ),
        ),
      );
      for (const res of results) {
        assert.equal(res.stderr, '');
      }

      const verifyStore = new SqliteStore({ dbPath });
      try {
        assert.equal(verifyStore.listAppliedMigrations().length, DEFAULT_MIGRATIONS.length);
        const events = verifyStore.repos.eventsLog.listAfterSeq(0);
        assert.equal(events.length, 8);
        if (isPosixPlatform()) {
          assert.equal(fs.lstatSync(dbPath).mode & 0o777, PRIVATE_FILE_MODE);
        }
      } finally {
        verifyStore.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F5-C regression: rejects all 7 SQL three-valued logic (NULL -> UNKNOWN) CHECK bypasses and validates repository filters/args', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const now = new Date().toISOString();
      const ws = store.repos.workspaces.create({ id: 'ws_3vl', name: '3VL WS' });
      const agent = store.repos.rosterAgents.create({
        id: 'ag_3vl',
        displayName: 'Agent 3VL',
        adapterId: 'codex',
      });
      const planner = store.repos.channels.create({
        id: 'ch_3vl_planner',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Planner',
        plannerAgentId: agent.id,
      });

      // 1-4. channels (type='group') with NULL room_mode, max_auto_turns, auto_turns_remaining, is_paused_for_user
      const groupNullCases: Array<[string, string | null, number | null, number | null, number | null]> = [
        ['ch_null_mode', null, 5, 5, 0],
        ['ch_null_max', 'consensus', null, 5, 0],
        ['ch_null_rem', 'consensus', 5, null, 0],
        ['ch_null_paused', 'consensus', 5, 5, null],
      ];
      for (const [id, roomMode, maxTurns, remTurns, isPaused] of groupNullCases) {
        assert.throws(
          () =>
            store.run(
              `INSERT INTO channels (
                id, workspace_id, type, title, room_mode, max_auto_turns,
                auto_turns_remaining, is_paused_for_user, created_at, updated_at
              ) VALUES (?, ?, 'group', 'Bad Group', ?, ?, ?, ?, ?, ?)`,
              id,
              ws.id,
              roomMode,
              maxTurns,
              remTurns,
              isPaused,
              now,
              now,
            ),
          /CHECK constraint failed/i,
          `Expected CHECK constraint failure for ${id}`,
        );
      }

      // 5. execution_plans with baseline_mode = NULL and non-null dirty_snapshot_commit
      assert.throws(
        () =>
          store.run(
            `INSERT INTO execution_plans (
              id, workspace_id, planner_channel_id, planner_agent_id, title, summary,
              status, baseline_mode, dirty_snapshot_commit, created_at, updated_at
            ) VALUES ('ep_3vl_bad', ?, ?, ?, 'Bad Plan', 'Sum', 'draft', NULL, 'abc1234', ?, ?)`,
            ws.id,
            planner.id,
            agent.id,
            now,
            now,
          ),
        /CHECK constraint failed/i,
      );

      // 6-7. permission_requests with status='approved'/'denied' and decision = NULL
      for (const badStatus of ['approved', 'denied'] as const) {
        assert.throws(
          () =>
            store.run(
              `INSERT INTO permission_requests (
                id, run_id, session_id, adapter_id, tool_name, category, description,
                status, decision, created_at, resolved_at
              ) VALUES (?, 'run_3vl', 'sess_3vl', 'codex', 'bash', 'bash', 'desc', ?, NULL, ?, ?)`,
              `perm_3vl_${badStatus}`,
              badStatus,
              now,
              now,
            ),
          /CHECK constraint failed/i,
          `Expected CHECK constraint failure for permission_requests status=${badStatus} with decision=NULL`,
        );
      }

      // Polish #1: PermissionRequestsRepository.list({ sessionId }) filtering & SafeSessionIdSchema validation
      store.repos.permissionRequests.create({
        id: 'p_sess_a',
        runId: 'run_s',
        sessionId: 'sess_alpha',
        adapterId: 'codex',
        toolName: 'bash',
        category: 'bash',
        description: 'Run A',
      });
      store.repos.permissionRequests.create({
        id: 'p_sess_b',
        runId: 'run_s',
        sessionId: 'sess_beta',
        adapterId: 'codex',
        toolName: 'bash',
        category: 'bash',
        description: 'Run B',
      });
      const onlyBeta = store.repos.permissionRequests.list({ sessionId: 'sess_beta' });
      assert.deepEqual(
        onlyBeta.map((r) => r.id),
        ['p_sess_b'],
      );
      assert.throws(() => store.repos.permissionRequests.list({ sessionId: '-invalid-flag' }));

      // Polish #2: RosterAgentsRepository.list({ adapterId }) & ChannelMembersRepository.updateRole Zod validation
      assert.throws(() =>
        store.repos.rosterAgents.list({ adapterId: 'invalid-adapter' as never }),
      );
      store.repos.channelMembers.add({
        channelId: planner.id,
        rosterAgentId: agent.id,
        roleInRoom: 'lead',
      });
      assert.throws(() =>
        store.repos.channelMembers.updateRole(planner.id, agent.id, 123 as never),
      );

      // Polish #3: markStopping(id, { stopRequested: false }) keeps stopRequested=false for timeout windows
      const prTimeout = store.repos.processRuns.create({
        id: 'pr_timeout_flag',
        backend: 'process_group',
        command: ['echo', 'hi'],
        cwd: '/tmp',
        logPath: '/tmp/t.jsonl',
        stderrPath: '/tmp/t.err',
      });
      const stoppingForTimeout = store.repos.processRuns.markStopping(prTimeout.id, {
        stopRequested: false,
      });
      assert.equal(stoppingForTimeout?.status, 'stopping');
      assert.equal(stoppingForTimeout?.stopRequested, false);
    } finally {
      store.close();
    }
  });

  it('F5-E regression: rejects raw SQL INSERT with id = NULL on all 10 single-column TEXT PRIMARY KEY tables', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const now = new Date().toISOString();
      const ws = store.repos.workspaces.create({ id: 'ws_pk_null', name: 'PK Null WS' });
      const agent = store.repos.rosterAgents.create({
        id: 'ag_pk_null',
        displayName: 'PK Null Agent',
        adapterId: 'codex',
      });
      const planner = store.repos.channels.create({
        id: 'ch_pk_null_planner',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Planner',
        plannerAgentId: agent.id,
      });
      const group = store.repos.channels.create({
        id: 'ch_pk_null_group',
        workspaceId: ws.id,
        type: 'group',
        title: 'Group',
        roomMode: 'consensus',
        maxAutoTurns: 5,
        autoTurnsRemaining: 5,
        isPausedForUser: false,
      });
      const plan = store.repos.executionPlans.create({
        id: 'ep_pk_null',
        workspaceId: ws.id,
        plannerChannelId: planner.id,
        plannerAgentId: agent.id,
        title: 'Plan',
        summary: 'Summary',
      });
      const subtask = store.repos.subtasks.create({
        id: 'st_pk_null',
        planId: plan.id,
        title: 'Subtask',
        prompt: 'Do work',
        assigneeRosterId: agent.id,
      });

      const nullPkCases: Array<{ table: string; sql: string; params: Array<string | number | null> }> = [
        {
          table: 'process_runs',
          sql: `INSERT INTO process_runs (id, backend, status, command_json, cwd, log_path, stderr_path, started_at)
                VALUES (NULL, 'process_group', 'starting', '["echo"]', '/tmp', '/tmp/a.jsonl', '/tmp/a.err', ?)`,
          params: [now],
        },
        {
          table: 'workspaces',
          sql: `INSERT INTO workspaces (id, name, created_at, updated_at)
                VALUES (NULL, 'NullWS', ?, ?)`,
          params: [now, now],
        },
        {
          table: 'roster_agents',
          sql: `INSERT INTO roster_agents (id, display_name, adapter_id, created_at, updated_at)
                VALUES (NULL, 'NullAgent', 'codex', ?, ?)`,
          params: [now, now],
        },
        {
          table: 'skills_index',
          sql: `INSERT INTO skills_index (id, name, skill_md_path, source, created_at, updated_at)
                VALUES (NULL, 'null_skill', '/tmp/SKILL.md', 'user', ?, ?)`,
          params: [now, now],
        },
        {
          table: 'channels',
          sql: `INSERT INTO channels (id, workspace_id, type, title, created_at, updated_at)
                VALUES (NULL, ?, 'planner', 'NullPlanner', ?, ?)`,
          params: [ws.id, now, now],
        },
        {
          table: 'requirement_cards',
          sql: `INSERT INTO requirement_cards (id, workspace_id, source_group_room_id, title, background_goal, created_at, updated_at)
                VALUES (NULL, ?, ?, 'NullCard', 'Goal', ?, ?)`,
          params: [ws.id, group.id, now, now],
        },
        {
          table: 'execution_plans',
          sql: `INSERT INTO execution_plans (id, workspace_id, planner_channel_id, planner_agent_id, title, summary, status, created_at, updated_at)
                VALUES (NULL, ?, ?, ?, 'NullPlan', 'Sum', 'draft', ?, ?)`,
          params: [ws.id, planner.id, agent.id, now, now],
        },
        {
          table: 'subtasks',
          sql: `INSERT INTO subtasks (id, plan_id, title, prompt, assignee_roster_id, status, created_at, updated_at)
                VALUES (NULL, ?, 'NullSubtask', 'Prompt', ?, 'pending', ?, ?)`,
          params: [plan.id, agent.id, now, now],
        },
        {
          table: 'subtask_runs',
          sql: `INSERT INTO subtask_runs (id, subtask_id, attempt_number, adapter_id, status, started_at)
                VALUES (NULL, ?, 1, 'codex', 'running', ?)`,
          params: [subtask.id, now],
        },
        {
          table: 'permission_requests',
          sql: `INSERT INTO permission_requests (id, run_id, session_id, adapter_id, tool_name, category, description, created_at)
                VALUES (NULL, 'run_pk', 'sess_pk', 'codex', 'bash', 'bash', 'desc', ?)`,
          params: [now],
        },
      ];

      assert.equal(nullPkCases.length, 10);
      for (const testCase of nullPkCases) {
        assert.throws(
          () => store.run(testCase.sql, ...testCase.params),
          new RegExp(`NOT NULL constraint failed: ${testCase.table}\\.id`, 'i'),
          `Expected NOT NULL constraint failure on ${testCase.table}.id`,
        );
      }
    } finally {
      store.close();
    }
  });

  it(
    'F5-F regression: validates ${dbPath}-journal sidecar against FIFO deadlocks and live/dangling symlinks without unlinking them',
    { skip: !isPosixPlatform() ? 'mkfifo and unprivileged file symlinks require POSIX' : false },
    () => {
    const tmp = makeTempDir('ad-f5-journal-');
    try {
      // 1. Existing DELETE-mode DB + pre-planted FIFO (0600 and 0000) at ${dbPath}-journal rejects fast (< 500ms)
      for (const fifoMode of ['0600', '0000'] as const) {
        const dbPath = path.join(tmp, `delete-fifo-${fifoMode}.sqlite`);
        const raw = new DatabaseSync(dbPath);
        raw.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (x INT);');
        raw.close();

        const journalPath = `${dbPath}-journal`;
        execFileSync('mkfifo', ['-m', fifoMode, journalPath]);

        const t0 = Date.now();
        assert.throws(
          () => new SqliteStore({ dbPath, autoMigrate: false }),
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'NOT_A_REGULAR_FILE',
        );
        const elapsedMs = Date.now() - t0;
        assert.ok(
          elapsedMs < 500,
          `-journal FIFO (${fifoMode}) rejection must be immediate (took ${elapsedMs}ms)`,
        );
      }

      // 2. Live and dangling symlinks at ${dbPath}-journal on BOTH fresh DB and existing DELETE-mode DB
      const victimPath = path.join(tmp, 'victim.txt');
      fs.writeFileSync(victimPath, 'KEEP_ME', { mode: 0o600 });

      for (const dbKind of ['fresh', 'existing'] as const) {
        for (const symKind of ['live', 'dangling'] as const) {
          const dbPath = path.join(tmp, `journal-${dbKind}-${symKind}.sqlite`);
          if (dbKind === 'existing') {
            const raw = new DatabaseSync(dbPath);
            raw.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (x INT);');
            raw.close();
          }

          const journalPath = `${dbPath}-journal`;
          const target = symKind === 'live' ? victimPath : path.join(tmp, `missing-${dbKind}.txt`);
          fs.symlinkSync(target, journalPath);

          assert.throws(
            () => new SqliteStore({ dbPath, autoMigrate: false }),
            (err: unknown) =>
              err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
            `Expected SYMLINK_REJECTED for ${dbKind} DB with ${symKind} -journal symlink`,
          );
          assert.equal(
            fs.lstatSync(journalPath).isSymbolicLink(),
            true,
            `-journal symlink must NOT be unlinked (${dbKind}/${symKind})`,
          );
          assert.equal(fs.readFileSync(victimPath, 'utf8'), 'KEEP_ME');
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('0003_v4_unified_workbench: upgrades v2 DB with backfills and runs idempotently', () => {
    const tmp = makeTempDir('ad-v4-mig-');
    try {
      const dbPath = path.join(tmp, 'v2-to-v3.sqlite');
      const v2Store = new SqliteStore({
        dbPath,
        migrations: [V1_INITIAL_SCHEMA_MIGRATION, V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION],
      });
      const now = new Date().toISOString();
      try {
        assert.equal(v2Store.listAppliedMigrations().length, 2);
        // Seed v2 workspaces (one repo-bound, one repo-less) and v2 roster_agents (including preset_main_planner)
        v2Store.run(
          `INSERT INTO workspaces (id, name, repo_path, default_branch, created_at, updated_at)
           VALUES ('ws_git', 'Git WS', '/tmp/git-ws', 'main', ?, ?)`,
          now,
          now,
        );
        v2Store.run(
          `INSERT INTO workspaces (id, name, repo_path, created_at, updated_at)
           VALUES ('ws_virtual', 'Virtual WS', NULL, ?, ?)`,
          now,
          now,
        );
        v2Store.run(
          `INSERT INTO roster_agents (id, display_name, adapter_id, is_builtin_preset, created_at, updated_at)
           VALUES ('preset_main_planner', 'Main Planner', 'claude-code', 1, ?, ?)`,
          now,
          now,
        );
        v2Store.run(
          `INSERT INTO roster_agents (id, display_name, adapter_id, is_builtin_preset, created_at, updated_at)
           VALUES ('preset_backend_executor', 'Backend Executor', 'codex', 1, ?, ?)`,
          now,
          now,
        );
        v2Store.run(
          `INSERT INTO process_runs (id, backend, status, command_json, cwd, log_path, stderr_path, started_at)
           VALUES ('pr_legacy', 'process_group', 'completed', '["node","-v"]', '/tmp', '/tmp/a.jsonl', '/tmp/a.err', ?)`,
          now,
        );
      } finally {
        v2Store.close();
      }

      // Upgrade to v3
      const v1ToV3Migrations = [
        V1_INITIAL_SCHEMA_MIGRATION,
        V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
        V3_UNIFIED_WORKBENCH_MIGRATION,
      ] as const;
      const v3Store = new SqliteStore({ dbPath, migrations: v1ToV3Migrations });
      try {
        const applied = v3Store.listAppliedMigrations();
        assert.equal(applied.length, 3);
        assert.equal(applied[2]?.version, 3);
        assert.equal(applied[2]?.name, V3_UNIFIED_WORKBENCH_MIGRATION.name);

        // Idempotent re-run returns []
        assert.deepEqual(v3Store.runMigrations(v1ToV3Migrations), []);

        // Backfills verified
        const wsGit = v3Store.repos.workspaces.findById('ws_git');
        assert.equal(wsGit?.kind, 'git');
        assert.deepEqual(wsGit?.worktreeInclude, []);

        const wsVirtual = v3Store.repos.workspaces.findById('ws_virtual');
        assert.equal(wsVirtual?.kind, 'virtual');

        const planner = v3Store.repos.rosterAgents.findById('preset_main_planner');
        assert.equal(planner?.canDelegate, true);
        assert.equal(planner?.monogram, 'MP');
        assert.equal(planner?.domain, 'engineering');
        assert.equal(planner?.reasoningEffort, null);

        const backend = v3Store.repos.rosterAgents.findById('preset_backend_executor');
        assert.equal(backend?.canDelegate, false);
        assert.equal(backend?.monogram, null);

        // Legacy process_runs row preserves exact 17-key shape (contextReceipt omitted when NULL)
        const legacyRun = v3Store.repos.processRuns.findById('pr_legacy');
        assert.ok(legacyRun !== null);
        assert.equal('contextReceipt' in legacyRun, false);
        assert.equal(Object.keys(legacyRun).length, 17);
      } finally {
        v3Store.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('NativeSessionsIndexRepository: supports Chinese FTS5 trigram search (>=3 chars), LIKE fallback (1..2 chars), and transactional FTS sync on update/delete', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const s1 = store.repos.nativeSessions.upsert({
        id: 'ns_1',
        source: 'claude-code',
        nativeSessionId: 'cc_001',
        title: '重构任务编排引擎',
        cwd: 'D:\\project\\agent-delegate',
        projectName: 'agent-delegate',
        branch: 'feat/v4',
        model: 'claude-sonnet-4-5',
        turnCount: 8,
        endReason: 'completed',
        supportsNativeResume: true,
        transcriptExcerpt: '修复了 Windows 进程树清理与上下文回执逻辑，保留 100% 兼容性',
        filePath: 'C:\\Users\\demo\\.claude\\projects\\p1\\cc_001.jsonl',
        fileMtimeMs: 1700000002000,
      });
      const s2 = store.repos.nativeSessions.upsert({
        id: 'ns_2',
        source: 'codex',
        nativeSessionId: 'cx_002',
        title: '实现资产同步中心',
        cwd: 'D:\\docs\\quarterly-report',
        projectName: 'quarterly-report',
        turnCount: 3,
        endReason: 'interrupted',
        supportsNativeResume: false,
        resumeDisabledReason: 'Corrupt rollout tail',
        transcriptExcerpt: '采用无损 AST 补丁与 30 份滚动备份策略，避免 50%_100% 误匹配',
        filePath: 'C:\\Users\\demo\\.codex\\sessions\\cx_002.jsonl',
        fileMtimeMs: 1700000001000,
      });
      assert.equal(s1.id, 'ns_1');
      assert.equal(s2.id, 'ns_2');

      // Empty query returns []
      assert.deepEqual(store.repos.nativeSessions.searchFts('   '), []);

      // >=3 Chinese characters via FTS5 trigram across title and transcript_excerpt
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('任务编').map((r) => r.id),
        ['ns_1'],
      );
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('上下文回执').map((r) => r.id),
        ['ns_1'],
      );
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('资产同步').map((r) => r.id),
        ['ns_2'],
      );

      // >=3 ASCII / path substring via FTS5 trigram
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('quarterly').map((r) => r.id),
        ['ns_2'],
      );
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('agent-delegate').map((r) => r.id),
        ['ns_1'],
      );

      // 1..2 characters via escaped LIKE fallback
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('回执').map((r) => r.id),
        ['ns_1'],
      );
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('树').map((r) => r.id),
        ['ns_1'],
      );
      // LIKE metacharacters '%' and '_' must be escaped literally
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('%_').map((r) => r.id),
        ['ns_2'],
      );
      assert.deepEqual(store.repos.nativeSessions.searchFts('%%'), []);

      // Update sync: old title/excerpt removed from FTS, new title/excerpt indexed
      store.repos.nativeSessions.upsert({
        id: 'ns_1_ignored_conflict_id',
        source: 'claude-code',
        nativeSessionId: 'cc_001',
        title: '全新桌面端托盘调度',
        cwd: 'D:\\project\\agent-delegate',
        transcriptExcerpt: '迁移到 Tauri 桌面壳与进程回收',
        filePath: 'C:\\Users\\demo\\.claude\\projects\\p1\\cc_001.jsonl',
        fileMtimeMs: 1700000003000,
      });
      assert.deepEqual(store.repos.nativeSessions.searchFts('任务编'), []);
      assert.deepEqual(
        store.repos.nativeSessions.searchFts('托盘调度').map((r) => r.id),
        ['ns_1'],
      );

      // Delete sync: removes from both native_sessions_index and native_sessions_fts
      assert.equal(store.repos.nativeSessions.delete('ns_1'), true);
      assert.deepEqual(store.repos.nativeSessions.searchFts('托盘调度'), []);
      assert.equal(store.repos.nativeSessions.deleteBySourceAndNativeId('codex', 'cx_002'), true);
      assert.deepEqual(store.repos.nativeSessions.searchFts('资产同步'), []);
      assert.equal(store.repos.nativeSessions.list().length, 0);
    } finally {
      store.close();
    }
  });

  it('NativeSessionsIndexRepository.searchFts: rejects or strips NUL bytes and handles FTS5 operators safely without crashing', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.repos.nativeSessions.upsert({
        id: 'ns_nul_1',
        source: 'claude-code',
        nativeSessionId: 'cc_nul_1',
        title: '中文-检索"测试*用例',
        cwd: 'D:\\project\\agent-delegate',
        transcriptExcerpt: '包含 foo-bar 与 中文检索 的摘要',
        filePath: 'C:\\Users\\demo\\.claude\\projects\\p1\\cc_nul_1.jsonl',
        fileMtimeMs: 1700000001000,
      });

      // FTS5 special characters/operators >= 3 chars must never throw FTS5 syntax errors.
      for (const q of ['---', '"""', '***', 'a"b', 'AND OR NOT', 'NEAR(a b)', 'title:test', '中文-检索']) {
        assert.doesNotThrow(() => store.repos.nativeSessions.searchFts(q));
      }

      // Regression: NUL bytes (\0) in >= 3-char queries previously truncated the C FTS5 phrase string
      // and crashed SQLite with `ERR_SQLITE_ERROR: unterminated string`.
      for (const nulQuery of ['x\0y', '\0abc', 'abc\0', '中文\0检索']) {
        const res = store.repos.nativeSessions.searchFts(nulQuery);
        assert.ok(Array.isArray(res));
      }
    } finally {
      store.close();
    }
  });

  it('exercises full CRUD across all 6 new v4 repository modules and ProcessRun.contextReceipt', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_v4',
        name: 'Office Folder',
        kind: 'folder',
        repoPath: 'D:\\Docs\\Project',
        worktreeInclude: ['.env.local', 'node_modules/.cache'],
      });
      assert.equal(ws.kind, 'folder');
      assert.deepEqual(ws.worktreeInclude, ['.env.local', 'node_modules/.cache']);

      const agent = store.repos.rosterAgents.create({
        id: 'ag_v4',
        displayName: 'Architect',
        monogram: 'AR',
        domain: 'engineering',
        canDelegate: false,
        adapterId: 'codex',
        reasoningEffort: 'high',
      });
      assert.equal(agent.monogram, 'AR');
      assert.equal(agent.reasoningEffort, 'high');

      const ch = store.repos.channels.create({
        id: 'ch_v4',
        workspaceId: ws.id,
        type: 'group',
        title: 'RFC Room',
        pinned: true,
        isolationMode: 'local',
        rfcRule: 'audit',
        defaultRoleId: agent.id,
        sessionModelOverride: 'gpt-5',
        sessionEffortOverride: 'xhigh',
        autoApprovePlans: true,
      });
      assert.equal(ch.pinned, true);
      assert.equal(ch.isolationMode, 'local');
      assert.equal(ch.rfcRule, 'audit');
      assert.equal(ch.autoApprovePlans, true);

      const member = store.repos.channelMembers.add({
        channelId: ch.id,
        rosterAgentId: agent.id,
        roleInRoom: 'auditor',
        stanceRole: 'security_skeptic',
      });
      assert.equal(member.stanceRole, 'security_skeptic');
      assert.equal(
        store.repos.channelMembers.updateStanceRole(ch.id, agent.id, 'pragmatist')?.stanceRole,
        'pragmatist',
      );

      // ProcessRun without receipt -> exact 17 keys; with receipt -> round-trips cleanly
      const prPlain = store.repos.processRuns.create({
        id: 'pr_plain',
        backend: 'process_group',
        command: ['node', '-v'],
        cwd: 'D:\\Docs\\Project',
        logPath: 'D:\\state\\logs\\pr_plain\\agent.jsonl',
        stderrPath: 'D:\\state\\logs\\pr_plain\\stderr.log',
      });
      assert.equal('contextReceipt' in prPlain, false);
      assert.equal(Object.keys(prPlain).length, 17);

      const now = new Date().toISOString();
      const updatedReceiptRun = store.repos.processRuns.updateContextReceipt(prPlain.id, {
        runId: prPlain.id,
        workspaceId: ws.id,
        channelId: ch.id,
        roleId: agent.id,
        adapterId: 'codex',
        model: 'gpt-5',
        effort: 'high',
        isolationMode: 'local',
        overlayDir: 'D:\\state\\sessions\\s1',
        claudeConfigDir: null,
        scenarioProfileId: null,
        memoryBlocks: [
          {
            blockId: 'mem_1',
            name: 'rules',
            title: 'Rules',
            bytes: 128,
            status: 'injected',
          },
        ],
        skills: [{ skillId: 'sk_1', name: 'tdd', status: 'mounted', verifiedAt: null }],
        mcps: [
          {
            mcpServerId: 'mcp_1',
            name: 'github',
            enabledTools: ['get_issue'],
            status: 'verified_used',
            verifiedAt: now,
          },
        ],
        worktreePath: null,
        snapshotId: null,
        generatedAt: now,
        updatedAt: now,
      });
      assert.equal(updatedReceiptRun?.contextReceipt?.memoryBlocks[0]?.bytes, 128);
      assert.equal(updatedReceiptRun?.contextReceipt?.mcps[0]?.status, 'verified_used');

      // 1. TurnFsSnapshotsRepository
      const turnSnap = store.repos.turnSnapshots.create({
        id: 'tsnap_1',
        workspaceId: ws.id,
        channelId: ch.id,
        runId: prPlain.id,
        roleCode: 'AR',
        kind: 'folder_snapshot',
        backupDir: 'D:\\state\\folder-snapshots\\tsnap_1',
        baselineManifestJson: '[{"path":"a.md","sha256":"abc"}]',
        changedFilesJson: '["a.md"]',
      });
      assert.equal(store.repos.turnSnapshots.listByWorkspace(ws.id).length, 1);
      assert.equal(store.repos.turnSnapshots.listByRun(prPlain.id).length, 1);
      assert.ok(store.repos.turnSnapshots.markRolledBack(turnSnap.id)?.rolledBackAt !== null);

      // 2. WorktreeSnapshotsRepository (LRU order)
      const wt1 = store.repos.worktreeSnapshots.create({
        id: 'wt_1',
        workspaceId: ws.id,
        channelId: ch.id,
        worktreePath: 'D:\\state\\worktrees\\wt_1',
        baseCommit: 'aaaa1111',
        lastUsedAt: '2026-12-01T00:00:00.000Z',
      });
      const wt2 = store.repos.worktreeSnapshots.create({
        id: 'wt_2',
        workspaceId: ws.id,
        channelId: ch.id,
        worktreePath: 'D:\\state\\worktrees\\wt_2',
        baseCommit: 'bbbb2222',
        lastUsedAt: '2026-12-02T00:00:00.000Z',
      });
      assert.deepEqual(
        store.repos.worktreeSnapshots.listActiveLru(ws.id).map((w) => w.id),
        [wt1.id, wt2.id],
      );
      store.repos.worktreeSnapshots.touchLastUsed(wt1.id, '2026-12-03T00:00:00.000Z');
      assert.deepEqual(
        store.repos.worktreeSnapshots.listActiveLru(ws.id).map((w) => w.id),
        [wt2.id, wt1.id],
      );
      assert.equal(store.repos.worktreeSnapshots.countActive(ws.id), 2);
      assert.equal(
        store.repos.worktreeSnapshots.update(wt2.id, { state: 'pruned' })?.state,
        'pruned',
      );
      assert.equal(store.repos.worktreeSnapshots.countActive(ws.id), 1);

      // 3. DiffReviewMarksRepository (upsert by composite key)
      const mark1 = store.repos.diffMarks.upsert({
        id: 'dm_1',
        workspaceId: ws.id,
        diffScope: 'role:AR',
        filePath: 'src/index.ts',
        hunkKey: 'h1',
        decision: 'kept',
      });
      const markUpdated = store.repos.diffMarks.upsert({
        id: 'dm_new_ignored',
        workspaceId: ws.id,
        diffScope: 'role:AR',
        filePath: 'src/index.ts',
        hunkKey: 'h1',
        decision: 'reverted',
        undoPayloadJson: '{"patch":"..."}',
      });
      assert.equal(markUpdated.id, mark1.id);
      assert.equal(markUpdated.decision, 'reverted');
      assert.equal(store.repos.diffMarks.listByScope(ws.id, 'role:AR').length, 1);
      assert.equal(store.repos.diffMarks.clearScope(ws.id, 'role:AR'), 1);

      // 4. Assets repositories (MCP, Memory, SyncLedger, SyncSettings)
      const mcp = store.repos.assetsMcpServers.create({
        id: 'mcp_srv_1',
        name: 'filesystem',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        envKeys: ['FS_ROOT'],
        lifecycle: 'session_scoped',
      });
      assert.equal(store.repos.assetsMcpServers.findByName('filesystem')?.id, mcp.id);
      assert.equal(
        store.repos.assetsMcpServers.update(mcp.id, { enabled: false })?.enabled,
        false,
      );

      const mem = store.repos.assetsMemoryBlocks.create({
        id: 'mem_blk_1',
        name: 'win32-rules',
        title: 'Windows Rules',
        scope: 'workspace',
        targetId: ws.id,
        contentMd: '# Rules\nUse PowerShell.',
        priority: 10,
      });
      assert.equal(
        store.repos.assetsMemoryBlocks.list({ scope: 'workspace', targetId: ws.id }).length,
        1,
      );
      assert.equal(store.repos.assetsMemoryBlocks.update(mem.id, { priority: 5 })?.priority, 5);

      const syncRec = store.repos.assetSyncLedger.upsert({
        id: 'sync_1',
        assetKind: 'memory_block',
        assetId: mem.id,
        targetCli: 'claude-code',
        targetPath: 'C:\\Users\\demo\\.claude\\CLAUDE.md',
        syncMode: 'auto_copy',
        status: 'synced',
        lastSyncedSha256: 'deadbeef',
      });
      assert.equal(syncRec.status, 'synced');
      assert.equal(
        store.repos.assetSyncLedger.upsert({
          id: 'sync_2_ignored',
          assetKind: 'memory_block',
          assetId: mem.id,
          targetCli: 'claude-code',
          targetPath: 'C:\\Users\\demo\\.claude\\CLAUDE.md',
          status: 'drifted',
          lastSyncedSha256: 'cafebabe',
        }).id,
        syncRec.id,
      );
      assert.equal(store.repos.assetSyncLedger.list({ status: 'drifted' }).length, 1);

      const syncSettings = store.repos.assetSyncSettings.upsert({
        targetCli: 'codex',
        autoSyncSkills: true,
        autoSyncMcp: true,
        autoSyncMemory: false,
      });
      assert.equal(syncSettings.autoSyncSkills, true);
      assert.equal(store.repos.assetSyncSettings.get('codex')?.autoSyncMcp, true);

      // 5. ScenarioProfilesRepository
      const scenario = store.repos.scenarioProfiles.create({
        id: 'sc_1',
        name: 'Fullstack PR Review',
        description: 'Code review preset',
        workspaceId: ws.id,
        preferredDomain: 'engineering',
        defaultRoleId: agent.id,
        memoryBlockIds: [mem.id],
        mcpMounts: [{ mcpServerId: mcp.id, name: 'filesystem', enabledTools: ['read_file'] }],
        roleSkillGrants: [{ roleId: 'ALL', skillIds: ['sk_1'] }],
        isolationMode: 'worktree',
        effortOverride: 'high',
        isBuiltin: true,
      });
      assert.equal(
        store.repos.scenarioProfiles.list({ workspaceId: ws.id, isBuiltin: true }).length,
        1,
      );
      assert.equal(
        store.repos.scenarioProfiles.update(scenario.id, { autoApprovePlans: true })
          ?.autoApprovePlans,
        true,
      );

      // Clean deletes
      assert.equal(store.repos.scenarioProfiles.delete(scenario.id), true);
      assert.equal(store.repos.assetSyncSettings.delete('codex'), true);
      assert.equal(store.repos.assetSyncLedger.delete(syncRec.id), true);
      assert.equal(store.repos.assetsMemoryBlocks.delete(mem.id), true);
      assert.equal(store.repos.assetsMcpServers.delete(mcp.id), true);
      assert.equal(store.repos.worktreeSnapshots.delete(wt1.id), true);
      assert.equal(store.repos.worktreeSnapshots.delete(wt2.id), true);
      assert.equal(store.repos.turnSnapshots.delete(turnSnap.id), true);
      assert.equal(store.repos.processRuns.delete(prPlain.id), true);
      assert.equal(store.repos.workspaces.delete(ws.id), true);
      assert.equal(store.repos.rosterAgents.delete(agent.id), true);
    } finally {
      store.close();
    }
  });

  it('Migration v4 upgrades v3->v4 idempotently, adds execution_plans.previous_plan_id, and supports ChannelQueueRepository', () => {
    const tmp = makeTempDir('ad-v4-mig-');
    try {
      const dbPath = path.join(tmp, 'v4-upgrade.sqlite');
      const v1ToV3 = [
        V1_INITIAL_SCHEMA_MIGRATION,
        V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
        V3_UNIFIED_WORKBENCH_MIGRATION,
      ] as const;

      const v3Store = new SqliteStore({ dbPath, migrations: v1ToV3 });
      try {
        assert.equal(v3Store.listAppliedMigrations().length, 3);
        v3Store.repos.workspaces.create({
          id: 'ws_v4',
          name: 'V4 WS',
          kind: 'virtual',
        });
        v3Store.repos.rosterAgents.create({
          id: 'ag_v4',
          displayName: 'Planner V4',
          adapterId: 'claude-code',
          canDelegate: true,
        });
        v3Store.repos.channels.create({
          id: 'ch_v4',
          workspaceId: 'ws_v4',
          type: 'planner',
          title: 'V4 Channel',
          plannerAgentId: 'ag_v4',
        });
        v3Store.run(
          `INSERT INTO execution_plans (
            id, workspace_id, planner_channel_id, planner_agent_id, title, summary, status, created_at, updated_at
          ) VALUES ('plan_prev', 'ws_v4', 'ch_v4', 'ag_v4', 'Initial Plan', 'Summary 1', 'cancelled', ?, ?)`,
          '2026-12-06T00:00:00.000Z',
          '2026-12-06T00:00:00.000Z',
        );
      } finally {
        v3Store.close();
      }

      // Upgrade v3 -> v4 using DEFAULT_MIGRATIONS
      const v4Store = new SqliteStore({ dbPath });
      try {
        const applied = v4Store.listAppliedMigrations();
        assert.equal(applied.length, DEFAULT_MIGRATIONS.length);
        assert.equal(applied[3]?.version, 4);
        assert.equal(applied[3]?.name, V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION.name);

        // Idempotent re-run returns []
        assert.deepEqual(v4Store.runMigrations(DEFAULT_MIGRATIONS), []);

        // Verify idx_channel_turn_queue_channel_seq exists
        const idx = v4Store.queryOne<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_channel_turn_queue_channel_seq'",
        );
        assert.equal(idx?.name, 'idx_channel_turn_queue_channel_seq');

        // Verify execution_plans.previous_plan_id column + ON DELETE SET NULL FK
        const cols = v4Store.queryAll<{ name: string }>('PRAGMA table_info(execution_plans)');
        assert.equal(cols.some((c) => c.name === 'previous_plan_id'), true);
        v4Store.run(
          `INSERT INTO execution_plans (
            id, workspace_id, planner_channel_id, planner_agent_id, title, summary, status, previous_plan_id, created_at, updated_at
          ) VALUES ('plan_next', 'ws_v4', 'ch_v4', 'ag_v4', 'Next Plan', 'Summary 2', 'awaiting_approval', 'plan_prev', ?, ?)`,
          '2026-12-06T00:00:00.000Z',
          '2026-12-06T00:00:00.000Z',
        );
        v4Store.repos.executionPlans.delete('plan_prev');
        const nextRow = v4Store.queryOne<{ previous_plan_id: string | null }>(
          'SELECT previous_plan_id FROM execution_plans WHERE id = ?',
          'plan_next',
        );
        assert.equal(nextRow?.previous_plan_id, null);

        // Verify ChannelQueueRepository atomic enqueue, monotonic seq, claimNextQueued, requeue, clear
        const q1 = v4Store.repos.channelQueue.enqueue({
          queueItemId: 'q_1',
          workspaceId: 'ws_v4',
          channelId: 'ch_v4',
          content: 'Turn 1',
          roleId: 'ag_v4',
          mentionedAgentIds: ['ag_v4'],
          mentionedSkillIds: ['sk_1'],
          modelOverride: 'claude-sonnet-4-5',
          effortOverride: 'high',
          createdAt: '2026-12-06T00:00:01.000Z',
        });
        const q2 = v4Store.repos.channelQueue.enqueue({
          queueItemId: 'q_2',
          workspaceId: 'ws_v4',
          channelId: 'ch_v4',
          content: 'Turn 2',
          createdAt: '2026-12-06T00:00:02.000Z',
        });
        assert.equal(q1.seq, 1);
        assert.equal(q1.status, 'queued');
        assert.equal(q2.seq, 2);
        assert.equal(v4Store.repos.channelQueue.peekNextQueued('ch_v4')?.queueItemId, 'q_1');

        // Reject invalid status via CHECK constraint
        assert.throws(() => {
          v4Store.run(
            `INSERT INTO channel_turn_queue (queue_item_id, workspace_id, channel_id, seq, payload_json, status, created_at)
             VALUES ('q_bad', 'ws_v4', 'ch_v4', 99, '{"content":"x"}', 'bogus', '2026-12-06T00:00:00.000Z')`,
          );
        });

        const claimed = v4Store.repos.channelQueue.claimNextQueued('ch_v4', {
          afterMessageId: 5,
          dispatchStartedAt: '2026-12-06T00:00:03.000Z',
        });
        assert.equal(claimed?.queueItemId, 'q_1');
        assert.equal(claimed?.status, 'dispatching');
        assert.equal(claimed?.afterMessageId, 5);
        assert.equal(v4Store.repos.channelQueue.peekNextQueued('ch_v4')?.queueItemId, 'q_2');

        const requeued = v4Store.repos.channelQueue.requeueDispatching('q_1');
        assert.equal(requeued?.status, 'queued');
        assert.equal(requeued?.seq, 1);
        assert.equal(v4Store.repos.channelQueue.peekNextQueued('ch_v4')?.queueItemId, 'q_1');

        assert.equal(v4Store.repos.channelQueue.markCompleted('q_1'), true);
        assert.equal(v4Store.repos.channelQueue.listByChannel('ch_v4').length, 1);
      } finally {
        v4Store.close();
      }

      // Reopen on same dbPath is idempotent and preserves remaining 'queued' row q_2
      const reopened = new SqliteStore({ dbPath });
      try {
        assert.equal(reopened.listAppliedMigrations().length, DEFAULT_MIGRATIONS.length);
        const remaining = reopened.repos.channelQueue.listByChannel('ch_v4');
        assert.deepEqual(
          remaining.map((r) => ({ id: r.queueItemId, seq: r.seq, content: r.content })),
          [{ id: 'q_2', seq: 2, content: 'Turn 2' }],
        );
        assert.equal(reopened.repos.channelQueue.clearChannel('ch_v4'), 1);
        assert.equal(reopened.repos.channelQueue.listByChannel('ch_v4').length, 0);

        // Cascade delete when channel is deleted
        reopened.repos.channelQueue.enqueue({
          queueItemId: 'q_3',
          workspaceId: 'ws_v4',
          channelId: 'ch_v4',
          content: 'Turn 3',
        });
        reopened.repos.channels.delete('ch_v4');
        assert.equal(reopened.repos.channelQueue.listAll().length, 0);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Migration v5 (AD-31 A01): upgrades v4->v5 idempotently, defaults skills_index.enabled=1, and persists enabled toggle on reopen', () => {
    const tmp = makeTempDir('ad-v5-mig-');
    try {
      const dbPath = path.join(tmp, 'v5-upgrade.sqlite');
      const v1ToV4 = [
        V1_INITIAL_SCHEMA_MIGRATION,
        V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
        V3_UNIFIED_WORKBENCH_MIGRATION,
        V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION,
      ] as const;

      const v4Store = new SqliteStore({ dbPath, migrations: v1ToV4 });
      try {
        assert.equal(v4Store.listAppliedMigrations().length, 4);
        v4Store.run(
          `INSERT INTO skills_index (
            id, name, description, skill_md_path, source, origin_path, has_templates, created_at, updated_at
          ) VALUES ('sk_legacy', 'legacy-skill', 'Legacy', '/tmp/skills/legacy/SKILL.md', 'user', NULL, 0, ?, ?)`,
          '2026-12-06T00:00:00.000Z',
          '2026-12-06T00:00:00.000Z',
        );
      } finally {
        v4Store.close();
      }

      const v5Store = new SqliteStore({ dbPath });
      try {
        const applied = v5Store.listAppliedMigrations();
        assert.equal(applied.length, DEFAULT_MIGRATIONS.length);
        assert.equal(applied[4]?.version, 5);
        assert.equal(applied[4]?.name, V5_SKILLS_ENABLED_MIGRATION.name);

        // Idempotent re-run returns []
        assert.deepEqual(v5Store.runMigrations(DEFAULT_MIGRATIONS), []);

        const cols = v5Store.queryAll<{ name: string }>('PRAGMA table_info(skills_index)');
        assert.equal(cols.some((c) => c.name === 'enabled'), true);

        const legacySkill = v5Store.repos.skillsIndex.findById('sk_legacy');
        assert.equal(legacySkill?.enabled, true);

        const updated = v5Store.repos.skillsIndex.update('sk_legacy', { enabled: false });
        assert.equal(updated?.enabled, false);

        const createdDisabled = v5Store.repos.skillsIndex.create({
          id: 'sk_disabled',
          name: 'disabled-skill',
          skillMdPath: '/tmp/skills/disabled/SKILL.md',
          source: 'user',
          enabled: false,
        });
        assert.equal(createdDisabled.enabled, false);
      } finally {
        v5Store.close();
      }

      const reopened = new SqliteStore({ dbPath });
      try {
        assert.equal(reopened.listAppliedMigrations().length, DEFAULT_MIGRATIONS.length);
        assert.equal(reopened.repos.skillsIndex.findById('sk_legacy')?.enabled, false);
        assert.equal(reopened.repos.skillsIndex.findById('sk_disabled')?.enabled, false);
        assert.equal(reopened.repos.skillsIndex.update('sk_legacy', { enabled: true })?.enabled, true);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
