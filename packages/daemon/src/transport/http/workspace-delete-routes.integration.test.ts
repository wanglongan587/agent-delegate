import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AbortDriverRunResponseSchema,
  CreateDriverRunResponseSchema,
  DeleteWorkspaceResponseSchema,
  EventEnvelopeSchema,
  ListChannelMessagesResponseSchema,
  ListWorkspacesResponseSchema,
  M3DomainEventSchema,
  PostChannelMessageResponseSchema,
  UploadChannelAttachmentResponseSchema,
  WorkspaceDeletedPayloadSchema,
  WorkspaceMemoryResponseSchema,
  WorkspaceResponseSchema,
} from '@agent-delegate/contracts';
import { resolveChannelAttachmentsDir } from '../../config/index.js';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import {
  cleanupDir,
  collectWsFrames,
  createTempGitRepo,
  isTerminal,
  listEvents,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
  type IsolatedEnv,
  waitForRunStatus,
} from '@agent-delegate/test-kit';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

interface ApiErrorBody {
  code: string;
  message: string;
  error: string;
  details?: { readonly planId?: string; readonly runId?: string; readonly status?: string };
}

async function startM5Daemon(iso: IsolatedEnv): Promise<{
  readonly handle: RunningDaemonHandle;
  readonly bundle: M5RuntimeBundle;
}> {
  let bundle: M5RuntimeBundle | undefined;
  const handle = await startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: (ctx) => {
      const configured = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home })(ctx);
      bundle = configured.bundle;
      return configured;
    },
  });
  assert.ok(bundle !== undefined);
  await bundle.presets.whenIdle();
  return { handle, bundle };
}

