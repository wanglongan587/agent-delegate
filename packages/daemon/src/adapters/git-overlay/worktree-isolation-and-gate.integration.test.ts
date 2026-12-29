import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DEFAULT_DRIVER_CAPABILITIES } from '@agent-delegate/contracts';
import { DriverRunService } from '../../application/runs/driver-run-service.js';
import { resolveStatePaths } from '../../config/state-paths.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { EventBus } from '../bus/event-bus.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type { AgentDriver } from '../drivers/core/types.js';
import { nodeLocalFs } from '../local-fs/node-local-fs.js';
import { SqliteStore } from '../sqlite/sqlite-store.js';
import { SessionOverlay } from './session-overlay.js';
import { WorktreeManager } from './worktree-manager.js';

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
  const repoPath = path.join(parentDir, name);
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  gitSync(repoPath, ['init', '-b', 'main']);
  gitSync(repoPath, ['config', 'core.autocrlf', 'false']);
  gitSync(repoPath, ['config', 'user.name', 'Test User']);
  gitSync(repoPath, ['config', 'user.email', 'tester@example.com']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Repo\n', 'utf8');
  fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

function commitFile(dir: string, rel: string, content: string, msg: string): string {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  gitSync(dir, ['add', rel]);
  gitSync(dir, ['commit', '-m', msg]);
  return gitSync(dir, ['rev-parse', 'HEAD']).trim();
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe('PR-1C: Private-Ref WIP, Slot Isolation & Integration Verify Gate', () => {
  it('preserves user refs/stash untouched and leaves zero refs/stash when absent during dirty_snapshot merge & conflict', async () => {
    const root = createTempDir('pr1c-wip-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const manager = new WorktreeManager({ statePaths: resolveStatePaths(stateDir) });

    // Case 1: Pre-existing refs/stash + tracked/staged/untracked WIP
    const repoDir = createGitRepo(root, 'repo-existing-stash');
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# Stashed User Work\n', 'utf8');
    gitSync(repoDir, ['stash', 'push', '-m', 'user-existing-stash']);
    const stashShaBefore = gitSync(repoDir, ['rev-parse', '--verify', 'refs/stash']).trim();
    const stashReflogBefore = gitSync(repoDir, ['stash', 'list']).trim();

    commitFile(repoDir, 'wip-base.txt', 'base\n', 'add wip-base');
    fs.writeFileSync(path.join(repoDir, 'wip-base.txt'), 'dirty-tracked\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'wip-staged.txt'), 'dirty-staged\n', 'utf8');
    gitSync(repoDir, ['add', 'wip-staged.txt']);
    fs.writeFileSync(path.join(repoDir, 'wip-untracked.txt'), 'dirty-untracked\n', 'utf8');

    const integ = await manager.createIntegrationWorktree({
      planId: 'plan_wip_priv',
      repoPath: repoDir,
      baselineMode: 'dirty_snapshot',
    });
    const integHead = commitFile(
      integ.integrationWorktreePath,
      'src/feature.ts',
      'export const f = 1;\n',
      'plan feature',
    );
    gitSync(repoDir, ['update-ref', 'refs/delegate/plans/plan_wip_priv/integration', integHead]);

    await manager.mergeIntegrationToTarget({
      planId: 'plan_wip_priv',
      repoPath: repoDir,
      targetBranch: 'main',
      integrationBranch: integ.integrationBranch,
      integrationWorktreePath: integ.integrationWorktreePath,
      dirtySnapshotCommit: integ.dirtySnapshotCommit,
      strategy: 'merge_commit',
      cleanupWorktrees: true,
    });

    assert.equal(gitSync(repoDir, ['rev-parse', '--verify', 'refs/stash']).trim(), stashShaBefore);
    assert.equal(gitSync(repoDir, ['stash', 'list']).trim(), stashReflogBefore);
    assert.equal(gitSync(repoDir, ['for-each-ref', 'refs/delegate/wip/plan_wip_priv']).trim(), '');
    assert.equal(fs.readFileSync(path.join(repoDir, 'wip-base.txt'), 'utf8'), 'dirty-tracked\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'wip-staged.txt'), 'utf8'), 'dirty-staged\n');
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'wip-untracked.txt'), 'utf8'),
      'dirty-untracked\n',
    );

    // Case 2: No pre-existing refs/stash + untracked-only WIP + conflict rollback -> never creates refs/stash
    const repoNoStash = createGitRepo(root, 'repo-no-stash');
    fs.writeFileSync(path.join(repoNoStash, 'only-untracked.txt'), 'untracked wip\n', 'utf8');
    const integ2 = await manager.createIntegrationWorktree({
      planId: 'plan_wip_conflict',
      repoPath: repoNoStash,
      baselineMode: 'dirty_snapshot',
    });
    const integ2Head = commitFile(
      integ2.integrationWorktreePath,
      'src/app.ts',
      'export const app = 999;\n',
      'plan edits app',
    );
    gitSync(repoNoStash, [
      'update-ref',
      'refs/delegate/plans/plan_wip_conflict/integration',
      integ2Head,
    ]);
    commitFile(repoNoStash, 'src/app.ts', 'export const app = 777;\n', 'main conflicting edit');

    await assert.rejects(
      () =>
        manager.mergeIntegrationToTarget({
          planId: 'plan_wip_conflict',
          repoPath: repoNoStash,
          targetBranch: 'main',
          integrationBranch: integ2.integrationBranch,
          integrationWorktreePath: integ2.integrationWorktreePath,
          dirtySnapshotCommit: integ2.dirtySnapshotCommit,
          strategy: 'merge_commit',
          cleanupWorktrees: false,
        }),
      (err: unknown) =>
        err instanceof WorktreeManagerError &&
        err.statusCode === 409 &&
        err.code === 'MERGE_CONFLICT',
    );
    assert.equal(fs.existsSync(path.join(repoNoStash, '.git', 'refs', 'stash')), false);
    assert.equal(fs.existsSync(path.join(repoNoStash, '.git', 'logs', 'refs', 'stash')), false);
    assert.equal(
      gitSync(repoNoStash, ['for-each-ref', 'refs/delegate/wip/plan_wip_conflict']).trim(),
      '',
    );
    assert.equal(
      fs.readFileSync(path.join(repoNoStash, 'only-untracked.txt'), 'utf8'),
      'untracked wip\n',
    );
  });

  it('allocates 0..14 worktree slots with AD_WORKTREE_SLOT, AD_PORT_OFFSET, isolated TMPDIR, and enforces configurable compile mutex', async () => {
    const root = createTempDir('pr1c-slots-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const statePaths = resolveStatePaths(stateDir);
    const repoDir = createGitRepo(root);
    const manager = new WorktreeManager({ statePaths });

    const seenSlots = new Set<number>();
    const dirs: string[] = [];
    for (let i = 0; i < DEFAULT_WORKTREE_MAX_SLOTS; i += 1) {
      const wtDir = path.join(statePaths.worktreesDir, `wt-slot-${i}`);
      fs.mkdirSync(wtDir, { recursive: true });
      dirs.push(wtDir);
      const envInfo = manager.getWorktreeSlotEnv(wtDir);
      assert.ok(envInfo.slot >= 0 && envInfo.slot < DEFAULT_WORKTREE_MAX_SLOTS);
      assert.equal(envInfo.env['AD_WORKTREE_SLOT'], String(envInfo.slot));
      assert.equal(envInfo.portOffset, envInfo.slot * 100);
      assert.equal(envInfo.env['AD_PORT_OFFSET'], String(envInfo.portOffset));
      assert.equal(envInfo.env['TMPDIR'], envInfo.tmpDir);
      assert.equal(fs.existsSync(envInfo.tmpDir), true);
      seenSlots.add(envInfo.slot);
    }
    assert.equal(seenSlots.size, DEFAULT_WORKTREE_MAX_SLOTS);
    assert.equal(
      manager.getWorktreeSlotEnv(dirs[0]!).slot,
      manager.getWorktreeSlotEnv(dirs[0]!).slot,
    );

    fs.rmSync(dirs[0]!, { recursive: true, force: true });
    const wtRecycled = path.join(statePaths.worktreesDir, 'wt-slot-recycled');
    fs.mkdirSync(wtRecycled, { recursive: true });
    const recycled = manager.getWorktreeSlotEnv(wtRecycled);
    assert.ok(recycled.slot >= 0 && recycled.slot < DEFAULT_WORKTREE_MAX_SLOTS);

    await manager.createIntegrationWorktree({
      planId: 'plan_slot_hook',
      repoPath: repoDir,
      worktreeInitHook:
        "node -e \"const fs=require('fs');fs.writeFileSync('.slot-hook.json', JSON.stringify({slot:process.env.AD_WORKTREE_SLOT, offset:process.env.AD_PORT_OFFSET, tmp:process.env.TMPDIR}))\"",
    });
    const hookData = JSON.parse(
      fs.readFileSync(
        path.join(statePaths.integrationWorktreesDir, 'plan_slot_hook', '.slot-hook.json'),
        'utf8',
      ),
    ) as { slot: string; offset: string; tmp: string };
    assert.match(hookData.slot, /^\d+$/);
    assert.equal(Number(hookData.offset), Number(hookData.slot) * 100);
    assert.ok(hookData.tmp.includes(`slot-${hookData.slot}`));

    const order: string[] = [];
    const releaseA1 = await manager.acquireWorkspaceCompileLock('ws_A');
    order.push('A1');
    const releaseB1 = await manager.acquireWorkspaceCompileLock('ws_B');
    order.push('B1');
    releaseB1();

    let a2Acquired = false;
    const pA2 = manager.acquireWorkspaceCompileLock('ws_A').then((rel) => {
      a2Acquired = true;
      order.push('A2');
      return rel;
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(a2Acquired, false, 'ws_A second compile lock must wait while A1 holds mutex');
    releaseA1();
    releaseA1();
    const releaseA2 = await pA2;
    assert.equal(a2Acquired, true);
    releaseA2();
    assert.deepEqual(order, ['A1', 'B1', 'A2']);

    const semiManager = new WorktreeManager({ statePaths, maxCompileConcurrencyPerWorkspace: 2 });
    const r1 = await semiManager.acquireWorkspaceCompileLock('ws_S');
    const r2 = await semiManager.acquireWorkspaceCompileLock('ws_S');
    let thirdAcquired = false;
    const p3 = semiManager.acquireWorkspaceCompileLock('ws_S').then((rel) => {
      thirdAcquired = true;
      return rel;
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(thirdAcquired, false);
    r1();
    const r3 = await p3;
    assert.equal(thirdAcquired, true);
    r2();
    r3();
  });

  it('injects WorktreeSlotIsolationPort env vars into subtask DriverRunService turns', async () => {
    const root = createTempDir('pr1c-drv-slot-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const paths = resolveStatePaths(stateDir);
    const daemonToken = 'tok_slot_test_1234567890';
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const repoDir = createGitRepo(root);
    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const recordedEnvs = new Map<string, NodeJS.ProcessEnv | undefined>();

    const mockPi: AgentDriver = {
      adapterId: 'pi',
      capabilities: { ...DEFAULT_DRIVER_CAPABILITIES.pi },
      probe: async () => ({
        adapterId: 'pi',
        installed: true,
        executablePath: '/bin/pi',
        version: '1.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: { ...DEFAULT_DRIVER_CAPABILITIES.pi },
      }),
      resolvePermission: async () => {},
      startTurn(req) {
        recordedEnvs.set(req.runId, req.env);
        const result = Promise.resolve({
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'pi' as const,
          status: 'completed' as const,
          text: 'ok',
          nativeSessionId: null,
          processRunId: null,
          logPath: null,
          stderrPath: null,
          durationMs: 1,
          exitCode: 0,
        });
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'pi',
          events: { async *[Symbol.asyncIterator]() {} },
          abort: async () => {},
          result,
        };
      },
      disposeSession: async () => {},
    };

    const registry = new DriverRegistry();
    registry.register(mockPi);
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter: new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root }),
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:0',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      processRunsRepo: store.repos.processRuns,
      statePaths: paths,
      worktreeSlotIsolation: worktreeManager,
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_slot',
        name: 'Slot WS',
        repoPath: repoDir,
      });
      const subWtDir = path.join(paths.subtaskWorktreesDir, 'plan_s', 'st_1');
      fs.mkdirSync(subWtDir, { recursive: true });

      const subRun = await runs.create(
        {
          sessionId: 'sub_st_1',
          adapterId: 'pi',
          workspaceId: ws.id,
          cwd: subWtDir,
          prompt: 'subtask turn',
          trustMode: 'full_trust',
          allowPaths: ['src'],
        },
        { subtaskId: 'st_1', worktreePath: subWtDir },
      );
      await runs.waitForRun(subRun.runId);
      const subEnv = recordedEnvs.get(subRun.runId);
      const expectedSlot = worktreeManager.getWorktreeSlotEnv(subWtDir);
      assert.equal(subEnv?.['AD_WORKTREE_SLOT'], String(expectedSlot.slot));
      assert.equal(subEnv?.['AD_PORT_OFFSET'], String(expectedSlot.portOffset));
      assert.equal(subEnv?.['TMPDIR'], expectedSlot.tmpDir);

      const plainRun = await runs.create({
        sessionId: 'sess_plain',
        adapterId: 'pi',
        workspaceId: ws.id,
        cwd: repoDir,
        prompt: 'non-subtask turn',
        trustMode: 'full_trust',
      });
      await runs.waitForRun(plainRun.runId);
      assert.equal(recordedEnvs.get(plainRun.runId)?.['AD_WORKTREE_SLOT'], undefined);
    } finally {
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('enforces runIntegrationVerifyGate: mainAhead merge, conflict abort, HighRiskDiffFuse against clean base, and verifyCommand execution', async () => {
    const root = createTempDir('pr1c-gate-');
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const manager = new WorktreeManager({ statePaths: resolveStatePaths(stateDir) });
    const prep = async (name: string, planId: string) => {
      const repoPath = createGitRepo(root, name);
      const integ = await manager.createIntegrationWorktree({ planId, repoPath });
      return {
        repoPath,
        integ,
        gate: (cmd?: string, workspaceId?: string) =>
          manager.runIntegrationVerifyGate({
            planId,
            ...(workspaceId ? { workspaceId } : {}),
            repoPath,
            targetBranch: 'main',
            integrationBranch: integ.integrationBranch,
            integrationWorktreePath: integ.integrationWorktreePath,
            integrationVerifyCommand: cmd,
          }),
      };
    };

    // 1. mainAhead > 0 with non-conflicting main (.github/workflows/ci.yml on main, NOT in plan!)
    const okCase = await prep('repo-ok', 'plan_gate_ok');
    commitFile(
      okCase.integ.integrationWorktreePath,
      'src/feature.ts',
      'export const f = 1;\n',
      'f',
    );
    const mainHeadOk = commitFile(okCase.repoPath, '.github/workflows/ci.yml', 'name: CI\n', 'ci');
    const okRes = await okCase.gate(
      "node -e \"const fs=require('fs');if(!process.env.AD_WORKTREE_SLOT)process.exit(9);fs.writeFileSync('.verify-ran', process.env.AD_WORKTREE_SLOT)\"",
      'ws_gate_ok',
    );
    assert.equal(okRes.outcome, 'passed');
    assert.equal(okRes.mainMerged, true);
    assert.equal(okRes.newBaseCommit, mainHeadOk);
    assert.equal(okRes.verifyExitCode, 0);
    assert.equal(
      gitSync(okCase.repoPath, [
        'rev-parse',
        'refs/delegate/plans/plan_gate_ok/integration',
      ]).trim(),
      okRes.integrationHeadSha,
    );
    assert.equal(
      fs.existsSync(path.join(okCase.integ.integrationWorktreePath, '.verify-ran')),
      true,
    );

    // 2. HighRiskDiffFuse blocks before spawning integrationVerifyCommand when plan touches .github/
    const fuseCase = await prep('repo-fuse', 'plan_gate_fuse');
    commitFile(fuseCase.integ.integrationWorktreePath, '.github/workflows/pwn.yml', 'x\n', 'pwn');
    const fuseMarker = path.join(fuseCase.integ.integrationWorktreePath, '.should-not-exist');
    const fuseRes = await fuseCase.gate(
      `node -e "require('fs').writeFileSync(${JSON.stringify(fuseMarker)}, 'ran')"`,
    );
    assert.equal(fuseRes.outcome, 'high_risk_blocked');
    assert.equal(fuseRes.fuseReport.triggered, true);
    assert.equal(
      fs.existsSync(fuseMarker),
      false,
      'verifyCommand must NOT spawn when fuse triggers',
    );

    // 3. mainAhead > 0 conflict -> git merge --abort without touching targetBranch
    const confCase = await prep('repo-conf', 'plan_gate_conf');
    commitFile(
      confCase.integ.integrationWorktreePath,
      'src/app.ts',
      'export const app = "p";\n',
      'p',
    );
    const mainConfHead = commitFile(
      confCase.repoPath,
      'src/app.ts',
      'export const app = "m";\n',
      'm',
    );
    const confMarker = path.join(confCase.integ.integrationWorktreePath, '.conf-verify-ran');
    const confRes = await confCase.gate(
      `node -e "require('fs').writeFileSync(${JSON.stringify(confMarker)}, 'ran')"`,
    );
    assert.equal(confRes.outcome, 'merge_conflict');
    assert.deepEqual(confRes.conflictFiles, ['src/app.ts']);
    assert.equal(gitSync(confCase.repoPath, ['rev-parse', 'HEAD']).trim(), mainConfHead);
    assert.equal(
      gitSync(confCase.integ.integrationWorktreePath, ['status', '--porcelain']).trim(),
      '',
    );
    assert.equal(fs.existsSync(confMarker), false);

    // 4. integrationVerifyCommand non-zero -> verify_failed
    const failCase = await prep('repo-fail', 'plan_gate_fail');
    commitFile(failCase.integ.integrationWorktreePath, 'src/ok.ts', 'export const ok = 1;\n', 'ok');
    const failRes = await failCase.gate(
      'node -e "console.error(\'integration test boom\'); process.exit(3)"',
    );
    assert.equal(failRes.outcome, 'verify_failed');
    assert.equal(failRes.exitCode, 3);
    assert.match(failRes.outputTail, /integration test boom/);
  });
});
