import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ChannelResponseSchema,
  DiffDecisionResponseSchema,
  DiffRevertResponseSchema,
  DiffUndoResponseSchema,
  type EventEnvelope,
  type Message,
  RestoreWorktreeSnapshotResponseSchema,
  RosterAgentResponseSchema,
  ScopedDiffResponseSchema,
  SilentGitInitResponseSchema,
  type Workspace,
  WorkspaceApplyResponseSchema,
  WorkspaceResponseSchema,
  WorkspaceWorktreesResponseSchema,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { ChannelsRepository, WorktreeSnapshotsRepository } from '../../adapters/sqlite/index.js';
import type { PrCommandInvocation } from '../../application/plans/worktree-types.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  cleanupDir,
  collectWsFrames,
  createTempGitRepo,
  listEvents,
  m3Api,
  makeIsolatedEnv,
  rawM3HttpRequest,
  type IsolatedEnv,
} from '@agent-delegate/test-kit';
import { createV4DiffRoutes } from './diff-routes.js';
import type { RunningDaemonHandle } from '../../composition/daemon-serve-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeCanonicalIsolatedEnv(prefix: string) {
  const raw = makeIsolatedEnv(prefix);
  const tmp = fs.realpathSync.native(raw.tmp);
  const home = fs.realpathSync.native(raw.home);
  const tmpDir = fs.realpathSync.native(path.join(tmp, 'tmp'));
  return {
    tmp,
    home,
    env: {
      ...raw.env,
      HOME: home,
      TMPDIR: tmpDir,
      TMP: tmpDir,
      TEMP: tmpDir,
      FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
    },
  };
}

interface ApiErrorBody {
  error: string;
  code: string;
}

