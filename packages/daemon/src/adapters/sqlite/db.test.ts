import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { EventEnvelopeSchema } from '@agent-delegate/contracts';
import {
  PRIVATE_FILE_MODE,
  isPosixPlatform,
  StateRootSecurityError,
} from '../../config/fs-security.js';
import {
  DEFAULT_MIGRATIONS,
  MigrationChecksumMismatchError,
  RETIRED_ASSET_HUB_ARCHIVE_TABLE,
  SqliteStore,
  V1_INITIAL_SCHEMA_MIGRATION,
  V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
  V3_UNIFIED_WORKBENCH_MIGRATION,
  V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION,
  V5_SKILLS_ENABLED_MIGRATION,
  V6_OPENMAUS_CHANNEL_DEFAULTS_MIGRATION,
  V13_ANTIGRAVITY_ADAPTER_MIGRATION,
  V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION,
} from './index.js';

const execFileAsync = promisify(execFile);
const DB_INDEX_URL = new URL('./index.js', import.meta.url).href;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeTempDirSync(dir: string): void {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 14) {
        Atomics.wait(sab, 0, 0, 60);
        continue;
      }
      throw err;
    }
  }
}

const EXPECTED_TABLES = [
  'channel_members',
  'channel_turn_queue',
  'channels',
  'delegation_steps',
  'diff_review_marks',
  'events_log',
  'execution_plans',
  'messages',
  'permission_requests',
  'plan_hunk_decisions',
  'process_runs',
  'prototype_tournaments',
  'requirement_cards',
  'room_agent_sessions',
  'roster_agents',
  'scenario_profiles',
  'schema_migrations',
  'skills_index',
  'subtask_runs',
  'subtasks',
  'task_routing_group_revisions',
  'task_routing_groups',
  'turn_fs_snapshots',
  'workspace_deliberate_decisions',
  'workspace_lessons',
  'workspace_skill_telemetry',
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

        // Verify exact 24 live tables exist (1 v16 delegation_steps + 14 v0.1 + schema_migrations + 4 retained v3 + 1 v4 + 1 v8 plan_hunk_decisions + 2 v12 task_routing_groups/task_routing_group_revisions; 6 retired ADR 0012 tables + 5 FTS5 shadow tables dropped in v14)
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
          (err: unknown) =>
            err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED',
        );
      }
    } finally {
      removeTempDirSync(tmp);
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
      const v1Only = new SqliteStore({
        dbPath: upgradeDbPath,
        migrations: [V1_INITIAL_SCHEMA_MIGRATION],
      });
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
      removeTempDirSync(tmp);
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
      const plan = store.repos.executionPlans.create({
        id: 'plan_1',
        workspaceId: ws.id,
        plannerChannelId: plannerCh.id,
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

      // Failed transaction rolls back cleanly so subsequent transactions succeed
      assert.throws(() => {
        store.withTransaction(() => {
          store.repos.rosterAgents.delete(agent.id);
        });
      });
      assert.ok(store.repos.channels.findById(plannerCh.id) !== null);
      const afterDeferredRollback = store.withTransaction(() =>
        store.repos.eventsLog.append({ event_type: 'tx.recovered', payload: { ok: true } }),
      );
      assert.equal(afterDeferredRollback.seq_id, 1);

      // Deleting the ENTIRE workspace cascades cleanly across channels + plans + subtasks + subtask_runs + permissions!
      assert.equal(store.repos.workspaces.delete(ws.id), true);
      assert.equal(store.repos.channels.findById(plannerCh.id), null);
      assert.equal(store.repos.channels.findById(groupCh.id), null);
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
      assert.equal(store.repos.rosterAgents.update(agent.id, { enabled: false })?.enabled, false);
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
      assert.equal(store.repos.channels.update(chGroup.id, { title: 'G1 Renamed' })?.type, 'group');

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

      // 9. execution_plans
      const plan = store.repos.executionPlans.create({
        id: 'ep_1',
        workspaceId: ws.id,
        plannerChannelId: chPlanner.id,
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
        assert.equal(
          events.length,
          40,
          'All 8 * 5 concurrent open/write/close events must persist',
        );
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
      removeTempDirSync(tmp);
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
      removeTempDirSync(tmp);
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
      const groupNullCases: Array<
        [string, string | null, number | null, number | null, number | null]
      > = [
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
      assert.throws(() => store.repos.rosterAgents.list({ adapterId: 'invalid-adapter' as never }));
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

      const nullPkCases: Array<{
        table: string;
        sql: string;
        params: Array<string | number | null>;
      }> = [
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
            const target =
              symKind === 'live' ? victimPath : path.join(tmp, `missing-${dbKind}.txt`);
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
        removeTempDirSync(tmp);
      }
    },
  );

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
      removeTempDirSync(tmp);
    }
  });

  it('exercises full CRUD across retained v4 repository modules', () => {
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
        title: 'OpenMaus Room',
        pinned: true,
        isolationMode: 'local',
        defaultResponderMode: 'auto',
        defaultRoleId: agent.id,
        sessionModelOverride: 'gpt-5',
        sessionEffortOverride: 'xhigh',
        autoApprovePlans: true,
      });
      assert.equal(ch.pinned, true);
      assert.equal(ch.isolationMode, 'local');
      assert.equal(ch.type === 'group' ? ch.defaultResponderMode : null, 'auto');
      assert.equal(ch.autoApprovePlans, true);

      const member = store.repos.channelMembers.add({
        channelId: ch.id,
        rosterAgentId: agent.id,
        roleInRoom: 'auditor',
      });
      assert.equal(member.roleInRoom, 'auditor');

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

      // Clean deletes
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
        v3Store.run(
          `INSERT INTO channels (
            id, workspace_id, type, title, planner_agent_id, created_at, updated_at
          ) VALUES ('ch_v4', 'ws_v4', 'planner', 'V4 Channel', 'ag_v4', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')`,
        );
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
        assert.equal(
          cols.some((c) => c.name === 'previous_plan_id'),
          true,
        );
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
      removeTempDirSync(tmp);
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
        assert.equal(
          cols.some((c) => c.name === 'enabled'),
          true,
        );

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
        assert.equal(
          reopened.repos.skillsIndex.update('sk_legacy', { enabled: true })?.enabled,
          true,
        );
      } finally {
        reopened.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });

  it('Migration v6 (OpenMaus channel defaults): upgrades v5->v6 idempotently, preserves legacy rows, enforces defaults & FK ON DELETE SET NULL', () => {
    const tmp = makeTempDir('ad-v6-mig-');
    try {
      const dbPath = path.join(tmp, 'v6-upgrade.sqlite');
      const v1ToV5 = [
        V1_INITIAL_SCHEMA_MIGRATION,
        V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
        V3_UNIFIED_WORKBENCH_MIGRATION,
        V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION,
        V5_SKILLS_ENABLED_MIGRATION,
      ] as const;

      const v5Store = new SqliteStore({ dbPath, migrations: v1ToV5 });
      try {
        assert.equal(v5Store.listAppliedMigrations().length, 5);
        v5Store.run(
          `INSERT INTO workspaces (id, name, kind, repo_path, default_branch, default_trust_mode, created_at, updated_at)
           VALUES ('ws_v5', 'Legacy WS', 'virtual', NULL, NULL, 'sandbox_smart', ?, ?)`,
          '2026-12-06T00:00:00.000Z',
          '2026-12-06T00:00:00.000Z',
        );
        v5Store.run(
          `INSERT INTO roster_agents (
             id, display_name, adapter_id, persona_prompt, default_trust_mode, enabled, created_at, updated_at
           ) VALUES ('ag_v5', 'Legacy Agent', 'claude-code', 'Help', 'sandbox_smart', 1, ?, ?)`,
          '2026-12-06T00:00:00.000Z',
          '2026-12-06T00:00:00.000Z',
        );
        v5Store.run(
          `INSERT INTO channels (
             id, workspace_id, type, title, room_mode, max_auto_turns, auto_turns_remaining, is_paused_for_user, created_at, updated_at
           ) VALUES ('ch_v5_grp', 'ws_v5', 'group', 'Legacy Group', 'consensus', 5, 5, 0, ?, ?)`,
          '2026-12-06T00:00:00.000Z',
          '2026-12-06T00:00:00.000Z',
        );
        v5Store.run(
          `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, metadata_json, created_at)
           VALUES ('ch_v5_grp', 'user', NULL, 'Legacy message', '{}', ?)`,
          '2026-12-06T00:00:00.000Z',
        );
      } finally {
        v5Store.close();
      }

      const v6Store = new SqliteStore({ dbPath });
      try {
        const applied = v6Store.listAppliedMigrations();
        assert.equal(applied.length, DEFAULT_MIGRATIONS.length);
        assert.equal(applied[5]?.version, 6);
        assert.equal(applied[5]?.name, V6_OPENMAUS_CHANNEL_DEFAULTS_MIGRATION.name);
        assert.deepEqual(v6Store.runMigrations(DEFAULT_MIGRATIONS), []);

        const cols = v6Store.queryAll<{ name: string }>('PRAGMA table_info(channels)');
        assert.equal(
          cols.some((c) => c.name === 'default_responder_mode'),
          true,
        );
        assert.equal(
          cols.some((c) => c.name === 'default_responder_member_id'),
          true,
        );

        // Legacy V5 group & message readable cleanly with normalized OpenMaus defaults
        const legacyCh = v6Store.repos.channels.findById('ch_v5_grp');
        assert.ok(legacyCh !== null && legacyCh.type === 'group');
        assert.equal(legacyCh.defaultResponderMode, 'auto');
        assert.equal(legacyCh.defaultResponderMemberId, null);
        assert.equal(v6Store.repos.messages.listByChannel('ch_v5_grp').length, 1);

        // CHECK constraint rejects invalid default_responder_mode
        assert.throws(() => {
          v6Store.run(
            `UPDATE channels SET default_responder_mode = 'invalid_mode' WHERE id = 'ch_v5_grp'`,
          );
        });

        // ON DELETE SET NULL on default_responder_member_id
        v6Store.repos.channels.update('ch_v5_grp', {
          defaultResponderMode: 'member',
          defaultResponderMemberId: 'ag_v5',
        });
        v6Store.repos.rosterAgents.delete('ag_v5');
        const rowAfterAgentDelete = v6Store.queryOne<{
          default_responder_member_id: string | null;
        }>('SELECT default_responder_member_id FROM channels WHERE id = ?', 'ch_v5_grp');
        assert.equal(rowAfterAgentDelete?.default_responder_member_id, null);

        // New inserts enforce isolationMode='local' & canDelegate=true defaults at repository layer
        const newPlanner = v6Store.repos.channels.create({
          id: 'ch_v6_plan',
          workspaceId: 'ws_v5',
          type: 'planner',
          title: 'V6 Direct',
        });
        assert.equal(newPlanner.isolationMode, 'local');
        const newAgent = v6Store.repos.rosterAgents.create({
          id: 'ag_v6_new',
          displayName: 'V6 Agent',
          adapterId: 'codex',
        });
        assert.equal(newAgent.canDelegate, true);
      } finally {
        v6Store.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });

  it('EventsLogRepository.listByRunId enforces limit and maxPayloadBytes bounds, and SubtaskRunsRepository.listByProcessRunIds queries IN (...) in desc order', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.repos.eventsLog.append({
        event_type: 'agent.tool_call_updated',
        run_id: 'run_bound',
        payload: { seq: 1, outputDelta: 'ok-1' },
      });
      store.repos.eventsLog.append({
        event_type: 'agent.tool_call_updated',
        run_id: 'run_bound',
        payload: { seq: 2, outputDelta: 'X'.repeat(500) },
      });
      store.repos.eventsLog.append({
        event_type: 'agent.tool_call_finished',
        run_id: 'run_bound',
        payload: { seq: 3, output: 'ok-3' },
      });
      store.repos.eventsLog.append({
        event_type: 'agent.text_delta',
        run_id: 'run_bound',
        payload: { delta: 'ignored' },
      });

      const filtered = store.repos.eventsLog.listByRunId(
        'run_bound',
        ['agent.tool_call_updated', 'agent.tool_call_finished'],
        { limit: 10, maxPayloadBytes: 100 },
      );
      assert.equal(filtered.truncated, true);
      assert.equal(filtered.events.length, 2);
      assert.equal((filtered.events[0]?.payload as { seq: number }).seq, 1);
      assert.equal((filtered.events[1]?.payload as { seq: number }).seq, 3);

      const limited = store.repos.eventsLog.listByRunId(
        'run_bound',
        ['agent.tool_call_updated', 'agent.tool_call_finished'],
        { limit: 1, maxPayloadBytes: 1_048_576 },
      );
      assert.equal(limited.truncated, true);
      assert.equal(limited.events.length, 1);

      const unbounded = store.repos.eventsLog.listByRunId('run_bound', [
        'agent.tool_call_updated',
        'agent.tool_call_finished',
      ]);
      assert.equal(unbounded.truncated, false);
      assert.equal(unbounded.events.length, 3);

      // SubtaskRunsRepository.listByProcessRunIds
      assert.deepEqual(store.repos.subtaskRuns.listByProcessRunIds([]), []);
      const ws = store.repos.workspaces.create({ id: 'ws_pr_q', name: 'PR Query' });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_pr_q',
        displayName: 'Codex',
        adapterId: 'codex',
      });
      const ch = store.repos.channels.create({
        id: 'ch_pr_q',
        workspaceId: ws.id,
        type: 'planner',
        title: 'P',
      });
      const plan = store.repos.executionPlans.create({
        id: 'plan_pr_q',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Plan',
        summary: 'Summary',
      });
      const st = store.repos.subtasks.create({
        id: 'st_pr_q',
        planId: plan.id,
        title: 'Subtask',
        prompt: 'Do',
        assigneeRosterId: ag.id,
      });
      store.repos.processRuns.create({
        id: 'run_codex_1_appsrv',
        backend: 'process_group',
        command: ['codex'],
        cwd: os.tmpdir(),
        logPath: '/tmp/l1.log',
        stderrPath: '/tmp/e1.log',
      });
      store.repos.processRuns.create({
        id: 'run_codex_2_serve',
        backend: 'process_group',
        command: ['opencode'],
        cwd: os.tmpdir(),
        logPath: '/tmp/l2.log',
        stderrPath: '/tmp/e2.log',
      });
      store.repos.subtaskRuns.create({
        id: 'sr_old',
        subtaskId: st.id,
        processRunId: 'run_codex_1_appsrv',
        attemptNumber: 1,
        adapterId: 'codex',
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      store.repos.subtaskRuns.create({
        id: 'sr_new',
        subtaskId: st.id,
        processRunId: 'run_codex_2_serve',
        attemptNumber: 2,
        adapterId: 'opencode',
        startedAt: '2026-01-02T00:00:00.000Z',
      });
      const foundRuns = store.repos.subtaskRuns.listByProcessRunIds([
        'run_codex_1_appsrv',
        'run_codex_2_serve',
      ]);
      assert.deepEqual(
        foundRuns.map((r) => r.id),
        ['sr_new', 'sr_old'],
      );
    } finally {
      store.close();
    }
  });

  it('Migration v13 (antigravity adapter): upgrades v12->v13 cleanly with FK integrity across all referencing tables', () => {
    const tmp = makeTempDir('ad-v13-mig-');
    try {
      const dbPath = path.join(tmp, 'v13-upgrade.sqlite');
      const v1ToV12 = DEFAULT_MIGRATIONS.filter((m) => m.version <= 12);
      const ts = '2026-12-25T00:00:00.000Z';

      const v12Store = new SqliteStore({ dbPath, migrations: v1ToV12 });
      try {
        assert.equal(v12Store.listAppliedMigrations().length, 12);
        v12Store.run(
          `INSERT INTO workspaces (id, name, kind, repo_path, default_branch, default_trust_mode, created_at, updated_at)
           VALUES ('ws_v12', 'WS V12', 'git', '/tmp/ws-v12', 'main', 'sandbox_smart', ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO roster_agents (
             id, display_name, adapter_id, persona_prompt, default_trust_mode, enabled, can_delegate,
             permission_mode, execution_target, created_at, updated_at
           ) VALUES ('ag_v12', 'Planner V12', 'claude-code', 'Plan.', 'sandbox_smart', 1, 1, 'workspace_write', 'headless_cli', ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO channels (id, workspace_id, type, title, planner_agent_id, isolation_mode, created_at, updated_at)
           VALUES ('ch_v12_plan', 'ws_v12', 'planner', 'Plan V12', 'ag_v12', 'local', ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO channels (
             id, workspace_id, type, title, room_mode, max_auto_turns, auto_turns_remaining, is_paused_for_user, created_at, updated_at
           ) VALUES ('ch_v12_grp', 'ws_v12', 'group', 'Group V12', 'consensus', 5, 5, 0, ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO channel_members (channel_id, roster_agent_id, added_at) VALUES ('ch_v12_grp', 'ag_v12', ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, metadata_json, created_at)
           VALUES ('ch_v12_plan', 'user', NULL, 'Hello v12', '{}', ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO room_agent_sessions (channel_id, roster_agent_id, last_seen_msg_id, updated_at)
           VALUES ('ch_v12_grp', 'ag_v12', 0, ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO requirement_cards (id, workspace_id, source_group_room_id, title, background_goal, created_at, updated_at)
           VALUES ('rc_v12', 'ws_v12', 'ch_v12_grp', 'Card', 'Goal', ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO execution_plans (id, workspace_id, planner_channel_id, planner_agent_id, title, summary, status, created_at, updated_at)
           VALUES ('plan_v12', 'ws_v12', 'ch_v12_plan', 'ag_v12', 'Plan', 'Summary', 'draft', ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO subtasks (id, plan_id, title, prompt, assignee_roster_id, status, created_at, updated_at)
           VALUES ('st_v12', 'plan_v12', 'Subtask', 'Do work', 'ag_v12', 'pending', ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO process_runs (id, backend, status, command_json, cwd, log_path, stderr_path, started_at)
           VALUES ('pr_v12', 'process_group', 'completed', '["claude"]', '/tmp', '/tmp/a.log', '/tmp/b.log', ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO subtask_runs (id, subtask_id, process_run_id, attempt_number, adapter_id, status, started_at)
           VALUES ('sr_v12', 'st_v12', 'pr_v12', 1, 'claude-code', 'completed', ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO permission_requests (id, run_id, session_id, workspace_id, channel_id, subtask_id, adapter_id, tool_name, category, description, status, created_at)
           VALUES ('perm_v12', 'run_v12', 'sess_v12', 'ws_v12', 'ch_v12_plan', 'st_v12', 'claude-code', 'edit', 'edit', 'Edit file', 'pending', ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO channel_turn_queue (queue_item_id, workspace_id, channel_id, seq, payload_json, created_at)
           VALUES ('q_v12', 'ws_v12', 'ch_v12_plan', 1, '{}', ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO turn_fs_snapshots (id, workspace_id, channel_id, run_id, created_at)
           VALUES ('snap_v12', 'ws_v12', 'ch_v12_plan', 'pr_v12', ?)`,
          ts,
        );
        v12Store.run(
          `INSERT INTO worktree_snapshots (id, workspace_id, plan_id, channel_id, worktree_path, base_commit, last_used_at, created_at)
           VALUES ('wt_v12', 'ws_v12', 'plan_v12', 'ch_v12_plan', '/tmp/wt', 'abc123', ?, ?)`,
          ts,
          ts,
        );
        v12Store.run(
          `INSERT INTO task_routing_groups (id, workspace_id, name, main_planner_role_id, updated_at)
           VALUES ('rg_v12', 'ws_v12', 'Group', 'ag_v12', ?)`,
          ts,
        );
      } finally {
        v12Store.close();
      }

      const v13Store = new SqliteStore({ dbPath });
      try {
        const applied = v13Store.listAppliedMigrations();
        assert.equal(applied.length, DEFAULT_MIGRATIONS.length);
        assert.equal(applied[12]?.version, 13);
        assert.equal(applied[12]?.name, V13_ANTIGRAVITY_ADAPTER_MIGRATION.name);
        assert.equal(v13Store.foreignKeysEnabled, true);
        assert.deepEqual(v13Store.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(v13Store.runMigrations(DEFAULT_MIGRATIONS), []);

        // Existing rows preserved intact across all rebuilt and referencing tables
        assert.equal(v13Store.repos.rosterAgents.findById('ag_v12')?.displayName, 'Planner V12');
        const migratedPlanChannel = v13Store.repos.channels.findById('ch_v12_plan');
        assert.equal(
          migratedPlanChannel?.type === 'planner' ? migratedPlanChannel.plannerAgentId : null,
          'ag_v12',
        );
        assert.equal(v13Store.repos.messages.listByChannel('ch_v12_plan').length, 1);
        assert.equal(v13Store.repos.subtaskRuns.findById('sr_v12')?.adapterId, 'claude-code');
        assert.equal(
          v13Store.repos.permissionRequests.findById('perm_v12')?.adapterId,
          'claude-code',
        );
        assert.equal(v13Store.repos.workspaces.findById('ws_v12')?.name, 'WS V12');
        assert.equal(
          v13Store.queryOne<{ c: number }>('SELECT count(*) as c FROM channel_turn_queue')?.c,
          1,
        );
        assert.equal(
          v13Store.queryOne<{ c: number }>('SELECT count(*) as c FROM turn_fs_snapshots')?.c,
          1,
        );
        assert.equal(
          v13Store.queryOne<{ c: number }>('SELECT count(*) as c FROM worktree_snapshots')?.c,
          1,
        );
        assert.equal(
          v13Store.queryOne<{ c: number }>('SELECT count(*) as c FROM task_routing_groups')?.c,
          1,
        );

        // 'antigravity' now accepted in all 4 rebuilt tables
        const agyAgent = v13Store.repos.rosterAgents.create({
          id: 'ag_agy',
          displayName: 'Antigravity Planner',
          adapterId: 'antigravity',
          canDelegate: true,
        });
        assert.equal(agyAgent.adapterId, 'antigravity');

        v13Store.repos.channels.update('ch_v12_plan', {
          sessionAdapterOverride: 'antigravity',
        });
        assert.equal(
          v13Store.repos.channels.findById('ch_v12_plan')?.sessionAdapterOverride,
          'antigravity',
        );

        v13Store.run(
          `INSERT INTO subtask_runs (id, subtask_id, process_run_id, attempt_number, adapter_id, status, started_at)
           VALUES ('sr_agy', 'st_v12', 'pr_v12', 2, 'antigravity', 'completed', ?)`,
          ts,
        );
        assert.equal(v13Store.repos.subtaskRuns.findById('sr_agy')?.adapterId, 'antigravity');

        v13Store.run(
          `INSERT INTO permission_requests (id, run_id, session_id, workspace_id, channel_id, subtask_id, adapter_id, tool_name, category, description, status, created_at)
           VALUES ('perm_agy', 'run_agy', 'sess_agy', 'ws_v12', 'ch_v12_plan', 'st_v12', 'antigravity', 'run_command', 'bash', 'Run cmd', 'pending', ?)`,
          ts,
        );
        assert.equal(
          v13Store.repos.permissionRequests.findById('perm_agy')?.adapterId,
          'antigravity',
        );

        // Invalid adapter values remain rejected
        assert.throws(() => {
          v13Store.run(
            `INSERT INTO roster_agents (id, display_name, adapter_id, created_at, updated_at)
             VALUES ('ag_bad', 'Bad', 'not-an-adapter', ?, ?)`,
            ts,
            ts,
          );
        });
        assert.throws(() => {
          v13Store.run(
            `UPDATE channels SET session_adapter_override = 'not-an-adapter' WHERE id = 'ch_v12_plan'`,
          );
        });
        assert.throws(() => {
          v13Store.run(
            `INSERT INTO subtask_runs (id, subtask_id, attempt_number, adapter_id, status, started_at)
             VALUES ('sr_bad', 'st_v12', 3, 'not-an-adapter', 'completed', ?)`,
            ts,
          );
        });
        assert.throws(() => {
          v13Store.run(
            `INSERT INTO permission_requests (id, run_id, session_id, adapter_id, tool_name, category, description, status, created_at)
             VALUES ('perm_bad', 'run_bad', 'sess_bad', 'not-an-adapter', 'edit', 'edit', 'Bad', 'pending', ?)`,
            ts,
          );
        });
      } finally {
        v13Store.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });

  it('Migration v14 (ADR 0014): drops rebuildable indexes & empty asset tables cleanly (24 active tables) and preserves process_runs.context_receipt_json', () => {
    const tmp = makeTempDir('ad-v14-mig-empty-');
    try {
      // 1. Fresh DB check: exact 24 active tables, integrity_check ok, foreign_key_check empty
      const freshPath = path.join(tmp, 'fresh.sqlite');
      const freshStore = new SqliteStore({ dbPath: freshPath });
      try {
        const freshTables = freshStore
          .queryAll<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
          )
          .map((r) => r.name);
        assert.deepEqual(freshTables, [...EXPECTED_TABLES]);
        assert.equal(freshTables.length, EXPECTED_TABLES.length);
        assert.deepEqual(freshStore.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(freshStore.queryAll('PRAGMA integrity_check'), [
          { integrity_check: 'ok' },
        ]);
      } finally {
        freshStore.close();
      }

      // 2. Standard v13 -> v14 upgrade with rebuildable native-session index rows but EMPTY asset tables
      const dbPath = path.join(tmp, 'v14-empty-upgrade.sqlite');
      const v1ToV13 = DEFAULT_MIGRATIONS.filter((m) => m.version <= 13);
      const ts = '2026-12-26T00:00:00.000Z';

      const v13Store = new SqliteStore({ dbPath, migrations: v1ToV13 });
      try {
        assert.equal(v13Store.listAppliedMigrations().length, 13);
        // Rebuildable external-session cache rows may exist and should still be dropped cleanly
        v13Store.run(
          `INSERT INTO native_sessions_index (id, source, native_session_id, title, file_path, indexed_at)
           VALUES ('ns_1', 'codex', 'sess_1', 'Old Session', '/tmp/s.jsonl', ?)`,
          ts,
        );
        v13Store.run(
          `INSERT INTO native_sessions_fts (session_pk, title, cwd, transcript_excerpt)
           VALUES ('ns_1', 'Old Session', '/tmp', 'legacy excerpt')`,
        );
        v13Store.run(
          `INSERT INTO workspaces (id, name, kind, created_at, updated_at)
           VALUES ('ws_v14', 'Surviving WS', 'virtual', ?, ?)`,
          ts,
          ts,
        );
        v13Store.run(
          `INSERT INTO channels (id, workspace_id, type, title, created_at, updated_at)
           VALUES ('ch_v14', 'ws_v14', 'planner', 'Surviving Channel', ?, ?)`,
          ts,
          ts,
        );
        v13Store.run(
          `INSERT INTO process_runs (id, backend, status, command_json, cwd, log_path, stderr_path, started_at, context_receipt_json)
           VALUES ('pr_v14', 'process_group', 'completed', '["node"]', '/tmp', '/tmp/a.log', '/tmp/b.log', ?, ?)`,
          ts,
          '{"systemPromptBytes":512}',
        );
      } finally {
        v13Store.close();
      }

      const v14Store = new SqliteStore({ dbPath });
      try {
        const applied = v14Store.listAppliedMigrations();
        assert.equal(applied.length, DEFAULT_MIGRATIONS.length);
        assert.equal(applied[13]?.version, 14);
        assert.equal(
          applied[13]?.name,
          V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION.name,
        );
        assert.deepEqual(v14Store.runMigrations(DEFAULT_MIGRATIONS), []);
        assert.deepEqual(v14Store.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(v14Store.queryAll('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);

        const remainingTables = v14Store
          .queryAll<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
          )
          .map((r) => r.name);
        assert.deepEqual(remainingTables, [...EXPECTED_TABLES]);
        assert.equal(remainingTables.length, EXPECTED_TABLES.length);

        for (const dropped of [
          'native_sessions_fts',
          'native_sessions_fts_config',
          'native_sessions_fts_content',
          'native_sessions_fts_data',
          'native_sessions_fts_docsize',
          'native_sessions_fts_idx',
          'native_sessions_index',
          'idx_native_sessions_source_mtime',
          'asset_sync_ledger',
          'asset_sync_settings',
          'assets_memory_blocks',
          'assets_mcp_servers',
          RETIRED_ASSET_HUB_ARCHIVE_TABLE,
        ]) {
          assert.equal(
            v14Store.queryOne('SELECT name FROM sqlite_master WHERE name = ?', dropped),
            null,
            `Expected sqlite object "${dropped}" to be absent on empty-asset upgrade`,
          );
        }

        // Re-executing V14 SQL and apply() when retired tables are already gone must remain a safe no-op
        v14Store.exec(V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION.sql);
        V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION.apply?.(v14Store);
        assert.deepEqual(v14Store.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(v14Store.queryAll('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);

        // Existing FK enforcement remains intact after upgrade
        assert.throws(() => {
          v14Store.run(
            `INSERT INTO channels (id, workspace_id, type, title, created_at, updated_at)
             VALUES ('ch_orphan', 'ws_missing', 'planner', 'Bad FK', ?, ?)`,
            ts,
            ts,
          );
        });

        // process_runs.context_receipt_json column & persisted data remain intact (ADR 0014)
        const prCols = v14Store.queryAll<{ name: string }>('PRAGMA table_info(process_runs)');
        assert.equal(
          prCols.some((c) => c.name === 'context_receipt_json'),
          true,
        );
        const receiptRow = v14Store.queryOne<{ context_receipt_json: string | null }>(
          "SELECT context_receipt_json FROM process_runs WHERE id = 'pr_v14'",
        );
        assert.equal(receiptRow?.context_receipt_json, '{"systemPromptBytes":512}');
        assert.equal(v14Store.repos.workspaces.findById('ws_v14')?.name, 'Surviving WS');
      } finally {
        v14Store.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });

  it('Migration v14 (ADR 0014): losslessly archives non-empty historical assets across v5->v14 and v13->v14 upgrades and rolls back cleanly on archive failure', () => {
    const tmp = makeTempDir('ad-v14-mig-assets-');
    try {
      const ts = '2026-12-26T00:00:00.000Z';
      const seedHistoricalAssets = (store: SqliteStore): void => {
        store.run(
          `INSERT INTO native_sessions_index (id, source, native_session_id, title, file_path, indexed_at)
           VALUES ('ns_hist', 'codex', 'sess_hist', 'Rebuildable Cache', '/tmp/hist.jsonl', ?)`,
          ts,
        );
        store.run(
          `INSERT INTO native_sessions_fts (session_pk, title, cwd, transcript_excerpt)
           VALUES ('ns_hist', 'Rebuildable Cache', '/tmp', 'cached transcript')`,
        );
        store.run(
          `INSERT INTO assets_memory_blocks (id, name, title, scope, target_id, content_md, priority, enabled, created_at, updated_at)
           VALUES ('mb_hist', 'coding_rules', 'Coding Rules', 'workspace', 'ws_hist', '# Never drop user memory\\n- Keep tests deterministic', 10, 1, ?, ?)`,
          ts,
          ts,
        );
        store.run(
          `INSERT INTO assets_mcp_servers (id, name, transport, command, args_json, url, env_keys_json, bearer_token_env_var, lifecycle, scope, enabled, created_at, updated_at)
           VALUES ('mcp_hist', 'github_mcp', 'stdio', 'npx', '["-y","@modelcontextprotocol/server-github"]', NULL, '["GITHUB_TOKEN","ORG_ID"]', NULL, 'stateless', 'global', 1, ?, ?)`,
          ts,
          ts,
        );
        store.run(
          `INSERT INTO asset_sync_settings (target_cli, auto_sync_skills, auto_sync_mcp, auto_sync_memory, updated_at)
           VALUES ('codex', 1, 1, 0, ?)`,
          ts,
        );
        store.run(
          `INSERT INTO asset_sync_ledger (id, asset_kind, asset_id, target_cli, target_path, sync_mode, status, last_synced_sha256, last_synced_at)
           VALUES ('asl_hist', 'mcp_server', 'mcp_hist', 'codex', '/home/user/.codex/config.toml', 'auto_copy', 'synced', 'abc123def456', ?)`,
          ts,
        );
        store.run(
          `INSERT INTO workspaces (id, name, kind, created_at, updated_at)
           VALUES ('ws_hist', 'Historical WS', 'virtual', ?, ?)`,
          ts,
          ts,
        );
        store.run(
          `INSERT INTO process_runs (id, backend, status, command_json, cwd, log_path, stderr_path, started_at, context_receipt_json)
           VALUES ('pr_hist', 'process_group', 'completed', '["node"]', '/tmp', '/tmp/h.log', '/tmp/h.err', ?, ?)`,
          ts,
          '{"reserved":true}',
        );
      };

      const assertArchivedAssetsIntact = (store: SqliteStore): void => {
        assert.deepEqual(store.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(store.queryAll('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);

        // Rebuildable session cache & retired source tables are dropped after verified archival
        for (const dropped of [
          'native_sessions_fts',
          'native_sessions_index',
          'assets_memory_blocks',
          'assets_mcp_servers',
          'asset_sync_settings',
          'asset_sync_ledger',
        ]) {
          assert.equal(
            store.queryOne('SELECT name FROM sqlite_master WHERE name = ?', dropped),
            null,
            `Expected "${dropped}" to be dropped after archival`,
          );
        }

        const archiveRows = store.queryAll<{
          source_table: string;
          row_key: string;
          payload_json: string;
          archived_at: string;
        }>(
          `SELECT source_table, row_key, payload_json, archived_at
           FROM ${RETIRED_ASSET_HUB_ARCHIVE_TABLE}
           ORDER BY source_table ASC, row_key ASC`,
        );
        assert.equal(archiveRows.length, 4);

        const byKey = new Map(
          archiveRows.map((row) => [
            `${row.source_table}:${row.row_key}`,
            JSON.parse(row.payload_json) as Record<string, unknown>,
          ]),
        );

        const memoryBlock = byKey.get('assets_memory_blocks:mb_hist');
        assert.ok(memoryBlock);
        assert.equal(
          memoryBlock['content_md'],
          '# Never drop user memory\\n- Keep tests deterministic',
        );
        assert.equal(memoryBlock['title'], 'Coding Rules');
        assert.equal(memoryBlock['target_id'], 'ws_hist');

        const mcpServer = byKey.get('assets_mcp_servers:mcp_hist');
        assert.ok(mcpServer);
        assert.equal(mcpServer['command'], 'npx');
        assert.equal(mcpServer['args_json'], '["-y","@modelcontextprotocol/server-github"]');
        assert.equal(mcpServer['env_keys_json'], '["GITHUB_TOKEN","ORG_ID"]');
        assert.equal(mcpServer['transport'], 'stdio');

        const syncSettings = byKey.get('asset_sync_settings:codex');
        assert.ok(syncSettings);
        assert.equal(syncSettings['auto_sync_mcp'], 1);
        assert.equal(syncSettings['auto_sync_skills'], 1);
        assert.equal(syncSettings['auto_sync_memory'], 0);

        const syncLedger = byKey.get('asset_sync_ledger:asl_hist');
        assert.ok(syncLedger);
        assert.equal(syncLedger['target_path'], '/home/user/.codex/config.toml');
        assert.equal(syncLedger['last_synced_sha256'], 'abc123def456');

        // Business tables and context_receipt_json remain intact
        assert.equal(store.repos.workspaces.findById('ws_hist')?.name, 'Historical WS');
        const receiptRow = store.queryOne<{ context_receipt_json: string | null }>(
          "SELECT context_receipt_json FROM process_runs WHERE id = 'pr_hist'",
        );
        assert.equal(receiptRow?.context_receipt_json, '{"reserved":true}');
      };

      // Case A: Continuous multi-version upgrade v5 -> v14 with populated historical assets
      const v5Path = path.join(tmp, 'v5-to-v14.sqlite');
      const v1ToV5 = DEFAULT_MIGRATIONS.filter((m) => m.version <= 5);
      const v5Store = new SqliteStore({ dbPath: v5Path, migrations: v1ToV5 });
      try {
        assert.equal(v5Store.listAppliedMigrations().length, 5);
        seedHistoricalAssets(v5Store);
      } finally {
        v5Store.close();
      }
      const v5Upgraded = new SqliteStore({ dbPath: v5Path });
      try {
        assert.equal(v5Upgraded.listAppliedMigrations().length, DEFAULT_MIGRATIONS.length);
        assertArchivedAssetsIntact(v5Upgraded);
        // Repeated migration / direct apply must be idempotent and keep archived rows intact
        assert.deepEqual(v5Upgraded.runMigrations(DEFAULT_MIGRATIONS), []);
        V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION.apply?.(v5Upgraded);
        assertArchivedAssetsIntact(v5Upgraded);
      } finally {
        v5Upgraded.close();
      }

      // Case B: v13 -> v14 upgrade with archive failure rollback, then recovery retry
      const v13FailPath = path.join(tmp, 'v13-archive-failure.sqlite');
      const v1ToV13 = DEFAULT_MIGRATIONS.filter((m) => m.version <= 13);
      const v13Store = new SqliteStore({ dbPath: v13FailPath, migrations: v1ToV13 });
      try {
        seedHistoricalAssets(v13Store);
        // Pre-create archive table with a trigger that aborts archival to simulate storage/archive failure
        v13Store.exec(`
          CREATE TABLE ${RETIRED_ASSET_HUB_ARCHIVE_TABLE} (
            source_table TEXT NOT NULL,
            row_key TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            archived_at TEXT NOT NULL,
            PRIMARY KEY (source_table, row_key)
          );
          CREATE TRIGGER fail_v14_archive BEFORE INSERT ON ${RETIRED_ASSET_HUB_ARCHIVE_TABLE}
          BEGIN
            SELECT RAISE(ABORT, 'simulated archive failure');
          END;
        `);
      } finally {
        v13Store.close();
      }

      assert.throws(() => {
        new SqliteStore({ dbPath: v13FailPath });
      }, /simulated archive failure/);

      // Inspect DB after failed migration: v14 NOT applied, original asset rows NOT dropped
      const inspectAfterFail = new SqliteStore({ dbPath: v13FailPath, autoMigrate: false });
      try {
        assert.equal(inspectAfterFail.listAppliedMigrations().length, 13);
        const memRow = inspectAfterFail.queryOne<{ content_md: string }>(
          "SELECT content_md FROM assets_memory_blocks WHERE id = 'mb_hist'",
        );
        assert.equal(memRow?.content_md, '# Never drop user memory\\n- Keep tests deterministic');
        const mcpRow = inspectAfterFail.queryOne<{ command: string; args_json: string }>(
          "SELECT command, args_json FROM assets_mcp_servers WHERE id = 'mcp_hist'",
        );
        assert.equal(mcpRow?.command, 'npx');
        assert.equal(mcpRow?.args_json, '["-y","@modelcontextprotocol/server-github"]');
        // Remove simulated fault so retry can proceed cleanly
        inspectAfterFail.exec(`
          DROP TRIGGER fail_v14_archive;
          DROP TABLE ${RETIRED_ASSET_HUB_ARCHIVE_TABLE};
        `);
      } finally {
        inspectAfterFail.close();
      }

      const recovered = new SqliteStore({ dbPath: v13FailPath });
      try {
        assert.equal(recovered.listAppliedMigrations().length, DEFAULT_MIGRATIONS.length);
        assertArchivedAssetsIntact(recovered);
      } finally {
        recovered.close();
      }

      // Case C: Partially populated legacy DB (only assets_memory_blocks non-empty) with real
      // multiline/unicode/quote content_md, plus mid-archive failure on the 2nd table rolling back the 1st.
      const partialPath = path.join(tmp, 'v13-partial-unicode.sqlite');
      const multilineMd =
        '# 历史规则\n- Preserve "quotes" & \'apostrophes\'\n- Emoji: 🔒\n- Backslash: C:\\repo\\file';
      const v13Partial = new SqliteStore({ dbPath: partialPath, migrations: v1ToV13 });
      try {
        v13Partial.run(
          `INSERT INTO assets_memory_blocks (id, name, title, scope, target_id, content_md, priority, enabled, created_at, updated_at)
           VALUES ('mb_uni', 'unicode_rules', '中文记忆块', 'global', NULL, ?, 5, 1, ?, ?)`,
          multilineMd,
          ts,
          ts,
        );
      } finally {
        v13Partial.close();
      }
      const partialUpgraded = new SqliteStore({ dbPath: partialPath });
      try {
        const archived = partialUpgraded.queryAll<{
          source_table: string;
          row_key: string;
          payload_json: string;
        }>(`SELECT source_table, row_key, payload_json FROM ${RETIRED_ASSET_HUB_ARCHIVE_TABLE}`);
        assert.equal(archived.length, 1);
        assert.equal(archived[0]?.source_table, 'assets_memory_blocks');
        assert.equal(archived[0]?.row_key, 'mb_uni');
        const parsed = JSON.parse(archived[0]!.payload_json) as Record<string, unknown>;
        assert.equal(parsed['content_md'], multilineMd);
        assert.equal(parsed['title'], '中文记忆块');
        assert.deepEqual(partialUpgraded.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(partialUpgraded.queryAll('PRAGMA integrity_check'), [
          { integrity_check: 'ok' },
        ]);
      } finally {
        partialUpgraded.close();
      }

      // Mid-archive failure on 2nd table (assets_memory_blocks) after 1st table (assets_mcp_servers) succeeded
      const midFailPath = path.join(tmp, 'v13-mid-archive-fail.sqlite');
      const v13Mid = new SqliteStore({ dbPath: midFailPath, migrations: v1ToV13 });
      try {
        seedHistoricalAssets(v13Mid);
        v13Mid.exec(`
          CREATE TABLE ${RETIRED_ASSET_HUB_ARCHIVE_TABLE} (
            source_table TEXT NOT NULL,
            row_key TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            archived_at TEXT NOT NULL,
            PRIMARY KEY (source_table, row_key)
          );
          CREATE TRIGGER fail_on_second_table BEFORE INSERT ON ${RETIRED_ASSET_HUB_ARCHIVE_TABLE}
          WHEN NEW.source_table = 'assets_memory_blocks'
          BEGIN
            SELECT RAISE(ABORT, 'mid-archive second-table failure');
          END;
        `);
      } finally {
        v13Mid.close();
      }
      assert.throws(() => {
        new SqliteStore({ dbPath: midFailPath });
      }, /mid-archive second-table failure/);
      const inspectMidFail = new SqliteStore({ dbPath: midFailPath, autoMigrate: false });
      try {
        assert.equal(inspectMidFail.listAppliedMigrations().length, 13);
        // 1st table insert must ALSO have rolled back cleanly, and ALL source tables must remain intact
        const partialArchiveCount = inspectMidFail.queryOne<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${RETIRED_ASSET_HUB_ARCHIVE_TABLE}`,
        );
        assert.equal(partialArchiveCount?.cnt, 0);
        assert.ok(
          inspectMidFail.queryOne("SELECT id FROM assets_mcp_servers WHERE id = 'mcp_hist'"),
        );
        assert.ok(
          inspectMidFail.queryOne("SELECT id FROM assets_memory_blocks WHERE id = 'mb_hist'"),
        );
      } finally {
        inspectMidFail.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });

  it('V15: upgrades v14 cleanly for blocked_escalated with FKs & idx_subtasks_plan', () => {
    const tmp = makeTempDir('ad-v15-');
    try {
      const dbPath = path.join(tmp, 'v14-to-v15.sqlite');
      const v14 = new SqliteStore({
        dbPath,
        migrations: DEFAULT_MIGRATIONS.filter((m) => m.version <= 14),
      });
      const ts = '2026-01-01T00:00:00.000Z';
      try {
        v14.repos.workspaces.create({ id: 'w15', name: 'V15' });
        v14.repos.rosterAgents.create({ id: 'a15', displayName: 'W', adapterId: 'codex' });
        v14.repos.channels.create({ id: 'c15', workspaceId: 'w15', type: 'planner', title: 'P' });
        for (const sql of [
          `INSERT INTO execution_plans (id,workspace_id,planner_channel_id,planner_agent_id,title,summary,status,created_at,updated_at) VALUES ('p15','w15','c15','a15','P','S','draft','${ts}','${ts}')`,
          `INSERT INTO subtasks (id,plan_id,title,prompt,assignee_roster_id,status,created_at,updated_at) VALUES ('s15','p15','E','P','a15','running','${ts}','${ts}')`,
          `INSERT INTO subtask_runs (id,subtask_id,attempt_number,adapter_id,status,started_at) VALUES ('r15','s15',1,'codex','running','${ts}')`,
        ]) {
          v14.run(sql);
        }
      } finally {
        v14.close();
      }
      const up = new SqliteStore({ dbPath });
      try {
        assert.ok(up.listAppliedMigrations().some((m) => m.version === 15));
        assert.equal(up.repos.subtaskRuns.findById('r15')?.subtaskId, 's15');
        const q = "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_subtasks_plan'";
        assert.equal(up.queryOne<{ name: string }>(q)?.name, 'idx_subtasks_plan');
        up.run(
          `UPDATE subtasks SET status = 'blocked_escalated', updated_at = '${ts}' WHERE id = 's15'`,
        );
        assert.equal(up.repos.subtasks.findById('s15')?.status, 'blocked_escalated');
        assert.throws(() => up.run(`UPDATE subtasks SET status = 'invalid' WHERE id = 's15'`));
        assert.deepEqual(up.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(up.queryAll('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
      } finally {
        up.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });

  it('V17: upgrades v16 cleanly and cascades on workspace delete', () => {
    const tmp = makeTempDir('ad-v17-');
    const dbPath = path.join(tmp, 'v16-to-v17.sqlite');
    const ts = '2026-12-30T00:00:00.000Z';
    try {
      const migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 16);
      const v16 = new SqliteStore({ dbPath, migrations });
      try {
        for (const sql of [
          `INSERT INTO workspaces (id, name, kind, created_at, updated_at) VALUES ('w17', 'V17', 'virtual', '${ts}', '${ts}')`,
          `INSERT INTO roster_agents (id, display_name, adapter_id, created_at, updated_at) VALUES ('a17', 'W', 'codex', '${ts}', '${ts}')`,
          `INSERT INTO channels (id, workspace_id, type, title, planner_agent_id, created_at, updated_at) VALUES ('c17_p', 'w17', 'planner', 'P', 'a17', '${ts}', '${ts}')`,
          `INSERT INTO channels (id, workspace_id, type, title, room_mode, max_auto_turns, auto_turns_remaining, is_paused_for_user, created_at, updated_at) VALUES ('c17_g', 'w17', 'group', 'G', 'consensus', 5, 5, 0, '${ts}', '${ts}')`,
          `INSERT INTO requirement_cards (id, workspace_id, source_group_room_id, target_planner_channel_id, source_message_ids_json, title, background_goal, agreed_decisions_json, excluded_scope_json, unresolved_json, related_code_paths_json, status, created_at, updated_at) VALUES ('rc17', 'w17', 'c17_g', 'c17_p', '[1]', 'Card 17', 'Goal', '["Keep pure"]', '["No CLI"]', '[]', '["a.ts"]', 'handed_off', '${ts}', '${ts}')`,
          `INSERT INTO execution_plans (id, workspace_id, planner_channel_id, requirement_card_id, planner_agent_id, title, summary, status, created_at, updated_at) VALUES ('p17', 'w17', 'c17_p', 'rc17', 'a17', 'Plan 17', 'Summary', 'running', '${ts}', '${ts}')`,
          `INSERT INTO subtasks (id, plan_id, title, prompt, assignee_roster_id, status, created_at, updated_at) VALUES ('s17', 'p17', 'Sub 17', 'Prompt', 'a17', 'pending', '${ts}', '${ts}')`,
        ])
          v16.run(sql);
      } finally {
        v16.close();
      }
      const up = new SqliteStore({ dbPath });
      try {
        const r = up.repos;
        assert.ok(up.listAppliedMigrations().some((m) => m.version === 17));
        const p17 = r.executionPlans.findById('p17');
        const s17 = r.subtasks.findById('s17');
        assert.deepEqual(r.requirementCards.findById('rc17')?.acceptanceCriteria, []);
        assert.deepEqual([p17?.verificationEvidence, p17?.clauseTraceMatrix], [null, null]);
        assert.deepEqual([s17?.readonlyPaths, s17?.clauseIds], [[], []]);
        r.deliberateDecisions.upsert({ workspaceId: 'w17', decisionKey: 'k17', title: 'Keep' });
        assert.equal(r.deliberateDecisions.listByWorkspace('w17').length, 1);
        up.run(
          `INSERT INTO prototype_tournaments (id, workspace_id, channel_id, plan_id, title, prompt, base_ref, status, candidates_json, winner_candidate_id, created_at, updated_at) VALUES ('tour17', 'w17', 'c17_p', 'p17', 'T17', 'Try two', 'HEAD', 'ready', '[]', NULL, '${ts}', '${ts}')`,
        );
        assert.ok(up.queryOne("SELECT id FROM prototype_tournaments WHERE id = 'tour17'") !== null);
        assert.equal(r.workspaces.delete('w17'), true);
        assert.equal(r.deliberateDecisions.listByWorkspace('w17').length, 0);
        assert.equal(up.queryOne("SELECT id FROM prototype_tournaments WHERE id = 'tour17'"), null);
        assert.equal(r.requirementCards.findById('rc17'), null);
        assert.equal(r.executionPlans.findById('p17'), null);
        assert.deepEqual(up.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(up.queryAll('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
      } finally {
        up.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });

  it('V18: upgrades v16 -> v17 -> v18 cleanly and cascades on workspace delete', () => {
    const tmp = makeTempDir('ad-v18-');
    const dbPath = path.join(tmp, 'v16-to-v18.sqlite');
    const ts = '2026-12-30T10:00:00.000Z';
    const openAt = (v: number) =>
      new SqliteStore({ dbPath, migrations: DEFAULT_MIGRATIONS.filter((m) => m.version <= v) });
    try {
      const s16 = openAt(16);
      s16.run(
        `INSERT INTO workspaces (id, name, kind, created_at, updated_at) VALUES ('w18', 'V18', 'virtual', '${ts}', '${ts}')`,
      );
      s16.close();
      const s17 = openAt(17);
      assert.equal(
        s17.listAppliedMigrations().some((m) => m.version === 18),
        false,
      );
      s17.close();
      const s18 = openAt(18);
      try {
        const wl = s18.repos.workspaceLessons;
        assert.equal(
          s18.listAppliedMigrations().some((m) => m.version === 18),
          true,
        );
        s18.run(
          `INSERT INTO workspace_lessons (id,workspace_id,pattern_key,title,category,rule_summary,root_cause,suggested_check_script,how_to_fix,distinct_days_json,observation_count,status,samples_json,created_at,updated_at) VALUES ('l1','w18','unref_timer','T','c','R','','P','F','["2026-12-28","2026-12-29","2026-12-30"]',3,'promotion_ready','[]','${ts}','${ts}')`,
        );
        wl.recordSkillMount({ workspaceId: 'w18', skillName: 'tdd', mountedAt: ts });
        assert.equal(
          wl.listLessonsByWorkspace('w18').length + wl.listSkillTelemetryByWorkspace('w18').length,
          2,
        );
        assert.equal(s18.repos.workspaces.delete('w18'), true);
        assert.equal(
          wl.listLessonsByWorkspace('w18').length + wl.listSkillTelemetryByWorkspace('w18').length,
          0,
        );
        assert.deepEqual(s18.queryAll('PRAGMA foreign_key_check'), []);
        assert.deepEqual(s18.queryAll('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
      } finally {
        s18.close();
      }
    } finally {
      removeTempDirSync(tmp);
    }
  });
});
