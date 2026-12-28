import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  REQUIRED_STATE_SUBDIRS,
  assertMode,
  assertNoGroupOrWorldBits,
  copyStateDbForIsolatedMutation,
  createTestWorld,
  eventually,
  expectDaemonStartupFailure,
  findZombieDescendants,
  getTableColumns,
  getTableDdl,
  isProcessAlive,
  isProcessFullyReaped,
  normalizeRows,
  queryProcessRuns,
  readProcStat,
  resolveStateDbPath,
  startDaemon,
  withFreshDaemon,
} from '../harness/index.mjs';

async function launchDriverRun(
  daemon,
  { adapterId = 'pi', prompt, cwd, trustMode = 'full_trust' },
) {
  const body = { adapterId, prompt, cwd, trustMode };
  let res = await daemon.http.startDriverRun(body);
  if (res.status === 400 && /adapter\b/i.test(res.text) && !/adapterId/i.test(res.text)) {
    res = await daemon.http.startDriverRun({ adapter: adapterId, prompt, cwd, trustMode });
  }
  return res;
}

describe('[T2] Security, Boundary & Failure Tests for State Root, SQLite & Supervisor (F4-F6)', () => {
  describe('[T2][F4] Permissive Umask, Mode Hardening, Collisions & Token Secret Hygiene', () => {
    it('[T2][F4] F4-T2-01: enforces 0700 dirs and 0600 secret files even when spawned under permissive umask 0000', async () => {
      await withFreshDaemon({ label: 'f4-umask-0000', umask: '0000' }, async (daemon) => {
        assertMode(daemon.stateDir, 0o700, 'stateDir under umask 0000');
        for (const sub of REQUIRED_STATE_SUBDIRS) {
          assertNoGroupOrWorldBits(
            path.join(daemon.stateDir, sub),
            `subdir ${sub} under umask 0000`,
          );
        }
        assertMode(
          path.join(daemon.stateDir, 'daemon_token'),
          0o600,
          'daemon_token under umask 0000',
        );
        assertMode(
          path.join(daemon.stateDir, 'daemon.json'),
          0o600,
          'daemon.json under umask 0000',
        );
      });
    });

    it('[T2][F4] F4-T2-02: remediates or rejects pre-existing world-readable 0755 stateDir and 0644 daemon_token', async () => {
      // Ambiguity Guard #4: Either tightens modes to 0700/0600 on boot OR refuses startup cleanly; NEVER runs with 0644 token!
      const world = createTestWorld({ label: 'f4-loose-perms', preCreateStateDir: true });
      const tokenPath = path.join(world.stateDir, 'daemon_token');
      const presetToken = 'a1b2c3d4'.repeat(8);
      fs.chmodSync(world.stateDir, 0o755);
      fs.writeFileSync(tokenPath, `${presetToken}\n`, { mode: 0o644 });
      fs.chmodSync(tokenPath, 0o644);

      let daemon = null;
      try {
        try {
          daemon = await startDaemon({
            stateDir: world.stateDir,
            fakeHome: world.fakeHome,
            tracker: world.tracker,
            startupTimeoutMs: 8_000,
          });
        } catch (err) {
          assert.equal(
            Boolean(err?.isMissingEntrypoint),
            false,
            `Daemon entrypoint missing: ${err?.message}`,
          );
          assert.equal(
            Boolean(err?.timedOut),
            false,
            `Daemon timed out instead of rejecting loose permissions: ${err?.message}`,
          );
          assert.equal(
            Number.isInteger(err?.exitCode) && err.exitCode !== 0,
            true,
            `Refusing startup on loose permissions must exit with non-zero integer code, got ${String(err?.exitCode)}`,
          );
          assert.doesNotMatch(
            String(err?.stderr || ''),
            /Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError/,
            `Unexpected module/syntax load error: ${err?.stderr}`,
          );
          assert.ok(
            (err.stderr || '').length > 0,
            'Expected descriptive permission error on stderr',
          );
          return;
        }

        assertMode(world.stateDir, 0o700, 'remediated stateDir');
        assertMode(tokenPath, 0o600, 'remediated daemon_token');
        assertMode(path.join(world.stateDir, 'daemon.json'), 0o600, 'daemon.json');
      } finally {
        if (daemon) await daemon.stop();
        await world.cleanup();
      }
    });

    it('[T2][F4] F4-T2-03: fails fast with non-zero exit on regular-file stateDir collision or read-only parent dir', async () => {
      const world = createTestWorld({ label: 'f4-collision' });
      try {
        const fileCollisionPath = path.join(world.rootDir, 'not-a-directory');
        fs.writeFileSync(fileCollisionPath, 'blocking-file\n', { mode: 0o600 });

        const failFile = await expectDaemonStartupFailure({
          stateDir: fileCollisionPath,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        assert.notEqual(failFile.exitCode, 0);
        assert.equal(
          fs.existsSync(path.join(world.fakeHome, '.local/state/agent-delegate-v2')),
          false,
          'Daemon must not silently fall back to default stateDir on explicit stateDir failure',
        );

        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          const roParent = path.join(world.rootDir, 'ro-parent');
          fs.mkdirSync(roParent, { mode: 0o500 });
          fs.chmodSync(roParent, 0o500);

          const failRo = await expectDaemonStartupFailure({
            stateDir: path.join(roParent, 'nested-state'),
            fakeHome: world.fakeHome,
            tracker: world.tracker,
          });
          assert.notEqual(failRo.exitCode, 0);
        }
      } finally {
        await world.cleanup();
      }
    });

    it('[T2][F4] F4-T2-04: defends against empty (0-byte) or truncated ("short") daemon_token files', async () => {
      for (const badContent of ['', 'short']) {
        const world = createTestWorld({ label: 'f4-bad-token', preCreateStateDir: true });
        const tokenPath = path.join(world.stateDir, 'daemon_token');
        fs.writeFileSync(tokenPath, badContent, { mode: 0o600 });
        fs.chmodSync(tokenPath, 0o600);

        let daemon = null;
        try {
          try {
            daemon = await startDaemon({
              stateDir: world.stateDir,
              fakeHome: world.fakeHome,
              tracker: world.tracker,
              startupTimeoutMs: 8_000,
            });
          } catch (err) {
            assert.equal(
              Boolean(err?.isMissingEntrypoint),
              false,
              `Daemon entrypoint missing: ${err?.message}`,
            );
            assert.equal(
              Boolean(err?.timedOut),
              false,
              `Daemon timed out instead of rejecting invalid token: ${err?.message}`,
            );
            assert.equal(
              Number.isInteger(err?.exitCode) && err.exitCode !== 0,
              true,
              `Expected non-zero integer exitCode on invalid token, got ${String(err?.exitCode)}`,
            );
            assert.doesNotMatch(
              String(err?.stderr || ''),
              /Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError/,
              `Unexpected module/syntax load error: ${err?.stderr}`,
            );
            continue;
          }

          // If Daemon regenerated a valid token on startup, verify 64-char hex + 401 on empty/short tokens
          const activeToken = daemon.readToken();
          assert.match(activeToken, /^[0-9a-f]{64}$/i);
          assertMode(tokenPath, 0o600, 'regenerated daemon_token');

          const resEmpty = await daemon.http.getHealth({ authorizationHeader: 'Bearer ' });
          assert.equal(resEmpty.status, 401);
          const resShort = await daemon.http.getHealth({ token: 'short' });
          assert.equal(resShort.status, 401);
        } finally {
          if (daemon) await daemon.stop();
          await world.cleanup();
        }
      }
    });

    it('[T2][F4] F4-T2-05: handles deeply nested AGENT_DELEGATE_STATE_DIR paths containing spaces and Unicode CJK', async () => {
      const world = createTestWorld({ label: 'f4-unicode' });
      const unicodeStateDir = path.join(world.rootDir, 'deep', '层 级', 'agent state 🚀', 'v2');
      let daemon = null;
      try {
        daemon = await startDaemon({
          stateDir: unicodeStateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        assertMode(unicodeStateDir, 0o700, 'Unicode nested stateDir');
        assertMode(path.join(unicodeStateDir, 'daemon_token'), 0o600, 'Unicode daemon_token');
        assertMode(path.join(unicodeStateDir, 'daemon.json'), 0o600, 'Unicode daemon.json');

        const health = await daemon.http.getHealth();
        assert.equal(health.status, 200);
        assert.equal(health.json.ok, true);
        assert.equal(health.json.sqliteWal, true);
      } finally {
        if (daemon) await daemon.stop();
        await world.cleanup();
      }
    });

    it('[T2][F4] F4-T2-06: never leaks daemon_token in stdout, stderr, daemon.json, /api/health, or /api/doctor', async () => {
      await withFreshDaemon({ label: 'f4-no-secret-leak' }, async (daemon) => {
        const secret = daemon.readToken();
        assert.equal(secret.length, 64);

        const health = await daemon.http.getHealth();
        const doctor = await daemon.http.getDoctor();
        const rawDaemonJson = fs.readFileSync(path.join(daemon.stateDir, 'daemon.json'), 'utf8');

        assert.equal(
          daemon.getStdout().includes(secret),
          false,
          'daemon_token leaked in daemon stdout',
        );
        assert.equal(
          daemon.getStderr().includes(secret),
          false,
          'daemon_token leaked in daemon stderr',
        );
        assert.equal(rawDaemonJson.includes(secret), false, 'daemon_token leaked in daemon.json');
        assert.equal(health.text.includes(secret), false, 'daemon_token leaked in /api/health');
        assert.equal(doctor.text.includes(secret), false, 'daemon_token leaked in /api/doctor');
      });
    });
  });

  describe('[T2][F5] SQLite AUTOINCREMENT, Constraints, Concurrent WAL Stress & Corruption Defense', () => {
    it('[T2][F5] F5-T2-01: enforces events_log INTEGER PRIMARY KEY AUTOINCREMENT so deleted seq_ids are never reused', async () => {
      await withFreshDaemon({ label: 'f5-autoincrement' }, async (daemon1, world) => {
        const dbRo = daemon1.openDb({ readOnly: true });
        const ddl = getTableDdl(dbRo, 'events_log') || '';
        dbRo.close();
        assert.match(
          ddl,
          /INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/i,
          'events_log must declare AUTOINCREMENT',
        );

        const repo = world.createGitRepo();
        const runRes = await launchDriverRun(daemon1, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] emit initial events',
          cwd: repo.repoDir,
        });
        const runId1 = runRes.json?.runId ?? runRes.json?.id;
        await eventually(async () => {
          const r = await daemon1.http.getDriverRun(runId1);
          return r.json?.status === 'completed';
        });

        const maxSeqBefore = await daemon1.latestSeqId();
        assert.ok(maxSeqBefore >= 2, `Expected >= 2 events, got ${maxSeqBefore}`);

        await daemon1.stop();

        // Delete all rows including tail row in events_log to simulate compaction/pruning
        const rwDb = daemon1.openDb({ readOnly: false });
        const seqRows = normalizeRows(
          rwDb.prepare("SELECT name, seq FROM sqlite_sequence WHERE name = 'events_log'").all(),
        );
        assert.equal(seqRows.length, 1, 'sqlite_sequence must track events_log');
        rwDb.prepare('DELETE FROM events_log').run();
        rwDb.close();

        const daemon2 = await startDaemon({
          stateDir: daemon1.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        try {
          const runRes2 = await launchDriverRun(daemon2, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] post-compaction event',
            cwd: repo.repoDir,
          });
          const runId2 = runRes2.json?.runId ?? runRes2.json?.id;
          await eventually(async () => {
            const r = await daemon2.http.getDriverRun(runId2);
            return r.json?.status === 'completed';
          });

          const eventsRes = await daemon2.http.getEvents({ afterSeq: 0, limit: 50 });
          assert.equal(eventsRes.status, 200);
          assert.ok(eventsRes.json.events.length >= 1);
          const firstNewSeq = eventsRes.json.events[0].seq_id;
          assert.ok(
            firstNewSeq >= maxSeqBefore + 1,
            `Expected post-delete seq_id >= ${maxSeqBefore + 1}, got ${firstNewSeq} (reused deleted seq_id!)`,
          );
        } finally {
          await daemon2.stop();
        }
      });
    });

    it('[T2][F5] F5-T2-02: rejects orphan child inserts into channels and subtask_runs with FOREIGN KEY constraint failed', async () => {
      await withFreshDaemon({ label: 'f5-fk-reject' }, async (daemon, world) => {
        const copyDb = copyStateDbForIsolatedMutation(
          daemon.stateDir,
          path.join(world.rootDir, 'fk-copy'),
          world.tracker,
        );
        const boolColRe = /^(?:is_|has_|stop_requested|optional|enabled|disabled)/i;

        try {
          const insertWithMissingParent = (tableName, fkOverrides) => {
            const cols = getTableColumns(copyDb, tableName);
            const nowIso = new Date().toISOString();
            const row = {};
            for (const col of cols) {
              const name = col.name;
              const upperType = String(col.type || '').toUpperCase();
              if (Object.prototype.hasOwnProperty.call(fkOverrides, name)) {
                row[name] = fkOverrides[name];
                continue;
              }
              if (col.pk === 1 && upperType.includes('INT')) {
                continue;
              }
              if (col.dflt_value !== null && col.dflt_value !== undefined && col.pk === 0) {
                continue;
              }
              if (col.notnull === 0 && col.pk === 0) {
                continue;
              }
              if (upperType.includes('INT')) {
                row[name] = boolColRe.test(name) ? 0 : 1;
              } else if (upperType.includes('REAL') || upperType.includes('FLOA')) {
                row[name] = 0.0;
              } else if (name.endsWith('_at') || name.includes('timestamp')) {
                row[name] = nowIso;
              } else if (
                name === 'metadata' ||
                name === 'metadata_json' ||
                name.includes('metadata')
              ) {
                row[name] = '{}';
              } else if (
                name.endsWith('_json') ||
                name === 'depends_on' ||
                name === 'allow_paths' ||
                name === 'out_of_scope_paths'
              ) {
                row[name] = '[]';
              } else if (name === 'type') {
                row[name] = 'group';
              } else if (name === 'room_mode') {
                row[name] = 'consensus';
              } else if (name === 'default_trust_mode' || name === 'trust_mode') {
                row[name] = 'sandbox_smart';
              } else if (name === 'adapter' || name === 'adapter_id') {
                row[name] = 'claude-code';
              } else if (name === 'source') {
                row[name] = 'user';
              } else if (name === 'sender_type' || name === 'role') {
                row[name] = 'user';
              } else if (name === 'status') {
                row[name] = 'running';
              } else {
                row[name] = `x-${name}`;
              }
            }
            const keys = Object.keys(row);
            copyDb
              .prepare(
                `INSERT INTO ${tableName} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
              )
              .run(...keys.map((k) => row[k]));
          };

          assert.throws(
            () =>
              insertWithMissingParent('channels', {
                id: 'ch-bad',
                workspace_id: 'nonexistent-ws',
                // The table-level CHECK requires all four group-room fields NON-NULL for
                // type='group'; the generic builder skips nullable columns, so supply the product
                // repository's defaults — otherwise the CHECK fires before the FK being asserted.
                room_mode: 'consensus',
                max_auto_turns: 5,
                auto_turns_remaining: 5,
                is_paused_for_user: 0,
              }),
            /FOREIGN KEY constraint failed/i,
          );
          assert.throws(
            () =>
              insertWithMissingParent('subtask_runs', {
                id: 'sr-bad',
                subtask_id: 'nonexistent-subtask',
                process_run_id: 'nonexistent-pr',
              }),
            /FOREIGN KEY constraint failed/i,
          );
        } finally {
          copyDb.close();
        }
      });
    });

    it('[T2][F5] F5-T2-03: enforces UNIQUE constraint on skills_index.name and NOT NULL constraints on core tables', async () => {
      await withFreshDaemon({ label: 'f5-unique-notnull' }, async (daemon, world) => {
        const copyDb = copyStateDbForIsolatedMutation(
          daemon.stateDir,
          path.join(world.rootDir, 'unique-copy'),
          world.tracker,
        );
        const boolColRe = /^(?:is_|has_|stop_requested|optional|enabled|disabled)/i;

        try {
          const skillCols = getTableColumns(copyDb, 'skills_index');
          const buildSkillRow = (id, skillName) => {
            const nowIso = new Date().toISOString();
            const r = {};
            for (const c of skillCols) {
              const name = c.name;
              const upperType = String(c.type || '').toUpperCase();
              if (name === 'id') {
                r.id = upperType.includes('INT') ? Number(id.replace(/\D/g, '') || 1) : id;
                continue;
              }
              if (name === 'name') {
                r.name = skillName;
                continue;
              }
              if (c.dflt_value !== null && c.dflt_value !== undefined && c.pk === 0) {
                continue;
              }
              if (c.notnull === 0 && c.pk === 0) {
                continue;
              }
              if (upperType.includes('INT')) {
                r[name] = boolColRe.test(name) ? 0 : 1;
              } else if (upperType.includes('REAL') || upperType.includes('FLOA')) {
                r[name] = 0.0;
              } else if (name.endsWith('_at') || name.includes('timestamp')) {
                r[name] = nowIso;
              } else if (name === 'source') {
                r[name] = 'user';
              } else if (
                name === 'metadata' ||
                name === 'metadata_json' ||
                name.includes('metadata')
              ) {
                r[name] = '{}';
              } else if (name.endsWith('_json')) {
                r[name] = '[]';
              } else if (name.includes('path') || name.includes('dir') || name.includes('file')) {
                r[name] = `/skills/${skillName}/SKILL.md`;
              } else {
                r[name] = `skill-${name}`;
              }
            }
            return r;
          };

          const s1 = buildSkillRow('sk-1', 'duplicate-skill');
          const s2 = buildSkillRow('sk-2', 'duplicate-skill');
          const keys = Object.keys(s1);
          const stmt = copyDb.prepare(
            `INSERT INTO skills_index (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
          );
          stmt.run(...keys.map((k) => s1[k]));
          assert.throws(() => stmt.run(...keys.map((k) => s2[k])), /UNIQUE constraint failed/i);

          assert.throws(() => {
            copyDb
              .prepare(
                'INSERT INTO events_log (event_type, payload_json, created_at) VALUES (NULL, ?, ?)',
              )
              .run('{}', new Date().toISOString());
          }, /NOT NULL constraint failed/i);

          assert.throws(() => {
            copyDb
              .prepare(
                'INSERT INTO events_log (event_type, payload_json, created_at) VALUES (?, NULL, ?)',
              )
              .run('test.evt', new Date().toISOString());
          }, /NOT NULL constraint failed/i);
        } finally {
          copyDb.close();
        }
      });
    });

    it('[T2][F5] F5-T2-04: sustains concurrent WAL writes across 3 Fake CLI runs + 100 external SQLite reads with zero SQLITE_BUSY', async () => {
      await withFreshDaemon({ label: 'f5-wal-stress' }, async (daemon, world) => {
        const repos = [
          world.createGitRepo({ label: 'wal-1' }),
          world.createGitRepo({ label: 'wal-2' }),
          world.createGitRepo({ label: 'wal-3' }),
        ];

        const runs = await Promise.all(
          repos.map((r, idx) =>
            launchDriverRun(daemon, {
              adapterId: idx % 2 === 0 ? 'claude-code' : 'pi',
              prompt: `[scenario:happy-tools] concurrent wal run ${idx}`,
              cwd: r.repoDir,
            }),
          ),
        );
        const runIds = runs.map((r) => r.json?.runId ?? r.json?.id);

        // Concurrently run 100 rapid external WAL read queries + HTTP /api/events polls
        const dbPath = resolveStateDbPath(daemon.stateDir);
        const externalReader = spawn(
          process.execPath,
          [
            '--disable-warning=ExperimentalWarning',
            '--input-type=module',
            '-e',
            `
            import { DatabaseSync } from 'node:sqlite';
            const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true, timeout: 5000 });
            let prevCount = 0;
            for (let i = 0; i < 100; i += 1) {
              const row = db.prepare('SELECT COUNT(*) AS c, COALESCE(MAX(seq_id), 0) AS m FROM events_log').get();
              if (Number(row.c) < prevCount) throw new Error('Count regressed');
              prevCount = Number(row.c);
              await new Promise((r) => setTimeout(r, 5));
            }
            db.close();
            console.log(JSON.stringify({ ok: true, finalCount: prevCount }));
            `,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        world.tracker.trackProcess(externalReader);

        const readerExit = await new Promise((resolve) => {
          let out = '';
          let err = '';
          externalReader.stdout.on('data', (c) => {
            out += c.toString('utf8');
          });
          externalReader.stderr.on('data', (c) => {
            err += c.toString('utf8');
          });
          externalReader.on('close', (code) => resolve({ code, out, err }));
        });
        assert.equal(
          readerExit.code,
          0,
          `External WAL reader failed with SQLITE_BUSY/error: ${readerExit.err}`,
        );

        await eventually(
          async () => {
            const statuses = await Promise.all(runIds.map((id) => daemon.http.getDriverRun(id)));
            return statuses.every((s) => s.status === 200 && s.json?.status === 'completed');
          },
          {
            timeoutMs: 15_000,
            message: 'Expected all 3 concurrent runs to complete without SQLITE_BUSY',
          },
        );

        assert.equal(daemon.getStderr().includes('SQLITE_BUSY'), false);
      });
    });

    it('[T2][F5] F5-T2-05: fails fast with non-zero exit when <stateDir>/state.sqlite contains corrupted header bytes', async () => {
      const world = createTestWorld({ label: 'f5-corrupt-db', preCreateStateDir: true });
      try {
        const corruptDbPath = path.join(world.stateDir, 'state.sqlite');
        fs.writeFileSync(
          corruptDbPath,
          Buffer.from('CORRUPTED_NOT_A_VALID_SQLITE_3_HEADER_00000000000000000000000000', 'utf8'),
          { mode: 0o600 },
        );

        const fail = await expectDaemonStartupFailure({
          stateDir: world.stateDir,
          fakeHome: world.fakeHome,
          tracker: world.tracker,
        });
        assert.notEqual(fail.exitCode, 0);
        assert.ok(
          fail.stderr.length > 0 || fail.stdout.length > 0,
          'Expected descriptive SQLite corruption error output',
        );
      } finally {
        await world.cleanup();
      }
    });

    it('[T2][F5] F5-T2-06: protects state.sqlite, -wal, and -shm files inside 0700 stateDir with zero world-writable bits', async () => {
      await withFreshDaemon({ label: 'f5-wal-perms' }, async (daemon) => {
        assertMode(daemon.stateDir, 0o700, 'stateDir boundary');
        const entries = fs
          .readdirSync(daemon.stateDir)
          .filter((n) => n.startsWith('state.sqlite') || /\.(sqlite|db)(-wal|-shm)?$/.test(n));
        assert.ok(entries.length >= 1, 'Expected state.sqlite* files in stateDir');
        for (const name of entries) {
          const full = path.join(daemon.stateDir, name);
          assertNoGroupOrWorldBits(full, `SQLite file ${name}`);
        }
      });
    });
  });

  describe('[T2][F6] Orphan setsid Grandchild Reaping, Invalid Backend & Crash/ENOENT Resilience', () => {
    it('[T2][F6] F6-T2-01: reaps detached setsid() + SIGTERM-ignoring grandchild on active abort under subreaper', async () => {
      const world = createTestWorld({ label: 'f6-orphan-abort' });
      const gcInfoPath = path.join(world.rootDir, 'grandchild-abort.json');

      const customPi = world.writeCliStub(
        'orphan-hang-pi',
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('0.5.0');
  process.exit(0);
}
if (process.argv.includes('--list-models')) {
  console.log('anthropic/claude-sonnet-4-5');
  process.exit(0);
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.exit(0);
}
process.stdin.resume();
process.stdout.write(JSON.stringify({ type: 'session', id: 'sess-orphan-1' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn_start' }) + '\\n');

const grandchild = spawn(
  process.execPath,
  ['-e', 'process.on("SIGTERM", () => {}); process.on("SIGINT", () => {}); setInterval(() => {}, 1000);'],
  { detached: true, stdio: 'ignore' }
);
grandchild.unref();
fs.writeFileSync(${JSON.stringify(gcInfoPath)}, JSON.stringify({ parentPid: process.pid, grandchildPid: grandchild.pid }));
setInterval(() => {}, 1000);
`,
      );

      let daemon = null;
      try {
        daemon = await startDaemon({
          stateDir: world.stateDir,
          fakeHome: world.fakeHome,
          supervisorBackend: process.platform === 'linux' ? 'subreaper' : 'process_group',
          binOverrides: { pi: customPi },
          tracker: world.tracker,
        });

        const repo = world.createGitRepo();
        const startRes = await launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:orphan-grandchild] spawn setsid sleeper and hang',
          cwd: repo.repoDir,
        });
        assert.ok(
          [200, 201, 202].includes(startRes.status),
          `startDriverRun failed: ${startRes.text}`,
        );
        const runId = startRes.json?.runId ?? startRes.json?.id;

        await eventually(() => fs.existsSync(gcInfoPath), {
          timeoutMs: 8_000,
          message: 'Timed out waiting for grandchild PID file',
        });

        const { parentPid, grandchildPid } = JSON.parse(fs.readFileSync(gcInfoPath, 'utf8'));
        world.tracker.trackPid(grandchildPid, grandchildPid, 'safety-net-grandchild');

        if (process.platform === 'linux') {
          const gcStat = readProcStat(grandchildPid);
          assert.ok(gcStat, 'Grandchild must be alive before abort');
          assert.equal(
            gcStat.sid,
            grandchildPid,
            'Grandchild must be a detached setsid() session leader',
          );
        } else {
          assert.equal(
            isProcessAlive(grandchildPid),
            true,
            'Grandchild must be alive before abort',
          );
        }

        const abortRes = await daemon.http.abortDriverRun(runId);
        assert.equal(abortRes.status, 200);

        await eventually(
          () => isProcessFullyReaped(parentPid) && isProcessFullyReaped(grandchildPid),
          {
            timeoutMs: 8_000,
            message: `supervisor failed to SIGKILL & reap grandchild ${grandchildPid}`,
          },
        );

        assert.deepEqual(findZombieDescendants(daemon.pid), []);
      } finally {
        if (daemon) await daemon.stop();
        await world.cleanup();
      }
    });

    it('[T2][F6] F6-T2-02: reaps lingering background setsid() + SIGTERM-ignoring grandchild on natural parent exit 0', async () => {
      const world = createTestWorld({ label: 'f6-orphan-natural' });
      if (process.platform !== 'linux') {
        try {
          const fail = await expectDaemonStartupFailure({
            stateDir: world.stateDir,
            fakeHome: world.fakeHome,
            supervisorBackend: 'subreaper',
            tracker: world.tracker,
          });
          assert.match(`${fail.stderr}\n${fail.stdout}`, /subreaper|Linux-only/i);
        } finally {
          await world.cleanup();
        }
        return;
      }
      const gcInfoPath = path.join(world.rootDir, 'grandchild-natural.json');

      const customPi = world.writeCliStub(
        'orphan-exit0-pi',
        `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  console.log('0.5.0');
  process.exit(0);
}
if (process.argv.includes('--list-models')) {
  console.log('anthropic/claude-sonnet-4-5');
  process.exit(0);
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.exit(0);
}
const sessionIdx = process.argv.indexOf('--session');
const sessionFile = sessionIdx >= 0 ? process.argv[sessionIdx + 1] : null;
const sessHeader = JSON.stringify({ type: 'session', id: 'sess-orphan-exit0' });
if (sessionFile) {
  fs.mkdirSync(require('node:path').dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, sessHeader + '\\n');
}
process.stdin.resume();

const grandchild = spawn(
  process.execPath,
  ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
  { detached: true, stdio: 'ignore' }
);
grandchild.unref();
fs.writeFileSync(${JSON.stringify(gcInfoPath)}, JSON.stringify({ grandchildPid: grandchild.pid }));

process.stdout.write(sessHeader + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn_start' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }] }) + '\\n');
process.exit(0);
`,
      );

      let daemon = null;
      try {
        daemon = await startDaemon({
          stateDir: world.stateDir,
          fakeHome: world.fakeHome,
          supervisorBackend: 'subreaper',
          binOverrides: { pi: customPi },
          tracker: world.tracker,
        });

        const repo = world.createGitRepo();
        const startRes = await launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:orphan-grandchild] natural exit 0',
          cwd: repo.repoDir,
        });
        assert.equal(
          [200, 201, 202].includes(startRes.status),
          true,
          `startDriverRun failed: ${startRes.text}`,
        );
        const runId = startRes.json?.runId ?? startRes.json?.id;
        assert.equal(typeof runId, 'string');

        await eventually(
          async () => {
            const r = await daemon.http.getDriverRun(runId);
            return r.status === 200 && r.json?.status === 'completed';
          },
          { timeoutMs: 10_000, message: 'Parent exit-0 run hung or failed to complete' },
        );

        const { grandchildPid } = JSON.parse(fs.readFileSync(gcInfoPath, 'utf8'));
        world.tracker.trackPid(grandchildPid, grandchildPid, 'safety-net-gc-exit0');

        await eventually(() => isProcessFullyReaped(grandchildPid), {
          timeoutMs: 8_000,
          message: `Background setsid grandchild ${grandchildPid} survived parent natural exit 0`,
        });
        assert.equal(isProcessFullyReaped(grandchildPid), true);
        assert.deepEqual(findZombieDescendants(daemon.pid), []);
      } finally {
        if (daemon) await daemon.stop();
        await world.cleanup();
      }
    });

    it('[T2][F6] F6-T2-03: rejects unknown AGENT_DELEGATE_SUPERVISOR_BACKEND values on startup', async () => {
      const world = createTestWorld({ label: 'f6-bad-backend' });
      try {
        const fail = await expectDaemonStartupFailure({
          stateDir: world.stateDir,
          fakeHome: world.fakeHome,
          supervisorBackend: 'invalid_mode_xyz',
          tracker: world.tracker,
        });
        assert.notEqual(fail.exitCode, 0);
        const combined = `${fail.stderr}\n${fail.stdout}`;
        assert.match(combined, /backend|subreaper|process_group|systemd|invalid/i);
      } finally {
        await world.cleanup();
      }
    });

    it('[T2][F6] F6-T2-04: refuses silent fallback when AGENT_DELEGATE_SUPERVISOR_BACKEND=systemd is forced without user bus', async () => {
      // Ambiguity Guard #7: On this host, systemctl --user show-environment exits 1.
      const world = createTestWorld({ label: 'f6-forced-systemd' });
      let daemon = null;
      try {
        try {
          daemon = await startDaemon({
            stateDir: world.stateDir,
            fakeHome: world.fakeHome,
            supervisorBackend: 'systemd',
            tracker: world.tracker,
            startupTimeoutMs: 6_000,
          });
        } catch (err) {
          assert.equal(
            Boolean(err?.isMissingEntrypoint),
            false,
            `Daemon entrypoint missing: ${err?.message}`,
          );
          assert.equal(
            Boolean(err?.timedOut),
            false,
            `Daemon timed out instead of rejecting forced systemd: ${err?.message}`,
          );
          assert.equal(
            Number.isInteger(err?.exitCode) && err.exitCode !== 0,
            true,
            `Expected non-zero integer exitCode on forced systemd, got ${String(err?.exitCode)}`,
          );
          assert.doesNotMatch(
            String(err?.stderr || ''),
            /Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|SyntaxError/,
            `Unexpected module/syntax load error: ${err?.stderr}`,
          );
          assert.match(`${err.stderr}\n${err.stdout}`, /systemd/i);
          return;
        }

        // If daemon deferred validation until run spawn, spawning MUST fail without falling back to subreaper
        const repo = world.createGitRepo();
        const runRes = await launchDriverRun(daemon, {
          adapterId: 'pi',
          prompt: '[scenario:happy-chat] forced systemd check',
          cwd: repo.repoDir,
        });
        if ([200, 201, 202].includes(runRes.status)) {
          const runId = runRes.json?.runId ?? runRes.json?.id;
          await eventually(
            async () => {
              const r = await daemon.http.getDriverRun(runId);
              return r.json?.status === 'failed';
            },
            { timeoutMs: 8_000, message: 'Forced systemd must fail when user bus is unavailable' },
          );
        } else {
          assert.ok(runRes.status >= 400);
        }
      } finally {
        if (daemon) await daemon.stop();
        await world.cleanup();
      }
    });

    it('[T2][F6] F6-T2-05: survives missing (ENOENT) and non-executable (0644 EACCES) CLI binaries cleanly', async () => {
      const world = createTestWorld({ label: 'f6-enoent-eacces' });
      const nonExecScript = world.writeCliStub(
        'non-executable-pi',
        '#!/usr/bin/env node\nconsole.log("should not run");\n',
        { mode: 0o644 },
      );

      for (const badBin of ['/nonexistent/ad-e2e-missing-pi-binary', nonExecScript]) {
        let daemon = null;
        try {
          daemon = await startDaemon({
            stateDir: path.join(world.rootDir, `state-${path.basename(badBin)}`),
            fakeHome: world.fakeHome,
            binOverrides: { pi: badBin },
            tracker: world.tracker,
          });

          const repo = world.createGitRepo();
          const res = await launchDriverRun(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:happy-chat] trigger spawn error',
            cwd: repo.repoDir,
          });

          if ([200, 201, 202].includes(res.status)) {
            const runId = res.json?.runId ?? res.json?.id;
            await eventually(
              async () => {
                const r = await daemon.http.getDriverRun(runId);
                return r.status === 200 && r.json?.status === 'failed';
              },
              {
                timeoutMs: 8_000,
                message: `Run with bad binary ${badBin} stuck in non-terminal state`,
              },
            );
          } else {
            assert.ok(res.status >= 400 && res.status < 600);
          }

          const health = await daemon.http.getHealth();
          assert.equal(health.status, 200, 'Daemon must stay alive after child ENOENT/EACCES');
          assert.equal(health.json.ok, true);
        } finally {
          if (daemon) await daemon.stop();
        }
      }
      await world.cleanup();
    });

    it('[T2][F6] F6-T2-06: transitions [scenario:crash] child failure cleanly and leaves zero zombie processes in /proc', async () => {
      await withFreshDaemon({ label: 'f6-crash-zombies' }, async (daemon, world) => {
        const repo = world.createGitRepo();
        const seqBefore = await daemon.latestSeqId();

        const res = await launchDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:crash] simulate unexpected non-zero crash',
          cwd: repo.repoDir,
        });
        assert.ok([200, 201, 202].includes(res.status));
        const runId = res.json?.runId ?? res.json?.id;

        await eventually(
          async () => {
            const r = await daemon.http.getDriverRun(runId);
            return r.status === 200 && r.json?.status === 'failed';
          },
          { timeoutMs: 10_000, message: '[scenario:crash] did not reach failed status' },
        );

        const db = daemon.openDb({ readOnly: true });
        try {
          const row = queryProcessRuns(db)[0];
          assert.equal(row.status, 'failed');
          assert.ok(
            row.exit_code !== 0 || row.signal !== null,
            'Expected non-zero exit_code or signal',
          );
        } finally {
          db.close();
        }

        const eventsRes = await daemon.http.getEvents({ afterSeq: seqBefore, limit: 100 });
        const turnFailed = eventsRes.json.events.find((e) => {
          const p = e.payload?.event || e.payload;
          return e.event_type?.includes('turn_failed') || p?.type === 'turn_failed';
        });
        assert.ok(turnFailed, 'Expected turn_failed event in events_log');

        assert.equal(isProcessAlive(daemon.pid), true);
        assert.deepEqual(
          findZombieDescendants(daemon.pid),
          [],
          'Expected zero zombie ("Z") descendants under daemon after child crash',
        );
      });
    });
  });
});
