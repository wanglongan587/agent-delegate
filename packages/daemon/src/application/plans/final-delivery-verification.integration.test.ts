import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { cleanupDir, createTempGitRepo, makeTempDir } from '@agent-delegate/test-kit';
import { PlanStatusChangedPayloadSchema } from '@agent-delegate/contracts';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { validateSymlinkTarget } from '../../adapters/git-overlay/symlink-reparse-guard.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import * as cfg from '../../config/index.js';
import { awaitAndVerifyTurnResult } from '../runs/run-turn-executor.js';
import { executeSubmitFinalDelivery } from './final-delivery-coordinator.js';
import { resolveUpstreamReadonlyPaths } from './subtask-readonly-paths.js';

const roots: string[] = [];
const git = (cwd: string, a: string[]) =>
  execFileSync('git', ['--no-optional-locks', ...a], { cwd, encoding: 'utf8' }).trim();
const wr = (d: string, f: string, txt: string) => fs.writeFileSync(path.join(d, f), txt);
const commit = (d: string, files: Record<string, string>, msg = 'c') => {
  for (const [f, t] of Object.entries(files)) wr(d, f, t);
  git(d, ['add', ...Object.keys(files)]);
  git(d, ['commit', '-m', msg]);
};
afterEach(async () => {
  while (roots.length) await cleanupDir(roots.pop()!);
});

