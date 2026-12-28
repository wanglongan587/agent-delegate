import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EventEnvelopeSchema } from '@agent-delegate/contracts';
import {
  initializeStateRoot,
  isDeadProcState,
  isPidAlive,
  parseProcStat,
  readBootId,
  readProcStat,
} from '../../config/index.js';
import { SqliteStore } from '../sqlite/index.js';
import {
  buildSubreaperArgs,
  buildSystemdRunArgs,
  buildSystemdUnitName,
  detectBackend,
  detectBackendDetailed,
  ENV_SUPERVISOR_BACKEND,
  inspectSystemdUnit,
  ProcessSupervisor,
  reconcileProcessRuns,
  resolveSubreaperWrapperPath,
  stopSubreaperTree,
  stopSystemdUnit,
  SupervisorConfigError,
  type SystemdExecFn,
} from './index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

function safeForceKill(pid: number | undefined): void {
  if (pid === undefined || pid <= 1) {
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Ignore
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore
  }
}

describe('F6 & F8: 3-Tier Process Tree Supervisor, Subreaper & Startup Crash Reconciler', () => {
  it('detects backend across all tiers, honors AGENT_DELEGATE_SUPERVISOR_BACKEND, and rejects invalid/unavailable overrides', () => {
    const okExec = () => ({ status: 0, stdout: 'ok', stderr: '' });
    const failExec = () => ({ status: 1, stdout: '', stderr: 'unavailable' });

    // Linux auto: systemd -> subreaper -> process_group
    assert.equal(
      detectBackend({
        env: {},
        deps: { platform: 'linux', execProbeFn: okExec, fileExistsFn: () => true },
      }),
      'systemd',
    );

    assert.equal(
      detectBackend({
        env: {},
        deps: {
          platform: 'linux',
          fileExistsFn: () => true,
          execProbeFn: (file) => (file === 'python3' ? okExec() : failExec()),
        },
      }),
      'subreaper',
    );

    assert.equal(
      detectBackend({
        env: {},
        deps: { platform: 'linux', execProbeFn: failExec, fileExistsFn: () => false },
      }),
      'process_group',
    );

    // Non-Linux POSIX auto -> process_group
    assert.equal(
      detectBackend({
        env: {},
        deps: { platform: 'darwin', execProbeFn: failExec },
      }),
      'process_group',
    );

    // win32 -> process_group (native taskkill /T /F supervision)
    assert.equal(detectBackend({ env: {}, deps: { platform: 'win32' } }), 'process_group');

    // Explicit overrides & invalid values
    assert.equal(
      detectBackend({
        env: { [ENV_SUPERVISOR_BACKEND]: '   ' },
        deps: { platform: 'darwin' },
      }),
      'process_group',
    );
    assert.equal(
      detectBackend({
        env: { [ENV_SUPERVISOR_BACKEND]: 'process_group' },
        deps: { platform: 'linux', execProbeFn: okExec, fileExistsFn: () => true },
      }),
      'process_group',
    );
    assert.throws(
      () =>
        detectBackend({
          env: { [ENV_SUPERVISOR_BACKEND]: 'systemd' },
          deps: { platform: 'linux', execProbeFn: failExec },
        }),
      (err: unknown) =>
        err instanceof SupervisorConfigError && err.code === 'SUPERVISOR_BACKEND_UNAVAILABLE',
    );
    assert.throws(
      () =>
        detectBackend({
          env: { [ENV_SUPERVISOR_BACKEND]: 'subreaper' },
          deps: { platform: 'linux', fileExistsFn: () => false },
        }),
      (err: unknown) =>
        err instanceof SupervisorConfigError && err.code === 'SUPERVISOR_BACKEND_UNAVAILABLE',
    );
    assert.throws(
      () => detectBackend({ env: { [ENV_SUPERVISOR_BACKEND]: 'docker' } }),
      (err: unknown) =>
        err instanceof SupervisorConfigError && err.code === 'INVALID_SUPERVISOR_BACKEND',
    );

    // Real host verification: wrapper script exists and host detects subreaper (or systemd)
    assert.equal(fs.existsSync(resolveSubreaperWrapperPath()), true);
    const liveReport = detectBackendDetailed({ env: {} });
    assert.equal(liveReport.configured, 'auto');
    if (process.platform === 'linux') {
      assert.ok(liveReport.selected === 'subreaper' || liveReport.selected === 'systemd');
    }
  });

  it('builds exact Tier 1 systemd-run argv, sanitizes unit names, inspects units, and escalates stop -> SIGKILL', async () => {
    const unitName = buildSystemdUnitName('run/foo@bar baz:' + 'x'.repeat(200));
    assert.match(unitName, /^agent-delegate-[A-Za-z0-9._:-]{1,180}\.service$/);
    assert.equal(unitName.includes('@'), false);
    assert.equal(unitName.includes('/'), false);

    const args = buildSystemdRunArgs({
      unitName: 'agent-delegate-run_1.service',
      cwd: '/tmp/work',
      command: '/usr/bin/node',
      args: ['--version'],
      env: { FOO: 'bar', 'BAD-KEY': 'ignored', NUL_VAL: 'a\0b' },
      graceMs: 1500,
    });
    assert.deepEqual(args, [
      '--user',
      '--quiet',
      '--collect',
      '--pipe',
      '--service-type=exec',
      '--property=KillMode=control-group',
      '--property=TimeoutStopSec=2s',
      '--unit=agent-delegate-run_1.service',
      '--working-directory=/tmp/work',
      '--setenv=FOO=bar',
      '--property=UnsetEnvironment=AGENT_DELEGATE_DAEMON_TOKEN',
      '--',
      '/usr/bin/node',
      '--version',
    ]);

    // inspectSystemdUnit
    const activeState = await inspectSystemdUnit('agent-delegate-run_1.service', {
      execFn: async () => ({ exitCode: 0, stdout: 'active\nrunning\n4242\n', stderr: '' }),
    });
    assert.deepEqual(activeState, {
      activeState: 'active',
      subState: 'running',
      mainPid: 4242,
      isActive: true,
    });

    const inactiveState = await inspectSystemdUnit('agent-delegate-run_1.service', {
      execFn: async () => ({ exitCode: 0, stdout: 'inactive\ndead\n0\n', stderr: '' }),
    });
    assert.equal(inactiveState?.isActive, false);
    assert.equal(inactiveState?.mainPid, null);

    // stopSystemdUnit: exits gracefully -> NO kill escalation
    const gracefulCalls: string[][] = [];
    const gracefulExec: SystemdExecFn = async (file, argv) => {
      gracefulCalls.push([file, ...argv]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const resGraceful = await stopSystemdUnit('agent-delegate-run_1.service', 200, {
      waitForExit: Promise.resolve(),
      deps: { execFn: gracefulExec },
    });
    assert.equal(resGraceful.escalatedToKill, false);
    assert.deepEqual(gracefulCalls, [
      ['systemctl', '--user', 'stop', 'agent-delegate-run_1.service'],
    ]);

    // stopSystemdUnit: hangs past grace -> escalates to systemctl --user kill --kill-who=all --signal=SIGKILL
    const escalatedCalls: string[][] = [];
    const killedPids: Array<[number, NodeJS.Signals]> = [];
    const hangingExec: SystemdExecFn = async (file, argv) => {
      escalatedCalls.push([file, ...argv]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const resEscalated = await stopSystemdUnit('agent-delegate-run_1.service', 30, {
      childPid: 987654,
      waitForExit: new Promise(() => {}), // never resolves
      deps: {
        execFn: hangingExec,
        killFn: (pid, sig) => killedPids.push([pid, sig]),
      },
    });
    assert.equal(resEscalated.escalatedToKill, true);
    assert.deepEqual(escalatedCalls, [
      ['systemctl', '--user', 'stop', 'agent-delegate-run_1.service'],
      [
        'systemctl',
        '--user',
        'kill',
        '--kill-who=all',
        '--signal=SIGKILL',
        'agent-delegate-run_1.service',
      ],
    ]);
    assert.deepEqual(killedPids, [[987654, 'SIGKILL']]);
  });

  it('REAL Tier 2 subreaper reaps setsid SIGTERM-ignoring grandchildren on BOTH stop(graceMs) AND natural main-child exit with zero stdout/stderr wrapper noise', async () => {
    if (process.platform !== 'linux') {
      return;
    }
    const tmp = makeTempDir('ad-f6-subreaper-');
    let store: SqliteStore | undefined;
    let gcPidA: number | undefined;
    let gcPidB: number | undefined;

    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        backend: 'subreaper',
      });

      // Scenario A: parent + setsid SIGTERM-ignoring grandchild stopped via handle.stop(200)
      const parentScriptA = `
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const gc = spawn(
          process.execPath,
          ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
          { detached: true, stdio: 'ignore' }
        );
        gc.unref();
        process.stdout.write(JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }) + '\\n');
        setInterval(() => {}, 1000);
      `;

      let parsedA: { parentPid: number; grandchildPid: number } | null = null;
      const handleA = await supervisor.spawnManaged({
        runId: 'run_subreaper_stop',
        command: process.execPath,
        args: ['-e', parentScriptA],
        cwd: tmp,
        graceMs: 200,
        onStdoutLine: (frame) => {
          parsedA = JSON.parse(frame.line) as { parentPid: number; grandchildPid: number };
          gcPidA = parsedA.grandchildPid;
        },
      });

      const gotGcA = await waitForCondition(() => parsedA !== null, 5000);
      assert.equal(gotGcA, true, 'Expected parent to emit grandchildPid');
      assert.ok(
        gcPidA !== undefined && isPidAlive(gcPidA),
        'Grandchild should be alive before stop',
      );

      // Verify grandchild truly escaped parent's process group (setsid via detached: true)
      const gcStatA = readProcStat(gcPidA);
      const parentStatA = readProcStat(parsedA!.parentPid);
      assert.ok(gcStatA !== null && parentStatA !== null);
      assert.notEqual(gcStatA.pgrp, parentStatA.pgrp, 'Grandchild must be in its own setsid pgrp');

      await handleA.stop(200);
      const exitA = await handleA.wait();
      assert.equal(exitA.status, 'stopped');
      assert.equal(exitA.stopRequested, true);

      const gcDeadA = await waitForCondition(() => !isPidAlive(gcPidA!), 2000);
      assert.equal(gcDeadA, true, `setsid SIGTERM-ignoring grandchild ${gcPidA} MUST be reaped`);
      assert.equal(isPidAlive(parsedA!.parentPid), false);

      // Zero wrapper noise in agent.jsonl or stderr.log (no ResourceWarning!)
      const rawStdoutA = fs.readFileSync(exitA.logPath, 'utf8').trim();
      assert.deepEqual(JSON.parse(rawStdoutA), parsedA);
      assert.equal(fs.readFileSync(exitA.stderrPath, 'utf8'), '');

      const dbRowA = store.repos.processRuns.findById('run_subreaper_stop');
      assert.equal(dbRowA?.status, 'stopped');
      assert.equal(dbRowA?.stopRequested, true);
      assert.ok(dbRowA?.bootId !== null && dbRowA?.processStartTicks !== null);

      // Scenario B: main child spawns setsid SIGTERM-ignoring grandchild and IMMEDIATELY exits 0
      const parentScriptB = `
        const { spawn } = require('node:child_process');
        const gc = spawn(
          process.execPath,
          ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
          { detached: true, stdio: 'ignore' }
        );
        gc.unref();
        process.stdout.write(JSON.stringify({ grandchildPid: gc.pid }) + '\\n');
        process.exit(0);
      `;

      const handleB = await supervisor.spawnManaged({
        runId: 'run_subreaper_natural',
        command: process.execPath,
        args: ['-e', parentScriptB],
        cwd: tmp,
        graceMs: 1000,
        naturalExitGraceMs: 150,
        onStdoutLine: (frame) => {
          const obj = JSON.parse(frame.line) as { grandchildPid: number };
          gcPidB = obj.grandchildPid;
        },
      });

      const exitB = await handleB.wait();
      assert.equal(exitB.status, 'completed');
      assert.equal(exitB.exitCode, 0);
      assert.ok(gcPidB !== undefined);
      const gcDeadB = await waitForCondition(() => !isPidAlive(gcPidB!), 2000);
      assert.equal(
        gcDeadB,
        true,
        `setsid grandchild ${gcPidB} surviving natural parent exit MUST be reaped`,
      );
      assert.equal(fs.readFileSync(exitB.stderrPath, 'utf8'), '');
    } finally {
      safeForceKill(gcPidA);
      safeForceKill(gcPidB);
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('REAL Tier 3 process_group handles SIGTERM->SIGKILL reaping, wall-clock timeoutMs, shutdownAll(), and ENOENT', async () => {
    const tmp = makeTempDir('ad-f6-pg-');
    let store: SqliteStore | undefined;
    let childSubPid: number | undefined;
    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        backend: 'process_group',
      });

      // 1. Tier 3 process_group reaping SIGTERM-ignoring parent + child in same process group
      const pgScript = `
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const c = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);']);
        process.stdout.write(JSON.stringify({ childPid: c.pid }) + '\\n');
        setInterval(() => {}, 1000);
      `;
      const h1 = await supervisor.spawnManaged({
        runId: 'run_pg_stop',
        command: process.execPath,
        args: ['-e', pgScript],
        cwd: tmp,
        graceMs: 150,
        onStdoutLine: (frame) => {
          childSubPid = (JSON.parse(frame.line) as { childPid: number }).childPid;
        },
      });
      assert.equal(await waitForCondition(() => childSubPid !== undefined, 4000), true);
      assert.equal(isPidAlive(childSubPid!), true);
      await h1.stop(150);
      const res1 = await h1.wait();
      assert.equal(res1.status, 'stopped');
      assert.equal(await waitForCondition(() => !isPidAlive(childSubPid!), 2000), true);

      // 2. Wall-clock timeoutMs
      const hTimeout = await supervisor.spawnManaged({
        runId: 'run_pg_timeout',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        cwd: tmp,
        timeoutMs: 160,
        graceMs: 100,
      });
      const resTimeout = await hTimeout.wait();
      assert.equal(resTimeout.status, 'timed_out');
      assert.equal(resTimeout.timedOut, true);
      assert.equal(store.repos.processRuns.findById('run_pg_timeout')?.status, 'timed_out');

      // 3. ENOENT failure marks process_runs failed and closes log FDs
      await assert.rejects(
        () =>
          supervisor.spawnManaged({
            runId: 'run_pg_enoent',
            command: '/nonexistent/agent-delegate-missing-binary-xyz',
            cwd: tmp,
          }),
        /ENOENT/,
      );
      assert.equal(store.repos.processRuns.findById('run_pg_enoent')?.status, 'failed');

      // 4. shutdownAll() cleans up all active handles
      await supervisor.spawnManaged({
        runId: 'run_pg_shut_1',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        cwd: tmp,
      });
      await supervisor.spawnManaged({
        runId: 'run_pg_shut_2',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        cwd: tmp,
      });
      assert.equal(supervisor.activeCount, 2);
      await supervisor.shutdownAll(150);
      assert.equal(supervisor.activeCount, 0);
      assert.equal(store.repos.processRuns.findById('run_pg_shut_1')?.status, 'stopped');
      assert.equal(store.repos.processRuns.findById('run_pg_shut_2')?.status, 'stopped');
    } finally {
      safeForceKill(childSubPid);
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F8: parses adversarial /proc/<pid>/stat comm strings and satisfies the complete 9-case fail-safe reconciler matrix', async () => {
    // Adversarial parseProcStat tests (spaces, nested parentheses, embedded newlines, zombies)
    const tailFields = '1 12345 12345 0 -1 4194304 100 0 0 0 10 20 0 0 20 0 1 0 987654321 10000 50';
    const nested = parseProcStat(`12345 (foo (bar) ) baz)) S ${tailFields}\n`);
    assert.deepEqual(nested, {
      pid: 12345,
      comm: 'foo (bar) ) baz)',
      state: 'S',
      ppid: 1,
      pgrp: 12345,
      startTicks: '987654321',
    });

    const newlineComm = parseProcStat(`777 (line1\nline2 (x))) Z ${tailFields}\n`);
    assert.equal(newlineComm?.pid, 777);
    assert.equal(newlineComm?.comm, 'line1\nline2 (x))');
    assert.equal(newlineComm?.state, 'Z');
    assert.equal(newlineComm?.startTicks, '987654321');
    assert.equal(isDeadProcState('Z'), true);
    assert.equal(isDeadProcState('X'), true);
    assert.equal(isDeadProcState('x'), true);
    assert.equal(isDeadProcState('S'), false);
    assert.equal(parseProcStat('malformed'), null);
    assert.equal(parseProcStat('123 (short) S 1 2'), null);

    // 9-case mocked reconciler matrix asserting ZERO signals on all fail-safe cases
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const baseRun = {
        command: ['node', '-e', '1'],
        cwd: '/tmp',
        logPath: '/tmp/a.jsonl',
        stderrPath: '/tmp/e.log',
      };
      const bootA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const bootB = '11111111-2222-3333-4444-555555555555';

      // Case 1: missing_pid
      store.repos.processRuns.create({
        id: 'c1_missing',
        backend: 'process_group',
        status: 'starting',
        ...baseRun,
      });
      // Case 2: boot_id_mismatch
      store.repos.processRuns.create({
        id: 'c2_boot',
        backend: 'process_group',
        status: 'running',
        pid: 2002,
        pgid: 2002,
        bootId: bootB,
        processStartTicks: '100',
        ...baseRun,
      });
      // Case 3a: systemd active -> reaped_systemd_unit
      store.repos.processRuns.create({
        id: 'c3a_sys_active',
        backend: 'systemd',
        status: 'stopping',
        stopRequested: true,
        pid: 2003,
        bootId: bootA,
        systemdUnit: 'agent-delegate-c3a.service',
        ...baseRun,
      });
      // Case 3b: systemd inactive -> already_exited
      store.repos.processRuns.create({
        id: 'c3b_sys_dead',
        backend: 'systemd',
        status: 'running',
        pid: 2004,
        bootId: bootA,
        systemdUnit: 'agent-delegate-c3b.service',
        ...baseRun,
      });
      // Case 4: self PID -> pid_recycled
      store.repos.processRuns.create({
        id: 'c4_self',
        backend: 'process_group',
        status: 'running',
        pid: 9999,
        pgid: 9999,
        bootId: bootA,
        processStartTicks: '100',
        ...baseRun,
      });
      // Case 5: already_exited
      store.repos.processRuns.create({
        id: 'c5_gone',
        backend: 'process_group',
        status: 'running',
        pid: 2005,
        pgid: 2005,
        bootId: bootA,
        processStartTicks: '100',
        ...baseRun,
      });
      // Case 6: zombie
      store.repos.processRuns.create({
        id: 'c6_zombie',
        backend: 'process_group',
        status: 'running',
        pid: 2006,
        pgid: 2006,
        bootId: bootA,
        processStartTicks: '100',
        ...baseRun,
      });
      // Case 7: recycled PID (startTicks mismatch)
      store.repos.processRuns.create({
        id: 'c7_recycled',
        backend: 'process_group',
        status: 'running',
        pid: 2007,
        pgid: 2007,
        bootId: bootA,
        processStartTicks: '100',
        ...baseRun,
      });
      // Case 8: unverifiable_identity (missing startTicks)
      store.repos.processRuns.create({
        id: 'c8_unverif',
        backend: 'process_group',
        status: 'running',
        pid: 2008,
        pgid: 2008,
        bootId: bootA,
        processStartTicks: null,
        ...baseRun,
      });
      // Case 9: exact verified match -> reaped_orphan
      store.repos.processRuns.create({
        id: 'c9_orphan',
        backend: 'process_group',
        status: 'running',
        pid: 2009,
        pgid: 2009,
        bootId: bootA,
        processStartTicks: '55555',
        ...baseRun,
      });

      const signalsSent: Array<[number, NodeJS.Signals]> = [];
      const stoppedUnits: string[] = [];
      let orphanAlive = true;

      const summaries = await reconcileProcessRuns({
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        graceMs: 30,
        deps: {
          platform: 'linux',
          currentPid: 9999,
          currentPgid: 9999,
          readBootIdFn: () => bootA,
          readProcStatFn: (pid) => {
            if (pid === 2006) {
              return { pid, comm: 'z', state: 'Z', ppid: 1, pgrp: pid, startTicks: '100' };
            }
            if (pid === 2007) {
              return { pid, comm: 'other', state: 'S', ppid: 1, pgrp: pid, startTicks: '99999' };
            }
            if (pid === 2008) {
              return { pid, comm: 'unk', state: 'S', ppid: 1, pgrp: pid, startTicks: '100' };
            }
            if (pid === 2009 && orphanAlive) {
              return { pid, comm: 'orphan', state: 'S', ppid: 1, pgrp: pid, startTicks: '55555' };
            }
            return null;
          },
          listDescendantsFn: () => [],
          killFn: (pid, sig) => {
            signalsSent.push([pid, sig]);
            if (pid === -2009 || pid === 2009) {
              orphanAlive = false;
            }
          },
          inspectSystemdUnitFn: async (unit) => ({
            activeState: unit.includes('c3a') ? 'active' : 'inactive',
            subState: unit.includes('c3a') ? 'running' : 'dead',
            mainPid: unit.includes('c3a') ? 2003 : null,
            isActive: unit.includes('c3a'),
          }),
          stopSystemdUnitFn: async (unit) => {
            stoppedUnits.push(unit);
            return { escalatedToKill: false };
          },
          sleepFn: async () => {},
        },
      });

      const byId = new Map(summaries.map((s) => [s.runId, s]));
      assert.equal(summaries.length, 10);
      assert.equal(byId.get('c1_missing')?.action, 'missing_pid');
      assert.equal(byId.get('c2_boot')?.action, 'boot_id_mismatch');
      assert.equal(byId.get('c3a_sys_active')?.action, 'reaped_systemd_unit');
      assert.equal(byId.get('c3a_sys_active')?.newStatus, 'stopped'); // stopRequested === true
      assert.equal(byId.get('c3b_sys_dead')?.action, 'already_exited');
      assert.equal(byId.get('c4_self')?.action, 'pid_recycled');
      assert.equal(byId.get('c5_gone')?.action, 'already_exited');
      assert.equal(byId.get('c6_zombie')?.action, 'zombie');
      assert.equal(byId.get('c7_recycled')?.action, 'pid_recycled');
      assert.equal(byId.get('c8_unverif')?.action, 'unverifiable_identity');
      assert.equal(byId.get('c9_orphan')?.action, 'reaped_orphan');
      assert.equal(byId.get('c9_orphan')?.newStatus, 'failed');

      // ONLY Case 9 (-2009) received an OS signal and ONLY Case 3a stopped a systemd unit!
      assert.deepEqual(signalsSent, [[-2009, 'SIGTERM']]);
      assert.deepEqual(stoppedUnits, ['agent-delegate-c3a.service']);

      // All 10 reconciled runs emitted valid EventEnvelopeSchema process.reconciled audit events
      const events = store.repos.eventsLog.listAfterSeq(0);
      assert.equal(events.length, 10);
      for (const ev of events) {
        EventEnvelopeSchema.parse(ev);
        assert.equal(ev.event_type, 'process.reconciled');
      }
      assert.equal(store.repos.processRuns.listNonTerminal().length, 0);
    } finally {
      store.close();
    }
  });

  it('F8 REAL OS integration: reaps genuine verified orphan while leaving live bystander PIDs with mismatched startTicks or boot_id completely UNSIGNALED & ALIVE', async () => {
    if (process.platform !== 'linux') {
      return;
    }
    const tmp = makeTempDir('ad-f8-live-');
    let store: SqliteStore | undefined;
    const spawnedChildren: Array<{ pid?: number }> = [];

    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
      });

      const currentBootId = readBootId();
      assert.ok(currentBootId !== null, 'Expected readable /proc/sys/kernel/random/boot_id');

      const spawnDetachedSleeper = async () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
          detached: true,
          stdio: 'ignore',
        });
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', () => resolve());
          child.once('error', reject);
        });
        child.unref();
        spawnedChildren.push(child);
        return child;
      };

      const orphan = await spawnDetachedSleeper();
      const bystanderRecycled = await spawnDetachedSleeper();
      const bystanderReboot = await spawnDetachedSleeper();

      const orphanStat = readProcStat(orphan.pid!);
      const recycledStat = readProcStat(bystanderRecycled.pid!);
      const rebootStat = readProcStat(bystanderReboot.pid!);
      assert.ok(orphanStat !== null && recycledStat !== null && rebootStat !== null);

      const common = {
        backend: 'process_group' as const,
        status: 'running' as const,
        command: [process.execPath, '-e', 'setInterval(() => {}, 1000);'],
        cwd: tmp,
        logPath: path.join(paths.logsDir, 'orphan.jsonl'),
        stderrPath: path.join(paths.logsDir, 'orphan.stderr.log'),
      };

      // 1. Genuine orphan (exact bootId + exact startTicks)
      store.repos.processRuns.create({
        id: 'live_orphan',
        ...common,
        pid: orphan.pid!,
        pgid: orphanStat.pgrp,
        bootId: currentBootId,
        processStartTicks: orphanStat.startTicks,
      });

      // 2. Live bystander with MISMATCHED startTicks (simulated recycled PID)
      store.repos.processRuns.create({
        id: 'live_bystander_recycled',
        ...common,
        pid: bystanderRecycled.pid!,
        pgid: recycledStat.pgrp,
        bootId: currentBootId,
        processStartTicks: `${recycledStat.startTicks}999`,
      });

      // 3. Live bystander with MISMATCHED boot_id (simulated host reboot)
      store.repos.processRuns.create({
        id: 'live_bystander_reboot',
        ...common,
        pid: bystanderReboot.pid!,
        pgid: rebootStat.pgrp,
        bootId: '00000000-0000-0000-0000-000000000000',
        processStartTicks: rebootStat.startTicks,
      });

      const summaries = await supervisor.reconcileStartup({ graceMs: 250 });
      const byId = new Map(summaries.map((s) => [s.runId, s]));

      assert.equal(byId.get('live_orphan')?.action, 'reaped_orphan');
      assert.equal(byId.get('live_orphan')?.signaled, true);
      assert.equal(await waitForCondition(() => !isPidAlive(orphan.pid!), 2000), true);

      // Bystanders MUST remain 100% ALIVE and UNSIGNALED!
      assert.equal(byId.get('live_bystander_recycled')?.action, 'pid_recycled');
      assert.equal(byId.get('live_bystander_recycled')?.signaled, false);
      assert.equal(isPidAlive(bystanderRecycled.pid!), true);

      assert.equal(byId.get('live_bystander_reboot')?.action, 'boot_id_mismatch');
      assert.equal(byId.get('live_bystander_reboot')?.signaled, false);
      assert.equal(isPidAlive(bystanderReboot.pid!), true);

      const auditEvents = store.repos.eventsLog.listAfterSeq(0, {
        eventType: 'process.reconciled',
      });
      assert.equal(auditEvents.length, 3);
      for (const ev of auditEvents) {
        EventEnvelopeSchema.parse(ev);
      }

      // 4. REAL F8 reaping of a surviving Tier 2 subreaper-wrapper.py orphan + its setsid SIGTERM-ignoring grandchild
      const gcInfoPath = path.join(tmp, 'subreaper-orphan-gc.json');
      const orphanParentCode = `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const gc = spawn(
          process.execPath,
          ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
          { detached: true, stdio: 'ignore' }
        );
        gc.unref();
        fs.writeFileSync(${JSON.stringify(gcInfoPath)}, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
        setInterval(() => {}, 1000);
      `;

      const wrapperOrphan = spawn(
        'python3',
        [
          resolveSubreaperWrapperPath(),
          '--grace-ms',
          '5000', // Long wrapper grace proves reconciler's SIGUSR1 overrides remaining grace immediately!
          '--natural-exit-grace-ms',
          '200',
          '--',
          process.execPath,
          '-e',
          orphanParentCode,
        ],
        { cwd: tmp, detached: true, stdio: 'ignore' },
      );
      await new Promise<void>((resolve, reject) => {
        wrapperOrphan.once('spawn', () => resolve());
        wrapperOrphan.once('error', reject);
      });
      wrapperOrphan.unref();
      spawnedChildren.push(wrapperOrphan);

      assert.equal(await waitForCondition(() => fs.existsSync(gcInfoPath), 5000), true);
      const { parentPid: orphanParentPid, grandchildPid: orphanGcPid } = JSON.parse(
        fs.readFileSync(gcInfoPath, 'utf8'),
      ) as { parentPid: number; grandchildPid: number };
      spawnedChildren.push({ pid: orphanParentPid }, { pid: orphanGcPid });

      const wrapperStat = readProcStat(wrapperOrphan.pid!);
      assert.ok(wrapperStat !== null);
      assert.equal(isPidAlive(orphanGcPid), true);

      store.repos.processRuns.create({
        id: 'live_subreaper_orphan',
        backend: 'subreaper',
        status: 'running',
        pid: wrapperOrphan.pid!,
        pgid: wrapperStat.pgrp,
        bootId: currentBootId,
        processStartTicks: wrapperStat.startTicks,
        command: [process.execPath, '-e', orphanParentCode],
        cwd: tmp,
        logPath: path.join(paths.logsDir, 'sr-orphan.jsonl'),
        stderrPath: path.join(paths.logsDir, 'sr-orphan.stderr.log'),
      });

      const t0 = Date.now();
      const subSummaries = await supervisor.reconcileStartup({ graceMs: 150 });
      const elapsedMs = Date.now() - t0;

      assert.equal(subSummaries.length, 1);
      assert.equal(subSummaries[0]?.runId, 'live_subreaper_orphan');
      assert.equal(subSummaries[0]?.action, 'reaped_orphan');
      assert.equal(subSummaries[0]?.signaled, true);
      assert.equal(await waitForCondition(() => !isPidAlive(wrapperOrphan.pid!), 2000), true);
      assert.equal(await waitForCondition(() => !isPidAlive(orphanGcPid), 2000), true);
      assert.equal(isPidAlive(orphanParentPid), false);
      assert.ok(
        elapsedMs < 3000,
        `Expected SIGUSR1 fast escalation well under 5000ms wrapper grace (took ${elapsedMs}ms)`,
      );
    } finally {
      for (const c of spawnedChildren) {
        safeForceKill(c.pid);
      }
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6 Bug 3 & F8 Bug 4 regressions: Tier 3 process_group stop(150) AND reconcileStartup(150) both reap SIGTERM-ignoring DEVNULL subchildren when the group leader exits on SIGTERM', async () => {
    if (process.platform !== 'linux') {
      return;
    }
    const tmp = makeTempDir('ad-f6f8-pgid-');
    let store: SqliteStore | undefined;
    const cleanupPids: Array<number | undefined> = [];

    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        backend: 'process_group',
      });

      // 1. REAL Tier 3 stop(150): leader has DEFAULT SIGTERM disposition (exits immediately),
      // while subchild stays in the SAME pgid with stdio='ignore' (DEVNULL) and ignores SIGTERM!
      const sub1ReadyPath = path.join(tmp, 'sub1-ready');
      const sub1Code = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(sub1ReadyPath)},'ok');setInterval(()=>{},1000);`;
      const leaderScript1 = `
        const { spawn } = require('node:child_process');
        const sub = spawn(
          process.execPath,
          ['-e', ${JSON.stringify(sub1Code)}],
          { detached: false, stdio: 'ignore' }
        );
        sub.unref();
        process.stdout.write(JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid }) + '\\n');
        setInterval(() => {}, 1000);
      `;

      let info1: { leaderPid: number; subchildPid: number } | null = null;
      const handle1 = await supervisor.spawnManaged({
        runId: 'run_pg_leader_dies_first',
        command: process.execPath,
        args: ['-e', leaderScript1],
        cwd: tmp,
        graceMs: 150,
        onStdoutLine: (frame) => {
          info1 = JSON.parse(frame.line) as { leaderPid: number; subchildPid: number };
          cleanupPids.push(info1.leaderPid, info1.subchildPid);
        },
      });

      assert.equal(
        await waitForCondition(() => info1 !== null && fs.existsSync(sub1ReadyPath), 5000),
        true,
      );
      const leader1 = info1!.leaderPid;
      const sub1 = info1!.subchildPid;
      assert.equal(isPidAlive(leader1), true);
      assert.equal(isPidAlive(sub1), true);
      const sub1Stat = readProcStat(sub1);
      assert.equal(sub1Stat?.pgrp, leader1, 'Subchild must share leader pgid');

      await handle1.stop(150);
      const exit1 = await handle1.wait();
      assert.equal(exit1.status, 'stopped');
      assert.equal(
        await waitForCondition(() => !isPidAlive(leader1) && !isPidAlive(sub1), 2000),
        true,
        `Both leader (${leader1}) and SIGTERM-ignoring DEVNULL subchild (${sub1}) MUST be dead`,
      );

      // 2. REAL F8 reconcileStartup({ graceMs: 150 }): detached orphan process_group leader (default SIGTERM)
      // + SIGTERM-ignoring DEVNULL subchild in the same pgid
      const currentBootId = readBootId();
      assert.ok(currentBootId !== null);
      const orphanInfoPath = path.join(tmp, 'pg-orphan-info.json');
      const sub2ReadyPath = path.join(tmp, 'sub2-ready');
      const sub2Code = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(sub2ReadyPath)},'ok');setInterval(()=>{},1000);`;
      const leaderScript2 = `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        const sub = spawn(
          process.execPath,
          ['-e', ${JSON.stringify(sub2Code)}],
          { detached: false, stdio: 'ignore' }
        );
        sub.unref();
        fs.writeFileSync(${JSON.stringify(orphanInfoPath)}, JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid }));
        setInterval(() => {}, 1000);
      `;

      const orphanLeader = spawn(process.execPath, ['-e', leaderScript2], {
        cwd: tmp,
        detached: true,
        stdio: 'ignore',
      });
      await new Promise<void>((resolve, reject) => {
        orphanLeader.once('spawn', () => resolve());
        orphanLeader.once('error', reject);
      });
      orphanLeader.unref();
      cleanupPids.push(orphanLeader.pid);

      assert.equal(
        await waitForCondition(
          () => fs.existsSync(orphanInfoPath) && fs.existsSync(sub2ReadyPath),
          5000,
        ),
        true,
      );
      const info2 = JSON.parse(fs.readFileSync(orphanInfoPath, 'utf8')) as {
        leaderPid: number;
        subchildPid: number;
      };
      cleanupPids.push(info2.leaderPid, info2.subchildPid);

      const leader2Stat = readProcStat(info2.leaderPid);
      const sub2Stat = readProcStat(info2.subchildPid);
      assert.ok(leader2Stat !== null && sub2Stat !== null);
      assert.equal(leader2Stat.pgrp, info2.leaderPid);
      assert.equal(sub2Stat.pgrp, info2.leaderPid);

      store.repos.processRuns.create({
        id: 'live_pg_leader_dies_first_orphan',
        backend: 'process_group',
        status: 'running',
        pid: info2.leaderPid,
        pgid: leader2Stat.pgrp,
        bootId: currentBootId,
        processStartTicks: leader2Stat.startTicks,
        command: [process.execPath, '-e', leaderScript2],
        cwd: tmp,
        logPath: path.join(paths.logsDir, 'pg-orphan.jsonl'),
        stderrPath: path.join(paths.logsDir, 'pg-orphan.stderr.log'),
      });

      const summaries = await supervisor.reconcileStartup({ graceMs: 150 });
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0]?.action, 'reaped_orphan');
      assert.equal(summaries[0]?.signaled, true);

      assert.equal(
        await waitForCondition(
          () => !isPidAlive(info2.leaderPid) && !isPidAlive(info2.subchildPid),
          2000,
        ),
        true,
        `Both orphan leader (${info2.leaderPid}) and SIGTERM-ignoring DEVNULL subchild (${info2.subchildPid}) MUST be reaped`,
      );
    } finally {
      for (const pid of cleanupPids) {
        safeForceKill(pid);
      }
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6 Bug 5 & Polish regressions: rejects non-finite graceMs/timeoutMs, short-circuits detectBackend, preserves stop vs timeout precedence & mid-timeout stopRequested=false, and reports subreaper TOCTOU accurately', async () => {
    const tmp = makeTempDir('ad-f6-polish-');
    let store: SqliteStore | undefined;
    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });

      // 1. Non-finite graceMs (NaN, Infinity, -Infinity) must throw RangeError across all APIs
      const nonFiniteValues = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
      for (const bad of nonFiniteValues) {
        assert.throws(
          () =>
            buildSystemdRunArgs({
              unitName: 'agent-delegate-bad.service',
              cwd: tmp,
              command: '/bin/echo',
              graceMs: bad,
            }),
          RangeError,
        );
        await assert.rejects(() => stopSystemdUnit('agent-delegate-bad.service', bad), RangeError);
        assert.throws(
          () =>
            buildSubreaperArgs({
              scriptPath: '/tmp/wrapper.py',
              graceMs: bad,
              command: '/bin/echo',
            }),
          RangeError,
        );
        assert.throws(
          () =>
            buildSubreaperArgs({
              scriptPath: '/tmp/wrapper.py',
              graceMs: 100,
              naturalExitGraceMs: bad,
              command: '/bin/echo',
            }),
          RangeError,
        );
        await assert.rejects(() => stopSubreaperTree(999999, bad), RangeError);
        await assert.rejects(() => stopSubreaperTree(999999, 100, { failsafeMs: bad }), RangeError);
        assert.throws(
          () =>
            new ProcessSupervisor({
              statePaths: paths,
              processRunsRepo: store!.repos.processRuns,
              defaultGraceMs: bad,
            }),
          RangeError,
        );
        await assert.rejects(
          () =>
            reconcileProcessRuns({
              processRunsRepo: store!.repos.processRuns,
              graceMs: bad,
            }),
          RangeError,
        );
      }

      // Finite boundary clamping still preserved (0 / 100 / -50 -> TimeoutStopSec=1s, --grace-ms 0)
      for (const low of [0, 100, -50]) {
        const sysArgs = buildSystemdRunArgs({
          unitName: 'agent-delegate-low.service',
          cwd: tmp,
          command: '/bin/echo',
          graceMs: low,
        });
        assert.ok(sysArgs.includes('--property=TimeoutStopSec=1s'));
      }
      const subArgsNeg = buildSubreaperArgs({
        scriptPath: '/tmp/wrapper.py',
        graceMs: -50,
        command: '/bin/echo',
      });
      assert.equal(subArgsNeg[subArgsNeg.indexOf('--grace-ms') + 1], '0');

      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        backend: 'process_group',
      });

      for (const bad of nonFiniteValues) {
        await assert.rejects(
          () =>
            supervisor.spawnManaged({
              runId: 'run_bad_grace',
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
              cwd: tmp,
              graceMs: bad,
            }),
          RangeError,
        );
        await assert.rejects(
          () =>
            supervisor.spawnManaged({
              runId: 'run_bad_nat',
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
              cwd: tmp,
              naturalExitGraceMs: bad,
            }),
          RangeError,
        );
        await assert.rejects(
          () =>
            supervisor.spawnManaged({
              runId: 'run_bad_to',
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
              cwd: tmp,
              timeoutMs: bad,
            }),
          RangeError,
        );
        await assert.rejects(() => supervisor.shutdownAll(bad), RangeError);
        await assert.rejects(() => supervisor.reconcileStartup({ graceMs: bad }), RangeError);
      }

      // handle.stop(NaN / Infinity / -Infinity) rejects with RangeError
      const hStopVal = await supervisor.spawnManaged({
        runId: 'run_stop_val',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        cwd: tmp,
      });
      try {
        for (const bad of nonFiniteValues) {
          await assert.rejects(() => hStopVal.stop(bad), RangeError);
        }
      } finally {
        await hStopVal.stop(50);
        await hStopVal.wait();
      }

      // 2. Polish #5: detectBackend() short-circuits explicit process_group without executing probes
      let probeCalls = 0;
      const selectedPg = detectBackend({
        env: { [ENV_SUPERVISOR_BACKEND]: 'process_group' },
        deps: {
          platform: 'linux',
          execProbeFn: () => {
            probeCalls += 1;
            throw new Error('execProbeFn must not be invoked for explicit process_group');
          },
        },
      });
      assert.equal(selectedPg, 'process_group');
      assert.equal(probeCalls, 0);

      // 3. Polish #3a: explicit stop() called before timeoutMs fires keeps final status === 'stopped'
      let ready3a = false;
      const hExplicitStop = await supervisor.spawnManaged({
        runId: 'run_explicit_stop_vs_timeout',
        command: process.execPath,
        args: [
          '-e',
          'process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);',
        ],
        cwd: tmp,
        timeoutMs: 1500,
        graceMs: 1800,
        onStdoutLine: (frame) => {
          if (frame.line === 'READY') {
            ready3a = true;
          }
        },
      });
      assert.equal(await waitForCondition(() => ready3a, 3000), true);
      // Call explicit stop(1800) BEFORE timeoutMs=1500 fires; child ignores SIGTERM so grace spans past 1500ms
      const stopCall = hExplicitStop.stop(1800);
      await stopCall;
      const explicitExit = await hExplicitStop.wait();
      assert.equal(explicitExit.status, 'stopped');
      assert.equal(explicitExit.timedOut, false);
      assert.equal(explicitExit.stopRequested, true);

      // 4. Polish #3b: mid-timeout grace window keeps stop_requested = 0 in SQLite
      let ready3b = false;
      const hTimeoutWindow = await supervisor.spawnManaged({
        runId: 'run_mid_timeout_flag',
        command: process.execPath,
        args: [
          '-e',
          'process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);',
        ],
        cwd: tmp,
        timeoutMs: 800,
        graceMs: 1200,
        onStdoutLine: (frame) => {
          if (frame.line === 'READY') {
            ready3b = true;
          }
        },
      });
      assert.equal(await waitForCondition(() => ready3b, 3000), true);
      const sawMidStopping = await waitForCondition(
        () => store!.repos.processRuns.findById('run_mid_timeout_flag')?.status === 'stopping',
        3000,
        10,
      );
      assert.equal(sawMidStopping, true);
      const midRow = store.repos.processRuns.findById('run_mid_timeout_flag');
      assert.equal(
        midRow?.stopRequested,
        false,
        'Timeout stopping window must not flip stop_requested=1',
      );
      const timeoutExit = await hTimeoutWindow.wait();
      assert.equal(timeoutExit.status, 'timed_out');
      assert.equal(timeoutExit.stopRequested, false);

      // 5. Polish #6: subreaper TOCTOU race reports signaled: false & action: 'pid_recycled' with 0 signals
      store.repos.processRuns.create({
        id: 'sr_toctou_recycled',
        backend: 'subreaper',
        status: 'running',
        pid: 44444,
        pgid: 44444,
        bootId: 'boot-toctou',
        processStartTicks: '1000',
        command: ['node', '-e', '1'],
        cwd: tmp,
        logPath: path.join(paths.logsDir, 'toctou.jsonl'),
        stderrPath: path.join(paths.logsDir, 'toctou.err'),
      });
      let statCalls = 0;
      const toctouSignals: Array<[number, NodeJS.Signals]> = [];
      const toctouSummaries = await reconcileProcessRuns({
        processRunsRepo: store.repos.processRuns,
        graceMs: 50,
        deps: {
          platform: 'linux',
          currentPid: 99999,
          currentPgid: 99999,
          readBootIdFn: () => 'boot-toctou',
          readProcStatFn: (pid) => {
            if (pid !== 44444) {
              return null;
            }
            statCalls += 1;
            // Calls 1 (initial check) & 2 (outer verifyIdentity) match; call 3 (inside stopSubreaperTree) sees recycled PID!
            return {
              pid: 44444,
              comm: statCalls <= 2 ? 'python3' : 'unrelated',
              state: 'S',
              ppid: 1,
              pgrp: 44444,
              startTicks: statCalls <= 2 ? '1000' : '9999',
            };
          },
          listDescendantsFn: () => [],
          killFn: (pid, sig) => toctouSignals.push([pid, sig]),
          sleepFn: async () => {},
        },
      });
      assert.equal(toctouSummaries.length, 1);
      assert.equal(toctouSummaries[0]?.signaled, false);
      assert.equal(toctouSummaries[0]?.action, 'pid_recycled');
      assert.deepEqual(toctouSignals, []);
    } finally {
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6-A regression: Tier 3 handle.wait() awaits in-flight stopPromise so SIGTERM-ignoring DEVNULL subchildren are ALREADY DEAD the instant wait() resolves (both timeoutMs and unawaited stop)', async () => {
    if (process.platform !== 'linux') {
      return;
    }
    const tmp = makeTempDir('ad-f6a-wait-');
    let store: SqliteStore | undefined;
    const cleanupPids: Array<number | undefined> = [];

    const buildLeaderScript = (subReadyPath: string): string => {
      const subCode = `
        const fs = require('node:fs');
        process.on('SIGTERM', () => {});
        process.on('SIGINT', () => {});
        fs.writeFileSync(${JSON.stringify(subReadyPath)}, 'ready');
        setInterval(() => {}, 1000);
      `;
      return `
        const { spawn } = require('node:child_process');
        const sub = spawn(
          process.execPath,
          ['-e', ${JSON.stringify(subCode)}],
          { detached: false, stdio: 'ignore' }
        );
        sub.unref();
        process.stdout.write(JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid }) + '\\n');
        setInterval(() => {}, 1000);
      `;
    };

    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        backend: 'process_group',
      });

      // 1. Tier 3 timeoutMs against leader (default SIGTERM) + SIGTERM+SIGINT-ignoring DEVNULL subchild
      const ready1 = path.join(tmp, 'f6a-sub1-ready');
      let info1: { leaderPid: number; subchildPid: number } | null = null;
      const handle1 = await supervisor.spawnManaged({
        runId: 'run_f6a_timeout_wait',
        command: process.execPath,
        args: ['-e', buildLeaderScript(ready1)],
        cwd: tmp,
        timeoutMs: 1500,
        graceMs: 200,
        onStdoutLine: (frame) => {
          info1 = JSON.parse(frame.line) as { leaderPid: number; subchildPid: number };
          cleanupPids.push(info1.leaderPid, info1.subchildPid);
        },
      });

      assert.equal(
        await waitForCondition(() => info1 !== null && fs.existsSync(ready1), 5000),
        true,
      );
      const leader1 = info1!.leaderPid;
      const sub1 = info1!.subchildPid;
      assert.equal(readProcStat(sub1)?.pgrp, leader1);

      const res1 = await handle1.wait();
      // IMMEDIATELY at wait() resolve — ZERO extra sleep/polling allowed!
      assert.equal(res1.status, 'timed_out');
      assert.equal(supervisor.activeCount, 0);
      assert.equal(
        isPidAlive(leader1),
        false,
        `Leader (${leader1}) must be dead at wait() resolve`,
      );
      assert.equal(
        isPidAlive(sub1),
        false,
        `SIGTERM-ignoring DEVNULL subchild (${sub1}) MUST already be dead (ESRCH) the instant wait() resolves`,
      );

      // 2. Tier 3 unawaited handle.stop(200) + await handle.wait() against same leader + subchild
      const ready2 = path.join(tmp, 'f6a-sub2-ready');
      let info2: { leaderPid: number; subchildPid: number } | null = null;
      const handle2 = await supervisor.spawnManaged({
        runId: 'run_f6a_unawaited_stop_wait',
        command: process.execPath,
        args: ['-e', buildLeaderScript(ready2)],
        cwd: tmp,
        graceMs: 200,
        onStdoutLine: (frame) => {
          info2 = JSON.parse(frame.line) as { leaderPid: number; subchildPid: number };
          cleanupPids.push(info2.leaderPid, info2.subchildPid);
        },
      });

      assert.equal(
        await waitForCondition(() => info2 !== null && fs.existsSync(ready2), 5000),
        true,
      );
      const leader2 = info2!.leaderPid;
      const sub2 = info2!.subchildPid;
      assert.equal(readProcStat(sub2)?.pgrp, leader2);

      void handle2.stop(200);
      const res2 = await handle2.wait();
      // IMMEDIATELY at wait() resolve — ZERO extra sleep/polling allowed!
      assert.equal(res2.status, 'stopped');
      assert.equal(supervisor.activeCount, 0);
      assert.equal(
        isPidAlive(leader2),
        false,
        `Leader (${leader2}) must be dead at wait() resolve`,
      );
      assert.equal(
        isPidAlive(sub2),
        false,
        `SIGTERM-ignoring DEVNULL subchild (${sub2}) MUST already be dead (ESRCH) the instant wait() resolves`,
      );
    } finally {
      for (const pid of cleanupPids) {
        safeForceKill(pid);
      }
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6/F7-B regression: validates maxLineBytes upfront with zero child/log/DB leaks, prevents ENOENT unhandled error crash, and hardens timeout performStop against closed DB', async () => {
    const tmp = makeTempDir('ad-f6b-maxline-');
    let store: SqliteStore | undefined;
    let closedDbStore: SqliteStore | undefined;
    const uncaughtErrors: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaughtErrors.push(err);
    };
    const onUnhandled = (err: unknown): void => {
      unhandledRejections.push(err);
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);

    try {
      const { paths } = initializeStateRoot(path.join(tmp, 'state'));
      store = new SqliteStore({ dbPath: paths.dbPath });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        backend: 'process_group',
      });

      const markerNan = path.join(tmp, 'leaked-nan.pid');
      const markerZero = path.join(tmp, 'leaked-zero.pid');
      const spawnLeakScript = (markerPath: string): string =>
        `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, String(process.pid)); setTimeout(() => {}, 10000);`;

      // 1. maxLineBytes: Number.NaN -> rejects with RangeError; 0 child, 0 log dir, 0 DB row
      await assert.rejects(
        () =>
          supervisor.spawnManaged({
            runId: 'run_bad_maxline_nan',
            command: process.execPath,
            args: ['-e', spawnLeakScript(markerNan)],
            cwd: tmp,
            maxLineBytes: Number.NaN,
          }),
        RangeError,
      );
      assert.equal(fs.existsSync(path.join(paths.logsDir, 'run_bad_maxline_nan')), false);
      assert.equal(store.repos.processRuns.findById('run_bad_maxline_nan'), null);

      // 2. maxLineBytes: 0 -> rejects with ZodError; 0 child, 0 log dir, 0 DB row
      await assert.rejects(
        () =>
          supervisor.spawnManaged({
            runId: 'run_bad_maxline_zero',
            command: process.execPath,
            args: ['-e', spawnLeakScript(markerZero)],
            cwd: tmp,
            maxLineBytes: 0,
          }),
        (err: unknown) => err instanceof Error && err.name === 'ZodError',
      );
      assert.equal(fs.existsSync(path.join(paths.logsDir, 'run_bad_maxline_zero')), false);
      assert.equal(store.repos.processRuns.findById('run_bad_maxline_zero'), null);

      // 3. Nonexistent binary + maxLineBytes: 0 -> rejects cleanly with ZodError and ZERO unhandled 'error' events
      await assert.rejects(
        () =>
          supervisor.spawnManaged({
            runId: 'run_bad_maxline_enoent',
            command: '/nonexistent_binary_for_maxline_test',
            cwd: tmp,
            maxLineBytes: 0,
          }),
        (err: unknown) => err instanceof Error && err.name === 'ZodError',
      );
      assert.equal(fs.existsSync(path.join(paths.logsDir, 'run_bad_maxline_enoent')), false);
      assert.equal(store.repos.processRuns.findById('run_bad_maxline_enoent'), null);

      // Yield briefly to guarantee no leaked child ever created a marker file or emitted ENOENT
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fs.existsSync(markerNan), false, 'No child may spawn on NaN maxLineBytes');
      assert.equal(fs.existsSync(markerZero), false, 'No child may spawn on 0 maxLineBytes');

      // 4. Hardened async performStop: closing DB before timeoutMs fires does NOT throw synchronously
      // inside setTimeout and still terminates the timed-out child cleanly
      const { paths: closedPaths } = initializeStateRoot(path.join(tmp, 'state-closed-db'));
      closedDbStore = new SqliteStore({ dbPath: closedPaths.dbPath });
      const closedSupervisor = new ProcessSupervisor({
        statePaths: closedPaths,
        processRunsRepo: closedDbStore.repos.processRuns,
        backend: 'process_group',
      });
      const hClosed = await closedSupervisor.spawnManaged({
        runId: 'run_timeout_closed_db',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        cwd: tmp,
        timeoutMs: 120,
        graceMs: 100,
      });
      const childPid = hClosed.pid!;
      assert.equal(isPidAlive(childPid), true);
      // Attach wait rejection handler before closing DB so markFinished rejection is caught cleanly
      const waitSettled = hClosed.wait().then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      closedDbStore.close();

      const closedOutcome = await waitSettled;
      assert.equal(closedOutcome.ok, false);
      assert.equal(
        await waitForCondition(() => !isPidAlive(childPid), 2000),
        true,
        `Timed-out child (${childPid}) must still be killed even if DB was closed early`,
      );

      assert.deepEqual(uncaughtErrors, []);
      assert.deepEqual(unhandledRejections, []);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
      closedDbStore?.close();
      store?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6 closed-DB exitPromise regression (standalone Node 22 --unhandled-rejections=throw): never crashes on Case A (no wait), Case B1 (late wait after timeoutMs), or Case B2 (late wait after normal exit)', async () => {
    const tmp = makeTempDir('ad-f6-exitpromise-');
    const daemonEntryUrl = pathToFileURL(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../index.js'),
    ).href;
    const pidFiles: string[] = [];

    const readOptionalPidFile = (pidFile: string): number | undefined => {
      try {
        const raw = fs.readFileSync(pidFile, 'utf8').trim();
        const parsed = Number(raw);
        return Number.isSafeInteger(parsed) && parsed > 1 ? parsed : undefined;
      } catch {
        return undefined;
      }
    };

    const runStandaloneScript = (
      scriptPath: string,
      cwd: string,
      timeoutMs = 10000,
    ): Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--disable-warning=ExperimentalWarning', '--unhandled-rejections=throw', scriptPath],
          { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

        const timer = setTimeout(() => {
          safeForceKill(child.pid);
          reject(new Error(`Standalone script timed out after ${timeoutMs}ms: ${scriptPath}`));
        }, timeoutMs);

        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('close', (exitCode, signal) => {
          clearTimeout(timer);
          resolve({
            exitCode,
            signal,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
          });
        });
      });

    const isEsrchHelper = `
      function isPidEsrch(pid) {
        try {
          process.kill(pid, 0);
          return false;
        } catch (err) {
          return Boolean(err && typeof err === 'object' && err.code === 'ESRCH');
        }
      }
    `;

    try {
      // Case A: SqliteStore closed BEFORE timeoutMs fires and caller NEVER invokes handle.wait()
      const caseADir = path.join(tmp, 'case-a');
      fs.mkdirSync(caseADir, { recursive: true });
      const caseAPidFile = path.join(caseADir, 'child.pid');
      pidFiles.push(caseAPidFile);
      const caseAScript = path.join(caseADir, 'case-a.mjs');
      fs.writeFileSync(
        caseAScript,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${isEsrchHelper}

        const caseDir = ${JSON.stringify(caseADir)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });

        const handle = await sup.spawnManaged({
          runId: 'run_standalone_case_a',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000);'],
          cwd: caseDir,
          timeoutMs: 100,
          graceMs: 80,
        });
        fs.writeFileSync(${JSON.stringify(caseAPidFile)}, String(handle.pid));

        // Close SqliteStore BEFORE timeoutMs fires and NEVER invoke handle.wait()
        store.close();

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && (!isPidEsrch(handle.pid) || sup.activeCount !== 0)) {
          await new Promise((r) => setTimeout(r, 20));
        }
        // Allow extra event-loop turns after rejection so any unguarded UnhandledPromiseRejection would fire
        await new Promise((r) => setTimeout(r, 150));

        process.stdout.write(JSON.stringify({
          caseId: 'A',
          childPid: handle.pid,
          childEsrch: isPidEsrch(handle.pid),
          activeCount: sup.activeCount,
        }) + '\\n');
        `,
        'utf8',
      );

      const resA = await runStandaloneScript(caseAScript, caseADir);
      assert.equal(resA.signal, null, `Case A unexpected signal: ${resA.signal}`);
      assert.equal(
        resA.exitCode,
        0,
        `Case A expected exit 0, got ${resA.exitCode}; stderr=${resA.stderr}`,
      );
      assert.equal(
        Buffer.byteLength(resA.stderr, 'utf8'),
        0,
        `Case A stderr must be 0 bytes: ${resA.stderr}`,
      );
      const parsedA = JSON.parse(resA.stdout.trim()) as {
        caseId: string;
        childPid: number;
        childEsrch: boolean;
        activeCount: number;
      };
      assert.equal(parsedA.caseId, 'A');
      assert.equal(parsedA.childEsrch, true, 'Case A timed-out child must be dead (ESRCH)');
      assert.equal(parsedA.activeCount, 0);
      assert.equal(isPidAlive(parsedA.childPid), false);

      // Case B1: SqliteStore closed BEFORE timeoutMs fires; caller invokes try { await handle.wait() } catch {} 250ms LATER
      const caseB1Dir = path.join(tmp, 'case-b1');
      fs.mkdirSync(caseB1Dir, { recursive: true });
      const caseB1PidFile = path.join(caseB1Dir, 'child.pid');
      pidFiles.push(caseB1PidFile);
      const caseB1Script = path.join(caseB1Dir, 'case-b1.mjs');
      fs.writeFileSync(
        caseB1Script,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${isEsrchHelper}

        const caseDir = ${JSON.stringify(caseB1Dir)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });

        const handle = await sup.spawnManaged({
          runId: 'run_standalone_case_b1',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000);'],
          cwd: caseDir,
          timeoutMs: 100,
          graceMs: 80,
        });
        fs.writeFileSync(${JSON.stringify(caseB1PidFile)}, String(handle.pid));

        // Close SqliteStore BEFORE timeoutMs fires, then wait 250ms before awaiting handle.wait()
        store.close();
        await new Promise((r) => setTimeout(r, 250));

        let caughtCode = null;
        try {
          await handle.wait();
        } catch (err) {
          caughtCode = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
        }

        process.stdout.write(JSON.stringify({
          caseId: 'B1',
          childPid: handle.pid,
          caughtCode,
          childEsrch: isPidEsrch(handle.pid),
          activeCount: sup.activeCount,
        }) + '\\n');
        `,
        'utf8',
      );

      const resB1 = await runStandaloneScript(caseB1Script, caseB1Dir);
      assert.equal(resB1.signal, null, `Case B1 unexpected signal: ${resB1.signal}`);
      assert.equal(
        resB1.exitCode,
        0,
        `Case B1 expected exit 0, got ${resB1.exitCode}; stderr=${resB1.stderr}`,
      );
      assert.equal(
        Buffer.byteLength(resB1.stderr, 'utf8'),
        0,
        `Case B1 stderr must be 0 bytes: ${resB1.stderr}`,
      );
      const parsedB1 = JSON.parse(resB1.stdout.trim()) as {
        caseId: string;
        childPid: number;
        caughtCode: string | null;
        childEsrch: boolean;
        activeCount: number;
      };
      assert.equal(parsedB1.caseId, 'B1');
      assert.equal(parsedB1.caughtCode, 'ERR_INVALID_STATE');
      assert.equal(parsedB1.childEsrch, true, 'Case B1 timed-out child must be dead (ESRCH)');
      assert.equal(parsedB1.activeCount, 0);
      assert.equal(isPidAlive(parsedB1.childPid), false);

      // Case B2: Normal short-lived child exits while DB is closed; caller invokes try { await handle.wait() } catch {} on a later turn
      const caseB2Dir = path.join(tmp, 'case-b2');
      fs.mkdirSync(caseB2Dir, { recursive: true });
      const caseB2PidFile = path.join(caseB2Dir, 'child.pid');
      pidFiles.push(caseB2PidFile);
      const caseB2Script = path.join(caseB2Dir, 'case-b2.mjs');
      fs.writeFileSync(
        caseB2Script,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${isEsrchHelper}

        const caseDir = ${JSON.stringify(caseB2Dir)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });

        const handle = await sup.spawnManaged({
          runId: 'run_standalone_case_b2',
          command: process.execPath,
          args: ['-e', 'setTimeout(() => process.exit(0), 40);'],
          cwd: caseDir,
        });
        fs.writeFileSync(${JSON.stringify(caseB2PidFile)}, String(handle.pid));

        // Close DB while short-lived child is running, then wait for a subsequent turn before awaiting handle.wait()
        store.close();
        await new Promise((r) => setTimeout(r, 200));

        let caughtCode = null;
        try {
          await handle.wait();
        } catch (err) {
          caughtCode = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
        }

        process.stdout.write(JSON.stringify({
          caseId: 'B2',
          childPid: handle.pid,
          caughtCode,
          childEsrch: isPidEsrch(handle.pid),
          activeCount: sup.activeCount,
        }) + '\\n');
        `,
        'utf8',
      );

      const resB2 = await runStandaloneScript(caseB2Script, caseB2Dir);
      assert.equal(resB2.signal, null, `Case B2 unexpected signal: ${resB2.signal}`);
      assert.equal(
        resB2.exitCode,
        0,
        `Case B2 expected exit 0, got ${resB2.exitCode}; stderr=${resB2.stderr}`,
      );
      assert.equal(
        Buffer.byteLength(resB2.stderr, 'utf8'),
        0,
        `Case B2 stderr must be 0 bytes: ${resB2.stderr}`,
      );
      const parsedB2 = JSON.parse(resB2.stdout.trim()) as {
        caseId: string;
        childPid: number;
        caughtCode: string | null;
        childEsrch: boolean;
        activeCount: number;
      };
      assert.equal(parsedB2.caseId, 'B2');
      assert.equal(parsedB2.caughtCode, 'ERR_INVALID_STATE');
      assert.equal(parsedB2.childEsrch, true, 'Case B2 short-lived child must be dead (ESRCH)');
      assert.equal(parsedB2.activeCount, 0);
      assert.equal(isPidAlive(parsedB2.childPid), false);
    } finally {
      for (const pidFile of pidFiles) {
        safeForceKill(readOptionalPidFile(pidFile));
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6 Defect 1 regression (standalone Node 22 --unhandled-rejections=throw): closed DB before shutdownAll() or explicit handle.stop() still reaps 100% of Tier 2 (subreaper + setsid grandchild) and Tier 3 (process_group + SIGTERM-ignoring subchild) trees, and invalid graceMs never disarms timeoutMs', async () => {
    const tmp = makeTempDir('ad-f6-d1-closed-stop-');
    const daemonEntryUrl = pathToFileURL(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../index.js'),
    ).href;
    const trackedPidFiles: string[] = [];

    const readPidListFile = (filePath: string): number[] => {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
        if (!Array.isArray(parsed)) {
          return [];
        }
        return parsed.filter(
          (val): val is number => typeof val === 'number' && Number.isSafeInteger(val) && val > 1,
        );
      } catch {
        return [];
      }
    };

    const runStandaloneScript = (
      scriptPath: string,
      cwd: string,
      timeoutMs = 12000,
    ): Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--disable-warning=ExperimentalWarning', '--unhandled-rejections=throw', scriptPath],
          { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

        const timer = setTimeout(() => {
          safeForceKill(child.pid);
          reject(new Error(`Standalone script timed out after ${timeoutMs}ms: ${scriptPath}`));
        }, timeoutMs);

        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('close', (exitCode, signal) => {
          clearTimeout(timer);
          resolve({
            exitCode,
            signal,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
          });
        });
      });

    // Shared helper children written once into tmp:
    // 1. Tier 2 child spawns a setsid SIGTERM-ignoring grandchild and writes ready file once handler is installed.
    const tier2ChildPy = path.join(tmp, 'tier2_child.py');
    fs.writeFileSync(
      tier2ChildPy,
      [
        'import json, os, signal, subprocess, sys, time',
        'ready_file = sys.argv[1]',
        'gc_code = (',
        '    "import os, signal, sys, time\\n"',
        '    "signal.signal(signal.SIGTERM, signal.SIG_IGN)\\n"',
        '    "with open(sys.argv[1], \\"w\\") as fh: fh.write(str(os.getpid()))\\n"',
        '    "time.sleep(60)\\n"',
        ')',
        'gc = subprocess.Popen(',
        '    [sys.executable, "-B", "-c", gc_code, ready_file],',
        '    start_new_session=True,',
        '    stdin=subprocess.DEVNULL,',
        '    stdout=subprocess.DEVNULL,',
        '    stderr=subprocess.DEVNULL,',
        ')',
        'sys.stdout.write(json.dumps({"childPid": os.getpid(), "grandchildPid": gc.pid}) + "\\n")',
        'sys.stdout.flush()',
        'time.sleep(60)',
        '',
      ].join('\n'),
      'utf8',
    );

    // 2. Tier 3 leader spawns a SIGTERM-ignoring DEVNULL subchild in the same process group.
    const tier3LeaderCjs = path.join(tmp, 'tier3_leader.cjs');
    fs.writeFileSync(
      tier3LeaderCjs,
      [
        'const { spawn } = require("node:child_process");',
        'const readyFile = process.argv[2];',
        'const sub = spawn(',
        '  process.execPath,',
        '  [',
        '    "-e",',
        "    \"process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);\",",
        '    readyFile,',
        '  ],',
        '  { detached: false, stdio: "ignore" },',
        ');',
        'process.stdout.write(JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid }) + "\\n");',
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
      'utf8',
    );

    const sharedScriptHelpers = `
      function isPidEsrch(pid) {
        try {
          process.kill(pid, 0);
          return false;
        } catch (err) {
          return Boolean(err && typeof err === 'object' && err.code === 'ESRCH');
        }
      }
      function findLeakedLogFds(needles) {
        if (process.platform !== 'linux') return [];
        const leaked = [];
        for (const fd of fs.readdirSync('/proc/self/fd')) {
          try {
            const target = fs.readlinkSync('/proc/self/fd/' + fd);
            if (needles.some((n) => target.includes(n))) {
              leaked.push(target);
            }
          } catch {
            // Closed concurrently
          }
        }
        return leaked;
      }
      async function waitUntil(pred, timeoutMs = 5000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (pred()) return true;
          await new Promise((r) => setTimeout(r, 20));
        }
        return pred();
      }
    `;

    try {
      if (process.platform === 'linux') {
        // Defect 1a: Combined Tier 2 (subreaper + setsid grandchild) AND Tier 3 (process_group + DEVNULL subchild)
        // in a single supervisor -> store.close() -> await supervisor.shutdownAll(150).
        const d1aDir = path.join(tmp, 'd1a-shutdown-all');
        fs.mkdirSync(d1aDir, { recursive: true });
        const d1aPidFile = path.join(d1aDir, 'pids.json');
        trackedPidFiles.push(d1aPidFile);
        const d1aScript = path.join(d1aDir, 'run.mjs');
        fs.writeFileSync(
          d1aScript,
          `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${sharedScriptHelpers}

        const caseDir = ${JSON.stringify(d1aDir)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'subreaper',
        });

        const readyT2 = path.join(caseDir, 't2.ready');
        const readyT3 = path.join(caseDir, 't3.ready');
        let t2Info = null;
        let t3Info = null;

        const h2 = await sup.spawnManaged({
          runId: 'run_d1a_tier2',
          backend: 'subreaper',
          command: 'python3',
          args: ['-B', ${JSON.stringify(tier2ChildPy)}, readyT2],
          cwd: caseDir,
          graceMs: 150,
          onStdoutLine: (frame) => { t2Info = JSON.parse(frame.line); },
        });

        const h3 = await sup.spawnManaged({
          runId: 'run_d1a_tier3',
          backend: 'process_group',
          command: process.execPath,
          args: [${JSON.stringify(tier3LeaderCjs)}, readyT3],
          cwd: caseDir,
          graceMs: 150,
          onStdoutLine: (frame) => { t3Info = JSON.parse(frame.line); },
        });

        const allReady = await waitUntil(
          () => t2Info !== null && t3Info !== null && fs.existsSync(readyT2) && fs.existsSync(readyT3),
          5000,
        );
        if (!allReady) {
          throw new Error('Tier 2 / Tier 3 children failed to become ready');
        }

        const pids = [h2.pid, t2Info.childPid, t2Info.grandchildPid, h3.pid, t3Info.subchildPid];
        fs.writeFileSync(${JSON.stringify(d1aPidFile)}, JSON.stringify(pids));

        const aliveBefore = pids.filter((p) => !isPidEsrch(p));
        store.close();
        await sup.shutdownAll(150);

        // Immediately upon shutdownAll() resolving — ZERO extra sleep allowed!
        const survivingPids = pids.filter((p) => !isPidEsrch(p));
        const leakedLogFds = findLeakedLogFds(['run_d1a_tier2', 'run_d1a_tier3']);
        process.stdout.write(JSON.stringify({
          aliveBeforeCount: aliveBefore.length,
          trackedCount: pids.length,
          activeCount: sup.activeCount,
          survivingPids,
          leakedLogFds,
          pids,
        }) + '\\n');
        `,
          'utf8',
        );

        const res1a = await runStandaloneScript(d1aScript, d1aDir);
        assert.equal(res1a.signal, null, `Defect 1a unexpected signal: ${res1a.signal}`);
        assert.equal(
          res1a.exitCode,
          0,
          `Defect 1a expected exit 0, got ${res1a.exitCode}; stderr=${res1a.stderr}`,
        );
        assert.equal(
          Buffer.byteLength(res1a.stderr, 'utf8'),
          0,
          `Defect 1a stderr must be 0 bytes: ${res1a.stderr}`,
        );
        const parsed1a = JSON.parse(res1a.stdout.trim()) as {
          aliveBeforeCount: number;
          trackedCount: number;
          activeCount: number;
          survivingPids: number[];
          leakedLogFds: string[];
          pids: number[];
        };
        assert.equal(parsed1a.trackedCount, 5);
        assert.equal(
          parsed1a.aliveBeforeCount,
          5,
          'All 5 PIDs (Tier 2 + Tier 3) must be alive before shutdownAll',
        );
        assert.equal(
          parsed1a.activeCount,
          0,
          'shutdownAll() must drain activeHandles to 0 even when DB is closed',
        );
        assert.deepEqual(
          parsed1a.survivingPids,
          [],
          '100% of Tier 2 + Tier 3 PIDs must already be ESRCH when shutdownAll() resolves',
        );
        assert.deepEqual(parsed1a.leakedLogFds, [], '0 log FDs may leak after shutdownAll()');
        for (const pid of parsed1a.pids) {
          assert.equal(isPidAlive(pid), false, `PID ${pid} must be dead`);
        }

        // Defect 1b (Tier 2 subreaper): store.close() -> explicit handle.stop(150)
        const d1bT2Dir = path.join(tmp, 'd1b-stop-tier2');
        fs.mkdirSync(d1bT2Dir, { recursive: true });
        const d1bT2PidFile = path.join(d1bT2Dir, 'pids.json');
        trackedPidFiles.push(d1bT2PidFile);
        const d1bT2Script = path.join(d1bT2Dir, 'run.mjs');
        fs.writeFileSync(
          d1bT2Script,
          `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${sharedScriptHelpers}

        const caseDir = ${JSON.stringify(d1bT2Dir)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'subreaper',
        });

        const readyT2 = path.join(caseDir, 't2.ready');
        let t2Info = null;
        const handle = await sup.spawnManaged({
          runId: 'run_d1b_tier2',
          backend: 'subreaper',
          command: 'python3',
          args: ['-B', ${JSON.stringify(tier2ChildPy)}, readyT2],
          cwd: caseDir,
          timeoutMs: 5000,
          graceMs: 150,
          onStdoutLine: (frame) => { t2Info = JSON.parse(frame.line); },
        });

        const ready = await waitUntil(() => t2Info !== null && fs.existsSync(readyT2), 5000);
        if (!ready) throw new Error('Tier 2 child failed to become ready');

        const pids = [handle.pid, t2Info.childPid, t2Info.grandchildPid];
        fs.writeFileSync(${JSON.stringify(d1bT2PidFile)}, JSON.stringify(pids));

        store.close();
        let caughtCode = null;
        try {
          await handle.stop(150);
        } catch (err) {
          caughtCode = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
        }

        // IMMEDIATELY upon catching ERR_INVALID_STATE — ZERO extra sleep allowed!
        const survivingImmediately = pids.filter((p) => !isPidEsrch(p));

        // Let background exitPromise settle and confirm zero UnhandledPromiseRejection & clean teardown.
        await waitUntil(() => sup.activeCount === 0, 2000);
        const leakedLogFds = findLeakedLogFds(['run_d1b_tier2']);
        process.stdout.write(JSON.stringify({
          caughtCode,
          survivingImmediately,
          activeCount: sup.activeCount,
          leakedLogFds,
          pids,
        }) + '\\n');
        `,
          'utf8',
        );

        const res1bT2 = await runStandaloneScript(d1bT2Script, d1bT2Dir);
        assert.equal(res1bT2.signal, null, `Defect 1b Tier 2 unexpected signal: ${res1bT2.signal}`);
        assert.equal(
          res1bT2.exitCode,
          0,
          `Defect 1b Tier 2 expected exit 0, got ${res1bT2.exitCode}; stderr=${res1bT2.stderr}`,
        );
        assert.equal(
          Buffer.byteLength(res1bT2.stderr, 'utf8'),
          0,
          `Defect 1b Tier 2 stderr must be 0 bytes: ${res1bT2.stderr}`,
        );
        const parsed1bT2 = JSON.parse(res1bT2.stdout.trim()) as {
          caughtCode: string | null;
          survivingImmediately: number[];
          activeCount: number;
          leakedLogFds: string[];
          pids: number[];
        };
        assert.equal(parsed1bT2.caughtCode, 'ERR_INVALID_STATE');
        assert.deepEqual(
          parsed1bT2.survivingImmediately,
          [],
          'All Tier 2 PIDs (wrapper + child + setsid grandchild) must already be ESRCH immediately upon catching handle.stop() error',
        );
        assert.equal(parsed1bT2.activeCount, 0);
        assert.deepEqual(parsed1bT2.leakedLogFds, []);
        for (const pid of parsed1bT2.pids) {
          assert.equal(isPidAlive(pid), false, `Tier 2 PID ${pid} must be dead`);
        }
      }

      // Defect 1b (Tier 3 process_group): store.close() -> explicit handle.stop(150)
      // PLUS upfront invalid graceMs (NaN) never disarms timeoutMs.
      const d1bT3Dir = path.join(tmp, 'd1b-stop-tier3');
      fs.mkdirSync(d1bT3Dir, { recursive: true });
      const d1bT3PidFile = path.join(d1bT3Dir, 'pids.json');
      trackedPidFiles.push(d1bT3PidFile);
      const d1bT3Script = path.join(d1bT3Dir, 'run.mjs');
      fs.writeFileSync(
        d1bT3Script,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${sharedScriptHelpers}

        const caseDir = ${JSON.stringify(d1bT3Dir)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });

        // Sub-check: invalid graceMs (NaN) rejects upfront WITHOUT disarming timeoutMs or setting stopRequested
        const hNan = await sup.spawnManaged({
          runId: 'run_d1b_invalid_grace',
          backend: 'process_group',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000);'],
          cwd: caseDir,
          timeoutMs: 200,
          graceMs: 80,
        });
        let nanErrorName = null;
        try {
          await hNan.stop(Number.NaN);
        } catch (err) {
          nanErrorName = err instanceof Error ? err.name : String(err);
        }
        const nanResult = await hNan.wait();

        // Main Tier 3 explicit handle.stop(150) after store.close()
        const readyT3 = path.join(caseDir, 't3.ready');
        let t3Info = null;
        const handle = await sup.spawnManaged({
          runId: 'run_d1b_tier3',
          backend: 'process_group',
          command: process.execPath,
          args: [${JSON.stringify(tier3LeaderCjs)}, readyT3],
          cwd: caseDir,
          timeoutMs: 5000,
          graceMs: 150,
          onStdoutLine: (frame) => { t3Info = JSON.parse(frame.line); },
        });

        const ready = await waitUntil(() => t3Info !== null && fs.existsSync(readyT3), 5000);
        if (!ready) throw new Error('Tier 3 leader/subchild failed to become ready');

        const pids = [handle.pid, t3Info.subchildPid];
        fs.writeFileSync(${JSON.stringify(d1bT3PidFile)}, JSON.stringify(pids));

        store.close();
        let caughtCode = null;
        try {
          await handle.stop(150);
        } catch (err) {
          caughtCode = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
        }

        // IMMEDIATELY upon catching ERR_INVALID_STATE — ZERO extra sleep allowed!
        const survivingImmediately = pids.filter((p) => !isPidEsrch(p));

        await waitUntil(() => sup.activeCount === 0, 2000);
        const leakedLogFds = findLeakedLogFds(['run_d1b_tier3', 'run_d1b_invalid_grace']);
        process.stdout.write(JSON.stringify({
          nanErrorName,
          nanStatus: nanResult.status,
          nanStopRequested: nanResult.stopRequested,
          caughtCode,
          survivingImmediately,
          activeCount: sup.activeCount,
          leakedLogFds,
          pids,
        }) + '\\n');
        `,
        'utf8',
      );

      const res1bT3 = await runStandaloneScript(d1bT3Script, d1bT3Dir);
      assert.equal(res1bT3.signal, null, `Defect 1b Tier 3 unexpected signal: ${res1bT3.signal}`);
      assert.equal(
        res1bT3.exitCode,
        0,
        `Defect 1b Tier 3 expected exit 0, got ${res1bT3.exitCode}; stderr=${res1bT3.stderr}`,
      );
      assert.equal(
        Buffer.byteLength(res1bT3.stderr, 'utf8'),
        0,
        `Defect 1b Tier 3 stderr must be 0 bytes: ${res1bT3.stderr}`,
      );
      const parsed1bT3 = JSON.parse(res1bT3.stdout.trim()) as {
        nanErrorName: string | null;
        nanStatus: string;
        nanStopRequested: boolean;
        caughtCode: string | null;
        survivingImmediately: number[];
        activeCount: number;
        leakedLogFds: string[];
        pids: number[];
      };
      assert.equal(parsed1bT3.nanErrorName, 'RangeError');
      assert.equal(parsed1bT3.nanStatus, 'timed_out', 'Invalid graceMs must NOT disarm timeoutMs');
      assert.equal(
        parsed1bT3.nanStopRequested,
        false,
        'Invalid graceMs must NOT flip stopRequested',
      );
      assert.equal(parsed1bT3.caughtCode, 'ERR_INVALID_STATE');
      assert.deepEqual(
        parsed1bT3.survivingImmediately,
        [],
        'All Tier 3 PIDs (leader + SIGTERM-ignoring DEVNULL subchild) must already be ESRCH immediately upon catching handle.stop() error',
      );
      assert.equal(parsed1bT3.activeCount, 0);
      assert.deepEqual(parsed1bT3.leakedLogFds, []);
      for (const pid of parsed1bT3.pids) {
        assert.equal(isPidAlive(pid), false, `Tier 3 PID ${pid} must be dead`);
      }
    } finally {
      for (const pidFile of trackedPidFiles) {
        for (const pid of readPidListFile(pidFile)) {
          safeForceKill(pid);
        }
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6 Defect 2 regression (standalone Node 22 --unhandled-rejections=throw): post-spawn markRunning() DB failure tears down Tier 2 & Tier 3 trees with 0 leaked log FDs and natural exit, and concurrent store.close() never masks async ENOENT', async () => {
    const tmp = makeTempDir('ad-f6-d2-postspawn-');
    const daemonEntryUrl = pathToFileURL(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../index.js'),
    ).href;
    const markerPg = `ad_d2_pg_${process.pid}_${Date.now()}`;
    const markerSub = `ad_d2_sub_${process.pid}_${Date.now()}`;
    const childPidFiles: string[] = [];

    const readSinglePidFile = (pidFile: string): number | undefined => {
      try {
        const parsed = Number(fs.readFileSync(pidFile, 'utf8').trim());
        return Number.isSafeInteger(parsed) && parsed > 1 ? parsed : undefined;
      } catch {
        return undefined;
      }
    };

    const killByCmdlineMarker = (marker: string): void => {
      if (process.platform !== 'linux') {
        return;
      }
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) {
          continue;
        }
        const pid = Number(entry);
        if (pid === process.pid || pid <= 1) {
          continue;
        }
        try {
          const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
          if (cmdline.includes(marker)) {
            safeForceKill(pid);
          }
        } catch {
          // Exited concurrently
        }
      }
    };

    const runStandaloneScript = (
      scriptPath: string,
      cwd: string,
      timeoutMs = 10000,
    ): Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--disable-warning=ExperimentalWarning', '--unhandled-rejections=throw', scriptPath],
          { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

        const timer = setTimeout(() => {
          safeForceKill(child.pid);
          reject(
            new Error(
              `Standalone script timed out after ${timeoutMs}ms (possible event-loop hang): ${scriptPath}`,
            ),
          );
        }, timeoutMs);

        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('close', (exitCode, signal) => {
          clearTimeout(timer);
          resolve({
            exitCode,
            signal,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
          });
        });
      });

    const procHelpers = `
      function isPidEsrch(pid) {
        try {
          process.kill(pid, 0);
          return false;
        } catch (err) {
          return Boolean(err && typeof err === 'object' && err.code === 'ESRCH');
        }
      }
      function findLeakedLogFds(needle) {
        if (process.platform !== 'linux') return [];
        const leaked = [];
        for (const fd of fs.readdirSync('/proc/self/fd')) {
          try {
            const target = fs.readlinkSync('/proc/self/fd/' + fd);
            if (target.includes(needle)) {
              leaked.push(target);
            }
          } catch {
            // Closed concurrently
          }
        }
        return leaked;
      }
      function findLiveByMarker(marker) {
        if (process.platform !== 'linux') return [];
        const live = [];
        for (const entry of fs.readdirSync('/proc')) {
          if (!/^\\d+$/.test(entry)) continue;
          const pid = Number(entry);
          if (pid === process.pid || pid <= 1) continue;
          try {
            const stat = fs.readFileSync('/proc/' + entry + '/stat', 'utf8');
            const rparen = stat.lastIndexOf(')');
            if (rparen === -1) continue;
            const state = stat.slice(rparen + 1).trim().split(/\\s+/)[0];
            if (state === 'Z' || state === 'X' || state === 'x') continue;
            const cmdline = fs.readFileSync('/proc/' + entry + '/cmdline', 'utf8');
            if (cmdline.includes(marker)) {
              live.push(pid);
            }
          } catch {
            // Exited concurrently
          }
        }
        return live;
      }
    `;

    try {
      // 1. Tier 3 (process_group): store.close() while awaiting 'spawn' -> markRunning() throws ERR_INVALID_STATE
      const pgDir = path.join(tmp, 'd2-pg');
      fs.mkdirSync(pgDir, { recursive: true });
      const pgPidFile = path.join(pgDir, 'child.pid');
      childPidFiles.push(pgPidFile);
      const pgScript = path.join(pgDir, 'run.mjs');
      fs.writeFileSync(
        pgScript,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${procHelpers}

        const caseDir = ${JSON.stringify(pgDir)};
        const pidFile = ${JSON.stringify(pgPidFile)};
        const marker = ${JSON.stringify(markerPg)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });

        const spawnPromise = sup.spawnManaged({
          runId: 'run_d2_pg_markrunning',
          backend: 'process_group',
          command: process.execPath,
          args: [
            '-e',
            'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); process.stdout.write("hello\\n"); setInterval(() => {}, 1000);',
            pidFile,
            marker,
          ],
          cwd: caseDir,
        });
        // Close DB immediately while spawnManaged() awaits the async 'spawn' event
        store.close();

        let caughtCode = null;
        try {
          await spawnPromise;
        } catch (err) {
          caughtCode = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
        }

        // Wait briefly to confirm no delayed spawn/process survives
        await new Promise((r) => setTimeout(r, 120));
        const leakedFds = findLeakedLogFds('run_d2_pg_markrunning');
        const survivingMarked = findLiveByMarker(marker);
        let pidFileAlive = false;
        if (fs.existsSync(pidFile)) {
          const p = Number(fs.readFileSync(pidFile, 'utf8').trim());
          if (Number.isSafeInteger(p) && p > 1) {
            pidFileAlive = !isPidEsrch(p);
          }
        }
        process.stdout.write(JSON.stringify({
          caughtCode,
          leakedFds,
          survivingMarked,
          pidFileAlive,
          activeCount: sup.activeCount,
        }) + '\\n');
        // Deliberately NO process.exit(0): standalone Node 22 MUST exit naturally (event loop not hung!)
        `,
        'utf8',
      );

      const resPg = await runStandaloneScript(pgScript, pgDir);
      assert.equal(resPg.signal, null, `Defect 2 Tier 3 unexpected signal: ${resPg.signal}`);
      assert.equal(
        resPg.exitCode,
        0,
        `Defect 2 Tier 3 expected natural exit 0, got ${resPg.exitCode}; stderr=${resPg.stderr}`,
      );
      assert.equal(
        Buffer.byteLength(resPg.stderr, 'utf8'),
        0,
        `Defect 2 Tier 3 stderr must be 0 bytes: ${resPg.stderr}`,
      );
      const parsedPg = JSON.parse(resPg.stdout.trim()) as {
        caughtCode: string | null;
        leakedFds: string[];
        survivingMarked: number[];
        pidFileAlive: boolean;
        activeCount: number;
      };
      assert.equal(parsedPg.caughtCode, 'ERR_INVALID_STATE');
      assert.deepEqual(parsedPg.leakedFds, [], '0 log FDs may leak on Tier 3 markRunning failure');
      assert.deepEqual(
        parsedPg.survivingMarked,
        [],
        '0 Tier 3 child processes may survive markRunning failure',
      );
      assert.equal(parsedPg.pidFileAlive, false);
      assert.equal(parsedPg.activeCount, 0);

      if (process.platform === 'linux') {
        // 2. Tier 2 (subreaper): store.close() while awaiting 'spawn' -> markRunning() throws ERR_INVALID_STATE
        const subDir = path.join(tmp, 'd2-subreaper');
        fs.mkdirSync(subDir, { recursive: true });
        const subPidFile = path.join(subDir, 'child.pid');
        childPidFiles.push(subPidFile);
        const subScript = path.join(subDir, 'run.mjs');
        fs.writeFileSync(
          subScript,
          `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${procHelpers}

        const caseDir = ${JSON.stringify(subDir)};
        const pidFile = ${JSON.stringify(subPidFile)};
        const marker = ${JSON.stringify(markerSub)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'subreaper',
        });

        const spawnPromise = sup.spawnManaged({
          runId: 'run_d2_subreaper_markrunning',
          backend: 'subreaper',
          command: process.execPath,
          args: [
            '-e',
            'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);',
            pidFile,
            marker,
          ],
          cwd: caseDir,
        });
        // Close DB immediately while spawnManaged() awaits the async 'spawn' event
        store.close();

        let caughtCode = null;
        try {
          await spawnPromise;
        } catch (err) {
          caughtCode = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
        }

        await new Promise((r) => setTimeout(r, 150));
        const leakedFds = findLeakedLogFds('run_d2_subreaper_markrunning');
        const survivingMarked = findLiveByMarker(marker);
        let pidFileAlive = false;
        if (fs.existsSync(pidFile)) {
          const p = Number(fs.readFileSync(pidFile, 'utf8').trim());
          if (Number.isSafeInteger(p) && p > 1) {
            pidFileAlive = !isPidEsrch(p);
          }
        }
        process.stdout.write(JSON.stringify({
          caughtCode,
          leakedFds,
          survivingMarked,
          pidFileAlive,
          activeCount: sup.activeCount,
        }) + '\\n');
        // Deliberately NO process.exit(0): standalone Node 22 MUST exit naturally!
        `,
          'utf8',
        );

        const resSub = await runStandaloneScript(subScript, subDir);
        assert.equal(resSub.signal, null, `Defect 2 Tier 2 unexpected signal: ${resSub.signal}`);
        assert.equal(
          resSub.exitCode,
          0,
          `Defect 2 Tier 2 expected natural exit 0, got ${resSub.exitCode}; stderr=${resSub.stderr}`,
        );
        assert.equal(
          Buffer.byteLength(resSub.stderr, 'utf8'),
          0,
          `Defect 2 Tier 2 stderr must be 0 bytes: ${resSub.stderr}`,
        );
        const parsedSub = JSON.parse(resSub.stdout.trim()) as {
          caughtCode: string | null;
          leakedFds: string[];
          survivingMarked: number[];
          pidFileAlive: boolean;
          activeCount: number;
        };
        assert.equal(parsedSub.caughtCode, 'ERR_INVALID_STATE');
        assert.deepEqual(
          parsedSub.leakedFds,
          [],
          '0 log FDs may leak on Tier 2 markRunning failure',
        );
        assert.deepEqual(
          parsedSub.survivingMarked,
          [],
          '0 Tier 2 wrapper/child processes may survive markRunning failure',
        );
        assert.equal(parsedSub.pidFileAlive, false);
        assert.equal(parsedSub.activeCount, 0);
      }

      // 3. Async ENOENT + immediate store.close(): original ENOENT spawnErr is preserved (NOT masked by ERR_INVALID_STATE)
      const enoentDir = path.join(tmp, 'd2-enoent-closed');
      fs.mkdirSync(enoentDir, { recursive: true });
      const enoentScript = path.join(enoentDir, 'run.mjs');
      fs.writeFileSync(
        enoentScript,
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { initializeStateRoot, SqliteStore, ProcessSupervisor } from ${JSON.stringify(daemonEntryUrl)};
        ${procHelpers}

        const caseDir = ${JSON.stringify(enoentDir)};
        const { paths } = initializeStateRoot(path.join(caseDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const sup = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });

        const spawnPromise = sup.spawnManaged({
          runId: 'run_d2_enoent_closed_db',
          backend: 'process_group',
          command: '/nonexistent_binary_for_d2_closed_db_regression',
          cwd: caseDir,
        });
        // Close DB immediately while async spawn error is pending
        store.close();

        let caughtCode = null;
        try {
          await spawnPromise;
        } catch (err) {
          caughtCode = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
        }

        const leakedFds = findLeakedLogFds('run_d2_enoent_closed_db');
        process.stdout.write(JSON.stringify({
          caughtCode,
          leakedFds,
          activeCount: sup.activeCount,
        }) + '\\n');
        `,
        'utf8',
      );

      const resEnoent = await runStandaloneScript(enoentScript, enoentDir);
      assert.equal(
        resEnoent.signal,
        null,
        `Defect 2 ENOENT unexpected signal: ${resEnoent.signal}`,
      );
      assert.equal(
        resEnoent.exitCode,
        0,
        `Defect 2 ENOENT expected natural exit 0, got ${resEnoent.exitCode}; stderr=${resEnoent.stderr}`,
      );
      assert.equal(
        Buffer.byteLength(resEnoent.stderr, 'utf8'),
        0,
        `Defect 2 ENOENT stderr must be 0 bytes: ${resEnoent.stderr}`,
      );
      const parsedEnoent = JSON.parse(resEnoent.stdout.trim()) as {
        caughtCode: string | null;
        leakedFds: string[];
        activeCount: number;
      };
      assert.equal(
        parsedEnoent.caughtCode,
        'ENOENT',
        'Original async ENOENT spawnErr MUST be preserved and NOT masked by ERR_INVALID_STATE from markFinished()',
      );
      assert.deepEqual(
        parsedEnoent.leakedFds,
        [],
        '0 log FDs may leak on async ENOENT + closed DB',
      );
      assert.equal(parsedEnoent.activeCount, 0);
    } finally {
      for (const pidFile of childPidFiles) {
        safeForceKill(readSinglePidFile(pidFile));
      }
      killByCmdlineMarker(markerPg);
      killByCmdlineMarker(markerSub);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('F6 Tier 3 post-SIGKILL settle anti-flake regression (5x back-to-back): store.close() -> handle.stop(60) yields immediate ESRCH on leader, SIGTERM-ignoring DEVNULL subchild, and -pgid with 0 Z/X zombie hits', async () => {
    const tmp = makeTempDir('ad-f6-t3-antiflake-');
    const trackedPids: number[] = [];

    const isPidEsrch = (target: number): boolean => {
      try {
        process.kill(target, 0);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException | null)?.code === 'ESRCH';
      }
    };

    const findLeakedLogFds = (needle: string): string[] => {
      if (process.platform !== 'linux') {
        return [];
      }
      const leaked: string[] = [];
      for (const fd of fs.readdirSync('/proc/self/fd')) {
        try {
          const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
          if (target.includes(needle)) {
            leaked.push(target);
          }
        } catch {
          // Closed concurrently
        }
      }
      return leaked;
    };

    const tier3LeaderCjs = path.join(tmp, 'tier3_leader.cjs');
    fs.writeFileSync(
      tier3LeaderCjs,
      [
        'const { spawn } = require("node:child_process");',
        'const readyFile = process.argv[2];',
        'const sub = spawn(',
        '  process.execPath,',
        '  [',
        '    "-e",',
        "    \"process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);\",",
        '    readyFile,',
        '  ],',
        '  { detached: false, stdio: "ignore" },',
        ');',
        'process.stdout.write(JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid }) + "\\n");',
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
      'utf8',
    );

    try {
      const iterations = 5;
      for (let iter = 1; iter <= iterations; iter += 1) {
        const iterDir = path.join(tmp, `iter-${iter}`);
        fs.mkdirSync(iterDir, { recursive: true });
        const { paths } = initializeStateRoot(path.join(iterDir, 'state'));
        const store = new SqliteStore({ dbPath: paths.dbPath });
        const runId = `run_t3_antiflake_${iter}`;

        try {
          const sup = new ProcessSupervisor({
            statePaths: paths,
            processRunsRepo: store.repos.processRuns,
            backend: 'process_group',
          });

          const readyFile = path.join(iterDir, 'ready.pid');
          let childInfo: { leaderPid: number; subchildPid: number } | null = null;
          const handle = await sup.spawnManaged({
            runId,
            backend: 'process_group',
            command: process.execPath,
            args: [tier3LeaderCjs, readyFile],
            cwd: iterDir,
            timeoutMs: 5000,
            graceMs: 60,
            onStdoutLine: (frame) => {
              childInfo = JSON.parse(frame.line) as { leaderPid: number; subchildPid: number };
            },
          });

          const ready = await waitForCondition(
            () => childInfo !== null && fs.existsSync(readyFile),
            5000,
          );
          assert.equal(ready, true, `iter ${iter}: Tier 3 leader/subchild failed to become ready`);
          assert.notEqual(handle.pid, null);
          const leaderPid = handle.pid!;
          const subchildPid = (childInfo as unknown as { leaderPid: number; subchildPid: number })
            .subchildPid;
          trackedPids.push(leaderPid, subchildPid);

          assert.equal(
            handle.pgid,
            leaderPid,
            `iter ${iter}: Tier 3 leader must be its own process group leader`,
          );
          assert.equal(
            isPidEsrch(leaderPid),
            false,
            `iter ${iter}: leader PID ${leaderPid} must be alive before stop`,
          );
          assert.equal(
            isPidEsrch(subchildPid),
            false,
            `iter ${iter}: subchild PID ${subchildPid} must be alive before stop`,
          );

          store.close();
          let caughtCode: string | null = null;
          try {
            await handle.stop(60);
          } catch (err) {
            caughtCode =
              err && typeof err === 'object' && 'code' in err
                ? String((err as { code?: unknown }).code)
                : String(err);
          }

          // IMMEDIATELY upon catching ERR_INVALID_STATE — ZERO extra sleep or I/O allowed!
          const leaderEsrch = isPidEsrch(leaderPid);
          const subchildEsrch = isPidEsrch(subchildPid);
          const pgidEsrch = isPidEsrch(-leaderPid);
          const subchildStat = subchildEsrch ? null : readProcStat(subchildPid);

          assert.equal(
            caughtCode,
            'ERR_INVALID_STATE',
            `iter ${iter}: handle.stop(60) must surface closed-DB ERR_INVALID_STATE after OS teardown`,
          );
          assert.equal(
            leaderEsrch,
            true,
            `iter ${iter}: leader PID ${leaderPid} must already be ESRCH immediately after handle.stop(60)`,
          );
          assert.equal(
            subchildEsrch,
            true,
            `iter ${iter}: Tier 3 SIGTERM-ignoring DEVNULL subchild PID ${subchildPid} must already be ESRCH immediately after handle.stop(60) (zero Z/X zombie race); stat=${JSON.stringify(subchildStat)}`,
          );
          assert.equal(
            pgidEsrch,
            true,
            `iter ${iter}: process group -${leaderPid} must already be ESRCH immediately after handle.stop(60)`,
          );

          await assert.rejects(
            () => handle.wait(),
            (err: unknown) =>
              Boolean(
                err &&
                typeof err === 'object' &&
                'code' in err &&
                (err as { code?: unknown }).code === 'ERR_INVALID_STATE',
              ),
          );
          assert.equal(sup.activeCount, 0, `iter ${iter}: activeCount must drain to 0`);
          assert.deepEqual(findLeakedLogFds(runId), [], `iter ${iter}: 0 log FDs may leak`);
          assert.equal(
            isPidAlive(leaderPid),
            false,
            `iter ${iter}: leader PID ${leaderPid} must be dead`,
          );
          assert.equal(
            isPidAlive(subchildPid),
            false,
            `iter ${iter}: subchild PID ${subchildPid} must be dead`,
          );
        } finally {
          try {
            store.close();
          } catch {
            // Already closed in test body
          }
        }
      }
    } finally {
      for (const pid of trackedPids) {
        safeForceKill(pid);
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    'W2 L1 regression: Tier 3 process_group NATURAL leader exit sweeps a same-pgid SIGTERM-ignoring DEVNULL descendant; status stays completed/stopRequested=false from the LEADER exit code',
    { timeout: 20_000 },
    async () => {
      if (process.platform !== 'linux') {
        return;
      }
      const tmp = makeTempDir('ad-w2-l1-natural-');
      let store: SqliteStore | undefined;
      const cleanupPids: number[] = [];

      const isPidEsrch = (target: number): boolean => {
        try {
          process.kill(target, 0);
          return false;
        } catch (err) {
          return (err as NodeJS.ErrnoException | null)?.code === 'ESRCH';
        }
      };

      // Leader spawns a SIGTERM-ignoring child in the SAME pgid (detached: false, stdio: 'ignore'), reports
      // the child's pgrp as read from /proc (race-free proof of same-pgid membership), and exits 0 naturally.
      // Pre-fix: wait() resolves `completed` while the descendant lives.
      const leaderScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const sub = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        { detached: false, stdio: 'ignore' }
      );
      sub.unref();
      const stat = fs.readFileSync('/proc/' + sub.pid + '/stat', 'utf8');
      const subPgrp = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\\s+/)[1]);
      const line = JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid, subPgrp });
      process.stdout.write(line + '\\n', () => process.exit(0));
    `;

      try {
        const { paths } = initializeStateRoot(path.join(tmp, 'state'));
        store = new SqliteStore({ dbPath: paths.dbPath });
        const supervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          backend: 'process_group',
        });

        let info: { leaderPid: number; subchildPid: number; subPgrp: number } | null = null;
        const handle = await supervisor.spawnManaged({
          runId: 'run_w2_l1_natural_exit',
          backend: 'process_group',
          command: process.execPath,
          args: ['-e', leaderScript],
          cwd: tmp,
          graceMs: 300,
          naturalExitGraceMs: 300,
          onStdoutLine: (frame) => {
            info = JSON.parse(frame.line) as {
              leaderPid: number;
              subchildPid: number;
              subPgrp: number;
            };
          },
        });

        // The leader exits immediately; make sure we observed the descendant pid before the sweep kills it.
        assert.equal(
          await waitForCondition(() => info !== null, 5000),
          true,
          'leader must report descendant pid',
        );
        const leaderPid = info!.leaderPid;
        const subPid = info!.subchildPid;
        cleanupPids.push(leaderPid, subPid);
        assert.equal(handle.pgid, leaderPid, 'leader must be its own process group leader');
        assert.equal(
          info!.subPgrp,
          leaderPid,
          'descendant must share the leader pgid (leader-verified via /proc)',
        );

        const settled = await Promise.race([
          handle.wait().then((r) => r),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);
        assert.notEqual(
          settled,
          null,
          'wait() must resolve after natural leader exit (bounded by 5s)',
        );
        const exit = settled!;
        assert.equal(exit.status, 'completed');
        assert.equal(exit.exitCode, 0);
        assert.equal(exit.signal, null);
        assert.equal(exit.stopRequested, false);
        assert.equal(exit.timedOut, false);
        assert.equal(supervisor.activeCount, 0);
        assert.equal(isPidEsrch(leaderPid), true, `leader (${leaderPid}) must be dead`);
        assert.equal(
          isPidEsrch(subPid),
          true,
          `same-pgid SIGTERM-ignoring descendant (${subPid}) MUST be swept on natural leader exit`,
        );
        const dbRow = store.repos.processRuns.findById('run_w2_l1_natural_exit');
        assert.equal(dbRow?.status, 'completed');
        assert.equal(dbRow?.stopRequested, false);
        assert.equal(dbRow?.exitCode, 0);
      } finally {
        for (const pid of cleanupPids) {
          safeForceKill(pid);
        }
        store?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it(
    'W2 L2 regression: Tier 3 natural exit with a stdio-INHERITING same-pgid descendant still resolves wait() within the naturalExitGraceMs bound with true leader exit facts and no lost stdout',
    { timeout: 20_000 },
    async () => {
      if (process.platform !== 'linux') {
        return;
      }
      const tmp = makeTempDir('ad-w2-l2-inherit-');
      let store: SqliteStore | undefined;
      const cleanupPids: number[] = [];

      const isPidEsrch = (target: number): boolean => {
        try {
          process.kill(target, 0);
          return false;
        } catch (err) {
          return (err as NodeJS.ErrnoException | null)?.code === 'ESRCH';
        }
      };

      // The descendant inherits the leader's stdout/stderr pipes and ignores SIGTERM; the leader exits 0.
      // Pre-fix: childClosed ('close') never fires because the pipe write ends stay open -> wait() hangs forever.
      const leaderScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const sub = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        { detached: false, stdio: 'inherit' }
      );
      sub.unref();
      const stat = fs.readFileSync('/proc/' + sub.pid + '/stat', 'utf8');
      const subPgrp = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\\s+/)[1]);
      const line = JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid, subPgrp });
      // Wait for the pipe flush before exiting so neither line is lost/truncated by process.exit().
      process.stdout.write(line + '\\nLAST-LINE-NO-NEWLINE', () => process.exit(0));
    `;

      try {
        const { paths } = initializeStateRoot(path.join(tmp, 'state'));
        store = new SqliteStore({ dbPath: paths.dbPath });
        const supervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          backend: 'process_group',
        });

        let info: { leaderPid: number; subchildPid: number; subPgrp: number } | null = null;
        const lines: string[] = [];
        const handle = await supervisor.spawnManaged({
          runId: 'run_w2_l2_inherit_hang',
          backend: 'process_group',
          command: process.execPath,
          args: ['-e', leaderScript],
          cwd: tmp,
          graceMs: 300,
          naturalExitGraceMs: 300,
          onStdoutLine: (frame) => {
            lines.push(frame.line);
            if (frame.line.startsWith('{')) {
              info = JSON.parse(frame.line) as {
                leaderPid: number;
                subchildPid: number;
                subPgrp: number;
              };
            }
          },
        });
        assert.equal(handle.pgid, handle.pid, 'leader must be its own process group leader');
        assert.equal(
          await waitForCondition(() => info !== null, 5000),
          true,
          'leader must report descendant pid',
        );
        const leaderPid = info!.leaderPid;
        const subPid = info!.subchildPid;
        cleanupPids.push(leaderPid, subPid);
        assert.equal(
          info!.subPgrp,
          leaderPid,
          'descendant must share the leader pgid (leader-verified via /proc)',
        );

        const t0 = Date.now();
        const settled = await Promise.race([
          handle.wait().then((r) => r),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);
        const elapsedMs = Date.now() - t0;
        assert.notEqual(
          settled,
          null,
          'wait() MUST resolve despite the pipe-inheriting descendant (bounded by 5s)',
        );
        const exit = settled!;
        assert.equal(exit.status, 'completed');
        assert.equal(exit.exitCode, 0);
        assert.equal(exit.signal, null);
        assert.equal(exit.stopRequested, false);
        assert.equal(exit.timedOut, false);
        assert.equal(supervisor.activeCount, 0);
        // Bound: leader exit + naturalExitGraceMs sweep + naturalExitGraceMs drain, plus scheduling slack.
        assert.equal(
          elapsedMs < 2500,
          true,
          `wait() resolved in ${elapsedMs}ms; expected well under 2500ms`,
        );
        assert.equal(isPidEsrch(leaderPid), true, 'leader must be dead');
        assert.equal(
          isPidEsrch(subPid),
          true,
          `stdio-inheriting SIGTERM-ignoring descendant (${subPid}) MUST be dead after wait() resolves`,
        );
        // Buffered output: the non-LF-terminated final line is still flushed into the framed log.
        assert.equal(lines.length, 2);
        assert.deepEqual(JSON.parse(lines[0]!), {
          leaderPid,
          subchildPid: subPid,
          subPgrp: leaderPid,
        });
        assert.equal(lines[1], 'LAST-LINE-NO-NEWLINE');
        assert.equal(fs.readFileSync(exit.logPath, 'utf8'), `${lines[0]}\nLAST-LINE-NO-NEWLINE`);
        const dbRow = store.repos.processRuns.findById('run_w2_l2_inherit_hang');
        assert.equal(dbRow?.status, 'completed');
        assert.equal(dbRow?.exitCode, 0);
        assert.equal(dbRow?.stopRequested, false);
      } finally {
        for (const pid of cleanupPids) {
          safeForceKill(pid);
        }
        store?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it(
    'W2 controls: stdio-inheriting same-pgid descendant on process_group + explicit stop() still yields stopped/reaped, and the identical natural-exit tree under subreaper still reaps and resolves',
    { timeout: 30_000 },
    async () => {
      if (process.platform !== 'linux') {
        return;
      }
      const tmp = makeTempDir('ad-w2-controls-');
      let store: SqliteStore | undefined;
      const cleanupPids: number[] = [];

      const isPidEsrch = (target: number): boolean => {
        try {
          process.kill(target, 0);
          return false;
        } catch (err) {
          return (err as NodeJS.ErrnoException | null)?.code === 'ESRCH';
        }
      };

      // Shared tree: leader + stdio:'inherit' SIGTERM-ignoring same-pgid child. `exitNow` chooses natural exit.
      const buildLeaderScript = (exitNow: boolean): string => `
      const { spawn } = require('node:child_process');
      const sub = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        { detached: false, stdio: 'inherit' }
      );
      sub.unref();
      const line = JSON.stringify({ leaderPid: process.pid, subchildPid: sub.pid }) + '\\n';
      ${
        exitNow
          ? 'process.stdout.write(line, () => process.exit(0));'
          : 'process.stdout.write(line); setInterval(() => {}, 1000);'
      }
    `;

      try {
        const { paths } = initializeStateRoot(path.join(tmp, 'state'));
        store = new SqliteStore({ dbPath: paths.dbPath });

        // Control A: process_group, inherit + explicit stop(300) while the leader is alive -> stopped, reaped.
        const pgSupervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          backend: 'process_group',
        });
        let infoA: { leaderPid: number; subchildPid: number } | null = null;
        const handleA = await pgSupervisor.spawnManaged({
          runId: 'run_w2_ctrl_pg_stop',
          backend: 'process_group',
          command: process.execPath,
          args: ['-e', buildLeaderScript(false)],
          cwd: tmp,
          graceMs: 300,
          naturalExitGraceMs: 300,
          onStdoutLine: (frame) => {
            infoA = JSON.parse(frame.line) as { leaderPid: number; subchildPid: number };
          },
        });
        assert.equal(await waitForCondition(() => infoA !== null, 5000), true);
        cleanupPids.push(infoA!.leaderPid, infoA!.subchildPid);
        assert.equal(isPidEsrch(infoA!.subchildPid), false, 'descendant alive before stop()');
        await handleA.stop(300);
        const exitA = await handleA.wait();
        assert.equal(exitA.status, 'stopped');
        assert.equal(exitA.stopRequested, true);
        assert.equal(exitA.timedOut, false);
        assert.equal(pgSupervisor.activeCount, 0);
        assert.equal(isPidEsrch(infoA!.leaderPid), true);
        assert.equal(
          isPidEsrch(infoA!.subchildPid),
          true,
          'explicit stop() must still reap the inheriting descendant',
        );
        assert.equal(store.repos.processRuns.findById('run_w2_ctrl_pg_stop')?.status, 'stopped');

        // Control B: identical NATURAL-exit tree under subreaper -> still reaps and resolves completed.
        const srSupervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          backend: 'subreaper',
        });
        let infoB: { leaderPid: number; subchildPid: number } | null = null;
        const handleB = await srSupervisor.spawnManaged({
          runId: 'run_w2_ctrl_sr_natural',
          backend: 'subreaper',
          command: process.execPath,
          args: ['-e', buildLeaderScript(true)],
          cwd: tmp,
          graceMs: 300,
          naturalExitGraceMs: 300,
          onStdoutLine: (frame) => {
            infoB = JSON.parse(frame.line) as { leaderPid: number; subchildPid: number };
          },
        });
        const settledB = await Promise.race([
          handleB.wait().then((r) => r),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);
        assert.notEqual(settledB, null, 'subreaper natural exit must resolve wait()');
        const exitB = settledB!;
        assert.equal(exitB.status, 'completed');
        assert.equal(exitB.exitCode, 0);
        assert.equal(exitB.stopRequested, false);
        assert.equal(
          await waitForCondition(() => infoB !== null, 5000),
          true,
          'subreaper leader must report descendant pid',
        );
        const leaderPidB = infoB!.leaderPid;
        const subPidB = infoB!.subchildPid;
        cleanupPids.push(leaderPidB, subPidB);
        assert.equal(srSupervisor.activeCount, 0);
        assert.equal(
          await waitForCondition(() => isPidEsrch(leaderPidB) && isPidEsrch(subPidB), 3000),
          true,
          `subreaper natural exit must reap leader (${leaderPidB}) + inheriting descendant (${subPidB})`,
        );
        assert.equal(
          store.repos.processRuns.findById('run_w2_ctrl_sr_natural')?.status,
          'completed',
        );
      } finally {
        for (const pid of cleanupPids) {
          safeForceKill(pid);
        }
        store?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it(
    'W2 L2 bound: natural exit with a pipe-inheriting descendant OUTSIDE the leader pgid (setsid) still resolves wait() completed within the naturalExitGraceMs drain bound, keeps every leader line, and never writes into a closed log',
    { timeout: 20_000 },
    async () => {
      if (process.platform !== 'linux') {
        return;
      }
      const tmp = makeTempDir('ad-w2-l2-outside-');
      let store: SqliteStore | undefined;
      const cleanupPids: number[] = [];

      const isPidEsrch = (target: number): boolean => {
        try {
          process.kill(target, 0);
          return false;
        } catch (err) {
          return (err as NodeJS.ErrnoException | null)?.code === 'ESRCH';
        }
      };

      // The grandchild is setsid (own pgid) and inherits the leader's pipes, so the same-pgid sweep cannot
      // reach it: EOF never arrives and only the bounded drain can let wait() resolve.
      const leaderScript = `
      const { spawn } = require('node:child_process');
      const gc = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        { detached: true, stdio: 'inherit' }
      );
      gc.unref();
      const line = JSON.stringify({ leaderPid: process.pid, grandchildPid: gc.pid });
      process.stdout.write(line + '\\nLEADER-LINE-2\\nLEADER-TAIL', () => process.exit(0));
    `;

      try {
        const { paths } = initializeStateRoot(path.join(tmp, 'state'));
        store = new SqliteStore({ dbPath: paths.dbPath });
        const supervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          backend: 'process_group',
        });

        let info: { leaderPid: number; grandchildPid: number } | null = null;
        const lines: string[] = [];
        const handle = await supervisor.spawnManaged({
          runId: 'run_w2_l2_outside_pgid',
          backend: 'process_group',
          command: process.execPath,
          args: ['-e', leaderScript],
          cwd: tmp,
          graceMs: 300,
          naturalExitGraceMs: 300,
          onStdoutLine: (frame) => {
            lines.push(frame.line);
            if (frame.line.startsWith('{')) {
              info = JSON.parse(frame.line) as { leaderPid: number; grandchildPid: number };
            }
          },
        });
        assert.equal(
          await waitForCondition(() => info !== null, 5000),
          true,
          'leader must report grandchild pid',
        );
        const leaderPid = info!.leaderPid;
        const gcPid = info!.grandchildPid;
        cleanupPids.push(leaderPid, gcPid);
        assert.notEqual(
          readProcStat(gcPid)?.pgrp,
          leaderPid,
          'grandchild must be outside the leader pgid',
        );

        const t0 = Date.now();
        const settled = await Promise.race([
          handle.wait().then((r) => r),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);
        const elapsedMs = Date.now() - t0;
        assert.notEqual(settled, null, 'wait() MUST resolve once the drain bound expires');
        const exit = settled!;
        assert.equal(exit.status, 'completed');
        assert.equal(exit.exitCode, 0);
        assert.equal(exit.signal, null);
        assert.equal(exit.stopRequested, false);
        assert.equal(supervisor.activeCount, 0);
        // Drain bound: must wait ~naturalExitGraceMs for EOF, then give up (not before, not unbounded).
        assert.equal(
          elapsedMs >= 250,
          true,
          `wait() resolved in ${elapsedMs}ms; the drain must wait for the naturalExitGraceMs budget`,
        );
        assert.equal(
          elapsedMs < 2500,
          true,
          `wait() resolved in ${elapsedMs}ms; expected well under 2500ms`,
        );
        assert.equal(isPidEsrch(leaderPid), true, 'leader must be dead');
        // All three leader lines (incl. the non-LF-terminated tail) are preserved in the framed log.
        assert.equal(lines.length, 3);
        assert.ok(lines[0]!.startsWith('{'), 'first framed line must be the JSON pid report');
        assert.deepEqual(lines.slice(1), ['LEADER-LINE-2', 'LEADER-TAIL']);
        assert.deepEqual(JSON.parse(lines[0]!), { leaderPid, grandchildPid: gcPid });
        assert.equal(
          fs.readFileSync(exit.logPath, 'utf8'),
          `${lines[0]}\nLEADER-LINE-2\nLEADER-TAIL`,
        );
        // Give the supervisor a few turns after writers closed: late pipe data must not throw anywhere.
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(
          store.repos.processRuns.findById('run_w2_l2_outside_pgid')?.status,
          'completed',
        );
      } finally {
        for (const pid of cleanupPids) {
          safeForceKill(pid);
        }
        store?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('AUD-P2-07: stopWin32ProcessTree runs graceful taskkill /PID /T then forced taskkill /PID /T /F when child stays open', async () => {
    const { stopWin32ProcessTree } = await import('../../config/process-tree-stopper.js');
    const calls: string[][] = [];
    let releaseClose!: () => void;
    const closed = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    await stopWin32ProcessTree(43210, 40, closed, {
      execFileFn: (_file, args, _opts, cb) => {
        calls.push([...args]);
        if (args.includes('/F')) {
          releaseClose();
        }
        cb(null);
      },
    });
    assert.deepEqual(calls, [
      ['/PID', '43210', '/T'],
      ['/PID', '43210', '/T', '/F'],
    ]);
  });

  it('AD-25: stopWin32ProcessTree budgets slow graceful taskkill strictly inside graceMs and escalates immediately', async () => {
    const { stopWin32ProcessTree } = await import('../../config/process-tree-stopper.js');
    const calls: string[][] = [];
    const timers: ReturnType<typeof setTimeout>[] = [];
    let releaseClose!: () => void;
    const closed = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });

    const t0 = Date.now();
    await stopWin32ProcessTree(43211, 50, closed, {
      execFileFn: (_file, args, _opts, cb) => {
        calls.push([...args]);
        if (args.includes('/F')) {
          releaseClose();
          cb(null);
          return;
        }
        // Simulate a slow Windows `taskkill /PID /T` (e.g. 600ms) exceeding graceMs=50ms.
        const t = setTimeout(() => cb(null), 600);
        t.unref?.();
        timers.push(t);
      },
    });
    const elapsedMs = Date.now() - t0;
    for (const t of timers) {
      clearTimeout(t);
    }

    assert.deepEqual(calls, [
      ['/PID', '43211', '/T'],
      ['/PID', '43211', '/T', '/F'],
    ]);
    assert.equal(
      elapsedMs < 350,
      true,
      `Expected escalation inside graceMs (~50ms), took ${elapsedMs}ms`,
    );
  });

  it(
    'AD-25: process_group timeoutMs=1100 + graceMs=120 completes well under 2000ms and reaps child + detached grandchild',
    { timeout: 15_000 },
    async () => {
      const tmp = makeTempDir('ad25-timeout-budget-');
      let store: SqliteStore | undefined;
      const cleanupPids: number[] = [];
      try {
        const { paths } = initializeStateRoot(path.join(tmp, 'state'));
        store = new SqliteStore({ dbPath: paths.dbPath });
        const supervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: 'process_group',
        });

        const readyFile = path.join(tmp, 'worker.ready');
        const workerScript = path.join(tmp, 'worker.cjs');
        fs.writeFileSync(
          workerScript,
          `require('node:fs').writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)); setTimeout(() => {}, 15000);`,
          'utf8',
        );
        const leaderScript = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, [${JSON.stringify(workerScript)}], { stdio: 'ignore', detached: true, windowsHide: true }); c.unref(); setTimeout(() => {}, 16000);`;

        const t0 = Date.now();
        const handle = await supervisor.spawnManaged({
          runId: 'run_ad25_budget',
          backend: 'process_group',
          command: process.execPath,
          args: ['-e', leaderScript],
          cwd: tmp,
          timeoutMs: 1100,
          graceMs: 120,
        });
        assert.notEqual(handle.pid, null);
        cleanupPids.push(handle.pid!);

        assert.equal(
          await waitForCondition(() => fs.existsSync(readyFile), 3000),
          true,
          'detached worker must start before timeoutMs fires',
        );
        const workerPid = Number(fs.readFileSync(readyFile, 'utf8').trim());
        assert.ok(Number.isSafeInteger(workerPid) && workerPid > 1);
        cleanupPids.push(workerPid);

        const exit = await handle.wait();
        const elapsedMs = Date.now() - t0;
        assert.equal(exit.status, 'timed_out');
        assert.equal(exit.timedOut, true);
        assert.equal(supervisor.activeCount, 0);
        assert.equal(
          elapsedMs < 2000,
          true,
          `AD-25 regression: timeoutMs=1100, graceMs=120 took ${elapsedMs}ms (expected < 2000ms)`,
        );
        assert.equal(isPidAlive(handle.pid!), false, `Leader PID ${handle.pid} must be dead`);
        assert.equal(isPidAlive(workerPid), false, `Detached worker PID ${workerPid} must be dead`);
      } finally {
        for (const pid of cleanupPids) {
          safeForceKill(pid);
        }
        store?.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
