import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ChannelResponseSchema,
  DeleteChannelResponseSchema,
  DiscardChannelWorktreeResponseSchema,
  RosterAgentResponseSchema,
  ScopedDiffResponseSchema,
  WorkspaceApplyResponseSchema,
  WorkspaceResponseSchema,
  WorkspaceWorktreesResponseSchema,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import {
  cleanupDir,
  createTempGitRepo,
  listEvents,
  m3Api,
  makeIsolatedEnv,
} from '@agent-delegate/test-kit';

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe(
  'M2 Worktree Channel Lifecycle: Creation, Unified readOnly:false + delegate_subtask, Discard, Merge & Delete Cleanup',
  { timeout: 120_000 },
  () => {
    it('creates direct_<chId> worktree on channel create, shares it across main agent + delegate_subtask, supports discard & merge_commit, and cleans up on DELETE /api/channels/:id', async () => {
      const iso = makeIsolatedEnv('ad-m2-wt-lifecycle-');
      const scenarioFile = path.join(iso.tmp, 'scenario.json');
      fs.writeFileSync(scenarioFile, '{}', 'utf8');
      const e2eEnv: NodeJS.ProcessEnv = {
        ...iso.env,
        FAKE_CLI_SCENARIO_FILE: scenarioFile,
      };

      let bundle: M5RuntimeBundle | undefined;
      const handle = await startDaemonRuntime({
        stateDir: path.join(iso.tmp, 'state'),
        host: '127.0.0.1',
        port: 0,
        env: e2eEnv,
        configureServer: (ctx) => {
          const configured = m5ConfigureServer({
            env: e2eEnv,
            userHomeDir: iso.home,
            wakeupDebounceMs: 15,
          })(ctx);
          bundle = configured.bundle;
          return configured;
        },
      });

      try {
        assert.ok(bundle !== undefined);
        await bundle.presets.whenIdle();

        const repoDir = createTempGitRepo(iso.tmp, 'wt-lifecycle-repo', 'main');
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'src', 'base.ts'), 'export const base = 1;\n', 'utf8');
        gitSync(repoDir, ['add', '-A']);
        gitSync(repoDir, ['commit', '-m', 'seed src/base.ts']);

        const ws = WorkspaceResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/workspaces', {
              name: 'WT Lifecycle WS',
              repoPath: repoDir,
            })
          ).body,
        ).workspace;

        const mainAgent = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              displayName: 'Lead Developer',
              adapterId: 'claude-code',
            })
          ).body,
        ).agent;
        assert.equal(mainAgent.canDelegate, true);

        const helperAgent = RosterAgentResponseSchema.parse(
          (
            await m3Api(handle, 'POST', '/api/roster-agents', {
              displayName: 'Helper Developer',
              adapterId: 'codex',
            })
          ).body,
        ).agent;

        // 1. Creating a worktree channel immediately creates direct_<chId> worktree & 'active' snapshot
        const chRes = await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
          type: 'planner',
          title: 'Feature WT',
          isolationMode: 'worktree',
          plannerAgentId: mainAgent.id,
        });
        assert.equal(chRes.status, 201);
        const ch1 = ChannelResponseSchema.parse(chRes.body).channel;
        assert.equal(ch1.isolationMode, 'worktree');

        const wtsAfterCreate = WorkspaceWorktreesResponseSchema.parse(
          (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/worktrees`)).body,
        );
        const snap1 = wtsAfterCreate.snapshots.find((s) => s.channelId === ch1.id);
        assert.ok(snap1 !== undefined, 'Expected active worktree snapshot on channel create');
        assert.equal(snap1.state, 'active');
        assert.equal(path.basename(snap1.worktreePath), `direct_${ch1.id}`);
        assert.equal(fs.existsSync(snap1.worktreePath), true);

        // 2. Main agent edits src/main-edit.ts directly (readOnly: false) inside direct_<chId>
        await m3Api(handle, 'POST', `/api/channels/${ch1.id}/messages`, {
          content: '[scenario:worktree-edit] [edit:src/main-edit.ts] Direct edit in worktree',
        });
        await waitUntil(async () => {
          const evs = await listEvents(handle);
          return evs.some((e) => e.event_type === 'run.completed' && e.channel_id === ch1.id);
        });
        await bundle.orchestrator.whenIdle();
        assert.equal(fs.existsSync(path.join(snap1.worktreePath, 'src', 'main-edit.ts')), true);
        assert.equal(
          fs.existsSync(path.join(repoDir, 'src', 'main-edit.ts')),
          false,
          'Main repo must stay untouched',
        );

        // 3. Main agent calls delegate_subtask (tier1-delegate) -> helper edits src/tier1-output.ts in the SAME direct_<chId> worktree
        fs.writeFileSync(
          scenarioFile,
          JSON.stringify({
            'claude-code': {
              scenario: 'tier1-delegate',
              delegateSubtask: {
                title: 'Helper edit in channel worktree',
                prompt: '[scenario:worktree-edit] [edit:src/tier1-output.ts] Write helper module',
                assigneeRosterId: helperAgent.id,
                allowPaths: ['src/tier1-output.ts'],
              },
            },
            codex: {
              scenario: 'worktree-edit',
            },
          }),
          'utf8',
        );
        const runCountBeforeDelegate = (await listEvents(handle)).filter(
          (e) => e.event_type === 'run.completed' && e.channel_id === ch1.id,
        ).length;
        await m3Api(handle, 'POST', `/api/channels/${ch1.id}/messages`, {
          content: '[scenario:tier1-delegate] Delegate helper edit',
        });
        await waitUntil(async () => {
          const plans = handle.store.repos.executionPlans.listByChannel(ch1.id);
          if (plans.length === 0) return false;
          const plan = plans[0]!;
          if (plan.status !== 'ready_to_merge' && plan.status !== 'merged') return false;
          const subs = handle.store.repos.subtasks.listByPlan(plan.id);
          if (subs.length === 0 || subs[0]!.status !== 'merged') return false;
          const evs = await listEvents(handle);
          return (
            evs.filter((e) => e.event_type === 'run.completed' && e.channel_id === ch1.id).length >
            runCountBeforeDelegate
          );
        }).catch((err) => {
          const plans = handle.store.repos.executionPlans.listByChannel(ch1.id);
          const msgs = handle.store.repos.messages.listByChannel(ch1.id);
          const subs = plans[0] ? handle.store.repos.subtasks.listByPlan(plans[0].id) : [];
          throw new Error(
            `${err instanceof Error ? err.message : String(err)} | plans=${JSON.stringify(plans)} | subs=${JSON.stringify(subs)} | msgs=${JSON.stringify(msgs.map((m) => ({ sender: m.senderType, content: m.content.slice(0, 120) })))}`,
          );
        });
        await bundle.orchestrator.whenIdle();
        assert.equal(fs.existsSync(path.join(snap1.worktreePath, 'src', 'tier1-output.ts')), true);

        // Verify persistent Tier-1 helper session process inside direct_<ch1.id> is alive before discard,
        // and onBeforeApplyCleanup resolves targetPath=direct_<ch1.id> to dispose it during discard
        const subRuns = handle.store.repos.subtaskRuns.listBySubtask(
          handle.store.repos.subtasks.listByPlan(
            handle.store.repos.executionPlans.listByChannel(ch1.id)[0]!.id,
          )[0]!.id,
        );
        const subProcessRunId = subRuns[0]?.processRunId ?? null;
        const subProc = subProcessRunId
          ? handle.store.repos.processRuns.findById(subProcessRunId)
          : null;
        const subPid = subProc?.pid ?? null;

        // Verify GET /api/workspaces/:id/diff?scope=working_tree&channelId=... sees BOTH edits
        const combinedDiff = ScopedDiffResponseSchema.parse(
          (
            await m3Api(
              handle,
              'GET',
              `/api/workspaces/${ws.id}/diff?scope=working_tree&channelId=${encodeURIComponent(ch1.id)}`,
            )
          ).body,
        );
        const diffPaths = combinedDiff.files.map((f) => f.filePath);
        assert.equal(diffPaths.includes('src/main-edit.ts'), true);
        assert.equal(diffPaths.includes('src/tier1-output.ts'), true);

        // 4. Discard worktree changes via POST /api/channels/:id/worktree/discard
        const discardRes = await m3Api(
          handle,
          'POST',
          `/api/channels/${ch1.id}/worktree/discard`,
          {},
        );
        assert.equal(discardRes.status, 200);
        const discarded = DiscardChannelWorktreeResponseSchema.parse(discardRes.body);
        assert.equal(discarded.discarded, true);
        assert.equal(discarded.diff.files.length, 0);
        assert.equal(fs.existsSync(path.join(snap1.worktreePath, 'src', 'main-edit.ts')), false);
        assert.equal(fs.existsSync(path.join(snap1.worktreePath, 'src', 'tier1-output.ts')), false);
        assert.equal(
          await bundle.runs.disposeSessionsUnderPath(snap1.worktreePath),
          0,
          'onBeforeApplyCleanup must already dispose all idle sessions under direct_<chId>',
        );
        if (subProcessRunId !== null) {
          const subProcAfter = handle.store.repos.processRuns.findById(subProcessRunId);
          assert.ok(
            subProcAfter !== null,
            'Expected Tier-1 sub_* process run row to remain queryable',
          );
          assert.ok(
            subProcAfter.finishedAt !== null,
            `Expected Tier-1 sub_* process run ${subProcessRunId} to record finishedAt after discard`,
          );
          assert.ok(
            subProcAfter.status === 'completed' || subProcAfter.status === 'stopped',
            `Expected Tier-1 sub_* process run ${subProcessRunId} to reach terminal completed/stopped, got ${subProcAfter.status}`,
          );
        }
        if (subPid !== null) {
          let alive = true;
          let observedCmd = '';
          try {
            process.kill(subPid, 0);
          } catch {
            alive = false;
          }
          if (alive && process.platform === 'win32') {
            try {
              observedCmd = execFileSync(
                'powershell.exe',
                [
                  '-NoProfile',
                  '-NonInteractive',
                  '-Command',
                  `Get-CimInstance Win32_Process -Filter "ProcessId=${subPid}" | Select-Object -ExpandProperty CommandLine`,
                ],
                {
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'ignore'],
                  windowsHide: true,
                  timeout: 5000,
                },
              ).trim();
            } catch {
              observedCmd = '';
            }
            if (!/fake-codex|app-server/i.test(observedCmd)) {
              alive = false;
            }
          }
          assert.equal(
            alive,
            false,
            `Tier-1 sub_* persistent process inside direct_<chId> must be reaped (pid=${subPid}${observedCmd ? `, cmd=${observedCmd}` : ''})`,
          );
        }

        // 5. Make another edit & merge into main branch via POST /api/workspaces/:id/apply (merge_commit)
        fs.writeFileSync(scenarioFile, '{}', 'utf8');
        await m3Api(handle, 'POST', `/api/channels/${ch1.id}/messages`, {
          content: '[scenario:worktree-edit] [edit:src/merged-edit.ts] Edit for merge',
        });
        await waitUntil(async () =>
          fs.existsSync(path.join(snap1.worktreePath, 'src', 'merged-edit.ts')),
        );
        await bundle.orchestrator.whenIdle();

        const mergeRes = await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/apply`, {
          mode: 'merge_commit',
          channelId: ch1.id,
          commitMessage: 'feat: merge channel worktree',
          cleanupWorktrees: true,
        });
        assert.equal(mergeRes.status, 200);
        const merged = WorkspaceApplyResponseSchema.parse(mergeRes.body);
        assert.equal(merged.applied, true);
        assert.equal(merged.mode, 'merge_commit');
        assert.equal(fs.existsSync(path.join(repoDir, 'src', 'merged-edit.ts')), true);

        const wtsAfterMerge = WorkspaceWorktreesResponseSchema.parse(
          (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/worktrees`)).body,
        );
        assert.equal(wtsAfterMerge.snapshots.find((s) => s.channelId === ch1.id)?.state, 'merged');

        // 6. Create a second worktree channel & verify DELETE /api/channels/:id removes worktree dir, refs, and marks 'abandoned'
        const ch2 = ChannelResponseSchema.parse(
          (
            await m3Api(handle, 'POST', `/api/workspaces/${ws.id}/channels`, {
              type: 'planner',
              title: 'Disposable WT',
              isolationMode: 'worktree',
              plannerAgentId: mainAgent.id,
            })
          ).body,
        ).channel;
        const wts2 = WorkspaceWorktreesResponseSchema.parse(
          (await m3Api(handle, 'GET', `/api/workspaces/${ws.id}/worktrees`)).body,
        );
        const snap2 = wts2.snapshots.find((s) => s.channelId === ch2.id);
        assert.ok(snap2 !== undefined);
        assert.equal(fs.existsSync(snap2.worktreePath), true);

        const delRes = await m3Api(handle, 'DELETE', `/api/channels/${ch2.id}`);
        assert.equal(delRes.status, 200);
        assert.equal(DeleteChannelResponseSchema.parse(delRes.body).deleted, true);
        assert.equal(
          fs.existsSync(snap2.worktreePath),
          false,
          'Worktree dir must be removed on channel delete',
        );

        const refCheck = gitSync(repoDir, ['for-each-ref', `refs/delegate/channels/${ch2.id}`]);
        assert.equal(refCheck, '');
        const abandonedRow = handle.store.repos.worktreeSnapshots.findById(snap2.id);
        assert.equal(abandonedRow?.state, 'abandoned');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });
  },
);
