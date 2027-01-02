import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  EventEnvelopeSchema,
  M3DomainEventSchema,
  WorkspaceDeletedPayloadSchema,
  type DriverRunStatus,
  type Workspace,
} from '@agent-delegate/contracts';
import { createTempGitRepo } from '@agent-delegate/test-kit';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { workspaceGitProbeAdapter } from '../../adapters/git-overlay/workspace-git-probe.js';
import { SqliteStore } from '../../adapters/sqlite/index.js';
import { resolveStatePaths, ensureStateDirectories, type StatePaths } from '../../config/index.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorkspaceService, type WorkspaceServiceOptions } from './workspace-service.js';

const ACTIVE_PLAN_STATUSES = ['awaiting_approval', 'running', 'paused', 'ready_to_merge'] as const;
const TERMINAL_PLAN_STATUSES = ['merged', 'failed', 'cancelled'] as const;
const ACTIVE_RUN_STATUSES: readonly DriverRunStatus[] = [
  'queued',
  'starting',
  'running',
  'awaiting_permission',
  'stopping',
];

function makeTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function isWorkspaceInUseError(err: unknown): boolean {
  return (
    err instanceof DaemonServiceError && err.statusCode === 409 && err.code === 'WORKSPACE_IN_USE'
  );
}

describe(
  'Workspace deletion guards and cleanup (service + SQLite + EventBus)',
  { timeout: 120_000 },
  () => {
    let rootDir: string;
    let statePaths: StatePaths;
    let store: SqliteStore;
    let eventBus: EventBus;
    let seqTick: number;

    const fixedNow = (): string => {
      seqTick += 1;
      const sec = String(seqTick % 60).padStart(2, '0');
      const min = String(Math.floor(seqTick / 60) % 60).padStart(2, '0');
      return `2026-11-29T15:${min}:${sec}.000Z`;
    };

    beforeEach(() => {
      seqTick = 0;
      rootDir = makeTempDir('ad-ws-delete-test-');
      statePaths = resolveStatePaths(path.join(rootDir, 'state'));
      ensureStateDirectories(statePaths);
      store = new SqliteStore({ dbPath: statePaths.dbPath });
      eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
    });

    afterEach(async () => {
      await eventBus.close();
      store.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    });

    function createService(
      options: {
        readonly getActiveRunForWorkspace?: (workspaceId: string) => {
          readonly runId: string;
          readonly status: DriverRunStatus;
        } | null;
        readonly getActiveTournamentForWorkspace?: (workspaceId: string) => {
          readonly tournamentId: string;
          readonly status: string;
        } | null;
        readonly listChannelsForWorkspace?: NonNullable<
          WorkspaceServiceOptions['listChannelsForWorkspace']
        >;
        readonly onBeforeDeleteWorkspace?: (workspace: Workspace) => Promise<void> | void;
        readonly prepareDeleteWorkspaceCleanup?: NonNullable<
          WorkspaceServiceOptions['prepareDeleteWorkspaceCleanup']
        >;
        readonly onDeleteWorkspaceCleanup?: NonNullable<
          WorkspaceServiceOptions['onDeleteWorkspaceCleanup']
        >;
        readonly worktreeManager?: NonNullable<WorkspaceServiceOptions['worktreeManager']>;
      } = {},
    ): WorkspaceService {
      let idSeq = 0;
      return new WorkspaceService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        gitProbe: workspaceGitProbeAdapter,
        statePaths,
        workspacesRepo: store.repos.workspaces,
        eventBus,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        idGenerator: () => `ws_del_${++idSeq}`,
        now: fixedNow,
        ...options,
      });
    }

    function seedPlannerWorkspace(
      service: WorkspaceService,
      suffix: string,
      repoDir?: string,
    ): {
      readonly workspace: Workspace;
      readonly agentId: string;
      readonly plannerChannelId: string;
      readonly groupChannelId: string;
    } {
      const workspace = service.createWorkspace(
        repoDir !== undefined
          ? { name: `Workspace ${suffix}`, repoPath: repoDir }
          : { name: `Workspace ${suffix}` },
      );
      const agentId =
        store.repos.rosterAgents.list().find((a) => a.adapterId === 'claude-code')?.id ?? '';
      const plannerId = agentId || `ag_del_${suffix}`;
      if (agentId === '') {
        store.repos.rosterAgents.create({
          id: plannerId,
          displayName: `Planner ${suffix}`,
          adapterId: 'claude-code',
        });
      }
      const plannerChannelId = `ch_${suffix}_planner`;
      store.repos.channels.create({
        id: plannerChannelId,
        workspaceId: workspace.id,
        type: 'planner',
        title: `Planner ${suffix}`,
        plannerAgentId: plannerId,
      });
      const groupChannelId = `ch_${suffix}_group`;
      store.repos.channels.create({
        id: groupChannelId,
        workspaceId: workspace.id,
        type: 'group',
        title: `Room ${suffix}`,
        roomMode: 'consensus',
      });
      return { workspace, agentId: plannerId, plannerChannelId, groupChannelId };
    }

    it('rejects active plans and active runs with 409 WORKSPACE_IN_USE and zero side effects; terminal states allow deletion; re-checks after async cleanup hook', async () => {
      const activeRuns = new Map<string, { runId: string; status: DriverRunStatus }>();
      let hookCalls = 0;
      let cleanupCalls = 0;
      let injectDuringHook: (() => void) | null = null;
      const cleanupSideEffectPath = path.join(statePaths.stateDir, 'cleanup-side-effect.txt');
      fs.writeFileSync(cleanupSideEffectPath, 'must survive rejected delete', 'utf8');
      const service = createService({
        getActiveRunForWorkspace: (workspaceId) => activeRuns.get(workspaceId) ?? null,
        onBeforeDeleteWorkspace: () => {
          hookCalls += 1;
          injectDuringHook?.();
        },
        onDeleteWorkspaceCleanup: () => {
          cleanupCalls += 1;
          fs.rmSync(cleanupSideEffectPath, { force: true });
        },
      });
      const repoDir = createTempGitRepo(rootDir, 'repo-active-guards', 'main');
      const seeded = seedPlannerWorkspace(service, 'target', repoDir);
      const { workspace, agentId, plannerChannelId, groupChannelId } = seeded;
      service.updateWorkspaceMemory(workspace.id, { contentMarkdown: '# Keep\nGuard me.\n' });
      const message = store.repos.messages.create({
        channelId: groupChannelId,
        senderType: 'user',
        content: 'Conversation must survive rejected deletes',
      });
      const plan = store.repos.executionPlans.create({
        id: 'plan_active_guard',
        workspaceId: workspace.id,
        plannerChannelId,
        plannerAgentId: agentId,
        title: 'Active Plan',
        summary: 'Blocks workspace deletion',
        status: 'running',
      });
      const eventCountBefore = eventBus.listEventsAfter(0).events.length;

      const assertRejectedWithoutSideEffects = async (
        expectedPlanStatus: string,
      ): Promise<void> => {
        await assert.rejects(() => service.deleteWorkspace(workspace.id), isWorkspaceInUseError);
        assert.equal(hookCalls, 0);
        assert.equal(cleanupCalls, 0);
        assert.equal(fs.existsSync(cleanupSideEffectPath), true);
        assert.equal(service.getWorkspace(workspace.id).id, workspace.id);
        assert.equal(fs.existsSync(workspace.memoryPath!), true);
        assert.equal(store.repos.channels.findById(plannerChannelId)?.id, plannerChannelId);
        assert.equal(store.repos.messages.findById(message.id)?.content, message.content);
        assert.equal(store.repos.executionPlans.findById(plan.id)?.status, expectedPlanStatus);
        assert.equal(eventBus.listEventsAfter(0).events.length, eventCountBefore);
      };

      for (const status of ACTIVE_PLAN_STATUSES) {
        store.repos.executionPlans.update(plan.id, { status });
        await assertRejectedWithoutSideEffects(status);
      }

      // Active plan is gone (terminal), but an active run must still block deletion without side effects.
      store.repos.executionPlans.update(plan.id, { status: 'cancelled' });
      for (const status of ACTIVE_RUN_STATUSES) {
        activeRuns.set(workspace.id, { runId: 'run_active_1', status });
        await assertRejectedWithoutSideEffects('cancelled');
      }
      activeRuns.delete(workspace.id);

      // Race: a new plan appears while the async cleanup hook is running; final re-check rejects.
      injectDuringHook = () => {
        store.repos.executionPlans.create({
          id: 'plan_race_guard',
          workspaceId: workspace.id,
          plannerChannelId,
          plannerAgentId: agentId,
          title: 'Race Plan',
          summary: 'Created during delete cleanup',
          status: 'running',
        });
      };
      await assert.rejects(() => service.deleteWorkspace(workspace.id), isWorkspaceInUseError);
      assert.equal(hookCalls, 1);
      assert.equal(cleanupCalls, 0);
      assert.equal(fs.existsSync(cleanupSideEffectPath), true);
      assert.equal(service.getWorkspace(workspace.id).id, workspace.id);
      assert.equal(fs.existsSync(workspace.memoryPath!), true);
      assert.equal(
        eventBus
          .listEventsAfter(0)
          .events.some(
            (e) => e.event_type === 'workspace.deleted' && e.workspace_id === workspace.id,
          ),
        false,
      );

      // Race with an active run appearing during the async cleanup hook is also re-checked.
      store.repos.executionPlans.update('plan_race_guard', { status: 'cancelled' });
      injectDuringHook = () => {
        activeRuns.set(workspace.id, { runId: 'run_race_1', status: 'running' });
      };
      await assert.rejects(() => service.deleteWorkspace(workspace.id), isWorkspaceInUseError);
      assert.equal(hookCalls, 2);
      assert.equal(cleanupCalls, 0);
      assert.equal(fs.existsSync(cleanupSideEffectPath), true);
      assert.equal(service.getWorkspace(workspace.id).id, workspace.id);
      activeRuns.delete(workspace.id);
      injectDuringHook = null;

      // Terminal plans + no active run -> deletion succeeds and cleans memory/rows exactly once.
      for (const status of TERMINAL_PLAN_STATUSES) {
        store.repos.executionPlans.update(plan.id, { status });
        store.repos.executionPlans.update('plan_race_guard', { status });
        assert.equal(service.getWorkspace(workspace.id).id, workspace.id);
      }
      const deleted = await service.deleteWorkspace(workspace.id);
      assert.deepEqual(deleted, { id: workspace.id, deleted: true });
      assert.equal(hookCalls, 3);
      assert.equal(cleanupCalls, 1);
      assert.equal(fs.existsSync(cleanupSideEffectPath), false);
      assert.equal(fs.existsSync(workspace.memoryPath!), false);
      assert.throws(
        () => service.getWorkspace(workspace.id),
        (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 404,
      );
      const deletedEvents = eventBus
        .listEventsAfter(0)
        .events.filter((e) => e.event_type === 'workspace.deleted');
      assert.equal(deletedEvents.length, 1);
      assert.equal(deletedEvents[0]!.workspace_id, workspace.id);
    });

    it('does not turn a concurrent activity that appears during async cleanup into 409 or data loss, and publishes workspace.deleted once', async () => {
      const activeRuns = new Map<string, { runId: string; status: DriverRunStatus }>();
      const markerPath = path.join(statePaths.stateDir, 'cleanup-race-marker.txt');
      fs.writeFileSync(markerPath, 'irreversible cleanup target', 'utf8');
      let cleanupCalls = 0;
      let dbExistsDuringCleanup: boolean | null = null;
      let workspaceId = '';
      let signalCleanupEntered!: () => void;
      const cleanupEntered = new Promise<void>((resolve) => {
        signalCleanupEntered = resolve;
      });
      let releaseCleanup!: () => void;
      const cleanupGate = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
      const service = createService({
        getActiveRunForWorkspace: (id) => activeRuns.get(id) ?? null,
        onDeleteWorkspaceCleanup: async () => {
          cleanupCalls += 1;
          dbExistsDuringCleanup = store.repos.workspaces.findById(workspaceId) !== null;
          fs.rmSync(markerPath, { force: true });
          signalCleanupEntered();
          await cleanupGate;
        },
      });
      const repoDir = createTempGitRepo(rootDir, 'repo-cleanup-race', 'main');
      const seeded = seedPlannerWorkspace(service, 'cleanuprace', repoDir);
      workspaceId = seeded.workspace.id;

      const deletePromise = service.deleteWorkspace(workspaceId);
      await cleanupEntered;
      // Simulate a new active run appearing while post-delete cleanup is awaiting.
      activeRuns.set(workspaceId, { runId: 'run_cleanup_race', status: 'running' });
      releaseCleanup();

      const deleted = await deletePromise;
      assert.deepEqual(deleted, { id: workspaceId, deleted: true });
      assert.equal(cleanupCalls, 1);
      assert.equal(dbExistsDuringCleanup, false);
      assert.equal(fs.existsSync(markerPath), false);
      assert.equal(store.repos.workspaces.findById(workspaceId), null);
      const deletedEvents = eventBus
        .listEventsAfter(0)
        .events.filter(
          (e) => e.event_type === 'workspace.deleted' && e.workspace_id === workspaceId,
        );
      assert.equal(deletedEvents.length, 1);
    });

    it('rejects with 409 and preserves cleanup targets when activity starts during an awaited pre-delete hook', async () => {
      const markerPath = path.join(statePaths.stateDir, 'awaited-hook-marker.txt');
      fs.writeFileSync(markerPath, 'must survive rejected delete', 'utf8');
      let cleanupCalls = 0;
      let signalHookEntered!: () => void;
      const hookEntered = new Promise<void>((resolve) => {
        signalHookEntered = resolve;
      });
      let releaseHook!: () => void;
      const hookGate = new Promise<void>((resolve) => {
        releaseHook = resolve;
      });
      const service = createService({
        listChannelsForWorkspace: (workspaceId) =>
          store.repos.channels.listByWorkspace(workspaceId),
        onBeforeDeleteWorkspace: async () => {
          signalHookEntered();
          await hookGate;
        },
        onDeleteWorkspaceCleanup: () => {
          cleanupCalls += 1;
          fs.rmSync(markerPath, { force: true });
        },
      });
      const repoDir = createTempGitRepo(rootDir, 'repo-awaited-hook', 'main');
      const seeded = seedPlannerWorkspace(service, 'awaitedhook', repoDir);
      const { workspace, agentId, plannerChannelId, groupChannelId } = seeded;
      service.updateWorkspaceMemory(workspace.id, { contentMarkdown: '# Awaited hook\n' });
      const message = store.repos.messages.create({
        channelId: groupChannelId,
        senderType: 'user',
        content: 'preserve me on concurrent rejection',
      });
      const eventsBefore = eventBus.listEventsAfter(0).events.length;

      const deletePromise = service.deleteWorkspace(workspace.id);
      await hookEntered;
      store.repos.executionPlans.create({
        id: 'plan_awaited_hook_race',
        workspaceId: workspace.id,
        plannerChannelId,
        plannerAgentId: agentId,
        title: 'Concurrent plan',
        summary: 'Starts during awaited pre-delete hook',
        status: 'running',
      });
      releaseHook();

      await assert.rejects(() => deletePromise, isWorkspaceInUseError);
      assert.equal(cleanupCalls, 0);
      assert.equal(fs.existsSync(markerPath), true);
      assert.equal(service.getWorkspace(workspace.id).id, workspace.id);
      assert.equal(fs.existsSync(workspace.memoryPath!), true);
      assert.equal(store.repos.messages.findById(message.id)?.content, message.content);
      assert.equal(eventBus.listEventsAfter(0).events.length, eventsBefore);
      assert.equal(
        eventBus.listEventsAfter(0).events.some((e) => e.event_type === 'workspace.deleted'),
        false,
      );
    });

    it('still completes deletion and publishes one event when post-delete cleanup hooks and plan worktree cleanup throw', async () => {
      let cleanupCalls = 0;
      const service = createService({
        worktreeManager: {
          cleanupPlanWorktrees: async () => {
            throw new Error('simulated worktree cleanup failure');
          },
        } as unknown as NonNullable<WorkspaceServiceOptions['worktreeManager']>,
        onDeleteWorkspaceCleanup: () => {
          cleanupCalls += 1;
          throw new Error('simulated cleanup hook failure');
        },
      });
      const repoDir = createTempGitRepo(rootDir, 'repo-cleanup-error', 'main');
      const seeded = seedPlannerWorkspace(service, 'cleanuperror', repoDir);
      const { workspace, agentId, plannerChannelId } = seeded;
      service.updateWorkspaceMemory(workspace.id, { contentMarkdown: '# Cleanup error\n' });
      store.repos.executionPlans.create({
        id: 'plan_cleanup_error',
        workspaceId: workspace.id,
        plannerChannelId,
        plannerAgentId: agentId,
        title: 'Terminal plan',
        summary: 'Triggers cleanup path',
        status: 'failed',
        integrationWorktreePath: path.join(
          statePaths.integrationWorktreesDir,
          'plan_cleanup_error',
        ),
      });
      const localFile = path.join(repoDir, 'keep-uncommitted.txt');
      fs.writeFileSync(localFile, 'uncommitted local file', 'utf8');

      const deleted = await service.deleteWorkspace(workspace.id);
      assert.deepEqual(deleted, { id: workspace.id, deleted: true });
      assert.equal(cleanupCalls, 1);
      assert.equal(store.repos.workspaces.findById(workspace.id), null);
      assert.equal(fs.existsSync(workspace.memoryPath!), false);
      assert.equal(fs.existsSync(localFile), true);
      const deletedEvents = eventBus
        .listEventsAfter(0)
        .events.filter(
          (e) => e.event_type === 'workspace.deleted' && e.workspace_id === workspace.id,
        );
      assert.equal(deletedEvents.length, 1);
    });

    it('deletes conversations/memory/related rows, emits workspace.deleted with contract payload, and preserves other workspaces plus local files', async () => {
      const service = createService();
      const targetRepo = createTempGitRepo(rootDir, 'repo-delete-target', 'main');
      const otherRepo = createTempGitRepo(rootDir, 'repo-delete-other', 'main');
      fs.writeFileSync(path.join(targetRepo, 'keep-local.txt'), 'local file survives\n', 'utf8');
      fs.writeFileSync(path.join(otherRepo, 'other-local.txt'), 'other file survives\n', 'utf8');

      const target = seedPlannerWorkspace(service, 'victim', targetRepo);
      const other = seedPlannerWorkspace(service, 'survivor', otherRepo);
      service.updateWorkspaceMemory(target.workspace.id, {
        contentMarkdown: '# Victim Memory\nRemove me.\n',
      });
      service.updateWorkspaceMemory(other.workspace.id, {
        contentMarkdown: '# Survivor Memory\nKeep me.\n',
      });

      const targetMessage = store.repos.messages.create({
        channelId: target.groupChannelId,
        senderType: 'user',
        content: 'Victim conversation',
      });
      const otherMessage = store.repos.messages.create({
        channelId: other.groupChannelId,
        senderType: 'user',
        content: 'Survivor conversation',
      });
      store.repos.executionPlans.create({
        id: 'plan_victim_terminal',
        workspaceId: target.workspace.id,
        plannerChannelId: target.plannerChannelId,
        plannerAgentId: target.agentId,
        title: 'Terminal plan',
        summary: 'Cascades with workspace',
        status: 'failed',
      });
      store.repos.subtasks.create({
        id: 'st_victim_terminal',
        planId: 'plan_victim_terminal',
        title: 'Subtask',
        prompt: 'Work',
        assigneeRosterId: target.agentId,
        status: 'failed',
      });
      store.repos.requirementCards.create({
        id: 'card_victim',
        workspaceId: target.workspace.id,
        sourceGroupRoomId: target.groupChannelId,
        sourceMessageIds: [targetMessage.id],
        title: 'Card',
        backgroundGoal: 'Goal',
        agreedDecisions: ['Decision'],
        excludedScope: [],
        unresolved: [],
        relatedCodePaths: [],
        createdAt: fixedNow(),
      });
      store.repos.workspaceLessons.upsertLesson({
        workspaceId: target.workspace.id,
        patternKey: 'victim-pattern',
        title: 'Victim lesson',
        category: 'test',
        ruleSummary: 'Rule',
        suggestedCheckScript: 'pnpm test',
        howToFix: 'Fix',
        distinctDays: ['2026-01-01'],
        observationCount: 1,
        status: 'observed',
        samples: [],
      });
      store.repos.turnSnapshots.create({
        id: 'snap_victim',
        workspaceId: target.workspace.id,
        channelId: target.groupChannelId,
        kind: 'git_tree',
        createdAt: fixedNow(),
      });
      store.repos.diffMarks.upsert({
        id: 'mark_victim',
        workspaceId: target.workspace.id,
        diffScope: 'working_tree',
        filePath: 'README.md',
        hunkKey: 'hunk-1',
        decision: 'kept',
        updatedAt: fixedNow(),
      });
      store.repos.worktreeSnapshots.create({
        id: 'wt_snap_victim',
        workspaceId: target.workspace.id,
        worktreePath: path.join(statePaths.worktreesDir, 'victim'),
        baseCommit: 'abc123',
        lastUsedAt: fixedNow(),
        createdAt: fixedNow(),
      });

      const eventsBefore = eventBus.listEventsAfter(0).events.length;
      const deleted = await service.deleteWorkspace(target.workspace.id);
      assert.deepEqual(deleted, { id: target.workspace.id, deleted: true });

      // Response/state cleanup: workspace row, channels, messages, plans, lessons, snapshots, memory file.
      assert.equal(store.repos.workspaces.findById(target.workspace.id), null);
      assert.equal(store.repos.channels.findById(target.plannerChannelId), null);
      assert.equal(store.repos.channels.findById(target.groupChannelId), null);
      assert.equal(store.repos.messages.findById(targetMessage.id), null);
      assert.equal(store.repos.executionPlans.findById('plan_victim_terminal'), null);
      assert.equal(store.repos.subtasks.findById('st_victim_terminal'), null);
      assert.equal(store.repos.requirementCards.findById('card_victim'), null);
      assert.deepEqual(
        store.repos.workspaceLessons.listLessonsByWorkspace(target.workspace.id),
        [],
      );
      assert.equal(store.repos.turnSnapshots.findById('snap_victim'), null);
      assert.equal(store.repos.diffMarks.findById('mark_victim'), null);
      assert.equal(store.repos.worktreeSnapshots.findById('wt_snap_victim'), null);
      assert.equal(fs.existsSync(target.workspace.memoryPath!), false);

      // Local user repository files are never touched.
      assert.equal(fs.existsSync(path.join(targetRepo, 'keep-local.txt')), true);
      assert.equal(
        fs.readFileSync(path.join(targetRepo, 'keep-local.txt'), 'utf8'),
        'local file survives\n',
      );

      // Other workspace data stays intact.
      assert.equal(service.getWorkspace(other.workspace.id).id, other.workspace.id);
      assert.equal(
        store.repos.channels.findById(other.plannerChannelId)?.id,
        other.plannerChannelId,
      );
      assert.equal(
        store.repos.messages.findById(otherMessage.id)?.content,
        'Survivor conversation',
      );
      assert.equal(fs.existsSync(other.workspace.memoryPath!), true);
      assert.equal(
        service.getWorkspaceMemory(other.workspace.id).contentMarkdown,
        '# Survivor Memory\nKeep me.\n',
      );
      assert.equal(fs.existsSync(path.join(otherRepo, 'other-local.txt')), true);

      // Event contract: workspace.deleted carries the workspace id both on envelope and payload.
      const eventsAfter = eventBus.listEventsAfter(0).events;
      assert.equal(eventsAfter.length, eventsBefore + 1);
      const deletedEvent = eventsAfter[eventsAfter.length - 1]!;
      EventEnvelopeSchema.parse(deletedEvent);
      M3DomainEventSchema.parse({
        event_type: deletedEvent.event_type,
        payload: deletedEvent.payload,
      });
      assert.equal(deletedEvent.event_type, 'workspace.deleted');
      assert.equal(deletedEvent.workspace_id, target.workspace.id);
      assert.equal(deletedEvent.channel_id, null);
      assert.equal(deletedEvent.run_id, null);
      assert.deepEqual(deletedEvent.payload, { workspaceId: target.workspace.id });
      assert.deepEqual(WorkspaceDeletedPayloadSchema.parse(deletedEvent.payload), {
        workspaceId: target.workspace.id,
      });
    });

    it('rejects active tournaments with 409 WORKSPACE_IN_USE and runs pre-captured extra disk cleanup (e.g. folder snapshots) after DB deletion', async () => {
      let activeTournament: { readonly tournamentId: string; readonly status: string } | null = {
        tournamentId: 'trn_live_1',
        status: 'running',
      };
      const snapshotBackupDir = path.join(statePaths.folderSnapshotsDir, 'snap_folder_cleanup_1');
      fs.mkdirSync(snapshotBackupDir, { recursive: true });
      fs.writeFileSync(path.join(snapshotBackupDir, 'baseline.txt'), 'snap', 'utf8');

      const service = createService({
        getActiveTournamentForWorkspace: () => activeTournament,
        prepareDeleteWorkspaceCleanup: () => {
          const existsBeforeDelete = fs.existsSync(snapshotBackupDir);
          assert.equal(existsBeforeDelete, true);
          return () => {
            fs.rmSync(snapshotBackupDir, { recursive: true, force: true });
          };
        },
      });
      const folderDir = makeTempDir('ad-ws-folder-del-');
      fs.writeFileSync(path.join(folderDir, 'keep-doc.md'), 'user document\n', 'utf8');
      try {
        const ws = service.createWorkspace({
          name: 'Folder With Snapshots',
          kind: 'folder',
          repoPath: folderDir,
        });

        await assert.rejects(
          () => service.deleteWorkspace(ws.id),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 409 &&
            err.code === 'WORKSPACE_IN_USE' &&
            (err.details as { tournamentId?: string })?.tournamentId === 'trn_live_1',
        );
        assert.equal(fs.existsSync(snapshotBackupDir), true);
        assert.equal(store.repos.workspaces.findById(ws.id)?.id, ws.id);

        activeTournament = null;
        const deleted = await service.deleteWorkspace(ws.id);
        assert.deepEqual(deleted, { id: ws.id, deleted: true });
        assert.equal(fs.existsSync(snapshotBackupDir), false);
        assert.equal(fs.existsSync(path.join(folderDir, 'keep-doc.md')), true);
      } finally {
        fs.rmSync(folderDir, { recursive: true, force: true });
      }
    });
  },
);
