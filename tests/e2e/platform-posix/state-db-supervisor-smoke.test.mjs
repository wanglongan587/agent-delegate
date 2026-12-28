import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  REQUIRED_SQLITE_TABLES,
  REQUIRED_STATE_SUBDIRS,
  SUBREAPER_SCRIPT,
  assertCleanCliResult,
  assertMode,
  assertMonotonicEnvelopes,
  copyStateDbForIsolatedMutation,
  createSuiteDaemon,
  createTestWorld,
  eventually,
  expectDaemonStartupFailure,
  getForeignKeys,
  getTableColumns,
  inspectPragmas,
  isProcessFullyReaped,
  listTables,
  normalizeRows,
  queryEventsLog,
  queryProcessRuns,
  readLinuxBootId,
  runCli,
  startDaemon,
  withFreshDaemon,
} from '../harness/index.mjs';

async function launchDriverRun(
  daemon,
  { adapterId = 'pi', prompt, cwd, sessionId, trustMode = 'full_trust' },
) {
  const body = {
    adapterId,
    prompt,
    cwd,
    trustMode,
    ...(sessionId ? { sessionId } : {}),
  };
  let res = await daemon.http.startDriverRun(body);
  if (res.status === 400 && /adapter\b/i.test(res.text) && !/adapterId/i.test(res.text)) {
    const { adapterId: _ignored, ...rest } = body;
    res = await daemon.http.startDriverRun({ adapter: adapterId, ...rest });
  }
  assert.equal(
    [200, 201, 202].includes(res.status),
    true,
    `Expected 202 from POST /api/driver-runs, got ${res.status}: ${res.text}`,
  );
  const runId = res.json?.runId ?? res.json?.id;
  assert.equal(typeof runId, 'string', `Expected runId string in response: ${res.text}`);
  return { status: res.status, runId, json: res.json };
}

const BOOL_COL_RE = /^(?:is_|has_|stop_requested|optional|enabled|disabled)/i;

function insertMinimalValidRow(db, tableName, overrides = {}) {
  const cols = getTableColumns(db, tableName);
  const fks = getForeignKeys(db, tableName);
  const nowIso = new Date().toISOString();
  const valuesByCol = {};

  for (const col of cols) {
    const name = col.name;
    const upperType = String(col.type || '').toUpperCase();
    if (Object.prototype.hasOwnProperty.call(overrides, name)) {
      valuesByCol[name] = overrides[name];
      continue;
    }
    // Let SQLite auto-generate INTEGER PRIMARY KEY when not explicitly overridden
    if (col.pk === 1 && upperType.includes('INT')) {
      continue;
    }
    if (col.dflt_value !== null && col.dflt_value !== undefined && col.pk === 0) {
      continue;
    }
    if (col.notnull === 0 && col.pk === 0) {
      continue;
    }

    // Check INT/REAL affinity and known enum/JSON columns BEFORE generic *_id string generation
    if (upperType.includes('INT')) {
      valuesByCol[name] = BOOL_COL_RE.test(name) ? 0 : 1;
    } else if (upperType.includes('REAL') || upperType.includes('FLOA')) {
      valuesByCol[name] = 0.0;
    } else if (name === 'adapter' || name === 'adapter_id') {
      valuesByCol[name] = 'claude-code';
    } else if (name === 'default_trust_mode' || name === 'trust_mode') {
      valuesByCol[name] = 'sandbox_smart';
    } else if (name === 'room_mode') {
      valuesByCol[name] = 'consensus';
    } else if (name === 'source') {
      valuesByCol[name] = 'user';
    } else if (name === 'sender_type' || name === 'role') {
      valuesByCol[name] = 'user';
    } else if (name === 'type') {
      valuesByCol[name] = 'group';
    } else if (name === 'status') {
      valuesByCol[name] = 'pending';
    } else if (name === 'metadata' || name === 'metadata_json' || name.includes('metadata')) {
      valuesByCol[name] = '{}';
    } else if (
      name.endsWith('_json') ||
      name === 'depends_on' ||
      name === 'allow_paths' ||
      name === 'out_of_scope_paths'
    ) {
      valuesByCol[name] = '[]';
    } else if (name.endsWith('_at') || name.includes('timestamp')) {
      valuesByCol[name] = nowIso;
    } else if (name === 'id' || name.endsWith('_id')) {
      const fk = fks.find((f) => f.from === name);
      if (fk && fk.table === 'workspaces' && overrides.workspace_id) {
        valuesByCol[name] = overrides.workspace_id;
      } else if (fk && fk.table === 'channels' && overrides.channel_id) {
        valuesByCol[name] = overrides.channel_id;
      } else {
        valuesByCol[name] = `${tableName}-${name}-${Math.random().toString(16).slice(2, 8)}`;
      }
    } else {
      valuesByCol[name] = `val-${name}`;
    }
  }

  const keys = Object.keys(valuesByCol);
  const placeholders = keys.map(() => '?').join(', ');
  const sql = `INSERT INTO ${tableName} (${keys.join(', ')}) VALUES (${placeholders})`;
  db.prepare(sql).run(...keys.map((k) => valuesByCol[k]));
  return valuesByCol;
}

