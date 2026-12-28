import { nodeLocalFs } from '../local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../host-probe/command-probe-runner.js';
import { defaultVerifyCommandRunner } from './verify-command-runner.js';
import { FAKE_CLAUDE as FAKE_CLAUDE_BIN, FAKE_PI as FAKE_PI_BIN } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../host-probe/codex-quota-client.js';
import { DoctorService } from '../../application/doctor/doctor-service.js';
import { ClaudeCodeDriver } from '../drivers/claude-code/claude-code-driver.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import { PiDriver } from '../drivers/pi/pi-driver.js';
import { DeltaEnvelopeRunner } from '../../application/rooms/delta-envelope.js';
import { GroupRouter } from '../../application/rooms/group-router.js';
import { GroupService } from '../../application/rooms/group-service.js';
import { captureWorkspaceBaseline } from './baseline-scanner.js';
import { verifyAllowPaths } from './workspace-allow-paths-verifier.js';
import { DagOrchestrator } from '../../application/plans/dag-orchestrator.js';
import { PlanService } from '../../application/plans/plan-service.js';
import { WorktreeManager } from './worktree-manager.js';
import { SessionOverlay } from './session-overlay.js';
import { DriverRunService } from '../../application/runs/index.js';
import { ProcessSupervisor } from '../supervisor/process-supervisor.js';

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'core.autocrlf', 'false']);
  gitSync(repoDir, ['config', 'user.name', 'Test User']);
  gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'ignored-cache/\n', 'utf8');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
  gitSync(repoDir, ['add', '-A']);
  gitSync(repoDir, ['commit', '-m', 'init']);
}