describe('M3-C v4-diff-routes end-to-end suite', { timeout: 180_000 }, () => {
  it('enforces 401/403 auth, 400 validation, and 404 NOT_FOUND on all 8 diff/worktree endpoints', async () => {
    const iso = makeIsolatedEnv('ad-v4diff-auth-');
    const handle = await startM5Daemon(iso);
    try {
      assert.equal(typeof createV4DiffRoutes, 'function');

      const endpoints = [
        ['GET', '/api/workspaces/ws_1/diff'],
        ['POST', '/api/workspaces/ws_1/diff/decision'],
        ['POST', '/api/workspaces/ws_1/diff/revert'],
        ['POST', '/api/workspaces/ws_1/diff/undo'],
        ['POST', '/api/workspaces/ws_1/apply'],
        ['POST', '/api/workspaces/ws_1/git-init'],
        ['GET', '/api/workspaces/ws_1/worktrees'],
        ['POST', '/api/workspaces/ws_1/worktrees/wt_1/restore'],
      ] as const;

      for (const [method, p] of endpoints) {
        const res = await rawM3HttpRequest(handle, { method, path: p });
        assert.equal(res.status, 401, `${method} ${p} must return 401 without bearer token`);
      }

      const badHost = await rawM3HttpRequest(handle, {
        method: 'GET',
        path: '/api/workspaces/ws_1/worktrees',
        headers: { Authorization: `Bearer ${handle.daemonToken}`, Host: 'evil.example.com' },
      });
      assert.equal(badHost.status, 403);

      const badOrigin = await rawM3HttpRequest(handle, {
        method: 'POST',
        path: '/api/workspaces/ws_1/git-init',
        headers: {
          Authorization: `Bearer ${handle.daemonToken}`,
          Origin: 'https://evil.example.com',
        },
      });
      assert.equal(badOrigin.status, 403);

      const repoDir = createTempGitRepo(iso.tmp, 'auth-repo', 'main');
      const wsRes = await m3Api<{ workspace: Workspace }>(handle, 'POST', '/api/workspaces', {
        name: 'Auth WS',
        repoPath: repoDir,
      });
      assert.equal(wsRes.status, 201);
      const wsId = wsRes.body.workspace.id;

      const badScope = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        `/api/workspaces/${wsId}/diff?scope=invalid_scope`,
      );
      assert.equal(badScope.status, 400);
      assert.equal(badScope.body.code, 'INVALID_QUERY');

      const badStat = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        `/api/workspaces/${wsId}/diff?statOnly=maybe`,
      );
      assert.equal(badStat.status, 400);
      assert.equal(badStat.body.code, 'INVALID_QUERY');

      const badDecisionBody = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${wsId}/diff/decision`,
        { diffScope: 'working_tree', filePath: 'README.md', decision: 'reverted' },
      );
      assert.equal(badDecisionBody.status, 400);
      assert.equal(badDecisionBody.body.code, 'INVALID_BODY');

      const badApplyBody = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${wsId}/apply`,
        { mode: 'bogus_mode' },
      );
      assert.equal(badApplyBody.status, 400);
      assert.equal(badApplyBody.body.code, 'INVALID_BODY');

      const missingWsDiff = await m3Api<ApiErrorBody>(
        handle,
        'GET',
        '/api/workspaces/ws_missing/diff',
      );
      assert.equal(missingWsDiff.status, 404);
      assert.equal(missingWsDiff.body.code, 'WORKSPACE_NOT_FOUND');

      const missingWtRestore = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${wsId}/worktrees/wt_missing/restore`,
        {},
      );
      assert.equal(missingWtRestore.status, 404);
      assert.ok(
        missingWtRestore.body.code === 'NOT_FOUND' ||
          missingWtRestore.body.code === 'SNAPSHOT_NOT_FOUND',
      );
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('captures pre-turn Git snapshots (index untouched), emits 250ms debounced workspace.files_changed, supports role:/last_turn/working_tree diff + Keep/Revert/Undo + conflict/size/binary errors + merge/PR apply', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4diff-git-');
    let bundle: M5RuntimeBundle | undefined;
    const prInvocations: PrCommandInvocation[] = [];

    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
          prCommandRunner: async (invocation) => {
            prInvocations.push(invocation);
            if (invocation.command === 'git') {
              return { exitCode: 0, stdout: 'Everything up-to-date\n', stderr: '' };
            }
            return {
              exitCode: 0,
              stdout: 'https://github.com/example/repo/pull/77\n',
              stderr: '',
            };
          },
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      const repoDir = createTempGitRepo(iso.tmp, 'git-diff-repo', 'main');
      const bareRemote = path.join(iso.tmp, 'remote.git');
      execFileSync('git', ['init', '--bare', bareRemote], { stdio: 'ignore' });
      gitSync(repoDir, ['remote', 'add', 'origin', bareRemote]);

      // Seed multi-hunk file + .worktreeinclude
      const lines: string[] = [];
      for (let i = 1; i <= 30; i += 1) {
        lines.push(`line ${i}`);
      }
      fs.writeFileSync(path.join(repoDir, 'multi.txt'), `${lines.join('\n')}\n`, 'utf8');
      fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env.local\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, '.worktreeinclude'), '.env.local\n', 'utf8');
      gitSync(repoDir, ['add', 'multi.txt', '.gitignore', '.worktreeinclude']);
      gitSync(repoDir, ['commit', '-m', 'seed multi.txt']);
      gitSync(repoDir, ['push', '-u', 'origin', 'main']);

      // Untracked gitignored include file to confirm .worktreeinclude propagates into direct-channel worktrees
      fs.writeFileSync(path.join(repoDir, '.env.local'), 'LOCAL_PORT=4000\n', 'utf8');

      const ws = WorkspaceResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/workspaces', {
            name: 'Git Diff WS',
            repoPath: repoDir,
            worktreeInclude: ['.env.local'],
          })
        ).body,
      ).workspace;

      const agFs = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'Full Stack Spec',
            monogram: 'FS',
            adapterId: 'claude-code',
            canDelegate: false,
          })
        ).body,
      ).agent;

      const agQa = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'QA Spec',
            monogram: 'QA',
            adapterId: 'claude-code',
            canDelegate: false,
          })
        ).body,
      ).agent;

      // Direct channel with FS specialist (explicit worktree isolationMode since M1/M2 default is 'local')
      const chFs = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: '# Direct FS',
            isolationMode: 'worktree',
            plannerAgentId: null,
            defaultRoleId: agFs.id,
          })
        ).body,
      ).channel;

      // Collect WS events while running turn 1
      let resolveStopWs!: () => void;
      const stopWs = new Promise<void>((r) => {
        resolveStopWs = r;
      });
      const baseUrl = `http://${handle.address.host}:${handle.address.port}`;
      const wsPromise = collectWsFrames(baseUrl, handle.daemonToken, stopWs);

      // Run 1 (roleCode = FS): creates src/fs_feature.ts via fake-claude Write tool
      const msg1Res = await m3Api<{ message: Message; triggeredTurnLoop: boolean }>(
        handle,
        'POST',
        `/api/channels/${chFs.id}/messages`,
        { content: '[scenario:worktree-edit] [edit:src/fs_feature.ts] Create FS feature' },
      );
      assert.equal(msg1Res.status, 201);
      assert.equal(msg1Res.body.triggeredTurnLoop, true);

      let run1Id = '';
      await waitUntil(async () => {
        const evs = await listEvents(handle);
        const completed = evs.find(
          (e) => e.event_type === 'run.completed' && e.channel_id === chFs.id,
        );
        if (completed?.run_id) {
          run1Id = completed.run_id;
          return true;
        }
        return false;
      });
      await bundle.orchestrator.whenIdle();
      await new Promise((r) => setTimeout(r, 320));
      resolveStopWs();
      const wsFrames = await wsPromise;

      const filesChangedEvents = wsFrames.filter(
        (ev: EventEnvelope) => ev.event_type === 'workspace.files_changed',
      );
      assert.ok(
        filesChangedEvents.length >= 1,
        'Expected at least 1 workspace.files_changed WS event',
      );
      const fcPayload = filesChangedEvents[0]!.payload as {
        workspaceId: string;
        channelId: string | null;
        runId: string;
        paths: string[];
        sourceTool: string | null;
      };
      assert.equal(fcPayload.workspaceId, ws.id);
      assert.equal(fcPayload.channelId, chFs.id);
      assert.equal(fcPayload.runId, run1Id);
      assert.ok(fcPayload.paths.includes('src/fs_feature.ts'));
      assert.equal(fcPayload.sourceTool, 'Write');

      // Direct channel worktree exists, has Detached HEAD + .worktreeinclude + clean repo git index
      const wtRes1 = WorkspaceWorktreesResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/worktrees`)).body,
      );
      const wtFs = wtRes1.snapshots.find((w) => w.channelId === chFs.id);
      assert.ok(wtFs !== undefined, 'Expected direct channel worktree snapshot registered');
      assert.equal(fs.existsSync(path.join(wtFs.worktreePath, '.env.local')), true);
      assert.throws(() => gitSync(wtFs.worktreePath, ['symbolic-ref', '-q', 'HEAD']));
      // Pre-turn snapshot must NOT pollute repository git index
      assert.equal(gitSync(wtFs.worktreePath, ['diff', '--cached', '--name-only']), '');

      // Check role:FS and last_turn diffs
      const fsRoleDiff = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${ws.id}/diff?scope=role:FS&channelId=${encodeURIComponent(chFs.id)}`,
          )
        ).body,
      );
      assert.equal(fsRoleDiff.scope, 'role:FS');
      assert.ok(fsRoleDiff.files.some((f) => f.filePath === 'src/fs_feature.ts'));
      assert.ok(fsRoleDiff.availableRoleCodes.includes('FS'));
      assert.equal(fsRoleDiff.targetPath, wtFs.worktreePath);

      const lastTurn1 = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(chFs.id)}`,
          )
        ).body,
      );
      assert.ok(lastTurn1.files.some((f) => f.filePath === 'src/fs_feature.ts'));

      // Edit multi.txt across two separated hunks inside the worktree
      const modifiedMulti = [...lines];
      modifiedMulti[1] = 'line 2 EDITED BY FS';
      modifiedMulti[27] = 'line 28 EDITED BY FS';
      fs.writeFileSync(
        path.join(wtFs.worktreePath, 'multi.txt'),
        `${modifiedMulti.join('\n')}\n`,
        'utf8',
      );

      // Verify statOnly returns summary metadata without hunks
      const statOnlyDiff = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${ws.id}/diff?scope=working_tree&channelId=${encodeURIComponent(chFs.id)}&statOnly=1`,
          )
        ).body,
      );
      const multiStat = statOnlyDiff.files.find((f) => f.filePath === 'multi.txt');
      assert.ok(multiStat !== undefined);
      assert.equal(multiStat.hunks.length, 0);
      assert.ok(multiStat.additions >= 2);

      // Full diff has 2 distinct hunks on multi.txt
      const fullWtDiff = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${ws.id}/diff?scope=working_tree&channelId=${encodeURIComponent(chFs.id)}`,
          )
        ).body,
      );
      const multiFile = fullWtDiff.files.find((f) => f.filePath === 'multi.txt');
      assert.ok(multiFile !== undefined);
      assert.equal(multiFile.hunks.length, 2);
      const hunk0Key = multiFile.hunks[0]!.hunkKey;
      const hunk1Key = multiFile.hunks[1]!.hunkKey;

      // Decision Keep + null unmark
      const keepRes = DiffDecisionResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/decision`, {
            diffScope: 'working_tree',
            channelId: chFs.id,
            filePath: 'multi.txt',
            hunkKey: hunk0Key,
            decision: 'kept',
          })
        ).body,
      );
      assert.equal(keepRes.cleared, false);
      assert.equal(keepRes.mark?.decision, 'kept');
      assert.equal(keepRes.mark?.hunkKey, hunk0Key);

      const unmarkRes = DiffDecisionResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/decision`, {
            diffScope: 'working_tree',
            channelId: chFs.id,
            filePath: 'multi.txt',
            hunkKey: hunk0Key,
            decision: null,
          })
        ).body,
      );
      assert.equal(unmarkRes.cleared, true);
      assert.equal(unmarkRes.mark, null);

      // Revert single hunk (hunk0) -> verify hunk1 intact on disk, hunk0 reverted
      const hunkRevertRes = DiffRevertResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/revert`, {
            diffScope: 'working_tree',
            channelId: chFs.id,
            filePath: 'multi.txt',
            hunkKey: hunk0Key,
          })
        ).body,
      );
      assert.equal(hunkRevertRes.mark.decision, 'reverted');
      assert.ok(hunkRevertRes.revertedPaths.includes('multi.txt'));
      const afterHunk0Revert = fs.readFileSync(path.join(wtFs.worktreePath, 'multi.txt'), 'utf8');
      assert.equal(afterHunk0Revert.includes('line 2 EDITED BY FS'), false);
      assert.equal(afterHunk0Revert.includes('line 28 EDITED BY FS'), true);

      // Missing hunk key -> 404 HUNK_NOT_FOUND
      const missingHunk = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/diff/revert`,
        {
          diffScope: 'working_tree',
          channelId: chFs.id,
          filePath: 'multi.txt',
          hunkKey: 'nonexistent-hunk-key',
        },
      );
      assert.equal(missingHunk.status, 404);
      assert.equal(missingHunk.body.code, 'HUNK_NOT_FOUND');

      // Undo hunk0 revert -> restores line 2 EDITED BY FS
      const hunkUndoRes = DiffUndoResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/undo`, {
            diffScope: 'working_tree',
            channelId: chFs.id,
            filePath: 'multi.txt',
            hunkKey: hunk0Key,
          })
        ).body,
      );
      assert.ok(hunkUndoRes.restoredPaths.includes('multi.txt'));
      assert.equal(
        fs
          .readFileSync(path.join(wtFs.worktreePath, 'multi.txt'), 'utf8')
          .includes('line 2 EDITED BY FS'),
        true,
      );

      // File-level revert -> blocks hunk-level decision/revert with 409 FILE_ALREADY_REVERTED
      const fileRevertRes = DiffRevertResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/revert`, {
            diffScope: 'working_tree',
            channelId: chFs.id,
            filePath: 'multi.txt',
          })
        ).body,
      );
      assert.ok(fileRevertRes.revertedPaths.includes('multi.txt'));
      assert.equal(
        fs.readFileSync(path.join(wtFs.worktreePath, 'multi.txt'), 'utf8').includes('EDITED BY FS'),
        false,
      );

      const blockedHunkDecision = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/diff/decision`,
        {
          diffScope: 'working_tree',
          channelId: chFs.id,
          filePath: 'multi.txt',
          hunkKey: hunk1Key,
          decision: 'kept',
        },
      );
      assert.equal(blockedHunkDecision.status, 409);
      assert.equal(blockedHunkDecision.body.code, 'FILE_ALREADY_REVERTED');

      // Undo file-level revert
      const fileUndoRes = DiffUndoResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/undo`, {
            diffScope: 'working_tree',
            channelId: chFs.id,
            filePath: 'multi.txt',
          })
        ).body,
      );
      assert.ok(fileUndoRes.restoredPaths.includes('multi.txt'));
      assert.equal(
        fs
          .readFileSync(path.join(wtFs.worktreePath, 'multi.txt'), 'utf8')
          .includes('line 28 EDITED BY FS'),
        true,
      );

      // Conflict guards: revert hunk0 -> modify line 2 externally -> UNDO_CONFLICT (409)
      const multiRevert2 = DiffRevertResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/revert`, {
            diffScope: 'working_tree',
            channelId: chFs.id,
            filePath: 'multi.txt',
            hunkKey: hunk0Key,
          })
        ).body,
      );
      assert.ok(multiRevert2.revertedPaths.includes('multi.txt'));
      const conflictEdit = [...lines];
      conflictEdit[1] = 'EXTERNALLY MODIFIED CONFLICT';
      fs.writeFileSync(
        path.join(wtFs.worktreePath, 'multi.txt'),
        `${conflictEdit.join('\n')}\n`,
        'utf8',
      );

      const undoConflictRes = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/diff/undo`,
        {
          diffScope: 'working_tree',
          channelId: chFs.id,
          filePath: 'multi.txt',
          hunkKey: hunk0Key,
        },
      );
      assert.equal(undoConflictRes.status, 409);
      assert.equal(undoConflictRes.body.code, 'UNDO_CONFLICT');

      // Binary & >2MiB hunk revert errors -> 400
      fs.writeFileSync(
        path.join(wtFs.worktreePath, 'blob.bin'),
        Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]),
      );
      const binaryErr = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/diff/revert`,
        {
          diffScope: 'working_tree',
          channelId: chFs.id,
          filePath: 'blob.bin',
          hunkKey: 'any-hunk',
        },
      );
      assert.equal(binaryErr.status, 400);
      assert.equal(binaryErr.body.code, 'BINARY_FILE_UNSUPPORTED');

      fs.writeFileSync(
        path.join(wtFs.worktreePath, 'huge.txt'),
        'a'.repeat(2 * 1024 * 1024 + 64),
        'utf8',
      );
      const tooLargeErr = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/diff/revert`,
        {
          diffScope: 'working_tree',
          channelId: chFs.id,
          filePath: 'huge.txt',
          hunkKey: 'any-hunk',
        },
      );
      assert.equal(tooLargeErr.status, 400);
      assert.equal(tooLargeErr.body.code, 'TOO_LARGE_UNSUPPORTED');

      // Clean up test fixtures in worktree before applying
      fs.unlinkSync(path.join(wtFs.worktreePath, 'blob.bin'));
      fs.unlinkSync(path.join(wtFs.worktreePath, 'huge.txt'));

      // Run 2 on a second direct channel with QA specialist -> check role:QA isolation & apply squash/create_pr
      const chQa = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: '# Direct QA',
            isolationMode: 'worktree',
            plannerAgentId: null,
            defaultRoleId: agQa.id,
          })
        ).body,
      ).channel;

      const msg2Res = await m3Api<{ triggeredTurnLoop: boolean }>(
        handle,
        'POST',
        `/api/channels/${chQa.id}/messages`,
        { content: '[scenario:worktree-edit] [edit:src/qa_test.ts] Add QA file' },
      );
      assert.equal(msg2Res.status, 201);
      assert.equal(msg2Res.body.triggeredTurnLoop, true);
      await waitUntil(async () => {
        const evs = await listEvents(handle);
        return evs.some((e) => e.event_type === 'run.completed' && e.channel_id === chQa.id);
      });
      await bundle.orchestrator.whenIdle();

      const qaRoleDiff = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${ws.id}/diff?scope=role:QA&channelId=${encodeURIComponent(chQa.id)}`,
          )
        ).body,
      );
      assert.ok(qaRoleDiff.files.some((f) => f.filePath === 'src/qa_test.ts'));
      assert.equal(
        qaRoleDiff.files.some((f) => f.filePath === 'src/fs_feature.ts'),
        false,
      );

      // Apply chFs with create_pr (mocked deterministic git/gh runner)
      const applyPrRes = WorkspaceApplyResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/apply`, {
            mode: 'create_pr',
            channelId: chFs.id,
            prTitle: 'FS Direct Channel PR',
            baseBranch: 'main',
            cleanupWorktrees: false,
          })
        ).body,
      );
      assert.equal(applyPrRes.applied, true);
      assert.equal(applyPrRes.mode, 'create_pr');
      assert.equal(applyPrRes.prUrl, 'https://github.com/example/repo/pull/77');
      assert.equal(
        prInvocations.some((inv) => inv.command === 'gh'),
        true,
      );

      // Apply chQa with squash + cleanupWorktrees: true -> advances main & marks snapshot merged
      const applySquashRes = WorkspaceApplyResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/apply`, {
            mode: 'squash',
            channelId: chQa.id,
            commitMessage: 'feat: QA tests',
            cleanupWorktrees: true,
          })
        ).body,
      );
      assert.equal(applySquashRes.applied, true);
      assert.equal(applySquashRes.mode, 'squash');
      assert.ok(
        typeof applySquashRes.mergedCommit === 'string' && applySquashRes.mergedCommit.length > 0,
      );
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'qa_test.ts')), true);

      const wtAfterMerge = WorkspaceWorktreesResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/worktrees`)).body,
      );
      const wtQaAfter = wtAfterMerge.snapshots.find((w) => w.channelId === chQa.id);
      assert.ok(wtQaAfter !== undefined);
      assert.equal(wtQaAfter.state, 'merged');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('supports non-Git folder workspace baseline/diff/revert/undo/archive_folder, silent-git-init upgrade, 409 active run & 503 GIT_NOT_INSTALLED', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4diff-folder-');
    let failGitNotInstalled = false;
    let bundle: M5RuntimeBundle | undefined;

    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
          silentGitInitRunner: async (opts) => {
            if (failGitNotInstalled) {
              throw new WorktreeManagerError(
                503,
                'GIT_NOT_INSTALLED',
                'Git binary not found in PATH',
              );
            }
            const branch = opts.defaultBranch ?? 'main';
            execFileSync('git', ['init', '-b', branch], { cwd: opts.dirPath, stdio: 'ignore' });
            execFileSync('git', ['config', 'user.email', 'test@example.com'], {
              cwd: opts.dirPath,
              stdio: 'ignore',
            });
            execFileSync('git', ['config', 'user.name', 'Test User'], {
              cwd: opts.dirPath,
              stdio: 'ignore',
            });
            execFileSync('git', ['add', '-A'], { cwd: opts.dirPath, stdio: 'ignore' });
            execFileSync('git', ['commit', '-m', opts.initialCommitMessage ?? 'Initial commit'], {
              cwd: opts.dirPath,
              stdio: 'ignore',
            });
            const initialCommit = gitSync(opts.dirPath, ['rev-parse', 'HEAD']);
            const gitTopLevel = fs.realpathSync.native(opts.dirPath);
            return { gitTopLevel, defaultBranch: branch, initialCommit };
          },
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      const folderDir = path.join(iso.tmp, 'plain-folder');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'notes.txt'), 'line 1\nline 2\n', 'utf8');

      // Creating folder workspace captures initial FolderSnapshotService baseline automatically
      const ws = WorkspaceResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/workspaces', {
            name: 'Plain Folder WS',
            kind: 'folder',
            repoPath: folderDir,
          })
        ).body,
      ).workspace;
      assert.equal(ws.kind, 'folder');

      const agSpec = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'Folder Editor',
            monogram: 'FE',
            adapterId: 'claude-code',
            canDelegate: false,
          })
        ).body,
      ).agent;

      const ch = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'planner',
            title: '# Folder Direct',
            plannerAgentId: null,
            defaultRoleId: agSpec.id,
          })
        ).body,
      ).channel;

      // Run 1: writable turn creates folder_added.txt -> captured by TurnSnapshotService/FolderSnapshotService
      const msg1 = await m3Api<{ triggeredTurnLoop: boolean }>(
        handle,
        'POST',
        `/api/channels/${ch.id}/messages`,
        { content: '[scenario:worktree-edit] [edit:folder_added.txt] Add folder file' },
      );
      assert.equal(msg1.status, 201);
      assert.equal(msg1.body.triggeredTurnLoop, true);
      await waitUntil(async () => {
        const evs = await listEvents(handle);
        return evs.some((e) => e.event_type === 'run.completed' && e.channel_id === ch.id);
      });
      await bundle.orchestrator.whenIdle();

      // Modify notes.txt as well
      fs.writeFileSync(
        path.join(folderDir, 'notes.txt'),
        'line 1\nline 2 changed\nline 3\n',
        'utf8',
      );

      const folderDiff = ScopedDiffResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/diff?scope=working_tree`)).body,
      );
      assert.ok(folderDiff.files.some((f) => f.filePath === 'notes.txt'));
      assert.ok(folderDiff.files.some((f) => f.filePath === 'folder_added.txt'));

      const folderLastTurn = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(ch.id)}`,
          )
        ).body,
      );
      assert.ok(folderLastTurn.files.some((f) => f.filePath === 'folder_added.txt'));

      // Revert notes.txt on non-Git folder + Undo
      const revFolder = DiffRevertResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/revert`, {
            diffScope: 'working_tree',
            filePath: 'notes.txt',
          })
        ).body,
      );
      assert.ok(revFolder.revertedPaths.includes('notes.txt'));
      assert.equal(fs.readFileSync(path.join(folderDir, 'notes.txt'), 'utf8'), 'line 1\nline 2\n');

      const undoFolder = DiffUndoResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/diff/undo`, {
            diffScope: 'working_tree',
            filePath: 'notes.txt',
          })
        ).body,
      );
      assert.ok(undoFolder.restoredPaths.includes('notes.txt'));
      assert.equal(
        fs.readFileSync(path.join(folderDir, 'notes.txt'), 'utf8'),
        'line 1\nline 2 changed\nline 3\n',
      );

      // Apply archive_folder -> establishes fresh clean baseline
      const archiveRes = WorkspaceApplyResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/apply`, {
            mode: 'archive_folder',
          })
        ).body,
      );
      assert.equal(archiveRes.applied, true);
      assert.equal(archiveRes.mode, 'archive_folder');

      const cleanFolderDiff = ScopedDiffResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/diff?scope=working_tree`)).body,
      );
      assert.equal(cleanFolderDiff.files.length, 0);

      // Active run guard -> 409 ACTIVE_RUN_IN_PROGRESS on /git-init and /apply
      const hangMsg = await m3Api<{ triggeredTurnLoop: boolean }>(
        handle,
        'POST',
        `/api/channels/${ch.id}/messages`,
        { content: '[scenario:hang] hold run open' },
      );
      assert.equal(hangMsg.status, 201);
      assert.equal(hangMsg.body.triggeredTurnLoop, true);
      let hangRunId = '';
      await waitUntil(() => {
        const active = bundle!.runs.getActiveRunsForChannel(ch.id, { includeSubtasks: false });
        const running = active.find((r) => r.status === 'running');
        if (running) {
          hangRunId = running.runId;
          return true;
        }
        return false;
      });

      const activeGitInitErr = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/git-init`,
        {},
      );
      assert.equal(activeGitInitErr.status, 409);
      assert.equal(activeGitInitErr.body.code, 'ACTIVE_RUN_IN_PROGRESS');

      const activeApplyErr = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/apply`,
        { mode: 'archive_folder' },
      );
      assert.equal(activeApplyErr.status, 409);
      assert.equal(activeApplyErr.body.code, 'ACTIVE_RUN_IN_PROGRESS');

      await m3Api(handle, 'POST', `/api/driver-runs/${hangRunId}/abort`, {});
      await waitUntil(async () => {
        const res = await m3Api<{ status: string }>(handle, 'GET', `/api/driver-runs/${hangRunId}`);
        return res.body.status !== 'running' && res.body.status !== 'queued';
      });
      await bundle.orchestrator.whenIdle();

      // 503 GIT_NOT_INSTALLED error mapping check
      failGitNotInstalled = true;
      const noGitErr = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/git-init`,
        {},
      );
      assert.equal(noGitErr.status, 503);
      assert.equal(noGitErr.body.code, 'GIT_NOT_INSTALLED');
      failGitNotInstalled = false;

      // Real silent-git-init upgrade -> kind becomes 'git', preserves existing files & emits initialCommit
      const gitInitRes = SilentGitInitResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/git-init`, {
            defaultBranch: 'main',
            initialCommitMessage: 'Initialize repo from folder',
          })
        ).body,
      );
      assert.equal(gitInitRes.workspace.kind, 'git');
      assert.equal(gitInitRes.workspace.defaultBranch, 'main');
      assert.ok(gitInitRes.initialCommit.length >= 7);

      // Re-running git-init on git workspace -> 409 ALREADY_GIT_REPO
      const alreadyGitErr = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${ws.id}/git-init`,
        {},
      );
      assert.equal(alreadyGitErr.status, 409);
      assert.equal(alreadyGitErr.body.code, 'ALREADY_GIT_REPO');

      // Local Git workspace edit + commit_local apply
      fs.writeFileSync(path.join(folderDir, 'local_edit.txt'), 'committed locally\n', 'utf8');
      const localApplyRes = WorkspaceApplyResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/apply`, {
            mode: 'commit_local',
            commitMessage: 'chore: commit local edit',
          })
        ).body,
      );
      assert.equal(localApplyRes.applied, true);
      assert.equal(localApplyRes.mode, 'commit_local');
      assert.ok(
        typeof localApplyRes.mergedCommit === 'string' && localApplyRes.mergedCommit.length > 0,
      );
      assert.equal(gitSync(folderDir, ['status', '--porcelain']), '');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('enforces 15-slot LRU rolling worktree retention (evicting to refs/delegate/snapshots/* while protecting pinned/running) and supports /worktrees/:snapId/restore + ?snapshotId diff', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4diff-lru-');
    let bundle: M5RuntimeBundle | undefined;

    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      const repoDir = createTempGitRepo(iso.tmp, 'lru-repo', 'main');
      const baseCommit = gitSync(repoDir, ['rev-parse', 'HEAD']);
      const ws = WorkspaceResponseSchema.parse(
        (await m3Api(handle, 'POST', '/api/workspaces', { name: 'LRU WS', repoPath: repoDir }))
          .body,
      ).workspace;

      const ag = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'LRU Agent',
            monogram: 'LA',
            adapterId: 'claude-code',
            canDelegate: false,
          })
        ).body,
      ).agent;

      const channelsRepo = new ChannelsRepository(handle.store);
      const worktreeSnapshotsRepo = new WorktreeSnapshotsRepository(handle.store);
      const worktreeRoot = path.join(iso.tmp, 'lru-worktrees');
      const registeredIds: string[] = [];

      // Create 16 channels & real Detached-HEAD worktrees; pin channel 0 so slot 1 is LRU victim
      for (let i = 0; i < 16; i += 1) {
        const ch = ChannelResponseSchema.parse(
          (
            await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
              type: 'planner',
              title: `# LRU ${i}`,
              plannerAgentId: null,
              defaultRoleId: ag.id,
            })
          ).body,
        ).channel;

        if (i === 0) {
          channelsRepo.update(ch.id, { pinned: true });
        }

        const wtPath = path.join(worktreeRoot, `wt_${i}`);
        fs.mkdirSync(wtPath, { recursive: true });
        gitSync(repoDir, ['worktree', 'add', '--detach', wtPath, baseCommit]);
        fs.writeFileSync(path.join(wtPath, `file_${i}.txt`), `snapshot content ${i}\n`, 'utf8');

        const snap = bundle.worktreeSnapshots.registerOrTouchWorktreeSnapshot({
          workspaceId: ws.id,
          channelId: ch.id,
          worktreePath: wtPath,
          baseCommit,
          headCommit: baseCommit,
          state: 'active',
        });
        worktreeSnapshotsRepo.update(snap.id, {
          lastUsedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        });
        registeredIds.push(snap.id);

        await bundle.worktreeSnapshots.enforceRollingRetentionLimit(ws.id, 15, {
          repoPath: repoDir,
          protectedSnapshotIds: new Set([snap.id]),
        });
      }

      const listRes = WorkspaceWorktreesResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/worktrees`)).body,
      );
      const activeSnaps = listRes.snapshots.filter((w) => w.state === 'active');
      const archivedSnaps = listRes.snapshots.filter((w) => w.state === 'pruned');
      assert.equal(activeSnaps.length, 15);
      assert.equal(archivedSnaps.length, 1);
      // Pinned slot 0 stays active; slot 1 (oldest unpinned) was evicted
      assert.equal(archivedSnaps[0]!.id, registeredIds[1]);
      assert.ok(archivedSnaps[0]!.snapshotRef?.startsWith('refs/delegate/snapshots/'));
      assert.equal(fs.existsSync(archivedSnaps[0]!.worktreePath), false);

      // Archived snapshot can still be inspected via GET /api/workspaces/:id/diff?snapshotId=...
      const archivedDiff = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${ws.id}/diff?scope=working_tree&snapshotId=${encodeURIComponent(archivedSnaps[0]!.id)}`,
          )
        ).body,
      );
      assert.equal(archivedDiff.snapshotId, archivedSnaps[0]!.id);
      assert.ok(archivedDiff.files.some((f) => f.filePath === 'file_1.txt'));

      // Restore archived snapshot back onto disk -> Detached HEAD + file_1.txt intact
      const restoreRes = RestoreWorktreeSnapshotResponseSchema.parse(
        (
          await m3Api(
            handle,
            'POST',
            `/api/workspaces/${ws.id}/worktrees/${archivedSnaps[0]!.id}/restore`,
            {},
          )
        ).body,
      );
      assert.equal(restoreRes.snapshot.state, 'active');
      assert.equal(fs.existsSync(path.join(restoreRes.snapshot.worktreePath, 'file_1.txt')), true);
      assert.throws(() =>
        gitSync(restoreRes.snapshot.worktreePath, ['symbolic-ref', '-q', 'HEAD']),
      );
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('AD-14, AD-03 & AD-05 HTTP E2E: enforces 409 REVERT_CONFLICT on stale expectedSha, diffs/reverts folder EOL/EOF, and isolates local git & folder turns from unrelated.txt & sibling channels', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4diff-m2-remediation-');
    let bundle: M5RuntimeBundle | undefined;

    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });

    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);

      // 1. AD-14 + AD-05 (F02 local Git)
      const repoDir = createTempGitRepo(iso.tmp, 'local-git-repo', 'main');
      fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'line 1\nline 2\nline 3\n', 'utf8');
      gitSync(repoDir, ['add', 'shared.txt']);
      gitSync(repoDir, ['commit', '-m', 'seed shared.txt']);

      const wsGit = WorkspaceResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/workspaces', {
            name: 'Local Git WS',
            repoPath: repoDir,
          })
        ).body,
      ).workspace;

      const agAA = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'Agent AA',
            monogram: 'AA',
            adapterId: 'claude-code',
            canDelegate: false,
          })
        ).body,
      ).agent;
      const agBB = RosterAgentResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/roster-agents', {
            displayName: 'Agent BB',
            monogram: 'BB',
            adapterId: 'claude-code',
            canDelegate: false,
          })
        ).body,
      ).agent;

      const chA = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${wsGit.id}/channels`, {
            type: 'planner',
            title: '# Local A',
            plannerAgentId: null,
            defaultRoleId: agAA.id,
            isolationMode: 'local',
          })
        ).body,
      ).channel;
      const chB = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${wsGit.id}/channels`, {
            type: 'planner',
            title: '# Local B',
            plannerAgentId: null,
            defaultRoleId: agBB.id,
            isolationMode: 'local',
          })
        ).body,
      ).channel;

      // Turn 1 in Ch A edits a.txt
      await m3Api(handle, 'POST', `/api/channels/${chA.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:a.txt] write A',
      });
      await waitUntil(async () => {
        const evs = await listEvents(handle);
        return evs.some((e) => e.event_type === 'run.completed' && e.channel_id === chA.id);
      });
      await bundle.orchestrator.whenIdle();

      // Turn 2 in Ch B edits b.txt
      await m3Api(handle, 'POST', `/api/channels/${chB.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:b.txt] write B',
      });
      await waitUntil(async () => {
        const evs = await listEvents(handle);
        return evs.some((e) => e.event_type === 'run.completed' && e.channel_id === chB.id);
      });
      await bundle.orchestrator.whenIdle();

      // Manual edit creates unrelated.txt & edits shared.txt
      fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'manual unrelated\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'line 1\nline 2 edited\nline 3\n', 'utf8');

      // Ch A last_turn & role:AA contain ONLY a.txt; Ch B last_turn & role:BB contain ONLY b.txt
      const chALast = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${wsGit.id}/diff?scope=last_turn&channelId=${encodeURIComponent(chA.id)}`,
          )
        ).body,
      );
      assert.deepEqual(
        chALast.files.map((f) => f.filePath),
        ['a.txt'],
      );
      const chARole = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${wsGit.id}/diff?scope=role:AA&channelId=${encodeURIComponent(chA.id)}`,
          )
        ).body,
      );
      assert.deepEqual(
        chARole.files.map((f) => f.filePath),
        ['a.txt'],
      );

      const chBLast = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${wsGit.id}/diff?scope=last_turn&channelId=${encodeURIComponent(chB.id)}`,
          )
        ).body,
      );
      assert.deepEqual(
        chBLast.files.map((f) => f.filePath),
        ['b.txt'],
      );
      const chBRole = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${wsGit.id}/diff?scope=role:BB&channelId=${encodeURIComponent(chB.id)}`,
          )
        ).body,
      );
      assert.deepEqual(
        chBRole.files.map((f) => f.filePath),
        ['b.txt'],
      );

      // AD-14 HTTP 409 REVERT_CONFLICT on stale expectedSha (both whole-file and hunk revert)
      const wtDiff = ScopedDiffResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/workspaces/${wsGit.id}/diff?scope=working_tree`)).body,
      );
      const sharedEntry = wtDiff.files.find((f) => f.filePath === 'shared.txt')!;
      assert.ok(typeof sharedEntry.diskSha256 === 'string' && sharedEntry.diskSha256.length === 64);
      const staleSha = sharedEntry.diskSha256!;
      const staleHunkKey = sharedEntry.hunks[0]!.hunkKey;

      const externalText = 'line 1\nEXTERNAL-UNTOUCHED-MARKER\nline 3\n';
      fs.writeFileSync(path.join(repoDir, 'shared.txt'), externalText, 'utf8');

      const wholeConflict = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${wsGit.id}/diff/revert`,
        {
          diffScope: 'working_tree',
          filePath: 'shared.txt',
          expectedSha: staleSha,
        },
      );
      assert.equal(wholeConflict.status, 409);
      assert.equal(wholeConflict.body.code, 'REVERT_CONFLICT');
      assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), externalText);

      const hunkConflict = await m3Api<ApiErrorBody>(
        handle,
        'POST',
        `/api/workspaces/${wsGit.id}/diff/revert`,
        {
          diffScope: 'working_tree',
          filePath: 'shared.txt',
          hunkKey: staleHunkKey,
          expectedSha: staleSha,
        },
      );
      assert.equal(hunkConflict.status, 409);
      assert.equal(hunkConflict.body.code, 'REVERT_CONFLICT');
      assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), externalText);

      // 2. AD-03 (F09) + AD-05 (F07) Folder Workspace
      const officeDir = path.join(iso.tmp, 'office-ad03-ad05');
      fs.mkdirSync(officeDir, { recursive: true });
      fs.writeFileSync(path.join(officeDir, 'eol.dat'), 'alpha\nbeta\n', 'utf8');
      fs.writeFileSync(path.join(officeDir, 'tail.dat'), 'gamma\ndelta\n', 'utf8');

      const wsOffice = WorkspaceResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/workspaces', {
            name: 'Office WS',
            kind: 'folder',
            repoPath: officeDir,
          })
        ).body,
      ).workspace;
      const chOffice = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${wsOffice.id}/channels`, {
            type: 'planner',
            title: '# Office Room',
            plannerAgentId: null,
            defaultRoleId: agAA.id,
          })
        ).body,
      ).channel;

      await m3Api(handle, 'POST', `/api/channels/${chOffice.id}/messages`, {
        content: '[scenario:worktree-edit] [edit:office_turn.txt] office edit',
      });
      await waitUntil(async () => {
        const evs = await listEvents(handle);
        return evs.some((e) => e.event_type === 'run.completed' && e.channel_id === chOffice.id);
      });
      await bundle.orchestrator.whenIdle();

      // Manual EOL/EOF edits + unrelated.txt on disk after turn
      fs.writeFileSync(path.join(officeDir, 'eol.dat'), 'alpha\r\nbeta\r\n', 'utf8');
      fs.writeFileSync(path.join(officeDir, 'tail.dat'), 'gamma\ndelta', 'utf8');
      fs.writeFileSync(path.join(officeDir, 'unrelated.txt'), 'manual office\n', 'utf8');

      const officeLastTurn = ScopedDiffResponseSchema.parse(
        (
          await m3Api(
            handle,
            'GET',
            `/api/workspaces/${wsOffice.id}/diff?scope=last_turn&channelId=${encodeURIComponent(chOffice.id)}`,
          )
        ).body,
      );
      assert.deepEqual(
        officeLastTurn.files.map((f) => f.filePath),
        ['office_turn.txt'],
      );

      const officeWt = ScopedDiffResponseSchema.parse(
        (await m3Api(handle, 'GET', `/api/workspaces/${wsOffice.id}/diff?scope=working_tree`)).body,
      );
      const eolFile = officeWt.files.find((f) => f.filePath === 'eol.dat')!;
      assert.equal(eolFile.eolChanged, true);
      assert.equal(eolFile.hunks.length, 1);
      const tailFile = officeWt.files.find((f) => f.filePath === 'tail.dat')!;
      assert.equal(tailFile.trailingNewlineChanged, true);
      assert.equal(tailFile.hunks.length, 1);

      // Hunk-level revert & undo via HTTP on eol.dat
      const revEol = await m3Api(handle, 'POST', `/api/workspaces/${wsOffice.id}/diff/revert`, {
        diffScope: 'working_tree',
        filePath: 'eol.dat',
        hunkKey: eolFile.hunks[0]!.hunkKey,
        expectedSha: eolFile.diskSha256!,
      });
      assert.equal(revEol.status, 200);
      assert.equal(fs.readFileSync(path.join(officeDir, 'eol.dat'), 'utf8'), 'alpha\nbeta\n');

      const undoEol = await m3Api(handle, 'POST', `/api/workspaces/${wsOffice.id}/diff/undo`, {
        diffScope: 'working_tree',
        filePath: 'eol.dat',
        hunkKey: eolFile.hunks[0]!.hunkKey,
      });
      assert.equal(undoEol.status, 200);
      assert.equal(fs.readFileSync(path.join(officeDir, 'eol.dat'), 'utf8'), 'alpha\r\nbeta\r\n');
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('serves GET /api/workspaces/:id/diff with runId query parameter for committed turns and unknown runId', async () => {
    const iso = makeCanonicalIsolatedEnv('ad-v4diff-runid-http-');
    let bundle: M5RuntimeBundle | undefined;

    const handle = await startDaemonRuntime({
      stateDir: path.join(iso.tmp, 'state'),
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({
          env: iso.env,
          userHomeDir: iso.home,
          wakeupDebounceMs: 10,
        })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });
    try {
      assert.ok(bundle !== undefined);
      await bundle.presets.waitForStartup(5000);
      const repoDir = createTempGitRepo(iso.tmp, 'repo-runid-http', 'main');
      fs.mkdirSync(path.join(repoDir, 'scripts', 'bot'), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'scripts', 'bot', 'handle.ts'),
        'export const v = 1;\n',
        'utf8',
      );
      gitSync(repoDir, ['add', '-A']);
      gitSync(repoDir, ['commit', '-m', 'add handle']);

      const ws = WorkspaceResponseSchema.parse(
        (
          await m3Api(handle, 'POST', '/api/workspaces', {
            name: 'HTTP RunId WS',
            kind: 'git',
            repoPath: repoDir,
          })
        ).body,
      ).workspace;
      const ch = ChannelResponseSchema.parse(
        (
          await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
            type: 'group',
            title: 'HTTP Review Room',
            plannerAgentId: null,
          })
        ).body,
      ).channel;

      fs.writeFileSync(path.join(repoDir, 'cleanup.ts'), 'export const c = 1;\n', 'utf8');

      await bundle.turnSnapshots.captureGitSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'BE',
        driverRunId: 'run_http_1',
        targetDir: repoDir,
      });
      fs.writeFileSync(
        path.join(repoDir, 'scripts', 'bot', 'handle.ts'),
        'export const v = 2;\n',
        'utf8',
      );
      gitSync(repoDir, ['add', 'scripts/bot/handle.ts']);
      gitSync(repoDir, ['commit', '-m', 'commit handle update']);
      await bundle.turnSnapshots.captureGitPostTurnSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'BE',
        driverRunId: 'run_http_1',
        targetDir: repoDir,
        changedFiles: ['scripts/bot/handle.ts'],
      });

      await bundle.turnSnapshots.captureGitSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'FE',
        driverRunId: 'run_http_2',
        targetDir: repoDir,
      });
      fs.writeFileSync(path.join(repoDir, 'after.ts'), 'export const after = 1;\n', 'utf8');
      await bundle.turnSnapshots.captureGitPostTurnSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'FE',
        driverRunId: 'run_http_2',
        targetDir: repoDir,
        changedFiles: ['after.ts'],
      });

      const run1Res = await m3Api(
        handle,
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(ch.id)}&runId=run_http_1`,
      );
      assert.equal(run1Res.status, 200);
      const run1Diff = ScopedDiffResponseSchema.parse(run1Res.body);
      assert.equal(run1Diff.canApply, false);
      assert.deepEqual(
        run1Diff.files.map((f) => f.filePath),
        ['scripts/bot/handle.ts'],
      );
      assert.equal(run1Diff.files[0]!.additions, 1);
      assert.equal(run1Diff.files[0]!.deletions, 1);

      const unknownRes = await m3Api(
        handle,
        'GET',
        `/api/workspaces/${ws.id}/diff?scope=last_turn&channelId=${encodeURIComponent(ch.id)}&runId=run_unknown`,
      );
      assert.equal(unknownRes.status, 200);
      const unknownDiff = ScopedDiffResponseSchema.parse(unknownRes.body);
      assert.equal(unknownDiff.canApply, false);
      assert.deepEqual(unknownDiff.files, []);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