describe(
  'DELETE /api/workspaces/:id — active run/plan guards, cleanup, and event contract',
  { timeout: 180_000 },
  () => {
    it('rejects an active driver run with 409 WORKSPACE_IN_USE and no side effects, then deletes after terminal abort with cleanup, event, and preserved local/other-workspace files', async () => {
      const iso = makeIsolatedEnv('ad-ws-delete-http-run-');
      const { handle } = await startM5Daemon(iso);
      let stopWs: (() => void) | undefined;
      try {
        const wsStopped = new Promise<void>((resolve) => {
          stopWs = resolve;
        });
        const framesPromise = collectWsFrames(
          handle.address.baseUrl,
          handle.daemonToken,
          wsStopped,
        );
        await new Promise((r) => setTimeout(r, 50));

        const targetRepo = createTempGitRepo(iso.tmp, 'delete-target-repo', 'main');
        const otherRepo = createTempGitRepo(iso.tmp, 'delete-other-repo', 'main');
        const targetFile = path.join(targetRepo, 'keep-local.txt');
        const otherFile = path.join(otherRepo, 'other-local.txt');
        fs.writeFileSync(targetFile, 'target local file stays\n', 'utf8');
        fs.writeFileSync(otherFile, 'other local file stays\n', 'utf8');

        const targetCreated = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
          name: 'Delete Target',
          repoPath: targetRepo,
        });
        assert.equal(targetCreated.status, 201);
        const target = WorkspaceResponseSchema.parse(targetCreated.body).workspace;
        const otherCreated = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
          name: 'Delete Other',
          repoPath: otherRepo,
        });
        assert.equal(otherCreated.status, 201);
        const other = WorkspaceResponseSchema.parse(otherCreated.body).workspace;

        const channelCreated = await m3Api<unknown>(
          handle,
          'POST',
          `/api/workspaces/${target.id}/channels`,
          { type: 'planner', title: 'Delete Guard Planner' },
        );
        assert.equal(channelCreated.status, 201);
        const targetChannel = (channelCreated.body as { channel: { id: string } }).channel;

        const otherChannelCreated = await m3Api<unknown>(
          handle,
          'POST',
          `/api/workspaces/${other.id}/channels`,
          { type: 'planner', title: 'Preserved Planner' },
        );
        assert.equal(otherChannelCreated.status, 201);
        const otherChannel = (otherChannelCreated.body as { channel: { id: string } }).channel;

        const memoryPut = await m3Api<unknown>(
          handle,
          'PUT',
          `/api/workspaces/${target.id}/memory`,
          { contentMarkdown: '# Target memory\nWill be removed.\n' },
        );
        assert.equal(memoryPut.status, 200);
        const otherMemoryPut = await m3Api<unknown>(
          handle,
          'PUT',
          `/api/workspaces/${other.id}/memory`,
          { contentMarkdown: '# Other memory\nMust remain.\n' },
        );
        assert.equal(otherMemoryPut.status, 200);

        const msgRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/channels/${targetChannel.id}/messages`,
          { content: 'target conversation message', triggerTurnLoop: false },
        );
        assert.equal(msgRes.status, 201);
        const targetMessage = PostChannelMessageResponseSchema.parse(msgRes.body).message;
        const otherMsgRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/channels/${otherChannel.id}/messages`,
          { content: 'other conversation message', triggerTurnLoop: false },
        );
        assert.equal(otherMsgRes.status, 201);

        const attachmentRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/channels/${targetChannel.id}/attachments`,
          {
            name: 'pixel.png',
            mimeType: 'image/png',
            dataBase64: TINY_PNG_BASE64,
          },
        );
        assert.equal(attachmentRes.status, 201);
        const attachment = UploadChannelAttachmentResponseSchema.parse(
          attachmentRes.body,
        ).attachment;
        const targetAttachmentDir = resolveChannelAttachmentsDir(handle.paths, targetChannel.id);
        assert.equal(fs.existsSync(targetAttachmentDir), true);

        const runRes = await m3Api<unknown>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          workspaceId: target.id,
          channelId: targetChannel.id,
          prompt: '[scenario:hang] hold active run for delete guard',
        });
        assert.equal(runRes.status, 202);
        const run = CreateDriverRunResponseSchema.parse(runRes.body);
        await waitForRunStatus(
          handle,
          run.runId,
          (status) => status === 'running' || status === 'awaiting_permission',
        );

        const blocked = await m3Api<ApiErrorBody>(handle, 'DELETE', `/api/workspaces/${target.id}`);
        assert.equal(blocked.status, 409);
        assert.equal(blocked.body.code, 'WORKSPACE_IN_USE');
        assert.equal(blocked.body.error, 'WORKSPACE_IN_USE');
        assert.equal(blocked.body.details?.runId, run.runId);
        assert.equal(typeof blocked.body.details?.status, 'string');

        // Rejection has zero side effects.
        const stillWorkspace = await m3Api<unknown>(handle, 'GET', `/api/workspaces/${target.id}`);
        assert.equal(stillWorkspace.status, 200);
        assert.equal(WorkspaceResponseSchema.parse(stillWorkspace.body).workspace.id, target.id);
        const stillMemory = await m3Api<unknown>(
          handle,
          'GET',
          `/api/workspaces/${target.id}/memory`,
        );
        assert.equal(stillMemory.status, 200);
        assert.equal(
          WorkspaceMemoryResponseSchema.parse(stillMemory.body).memory.contentMarkdown,
          '# Target memory\nWill be removed.\n',
        );
        const stillMessages = await m3Api<unknown>(
          handle,
          'GET',
          `/api/channels/${targetChannel.id}/messages`,
        );
        assert.equal(stillMessages.status, 200);
        assert.ok(
          ListChannelMessagesResponseSchema.parse(stillMessages.body).messages.some(
            (m) => m.id === targetMessage.id,
          ),
        );
        const stillAttachment = await rawM3HttpRequest(handle, {
          method: 'GET',
          path: `/api/channels/${targetChannel.id}/attachments/${attachment.id}`,
          headers: { Authorization: `Bearer ${handle.daemonToken}` },
        });
        assert.equal(stillAttachment.status, 200);
        assert.equal(fs.existsSync(targetFile), true);
        assert.equal(fs.existsSync(target.memoryPath!), true);
        const eventsAfterReject = await listEvents(handle);
        assert.equal(
          eventsAfterReject.some(
            (e) => e.event_type === 'workspace.deleted' && e.workspace_id === target.id,
          ),
          false,
        );

        const abortRes = await m3Api<unknown>(
          handle,
          'POST',
          `/api/driver-runs/${run.runId}/abort`,
        );
        assert.equal(abortRes.status, 200);
        const abortParsed = AbortDriverRunResponseSchema.parse(abortRes.body);
        assert.equal(abortParsed.aborted, true);
        await waitForRunStatus(handle, run.runId, isTerminal);

        const deleted = await m3Api<unknown>(handle, 'DELETE', `/api/workspaces/${target.id}`);
        assert.equal(deleted.status, 200);
        assert.deepEqual(DeleteWorkspaceResponseSchema.parse(deleted.body), {
          id: target.id,
          deleted: true,
        });

        // Workspace, conversations, attachments, and memory are cleaned up.
        assert.equal(
          (await m3Api<ApiErrorBody>(handle, 'GET', `/api/workspaces/${target.id}`)).status,
          404,
        );
        assert.equal(
          (await m3Api<ApiErrorBody>(handle, 'GET', `/api/channels/${targetChannel.id}/messages`))
            .status,
          404,
        );
        assert.equal(fs.existsSync(target.memoryPath!), false);
        assert.equal(fs.existsSync(targetAttachmentDir), false);
        assert.equal(fs.existsSync(targetFile), true);
        assert.equal(fs.readFileSync(targetFile, 'utf8'), 'target local file stays\n');

        // Other workspace keeps its record, conversation, memory, and local repository files.
        const otherGot = await m3Api<unknown>(handle, 'GET', `/api/workspaces/${other.id}`);
        assert.equal(otherGot.status, 200);
        assert.equal(WorkspaceResponseSchema.parse(otherGot.body).workspace.id, other.id);
        assert.equal(
          WorkspaceMemoryResponseSchema.parse(
            (await m3Api<unknown>(handle, 'GET', `/api/workspaces/${other.id}/memory`)).body,
          ).memory.contentMarkdown,
          '# Other memory\nMust remain.\n',
        );
        assert.equal(
          ListChannelMessagesResponseSchema.parse(
            (await m3Api<unknown>(handle, 'GET', `/api/channels/${otherChannel.id}/messages`)).body,
          ).messages.length,
          1,
        );
        assert.equal(fs.existsSync(other.memoryPath!), true);
        assert.equal(fs.existsSync(otherFile), true);
        const listed = await m3Api<unknown>(handle, 'GET', '/api/workspaces');
        assert.equal(listed.status, 200);
        const workspaceIds = ListWorkspacesResponseSchema.parse(listed.body).workspaces.map(
          (w) => w.id,
        );
        assert.equal(workspaceIds.includes(target.id), false);
        assert.equal(workspaceIds.includes(other.id), true);

        // Event payload/envelope contract + global WS subscription scope (no workspace filter).
        const events = await listEvents(handle);
        const deletedEvents = events.filter(
          (e) => e.event_type === 'workspace.deleted' && e.workspace_id === target.id,
        );
        assert.equal(deletedEvents.length, 1);
        const deletedEvent = deletedEvents[0]!;
        EventEnvelopeSchema.parse(deletedEvent);
        M3DomainEventSchema.parse({
          event_type: deletedEvent.event_type,
          payload: deletedEvent.payload,
        });
        assert.equal(deletedEvent.workspace_id, target.id);
        assert.equal(deletedEvent.channel_id, null);
        assert.equal(deletedEvent.run_id, null);
        assert.deepEqual(deletedEvent.payload, { workspaceId: target.id });
        assert.deepEqual(WorkspaceDeletedPayloadSchema.parse(deletedEvent.payload), {
          workspaceId: target.id,
        });

        stopWs?.();
        const frames = await framesPromise;
        const wsDeleted = frames.find(
          (e) => e.event_type === 'workspace.deleted' && e.workspace_id === target.id,
        );
        assert.ok(wsDeleted, 'WS subscriber must receive workspace.deleted');
        assert.deepEqual(wsDeleted.payload, { workspaceId: target.id });
        assert.equal(wsDeleted.channel_id, null);
        assert.equal(wsDeleted.run_id, null);
        assert.ok(
          frames.some((e) => e.workspace_id === other.id),
          'WS subscription is global and must include other workspace events',
        );
      } finally {
        stopWs?.();
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('rejects an active plan with 409 WORKSPACE_IN_USE without side effects, then allows deletion after the plan becomes terminal', async () => {
      const iso = makeIsolatedEnv('ad-ws-delete-http-plan-');
      const { handle } = await startM5Daemon(iso);
      try {
        const repoDir = createTempGitRepo(iso.tmp, 'delete-plan-repo', 'main');
        const localFile = path.join(repoDir, 'planned-keep.txt');
        fs.writeFileSync(localFile, 'plan delete preserves repo\n', 'utf8');

        const created = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
          name: 'Active Plan Target',
          repoPath: repoDir,
        });
        assert.equal(created.status, 201);
        const workspace = WorkspaceResponseSchema.parse(created.body).workspace;
        const channelCreated = await m3Api<unknown>(
          handle,
          'POST',
          `/api/workspaces/${workspace.id}/channels`,
          { type: 'planner', title: 'Plan Guard Planner' },
        );
        assert.equal(channelCreated.status, 201);
        const channelId = (channelCreated.body as { channel: { id: string } }).channel.id;
        const agent = handle.store.repos.rosterAgents.create({
          id: 'ag_http_plan_guard',
          displayName: 'Plan Guard Agent',
          adapterId: 'claude-code',
        });
        const plan = handle.store.repos.executionPlans.create({
          id: 'plan_http_active_guard',
          workspaceId: workspace.id,
          plannerChannelId: channelId,
          plannerAgentId: agent.id,
          title: 'Active Plan',
          summary: 'Blocks HTTP workspace deletion',
          status: 'ready_to_merge',
        });
        await m3Api(handle, 'PUT', `/api/workspaces/${workspace.id}/memory`, {
          contentMarkdown: '# Plan workspace memory\nKeep on reject.\n',
        });
        const eventCountBefore = (await listEvents(handle)).length;

        const blocked = await m3Api<ApiErrorBody>(
          handle,
          'DELETE',
          `/api/workspaces/${workspace.id}`,
        );
        assert.equal(blocked.status, 409);
        assert.equal(blocked.body.code, 'WORKSPACE_IN_USE');
        assert.equal(blocked.body.error, 'WORKSPACE_IN_USE');
        assert.equal(blocked.body.details?.planId, plan.id);
        assert.equal(blocked.body.details?.status, 'ready_to_merge');

        // Rejection has zero side effects (no events, rows, memory file, or local repo edits).
        assert.equal(
          (await m3Api<unknown>(handle, 'GET', `/api/workspaces/${workspace.id}`)).status,
          200,
        );
        assert.equal(
          WorkspaceMemoryResponseSchema.parse(
            (await m3Api<unknown>(handle, 'GET', `/api/workspaces/${workspace.id}/memory`)).body,
          ).memory.contentMarkdown,
          '# Plan workspace memory\nKeep on reject.\n',
        );
        assert.equal(fs.existsSync(workspace.memoryPath!), true);
        assert.equal(handle.store.repos.executionPlans.findById(plan.id)?.status, 'ready_to_merge');
        assert.equal((await listEvents(handle)).length, eventCountBefore);

        handle.store.repos.executionPlans.update(plan.id, { status: 'cancelled' });
        const deleted = await m3Api<unknown>(handle, 'DELETE', `/api/workspaces/${workspace.id}`);
        assert.equal(deleted.status, 200);
        assert.deepEqual(DeleteWorkspaceResponseSchema.parse(deleted.body), {
          id: workspace.id,
          deleted: true,
        });
        assert.equal(fs.existsSync(workspace.memoryPath!), false);
        assert.equal(fs.existsSync(localFile), true);
        assert.equal(fs.readFileSync(localFile, 'utf8'), 'plan delete preserves repo\n');
        const events = await listEvents(handle);
        assert.equal(
          events.some(
            (e) => e.event_type === 'workspace.deleted' && e.workspace_id === workspace.id,
          ),
          true,
        );
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('degrades cleanly on persistent EBUSY during POST /api/plans/:id/cancel and cleans up folder-snapshots on DELETE /api/workspaces/:id', async () => {
      const iso = makeIsolatedEnv('ad-ws-delete-http-ebusy-folder-');
      const { handle, bundle } = await startM5Daemon(iso);
      try {
        // 1. Persistent Windows EBUSY during cancelPlan must not wedge plan at HTTP 500 or block workspace delete
        const repoDir = createTempGitRepo(iso.tmp, 'ebusy-cancel-repo', 'main');
        const gitWsRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
          name: 'EBUSY Cancel Target',
          repoPath: repoDir,
        });
        assert.equal(gitWsRes.status, 201);
        const gitWs = WorkspaceResponseSchema.parse(gitWsRes.body).workspace;
        const chRes = await m3Api<unknown>(handle, 'POST', `/api/workspaces/${gitWs.id}/channels`, {
          type: 'planner',
          title: 'EBUSY Planner',
        });
        assert.equal(chRes.status, 201);
        const chId = (chRes.body as { channel: { id: string } }).channel.id;
        const agent = handle.store.repos.rosterAgents.create({
          id: 'ag_ebusy_cancel',
          displayName: 'EBUSY Agent',
          adapterId: 'claude-code',
        });
        const plan = handle.store.repos.executionPlans.create({
          id: 'plan_ebusy_cancel_1',
          workspaceId: gitWs.id,
          plannerChannelId: chId,
          plannerAgentId: agent.id,
          title: 'Locked Worktree Plan',
          summary: 'Simulates persistent Windows EBUSY lock on cancel',
          status: 'running',
          integrationBranch: 'integration/plan_ebusy_cancel_1',
          integrationWorktreePath: path.join(
            handle.paths.integrationWorktreesDir,
            'plan_ebusy_cancel_1',
          ),
        });
        handle.store.repos.channels.update(chId, { activePlanId: plan.id });

        const origCleanup = bundle.worktreeManager.cleanupPlanWorktrees.bind(
          bundle.worktreeManager,
        );
        let cleanupAttempted = 0;
        bundle.worktreeManager.cleanupPlanWorktrees = async () => {
          cleanupAttempted += 1;
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        };

        try {
          const cancelRes = await m3Api<{ plan: { status: string } }>(
            handle,
            'POST',
            `/api/plans/${plan.id}/cancel`,
            { cleanupWorktrees: true },
          );
          assert.equal(cancelRes.status, 200);
          assert.equal(cancelRes.body.plan.status, 'cancelled');
          assert.equal(cleanupAttempted, 1);
        } finally {
          bundle.worktreeManager.cleanupPlanWorktrees = origCleanup;
        }

        const delGitWs = await m3Api<unknown>(handle, 'DELETE', `/api/workspaces/${gitWs.id}`);
        assert.equal(delGitWs.status, 200);

        // 2. Folder workspace deletion cleans up managed folder-snapshots on disk while preserving user folder
        const folderDir = path.join(iso.tmp, 'office-folder');
        fs.mkdirSync(folderDir, { recursive: true });
        const userDoc = path.join(folderDir, 'important.txt');
        fs.writeFileSync(userDoc, 'must never be deleted\n', 'utf8');

        const folderRes = await m3Api<unknown>(handle, 'POST', '/api/workspaces', {
          name: 'Office Folder',
          kind: 'folder',
          repoPath: folderDir,
        });
        assert.equal(folderRes.status, 201);
        const folderWs = WorkspaceResponseSchema.parse(folderRes.body).workspace;
        const folderSnaps = handle.store.repos.turnSnapshots
          .listByWorkspace(folderWs.id)
          .filter((s) => s.kind === 'folder_snapshot' && s.backupDir !== null);
        assert.ok(folderSnaps.length >= 1, 'Expected initial folder_snapshot backup on disk');
        const backupDirs = folderSnaps.map((s) => s.backupDir!);
        for (const dir of backupDirs) {
          assert.equal(fs.existsSync(dir), true);
        }

        const delFolderRes = await m3Api<unknown>(
          handle,
          'DELETE',
          `/api/workspaces/${folderWs.id}`,
        );
        assert.equal(delFolderRes.status, 200);
        for (const dir of backupDirs) {
          assert.equal(fs.existsSync(dir), false, `Expected folder snapshot removed: ${dir}`);
        }
        assert.equal(fs.existsSync(userDoc), true);
        assert.equal(fs.readFileSync(userDoc, 'utf8'), 'must never be deleted\n');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });
  },
);