describe('[T1] Private State Root, SQLite WAL 14-Table Schema & 3-Tier Supervisor (F4-F6)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't1-f04-f06' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T1][F4] Private State Root (0700) & daemon_token / daemon.json (0600)', () => {
    it('[T1][F4] F4-T1-01: creates fresh AGENT_DELEGATE_STATE_DIR and all required subtrees with mode 0700', () => {
      const { daemon } = suiteCtl;
      assertMode(daemon.stateDir, 0o700, 'stateDir root');
      for (const relSub of REQUIRED_STATE_SUBDIRS) {
        assertMode(path.join(daemon.stateDir, relSub), 0o700, `required state subtree ${relSub}`);
      }
    });

    it('[T1][F4] F4-T1-02: generates 0600 256-bit (64-char hex) daemon_token with unique cryptographic entropy', async () => {
      const tokenPathA = path.join(suiteCtl.daemon.stateDir, 'daemon_token');
      assertMode(tokenPathA, 0o600, 'daemon_token A');
      const tokenA = suiteCtl.daemon.readToken();
      assert.match(tokenA, /^[0-9a-f]{64}$/i, 'daemon_token must be 64 hex chars (256 bits)');
      assert.ok(
        new Set(tokenA.toLowerCase()).size >= 8,
        'daemon_token must have cryptographic entropy',
      );

      await withFreshDaemon({ label: 'f4-entropy-b' }, async (daemonB) => {
        const tokenPathB = path.join(daemonB.stateDir, 'daemon_token');
        assertMode(tokenPathB, 0o600, 'daemon_token B');
        const tokenB = daemonB.readToken();
        assert.match(tokenB, /^[0-9a-f]{64}$/i);
        assert.notEqual(
          tokenA,
          tokenB,
          'Independent stateDirs must generate distinct random tokens',
        );
      });
    });

    it('[T1][F4] F4-T1-03: writes 0600 daemon.json matching live PID, 127.0.0.1 host, ephemeral port, and /api/health', async () => {
      const { daemon } = suiteCtl;
      const daemonJsonPath = path.join(daemon.stateDir, 'daemon.json');
      assertMode(daemonJsonPath, 0o600, 'daemon.json');

      const meta = daemon.readDaemonJson();
      assert.equal(meta.pid, daemon.pid);
      assert.equal(meta.host, '127.0.0.1');
      assert.equal(meta.port, daemon.port);
      assert.ok(meta.port >= 1024 && meta.port <= 65535);
      assert.equal(
        Number.isNaN(Date.parse(meta.startedAt)),
        false,
        'startedAt must be valid ISO timestamp',
      );
      assert.equal(typeof meta.version, 'string');
      assert.ok(meta.version.length > 0);

      const health = await daemon.http.getHealth();
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.pid, meta.pid);
      assert.equal(health.json.version, meta.version);
    });

    it('[T1][F4] F4-T1-04: preserves exact daemon_token (0600) idempotently across daemon stop and restart', async () => {
      await withFreshDaemon({ label: 'f4-restart' }, async (daemon1, world) => {
        const pid1 = daemon1.pid;
        const token1 = daemon1.readToken();
        const meta1 = daemon1.readDaemonJson();

        await daemon1.stop();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const token2 = daemon2.readToken();
          assert.equal(token2, token1, 'daemon_token must be preserved across restarts');
          assertMode(path.join(daemon2.stateDir, 'daemon_token'), 0o600, 'restarted daemon_token');
          assertMode(daemon2.stateDir, 0o700, 'restarted stateDir');

          const meta2 = daemon2.readDaemonJson();
          assert.notEqual(meta2.pid, pid1, 'Restarted daemon must update daemon.json pid');
          assert.ok(Date.parse(meta2.startedAt) >= Date.parse(meta1.startedAt));

          const health = await daemon2.http.getHealth({ token: token1 });
          assert.equal(health.status, 200);
          assert.equal(health.json.pid, daemon2.pid);
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T1][F4] F4-T1-05: prioritizes explicit CLI --state-dir flag over AGENT_DELEGATE_STATE_DIR env var', async () => {
      await withFreshDaemon({ label: 'f4-override-b' }, async (daemonB) => {
        const cliRes = await runCli(['--state-dir', daemonB.stateDir, 'health', '--json'], {
          omitStateDirFlag: true,
          env: {
            AGENT_DELEGATE_STATE_DIR: suiteCtl.daemon.stateDir,
          },
          tracker: suiteCtl.world.tracker,
        });
        assertCleanCliResult(cliRes, { expectedExit: 0 });
        assert.equal(
          cliRes.json.pid,
          daemonB.pid,
          'CLI --state-dir must take precedence over AGENT_DELEGATE_STATE_DIR',
        );
        assert.notEqual(cliRes.json.pid, suiteCtl.daemon.pid);
      });
    });

    it('[T1][F4] F4-T1-06: defaults to ~/.local/state/agent-delegate-v2 (0700) when state-dir flag and env are omitted', async () => {
      const world = createTestWorld({ label: 'f4-default-home' });
      let daemon = null;
      try {
        daemon = await startDaemon({
          stateDir: undefined,
          fakeHome: world.fakeHome,
          omitStateDirEnv: true,
          omitStateDirFlag: true,
          env: {
            HOME: world.fakeHome,
            USERPROFILE: world.fakeHome,
          },
          tracker: world.tracker,
        });
        const expectedDefaultDir = path.join(world.fakeHome, '.local/state/agent-delegate-v2');
        assert.equal(
          fs.existsSync(expectedDefaultDir),
          true,
          'Default ~/.local/state/agent-delegate-v2 must be created',
        );
        assertMode(expectedDefaultDir, 0o700, 'default stateDir');
        assertMode(path.join(expectedDefaultDir, 'daemon_token'), 0o600, 'default daemon_token');
      } finally {
        if (daemon) await daemon.stop();
        await world.cleanup();
      }
    });
  });

  describe('[T1][F5] node:sqlite WAL Engine & 14-Table Schema', () => {
    it('[T1][F5] F5-T1-01: creates canonical <stateDir>/state.sqlite with persistent WAL journal_mode', async () => {
      const { daemon } = suiteCtl;
      const canonicalDbPath = path.join(daemon.stateDir, 'state.sqlite');
      assert.equal(
        fs.existsSync(canonicalDbPath),
        true,
        'Canonical <stateDir>/state.sqlite must exist (SPEC.md §4.6)',
      );

      const health = await daemon.http.getHealth();
      assert.equal(health.status, 200);
      assert.equal(health.json.sqliteWal, true);

      const db = daemon.openDb({ readOnly: true });
      try {
        const pragmas = inspectPragmas(db);
        assert.equal(pragmas.journalMode, 'wal');
      } finally {
        db.close();
      }
    });

    it('[T1][F5] F5-T1-02: tracks schema_migrations idempotently across multiple daemon restarts without duplicating rows', async () => {
      await withFreshDaemon({ label: 'f5-migrations' }, async (daemon1, world) => {
        let mig1;
        const db1 = daemon1.openDb({ readOnly: true });
        try {
          mig1 = normalizeRows(db1.prepare('SELECT * FROM schema_migrations').all());
          assert.ok(mig1.length >= 1, 'schema_migrations must contain >= 1 applied migration');
        } finally {
          db1.close();
        }

        await daemon1.stop();

        // Write a workspace row between restarts to confirm existing user data survives intact
        let insertedWs;
        const rwDb = daemon1.openDb({ readOnly: false });
        try {
          insertedWs = insertMinimalValidRow(rwDb, 'workspaces', {
            id: 'ws-persist-check',
            name: 'Persist Check Workspace',
          });
        } finally {
          rwDb.close();
        }

        for (let r = 0; r < 2; r += 1) {
          const restarted = await startDaemon({
            stateDir: daemon1.stateDir,
            fakeHome: world.fakeHome,
            tracker: world.tracker,
          });
          try {
            const checkDb = restarted.openDb({ readOnly: true });
            try {
              const migNow = normalizeRows(
                checkDb.prepare('SELECT * FROM schema_migrations').all(),
              );
              assert.equal(
                migNow.length,
                mig1.length,
                'schema_migrations row count must not duplicate on restart',
              );
              const wsRow = checkDb
                .prepare('SELECT id, name FROM workspaces WHERE id = ?')
                .get(insertedWs.id);
              assert.equal(wsRow?.name, 'Persist Check Workspace');
            } finally {
              checkDb.close();
            }
          } finally {
            await restarted.stop();
          }
        }
      });
    });

    it('[T1][F5] F5-T1-03: initializes all 14 v0.1 tables plus schema_migrations in sqlite_master', () => {
      const db = suiteCtl.daemon.openDb({ readOnly: true });
      try {
        const actualTables = new Set(listTables(db));
        for (const requiredTable of REQUIRED_SQLITE_TABLES) {
          assert.equal(
            actualTables.has(requiredTable),
            true,
            `Missing required SQLite table "${requiredTable}". Found: ${[...actualTables].join(', ')}`,
          );
        }
      } finally {
        db.close();
      }
    });

    it('[T1][F5] F5-T1-04: defines exact required columns on events_log (7 cols) and process_runs (17 cols)', () => {
      const db = suiteCtl.daemon.openDb({ readOnly: true });
      try {
        const eventCols = getTableColumns(db, 'events_log').map((c) => c.name);
        for (const expectedCol of [
          'seq_id',
          'event_type',
          'workspace_id',
          'channel_id',
          'run_id',
          'payload_json',
          'created_at',
        ]) {
          assert.equal(
            eventCols.includes(expectedCol),
            true,
            `events_log missing column "${expectedCol}" (got ${eventCols.join(', ')})`,
          );
        }

        const procCols = getTableColumns(db, 'process_runs').map((c) => c.name);
        for (const expectedCol of [
          'id',
          'backend',
          'status',
          'pid',
          'pgid',
          'boot_id',
          'process_start_ticks',
          'systemd_unit',
          'command_json',
          'cwd',
          'log_path',
          'stderr_path',
          'stop_requested',
          'exit_code',
          'signal',
          'started_at',
          'finished_at',
        ]) {
          assert.equal(
            procCols.includes(expectedCol),
            true,
            `process_runs missing column "${expectedCol}" (got ${procCols.join(', ')})`,
          );
        }
      } finally {
        db.close();
      }
    });

    it('[T1][F5] F5-T1-05: persists process_runs and ascending events_log rows end-to-end during Fake CLI execution', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f5-run' });
      const seqBefore = await daemon.latestSeqId();

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'pi',
        prompt: '[scenario:happy-chat] verify sqlite persistence',
        cwd: repo.repoDir,
      });

      await eventually(
        async () => {
          const r = await daemon.http.getDriverRun(runId);
          return r.status === 200 && r.json?.status === 'completed';
        },
        { timeoutMs: 12_000, message: `Driver run ${runId} did not complete` },
      );

      let evRows;
      const db = daemon.openDb({ readOnly: true });
      try {
        const runs = queryProcessRuns(db);
        assert.ok(runs.length >= 1, 'Expected >= 1 row in process_runs');
        const completedRun = runs.find((r) => r.status === 'completed' && r.exit_code === 0);
        assert.ok(completedRun, 'Expected completed process_runs row with exit_code = 0');
        assert.ok(completedRun.started_at && completedRun.finished_at);
        assert.equal(fs.existsSync(completedRun.log_path), true);

        evRows = queryEventsLog(db, { afterSeq: seqBefore });
        assert.ok(evRows.length >= 2, 'Expected turn events persisted in events_log');
        assertMonotonicEnvelopes(evRows);
      } finally {
        db.close();
      }

      const httpEvents = await daemon.http.getEvents({ afterSeq: seqBefore, limit: 200 });
      assert.equal(httpEvents.status, 200);
      assert.equal(httpEvents.json.events.length, evRows.length);
    });

    it('[T1][F5] F5-T1-06: declares relational foreign keys across domain tables and cascades workspace deletes', () => {
      const { daemon, world } = suiteCtl;
      const copyDb = copyStateDbForIsolatedMutation(
        daemon.stateDir,
        path.join(world.rootDir, 'f5-fk-cascade'),
        world.tracker,
      );

      try {
        const childTablesRequiringFk = [
          'channels',
          'channel_members',
          'messages',
          'room_agent_sessions',
          'requirement_cards',
          'execution_plans',
          'subtasks',
          'subtask_runs',
        ];
        for (const tbl of childTablesRequiringFk) {
          const fks = getForeignKeys(copyDb, tbl);
          assert.ok(fks.length >= 1, `Expected declared FOREIGN KEY on table "${tbl}"`);
        }

        insertMinimalValidRow(copyDb, 'workspaces', { id: 'ws-cascade-1', name: 'Cascade Test' });
        insertMinimalValidRow(copyDb, 'channels', {
          id: 'ch-cascade-1',
          workspace_id: 'ws-cascade-1',
          type: 'group',
          title: 'Room 1',
          // The table-level CHECK requires all four group-room fields to be NON-NULL for
          // type='group' (migrations.ts CHECK); the generic builder skips nullable columns, so
          // supply the same defaults the product repository applies (channels.ts create path).
          room_mode: 'consensus',
          max_auto_turns: 5,
          auto_turns_remaining: 5,
          is_paused_for_user: 0,
        });

        const msgCols = getTableColumns(copyDb, 'messages');
        const msgIdCol = msgCols.find((c) => c.name === 'id');
        const msgFks = getForeignKeys(copyDb, 'messages');
        const msgHasWsCol =
          msgCols.some((c) => c.name === 'workspace_id') ||
          msgFks.some((fk) => fk.from === 'workspace_id');
        const msgOverrides = {
          channel_id: 'ch-cascade-1',
          content: 'Hello room',
          ...(msgHasWsCol ? { workspace_id: 'ws-cascade-1' } : {}),
          ...(msgIdCol &&
          String(msgIdCol.type || '')
            .toUpperCase()
            .includes('INT')
            ? { id: 101 }
            : { id: 'msg-cascade-1' }),
        };
        insertMinimalValidRow(copyDb, 'messages', msgOverrides);

        const beforeCount = copyDb
          .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE channel_id = ?')
          .get('ch-cascade-1');
        assert.equal(Number(beforeCount.cnt), 1);

        copyDb.prepare('DELETE FROM workspaces WHERE id = ?').run('ws-cascade-1');

        const chAfter = copyDb
          .prepare('SELECT COUNT(*) AS cnt FROM channels WHERE id = ?')
          .get('ch-cascade-1');
        const msgAfter = copyDb
          .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE channel_id = ?')
          .get('ch-cascade-1');
        assert.equal(
          Number(chAfter.cnt),
          0,
          'Deleting workspace must cascade-delete child channels',
        );
        assert.equal(
          Number(msgAfter.cnt),
          0,
          'Deleting workspace must cascade-delete child messages',
        );
      } finally {
        copyDb.close();
      }
    });
  });

  describe('[T1][F6] 3-Tier Process Tree Supervisor', () => {
    it('[T1][F6] F6-T1-01: auto-detects Tier 2 "subreaper" backend on systemd-user-less Linux host (or process_group on non-Linux)', async () => {
      const expectedBackend = process.platform === 'linux' ? 'subreaper' : 'process_group';
      await withFreshDaemon(
        { label: 'f6-auto-tier', supervisorBackend: 'auto' },
        async (daemon, world) => {
          const health = await daemon.http.getHealth();
          assert.equal(health.status, 200);
          assert.equal(
            health.json.supervisorBackend,
            expectedBackend,
            `auto backend must select ${expectedBackend} on ${process.platform}`,
          );

          const doctor = await daemon.http.getDoctor();
          assert.equal(doctor.status, 200);
          assert.match(JSON.stringify(doctor.json), new RegExp(expectedBackend, 'i'));

          const repo = world.createGitRepo({ label: 'f6-auto-repo' });
          const { runId } = await launchDriverRun(daemon, {
            adapterId: 'claude-code',
            prompt: '[scenario:happy-chat] auto backend check',
            cwd: repo.repoDir,
          });
          await eventually(async () => {
            const r = await daemon.http.getDriverRun(runId);
            return r.json?.status === 'completed';
          });

          const db = daemon.openDb({ readOnly: true });
          try {
            const runs = queryProcessRuns(db);
            assert.equal(runs[runs.length - 1]?.backend, expectedBackend);
          } finally {
            db.close();
          }
        },
      );
    });

    it('[T1][F6] F6-T1-02: executes subreaper-wrapper.py and records Linux boot_id + numeric process_start_ticks', async () => {
      assert.equal(fs.existsSync(SUBREAPER_SCRIPT), true, 'subreaper-wrapper.py must exist');

      if (process.platform !== 'linux') {
        const failWorld = createTestWorld({ label: 'f6-subreaper-nonlinux' });
        try {
          const fail = await expectDaemonStartupFailure({
            stateDir: failWorld.stateDir,
            fakeHome: failWorld.fakeHome,
            supervisorBackend: 'subreaper',
            tracker: failWorld.tracker,
          });
          assert.match(`${fail.stderr}\n${fail.stdout}`, /subreaper|Linux-only/i);
        } finally {
          await failWorld.cleanup();
        }
        return;
      }

      await withFreshDaemon(
        { label: 'f6-subreaper-id', supervisorBackend: 'subreaper' },
        async (daemon, world) => {
          const repo = world.createGitRepo();
          const { runId } = await launchDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] subreaper proc identity',
            cwd: repo.repoDir,
          });
          await eventually(async () => {
            const r = await daemon.http.getDriverRun(runId);
            return r.json?.status === 'completed';
          });

          const db = daemon.openDb({ readOnly: true });
          try {
            const row = queryProcessRuns(db)[0];
            assert.ok(row, 'Expected process_runs row');
            assert.equal(row.backend, 'subreaper');
            assert.equal(Number.isInteger(row.pid) && row.pid > 0, true);
            assert.equal(row.boot_id, readLinuxBootId());
            assert.match(String(row.process_start_ticks || ''), /^\d+$/);
          } finally {
            db.close();
          }
        },
      );
    });

    it('[T1][F6] F6-T1-03: supports explicit AGENT_DELEGATE_SUPERVISOR_BACKEND=process_group Tier 3 execution', async () => {
      await withFreshDaemon(
        { label: 'f6-pgid', supervisorBackend: 'process_group' },
        async (daemon, world) => {
          const health = await daemon.http.getHealth();
          assert.equal(health.status, 200);
          assert.equal(health.json.supervisorBackend, 'process_group');

          const repo = world.createGitRepo();
          const { runId } = await launchDriverRun(daemon, {
            adapterId: 'claude-code',
            prompt: '[scenario:happy-chat] process_group tier',
            cwd: repo.repoDir,
          });
          await eventually(async () => {
            const r = await daemon.http.getDriverRun(runId);
            return r.json?.status === 'completed';
          });

          const db = daemon.openDb({ readOnly: true });
          try {
            const row = queryProcessRuns(db)[0];
            assert.equal(row.backend, 'process_group');
            assert.equal(row.status, 'completed');
            assert.equal(row.exit_code, 0);
            assert.ok(Number(row.pid) > 0);
            assert.ok(Number(row.pgid) > 0);
          } finally {
            db.close();
          }
        },
      );
    });

    it('[T1][F6] F6-T1-04: aborts [scenario:hang] via SIGTERM->SIGKILL escalation and emits turn_failed(aborted)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f6-abort' });
      const seqBefore = await daemon.latestSeqId();

      const { runId } = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] wait until aborted',
        cwd: repo.repoDir,
      });

      let supervisedPid = null;
      await eventually(
        async () => {
          const db = daemon.openDb({ readOnly: true });
          try {
            const rows = queryProcessRuns(db).filter((r) => r.status === 'running' && r.pid > 0);
            if (rows.length > 0) {
              supervisedPid = rows[rows.length - 1].pid;
              return true;
            }
            return false;
          } finally {
            db.close();
          }
        },
        { timeoutMs: 8_000, message: 'Expected running process_runs row with live pid' },
      );

      const abortRes = await daemon.http.abortDriverRun(runId);
      assert.equal(abortRes.status, 200, `Abort failed: ${abortRes.text}`);
      assert.equal(abortRes.json?.aborted, true);

      await eventually(() => isProcessFullyReaped(supervisedPid), {
        timeoutMs: 8_000,
        message: `Supervised PID ${supervisedPid} was not reaped after abort`,
      });

      const db = daemon.openDb({ readOnly: true });
      try {
        const row = queryProcessRuns(db).find((r) => r.pid === supervisedPid);
        assert.equal(row?.stop_requested, 1);
        assert.equal(row?.status, 'stopped');
        assert.ok(row?.finished_at);
      } finally {
        db.close();
      }

      const eventsRes = await daemon.http.getEvents({ afterSeq: seqBefore, limit: 200 });
      const failedEvt = eventsRes.json.events.find((e) => {
        const p = e.payload?.event || e.payload;
        return (
          (e.event_type?.includes('turn_failed') || p?.type === 'turn_failed') &&
          (e.run_id === runId || p?.runId === runId)
        );
      });
      assert.ok(failedEvt, 'Expected turn_failed event after user abort');
      const inner = failedEvt.payload?.event || failedEvt.payload;
      assert.equal(inner.reason, 'aborted');
    });

    it('[T1][F6] F6-T1-05: exercises Tier 1 "systemd" unit construction via synthetic systemctl & systemd-run PATH shims', async () => {
      const world = createTestWorld({ label: 'f6-systemd-shim' });
      if (process.platform !== 'linux') {
        try {
          const fail = await expectDaemonStartupFailure({
            stateDir: world.stateDir,
            fakeHome: world.fakeHome,
            supervisorBackend: 'systemd',
            tracker: world.tracker,
          });
          assert.match(`${fail.stderr}\n${fail.stdout}`, /systemd|Linux-only/i);
        } finally {
          await world.cleanup();
        }
        return;
      }
      const shimBinDir = path.join(world.rootDir, 'systemd-bin');
      const argvLogPath = path.join(world.rootDir, 'systemd-run-argv.jsonl');

      world.writeCliStub(
        'systemctl',
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('show-environment')) {
  process.stdout.write('PATH=/usr/bin:/bin\\n');
  process.exit(0);
}
process.exit(0);
`,
        { mode: 0o755 },
      );

      world.writeCliStub(
        'systemd-run',
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(args) + '\\n');

let cmdIdx = args.indexOf('--');
if (cmdIdx >= 0) {
  cmdIdx += 1;
} else {
  cmdIdx = 0;
  while (cmdIdx < args.length) {
    const a = args[cmdIdx];
    if (a === '--unit' || a === '-u' || a === '--property' || a === '-p' || a === '--working-directory' || a === '--setenv' || a === '-E' || a === '--description' || a === '--slice') {
      cmdIdx += 2;
    } else if (a.startsWith('-')) {
      cmdIdx += 1;
    } else {
      break;
    }
  }
}
const targetCmd = args[cmdIdx];
const targetArgs = args.slice(cmdIdx + 1);
if (!targetCmd) process.exit(0);
const child = spawn(targetCmd, targetArgs, { stdio: 'inherit', env: process.env });
child.on('exit', (code, sig) => {
  if (sig) process.kill(process.pid, sig);
  process.exit(code ?? 0);
});
`,
        { mode: 0o755 },
      );

      // Move shims into dedicated shimBinDir prepended to PATH
      fs.mkdirSync(shimBinDir, { recursive: true, mode: 0o700 });
      fs.renameSync(path.join(world.stubsDir, 'systemctl'), path.join(shimBinDir, 'systemctl'));
      fs.renameSync(path.join(world.stubsDir, 'systemd-run'), path.join(shimBinDir, 'systemd-run'));

      let daemon = null;
      try {
        daemon = await startDaemon({
          stateDir: world.stateDir,
          fakeHome: world.fakeHome,
          supervisorBackend: 'systemd',
          env: {
            PATH: `${shimBinDir}:${process.env.PATH || '/usr/bin:/bin'}`,
          },
          tracker: world.tracker,
        });

        const health = await daemon.http.getHealth();
        assert.equal(health.status, 200);
        assert.equal(health.json.supervisorBackend, 'systemd');

        const repo = world.createGitRepo();
        const { runId } = await launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] systemd tier check',
          cwd: repo.repoDir,
        });
        await eventually(
          async () => {
            const r = await daemon.http.getDriverRun(runId);
            return r.json?.status === 'completed';
          },
          { timeoutMs: 12_000 },
        );

        assert.equal(fs.existsSync(argvLogPath), true, 'systemd-run shim must be invoked');
        const loggedCalls = fs
          .readFileSync(argvLogPath, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
        const runCall = loggedCalls[loggedCalls.length - 1].join(' ');
        assert.match(runCall, /--user/);
        assert.match(runCall, /--collect/);
        assert.match(runCall, /KillMode=control-group/);

        const db = daemon.openDb({ readOnly: true });
        try {
          const row = queryProcessRuns(db)[0];
          assert.equal(row.backend, 'systemd');
          assert.equal(typeof row.systemd_unit, 'string');
          assert.ok(row.systemd_unit.length > 0, 'process_runs.systemd_unit must be populated');
        } finally {
          db.close();
        }
      } finally {
        if (daemon) await daemon.stop();
        await world.cleanup();
      }
    });

    it('[T1][F6] F6-T1-06: isolates concurrent process trees so aborting one hanging run leaves sibling runs intact', async () => {
      const { daemon, world } = suiteCtl;
      const repoHang = world.createGitRepo({ label: 'f6-iso-hang' });
      const repoChat1 = world.createGitRepo({ label: 'f6-iso-c1' });
      const repoChat2 = world.createGitRepo({ label: 'f6-iso-c2' });

      const hangRun = await launchDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] isolate me',
        cwd: repoHang.repoDir,
      });

      await eventually(async () => {
        const r = await daemon.http.getDriverRun(hangRun.runId);
        return r.json?.status === 'running';
      });

      const [chat1, chat2] = await Promise.all([
        launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] sibling one',
          cwd: repoChat1.repoDir,
        }),
        launchDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-chat] sibling two',
          cwd: repoChat2.repoDir,
        }),
      ]);

      const abortRes = await daemon.http.abortDriverRun(hangRun.runId);
      assert.equal(abortRes.status, 200);

      await eventually(
        async () => {
          const [r1, r2, rH] = await Promise.all([
            daemon.http.getDriverRun(chat1.runId),
            daemon.http.getDriverRun(chat2.runId),
            daemon.http.getDriverRun(hangRun.runId),
          ]);
          return (
            r1.json?.status === 'completed' &&
            r2.json?.status === 'completed' &&
            ['aborted', 'failed', 'stopped', 'cancelled'].includes(rH.json?.status)
          );
        },
        {
          timeoutMs: 12_000,
          message: 'Expected sibling runs to finish completed while hung run aborted',
        },
      );
    });
  });
});