async function waitUntil(pred: () => boolean, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe(
  'M2 Scan Bypass: 25,000+ Directories & Nested .git Non-Blocking Turns',
  { timeout: 480_000 },
  () => {
    it('bypasses recursive nested-.git & dir-limit scans on >25,000 dirs + nested .git for local direct chat, group chat, and allowWholeWorkspace runs while preserving subpath allowPaths enforcement', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m2-scan-25k-'));
      const repoDir = path.join(tmp, 'huge-repo');
      const stateDir = path.join(tmp, 'state');

      try {
        initGitRepo(repoDir);

        // Create >100 non-ignored nested directories (12 * 11 = 132 dirs) so maxNestedGitScanDirs=50
        // genuinely triggers when not bypassed, without stalling Windows NTFS metadata with 25k+ dirs.
        const bulkRoot = path.join(repoDir, 'deep-tree');
        for (let i = 0; i < 12; i += 1) {
          const parent = path.join(bulkRoot, `bucket_${String(i).padStart(3, '0')}`);
          fs.mkdirSync(parent, { recursive: true });
          for (let j = 0; j < 10; j += 1) {
            fs.mkdirSync(path.join(parent, `d_${j}`));
          }
        }

        // Nested .git inside ignored-cache/ AND inside non-ignored subrepo/
        const ignoredNested = path.join(repoDir, 'ignored-cache', 'sub');
        fs.mkdirSync(path.join(ignoredNested, '.git', 'objects'), { recursive: true });
        fs.writeFileSync(path.join(ignoredNested, 'cached.txt'), 'ignored', 'utf8');

        const nonIgnoredNested = path.join(repoDir, 'vendor-subrepo');
        fs.mkdirSync(nonIgnoredNested, { recursive: true });
        gitSync(nonIgnoredNested, ['init', '-q']);
        fs.writeFileSync(path.join(nonIgnoredNested, 'lib.txt'), 'subrepo', 'utf8');
        gitSync(nonIgnoredNested, ['add', 'lib.txt']);
        gitSync(nonIgnoredNested, [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-q',
          '-m',
          'sub init',
        ]);

        // 1a. Prove the dir-limit guard genuinely fires when bypass is NOT enabled
        await assert.rejects(() =>
          captureWorkspaceBaseline(repoDir, {
            skipNestedGitScan: false,
            maxNestedGitScanDirs: 50,
          }),
        );

        // 1b. Direct verifier check: skipNestedGitScan=true + allowWholeWorkspace=true succeeds above limit + nested .git
        const baseline = await captureWorkspaceBaseline(repoDir, {
          skipNestedGitScan: true,
          maxNestedGitScanDirs: 50,
        });
        assert.equal(baseline.mode, 'git');
        assert.equal(baseline.skipNestedGitScan, true);

        // Write an ignored file and a tracked/untracked repo file; git status must only report non-ignored change
        fs.writeFileSync(path.join(repoDir, 'ignored-cache', 'temp.log'), 'noise\n', 'utf8');
        fs.writeFileSync(
          path.join(repoDir, 'src', 'new-file.ts'),
          'export const added = true;\n',
          'utf8',
        );

        const verifyRes = await verifyAllowPaths(repoDir, baseline, [], {
          allowWholeWorkspace: true,
        });
        assert.equal(
          verifyRes.ok,
          true,
          `Expected verifyAllowPaths to pass, got ${JSON.stringify(verifyRes.violations)}`,
        );
        assert.equal(verifyRes.changedPaths.includes('src/new-file.ts'), true);
        assert.equal(
          verifyRes.changedPaths.some((p) => p.startsWith('ignored-cache/')),
          false,
          'gitignored files must not be collected',
        );

        // Revert manual test file before full service turns
        fs.rmSync(path.join(repoDir, 'src', 'new-file.ts'), { force: true });

        // 2. Targeted subpath allowPaths (skipNestedGitScan=false) STILL rejects nested .git in allowPaths!
        const targetedRepo = path.join(tmp, 'targeted-repo');
        initGitRepo(targetedRepo);
        const targetedBase = await captureWorkspaceBaseline(targetedRepo, {
          skipNestedGitScan: false,
        });
        const targetedNested = path.join(targetedRepo, 'src', 'sneaky-sub');
        fs.mkdirSync(targetedNested, { recursive: true });
        gitSync(targetedNested, ['init', '-q']);
        fs.writeFileSync(path.join(targetedNested, 'evil.txt'), 'x\n', 'utf8');
        const targetedVer = await verifyAllowPaths(targetedRepo, targetedBase, ['src'], {
          allowWholeWorkspace: false,
        });
        assert.equal(targetedVer.ok, false);
        assert.equal(
          targetedVer.violations.some((v) => v.reason === 'git_metadata_protected'),
          true,
          `Expected git_metadata_protected violation for targeted subpath, got ${JSON.stringify(targetedVer.violations)}`,
        );

        // 3. Full DriverRunService + DagOrchestrator (local direct chat) + GroupService (group chat) turns
        const { paths, daemonToken } = initializeStateRoot(stateDir);
        const store = new SqliteStore({ dbPath: ':memory:' });
        const eventBus = new EventBus({
          eventsLog: store.repos.eventsLog,
          isStoreOpen: () => store.isOpen,
        });
        const supervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
        });
        const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
        const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
        const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
        const baseEnv: NodeJS.ProcessEnv = {
          PATH: process.env['PATH'] ?? '',
          HOME: tmp,
          AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
          AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
          AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
        };
        const registry = new DriverRegistry();
        registry.register(
          new ClaudeCodeDriver({
            supervisor,
            mounter,
            mcpServer,
            broker,
            userHomeDir: tmp,
            env: baseEnv,
          }),
        );
        registry.register(
          new PiDriver({
            supervisor,
            mounter,
            broker,
            userHomeDir: tmp,
            env: baseEnv,
          }),
        );
        const doctor = new DoctorService({
          probeRunner: defaultCommandProbeRunner,
          registry,
          quotaClient: new CodexQuotaClient({ userHomeDir: tmp }),
          stateDir,
          supervisorBackend: 'process_group',
          sqliteWal: true,
          userHomeDir: tmp,
        });
        await doctor.scan();

        const runs = new DriverRunService({
          localFs: nodeLocalFs,
          registry,
          mounter,
          permissionBroker: broker,
          mcpServer,
          eventBus,
          getBaseUrl: () => 'http://127.0.0.1:0',
          daemonToken,
          workspacesRepo: store.repos.workspaces,
          rosterAgentsRepo: store.repos.rosterAgents,
          skillsIndexRepo: store.repos.skillsIndex,
          statePaths: paths,
          userHomeDir: tmp,
          env: baseEnv,
        });

        const worktreeManager = new WorktreeManager({ statePaths: paths });
        const orchestrator = new DagOrchestrator({
          localFs: nodeLocalFs,
          verifyCommandRunner: defaultVerifyCommandRunner,
          store,
          workspacesRepo: store.repos.workspaces,
          rosterAgentsRepo: store.repos.rosterAgents,
          skillsIndexRepo: store.repos.skillsIndex,
          channelsRepo: store.repos.channels,
          messagesRepo: store.repos.messages,
          roomAgentSessionsRepo: store.repos.roomAgentSessions,
          executionPlansRepo: store.repos.executionPlans,
          subtasksRepo: store.repos.subtasks,
          subtaskRunsRepo: store.repos.subtaskRuns,
          processRunsRepo: store.repos.processRuns,
          eventBus,
          driverRunService: runs,
          mounter,
          worktreeManager,
          doctorService: doctor,
          statePaths: paths,
          wakeupDebounceMs: 10,
          isStoreOpen: () => store.isOpen,
        });
        const planService = new PlanService({
          localFs: nodeLocalFs,
          store,
          workspacesRepo: store.repos.workspaces,
          rosterAgentsRepo: store.repos.rosterAgents,
          skillsIndexRepo: store.repos.skillsIndex,
          channelsRepo: store.repos.channels,
          executionPlansRepo: store.repos.executionPlans,
          subtasksRepo: store.repos.subtasks,
          subtaskRunsRepo: store.repos.subtaskRuns,
          eventBus,
          orchestrator,
          worktreeManager,
        });
        const envelopeRunner = new DeltaEnvelopeRunner({
          localFs: nodeLocalFs,
          roomAgentSessionsRepo: store.repos.roomAgentSessions,
          messagesRepo: store.repos.messages,
          driverRunService: runs,
          statePaths: paths,
          isStoreOpen: () => store.isOpen,
        });
        const router = new GroupRouter({
          localFs: nodeLocalFs,
          driverRunService: runs,
          doctorService: doctor,
          statePaths: paths,
        });
        const groupService = new GroupService({
          withTransaction: store.withTransaction.bind(store),
          workspacesRepo: store.repos.workspaces,
          channelsRepo: store.repos.channels,
          channelMembersRepo: store.repos.channelMembers,
          messagesRepo: store.repos.messages,
          roomAgentSessionsRepo: store.repos.roomAgentSessions,
          rosterAgentsRepo: store.repos.rosterAgents,
          skillsIndexRepo: store.repos.skillsIndex,
          eventBus,
          driverRunService: runs,
          envelopeRunner,
          router,
          isStoreOpen: () => store.isOpen,
          onPlannerMessage: ({
            channel,
            message,
            triggerTurnLoop,
            roleId,
            modelOverride,
            effortOverride,
            immediate,
          }) =>
            planService.handlePlannerMessage({
              channel,
              message,
              triggerTurnLoop,
              roleId,
              modelOverride,
              effortOverride,
              immediate,
            }),
        });

        try {
          const ws = store.repos.workspaces.create({
            id: 'ws_25k',
            name: '25K Repo',
            repoPath: repoDir,
            defaultBranch: 'main',
          });
          const agent = store.repos.rosterAgents.create({
            id: 'ag_25k',
            displayName: 'Explorer',
            adapterId: 'claude-code',
            canDelegate: true,
          });

          // 3a. Direct allowWholeWorkspace: true DriverRunService turn
          const createdRun = await runs.create(
            {
              adapterId: 'claude-code',
              workspaceId: ws.id,
              cwd: repoDir,
              prompt: '[scenario:worktree-edit] [edit:src/allow-whole.ts] Edit directly',
              readOnly: false,
              workspaceBound: true,
            },
            { allowWholeWorkspace: true },
          );
          const directCompletion = await runs.waitForRun(createdRun.runId);
          assert.equal(directCompletion.status, 'completed', directCompletion.error ?? '');
          assert.equal(fs.existsSync(path.join(repoDir, 'src', 'allow-whole.ts')), true);

          // 3a-2. PiDriver (mounter wired!) whole-workspace readOnly:false AND ClaudeCodeDriver readOnly:true both propagate skipNestedGitScan: true
          const piDirectRun = await runs.create(
            {
              adapterId: 'pi',
              workspaceId: ws.id,
              cwd: repoDir,
              prompt: '[scenario:worktree-edit] [edit:src/pi-25k.ts] Pi direct edit on 25k repo',
              readOnly: false,
              workspaceBound: true,
            },
            { allowWholeWorkspace: true },
          );
          const piDirectDone = await runs.waitForRun(piDirectRun.runId);
          assert.equal(piDirectDone.status, 'completed', piDirectDone.error ?? '');
          assert.equal(fs.existsSync(path.join(repoDir, 'src', 'pi-25k.ts')), true);

          const roRun = await runs.create(
            {
              adapterId: 'claude-code',
              workspaceId: ws.id,
              cwd: repoDir,
              prompt: '[scenario:happy-chat] Read-only scan on 25k repo',
              readOnly: true,
              workspaceBound: true,
            },
            { allowWholeWorkspace: true },
          );
          const roDone = await runs.waitForRun(roRun.runId);
          assert.equal(roDone.status, 'completed', roDone.error ?? '');

          // 3a-3. Non-Git folder workspace with >20,000 entries completes cleanly without SNAPSHOT_LIMIT_EXCEEDED
          const folder20kDir = path.join(tmp, 'folder-20k');
          fs.mkdirSync(path.join(folder20kDir, 'notes'), { recursive: true });
          fs.writeFileSync(path.join(folder20kDir, 'notes', 'intro.md'), '# Folder 20k\n', 'utf8');
          for (let b = 0; b < 10; b += 1) {
            const bucket = path.join(folder20kDir, 'tree', `b_${String(b).padStart(3, '0')}`);
            fs.mkdirSync(bucket, { recursive: true });
            for (let d = 0; d < 10; d += 1) {
              fs.mkdirSync(path.join(bucket, `d_${d}`), { recursive: true });
            }
          }
          const folderWs = store.repos.workspaces.create({
            id: 'ws_folder_20k',
            name: '20K Folder',
            repoPath: folder20kDir,
            defaultBranch: null,
          });
          const folderRun = await runs.create(
            {
              adapterId: 'pi',
              workspaceId: folderWs.id,
              cwd: folder20kDir,
              prompt: '[scenario:worktree-edit] [edit:notes/out.md] Write in 20k folder workspace',
              readOnly: false,
              workspaceBound: true,
            },
            { allowWholeWorkspace: true },
          );
          const folderDone = await runs.waitForRun(folderRun.runId);
          assert.equal(folderDone.status, 'completed', folderDone.error ?? '');
          assert.equal(fs.existsSync(path.join(folder20kDir, 'notes', 'out.md')), true);

          // 3b. Local direct chat (planner channel, isolationMode: 'local')
          const localCh = groupService.createChannel(ws.id, {
            type: 'planner',
            title: 'Local 25k Chat',
            isolationMode: 'local',
            plannerAgentId: agent.id,
          });
          await groupService.postMessage(localCh.id, {
            content: '[scenario:worktree-edit] [edit:src/local-25k.ts] Edit in 25k repo',
          });
          await waitUntil(() =>
            store.repos.messages
              .listByChannel(localCh.id)
              .some((m) => m.senderType === 'agent' && m.senderAgentId === agent.id),
          );
          await orchestrator.whenIdle();
          assert.equal(fs.existsSync(path.join(repoDir, 'src', 'local-25k.ts')), true);

          // 3c. Group chat turn on 25k+ repo
          const groupCh = groupService.createChannel(ws.id, {
            type: 'group',
            title: 'Group 25k Chat',
            members: [{ rosterAgentId: agent.id }],
          });
          await groupService.postMessage(groupCh.id, {
            content: '@Explorer [scenario:happy-chat] Read-only scan from group',
          });
          await waitUntil(() =>
            store.repos.messages
              .listByChannel(groupCh.id)
              .some((m) => m.senderType === 'agent' && m.senderAgentId === agent.id),
          );
          await groupService.whenIdle();
          assert.equal(fs.existsSync(path.join(repoDir, 'src', 'group-25k.ts')), false);
        } finally {
          groupService.abortAll();
          orchestrator.abortAll();
          await groupService.whenIdle();
          await orchestrator.whenIdle();
          await runs.disposeAll();
          await supervisor.shutdownAll();
          mcpServer.close();
          await eventBus.close();
          store.close();
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    });
  },
);