describe('readonlyPaths lock + Red Check + Holdout + Characterization integration', () => {
  it('enforces readonlyPaths lock and blocks/persists verification gates', async () => {
    const root = fs.realpathSync.native(makeTempDir('fd-ver-'));
    roots.push(root);
    const rp = createTempGitRepo(root, 'repo');
    git(rp, ['config', 'core.autocrlf', 'false']);
    commit(rp, {
      'locked.test.mjs': 'export const t = 1;\n',
      'math.mjs': 'export const dbl = (n) => n;\n',
    });

    const { paths } = cfg.initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const r = store.repos;
    const wm = new WorktreeManager({ statePaths: paths });
    const overlay = new SessionOverlay({ statePaths: paths });
    try {
      const ro = ['locked.test.mjs'];
      const base = await overlay.captureWorkspaceBaseline(rp);
      wr(rp, 'locked.test.mjs', 'export const t = 9;\n');
      const vRes = await overlay.verifyAllowPaths(rp, base, [], {
        allowWholeWorkspace: true,
        readonlyPaths: ro,
      });
      assert.deepEqual([vRes.ok, vRes.violations[0]?.reason], [false, 'readonly_path_locked']);

      let turnOut: [string, string | null] = ['', null];
      const turn = { status: 'completed', allowPathsVerified: true, verifiedChangedPaths: ro };
      await awaitAndVerifyTurnResult({
        record: {
          status: 'running',
          policyFailureKind: null,
          writableTurnContext: null,
          releaseSessionGate() {},
        } as never,
        handle: { result: Promise.resolve(turn) } as never,
        baselineRef: { current: base },
        effectiveCwd: rp,
        req: { prompt: 'x', allowPaths: [] },
        eventsDrained: Promise.resolve(),
        allowWholeWorkspace: true,
        readonlyPaths: ro,
        skipNestedGitScan: true,
        mounter: overlay,
        onAfterWritableTurn: undefined,
        finalizeWithCleanup: async (rr, st) => {
          turnOut = [st, rr.policyFailureKind];
        },
      });
      assert.deepEqual(turnOut, ['failed', 'allow_paths_violation']);
      git(rp, ['checkout', '--', 'locked.test.mjs']);
      const symRes = validateSymlinkTarget({
        realRoot: rp,
        gitDir: path.join(rp, '.git'),
        normalizedRelPath: 'alias.mjs',
        linkAbsPath: path.join(rp, 'alias.mjs'),
        probeAbsPath: path.join(rp, 'locked.test.mjs'),
        rawTarget: 'locked.test.mjs',
        normalizedAllowPaths: [],
        normalizedReadonlyPaths: ro,
        allowWholeWorkspace: true,
      });
      assert.equal(symRes?.reason, 'readonly_path_locked');

      r.workspaces.create({ id: 'w', name: 'V', repoPath: rp });
      r.channels.create({ id: 'c', workspaceId: 'w', type: 'planner', title: 'V' });
      r.rosterAgents.create({ id: 'a', displayName: 'D', adapterId: 'claude-code' });
      const wt = await wm.createIntegrationWorktree({
        planId: 'p',
        repoPath: rp,
        targetBranch: 'main',
      });
      const iw = wt.integrationWorktreePath;
      const pArgs = {
        planId: 'p',
        repoPath: rp,
        integrationWorktreePath: iw,
        integrationBranch: wt.integrationBranch,
      };
      const plan = r.executionPlans.create({
        ...wt,
        id: 'p',
        workspaceId: 'w',
        plannerChannelId: 'c',
        plannerAgentId: 'a',
        title: 'Fix dbl',
        summary: 'Bugfix',
        status: 'running',
        baseRef: wt.baseCommit,
      });
      const sub = (id: string, ap: string[], deps: string[], status: 'merged' | 'ready') =>
        r.subtasks.create({
          id,
          planId: 'p',
          title: id,
          prompt: id,
          assigneeRosterId: 'a',
          allowPaths: ap,
          dependsOn: deps,
          status,
        });
      sub('s1', ro, [], 'merged');
      const st2 = sub('s2', [], ['s1'], 'ready');
      const upRo = await resolveUpstreamReadonlyPaths({
        plan,
        subtask: st2,
        subtasksRepo: r.subtasks,
        worktreeManager: wm,
        repoPath: rp,
      });
      assert.deepEqual(upRo, ro);

      const swt = await wm.createSubtaskWorktree({ ...pArgs, subtaskId: 's2' });
      wr(swt.subtaskWorktreePath, 'locked.test.mjs', 'tamper\n');
      const mRes = await wm.acceptAndMergeSubtask({
        ...pArgs,
        ...swt,
        subtaskId: 's2',
        allowPaths: [],
        readonlyPaths: ro,
      });
      assert.equal(mRes.outcome, 'allow_paths_violation');

      const tCode =
        "import a from 'node:assert/strict';import {dbl} from './math.mjs';a.equal(dbl(4),8);\n";
      commit(
        iw,
        {
          'math.mjs': 'export const dbl = (n) => n * 2;\n',
          'math.test.mjs': "import a from 'node:assert/strict';a.equal(1,1);\n",
        },
        'fake',
      );
      r.subtasks.update('s2', { status: 'merged', verifyCommand: 'node math.test.mjs' });

      const evs: unknown[] = [];
      const deps = {
        store,
        workspacesRepo: r.workspaces,
        rosterAgentsRepo: r.rosterAgents,
        executionPlansRepo: r.executionPlans,
        subtasksRepo: r.subtasks,
        subtaskRunsRepo: r.subtaskRuns,
        eventBus: { publish: (e: unknown) => evs.push(e) } as never,
        worktreeManager: wm,
        integrationVerifyGate: wm,
        orchestrator: {
          enqueueWakeup() {},
          scheduleReadySubtasks: async () => [],
          getPermissionRequestsRepo: () => r.permissionRequests,
        },
      };
      const submit = () =>
        executeSubmitFinalDelivery(
          deps,
          r.executionPlans.findById('p')!,
          { summary: 'S', verificationNotes: 'N' },
          () => '2026-12-30T00:00:00.000Z',
          () => 'id1',
        );

      await assert.rejects(submit, (e: { code?: string }) => e.code === 'RED_CHECK_FAILED');
      commit(iw, { 'math.test.mjs': tCode }, 'fix');

      const hd = cfg.resolveHoldoutSuitesDir(paths, 'w');
      fs.mkdirSync(hd, { recursive: true });
      wr(hd, 'run.mjs', 'process.exit(1);\n');
      await assert.rejects(submit, /Holdout/);
      wr(hd, 'run.mjs', 'process.exit(0);\n');

      const cd = cfg.resolveCharacterizationDir(paths, 'w');
      fs.mkdirSync(cd, { recursive: true });
      const cmd =
        'node -e "import(\'./math.mjs\').then(m=>console.log(JSON.stringify({v:m.dbl(3)})))"';
      const setSnap = (v: number) =>
        wr(
          cd,
          'snapshots.json',
          JSON.stringify([{ id: 'dbl', kind: 'json', command: cmd, body: { v } }]),
        );
      setSnap(99);
      await assert.rejects(submit, /Characterization/);
      setSnap(6);
      assert.equal((await submit()).status, 'ready_to_merge');
      const notes = r.executionPlans.findById('p')?.verificationNotes ?? '';
      assert.match(notes, /\[verification_evidence\][\s\S]*"status":"passed"/);
      const stEv = evs.find(
        (e) => (e as { event_type?: string }).event_type === 'plan.status_changed',
      );
      const ev = PlanStatusChangedPayloadSchema.parse(
        (stEv as { payload?: unknown })?.payload,
      ).verificationEvidence!;
      const statuses = [ev.redCheck, ev.holdoutSuite, ev.characterization].map((x) => x.status);
      assert.deepEqual(statuses, ['passed', 'passed', 'passed']);
      assert.equal(ev.adversarialReview?.status, 'not_run');

      r.rosterAgents.create({ id: 'rev', displayName: 'Reviewer', adapterId: 'codex' });
      r.executionPlans.update('p', { status: 'running' });
      evs.length = 0;
      const submitWithRev = () =>
        executeSubmitFinalDelivery(
          {
            ...deps,
            invokeColdStartReviewer: async () => ({
              rawText: JSON.stringify({ verdict: 'approved', blockers: [] }),
            }),
          },
          r.executionPlans.findById('p')!,
          { summary: 'S2', verificationNotes: 'N2' },
          () => '2026-12-30T00:00:01.000Z',
          () => 'id2',
        );
      assert.equal((await submitWithRev()).status, 'ready_to_merge');
      const revPlan = r.executionPlans.findById('p')!;
      assert.equal(revPlan.verificationEvidence?.adversarialReview?.status, 'passed');
      assert.deepEqual(revPlan.verificationEvidence?.adversarialReview?.reviewerFamilies, [
        'openai',
      ]);
      const stEv2 = evs.find(
        (e) => (e as { event_type?: string }).event_type === 'plan.status_changed',
      );
      const ev2 = PlanStatusChangedPayloadSchema.parse(
        (stEv2 as { payload?: unknown })?.payload,
      ).verificationEvidence!;
      assert.equal(ev2.adversarialReview?.status, 'passed');

      // Browser receipt gate blocks delivery on failure and persists passed receipt on success.
      r.executionPlans.update('p', { status: 'running' });
      const submitWithBr = (status: 'failed' | 'passed') =>
        executeSubmitFinalDelivery(
          {
            ...deps,
            browserReceiptRunner: {
              runBrowserReceipt: async () => ({
                status,
                targetUrl: 'http://127.0.0.1:4123/',
                route: '/',
                consoleErrorCount: status === 'failed' ? 1 : 0,
                pageErrorCount: 0,
                httpErrorCount: 0,
                screenshot: null,
                reason:
                  status === 'failed' ? '1 console error(s)' : '0 console/page/HTTP>=400 errors',
                durationMs: 120,
              }),
            },
          },
          r.executionPlans.findById('p')!,
          { summary: 'S3', verificationNotes: 'N3' },
          () => '2026-12-30T00:00:02.000Z',
          () => 'id3',
        );
      await assert.rejects(
        () => submitWithBr('failed'),
        (e: { code?: string }) => e.code === 'BROWSER_RECEIPT_FAILED',
      );
      assert.equal((await submitWithBr('passed')).status, 'ready_to_merge');
      assert.equal(
        r.executionPlans.findById('p')?.verificationEvidence?.browserReceipt?.status,
        'passed',
      );
    } finally {
      store.close();
    }
  });
});
