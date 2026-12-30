import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as C from '@agent-delegate/contracts';
import {
  cleanupDir,
  createTempGitRepo,
  makeIsolatedEnv,
  rawHttpRequest,
} from '@agent-delegate/test-kit';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['--no-optional-locks', ...a], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

describe('prototype tournament HTTP routes & E2E engine (2xx & 4xx)', { timeout: 60_000 }, () => {
  it('enforces 401/400/404/409, high-risk fuse, dirty/conflict guards, promote ledger & discard', async () => {
    const iso = makeIsolatedEnv('ad-plan-trn-routes-'),
      repo = createTempGitRepo(iso.tmp, 'repo'),
      sf = path.join(iso.tmp, 's.json'),
      stateDir = path.join(iso.tmp, 'state'),
      app = path.join(repo, 'app.txt');
    const commit = (s: string, m: string) => {
      fs.writeFileSync(app, s);
      git(repo, 'add', 'app.txt');
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', m);
    };
    commit('v0\n', 'init');
    const sc = {
      'claude-code': { scenario: 'worktree-edit', editFile: 'app.txt', content: 'v0\nwinner\n' },
      codex: { scenario: 'worktree-edit', editFile: '.github/workflows/ci.yml', content: 'ci\n' },
    };
    fs.writeFileSync(sf, JSON.stringify(sc));
    const env: NodeJS.ProcessEnv = { ...iso.env, FAKE_CLI_SCENARIO_FILE: sf };
    const cfg = m5ConfigureServer({ env, userHomeDir: iso.home });
    const h = await startDaemonRuntime({
      stateDir,
      host: '127.0.0.1',
      port: 0,
      env,
      configureServer: cfg,
    });
    try {
      const r = h.store.repos;
      const ws = r.workspaces.create({
        id: 'ws_trn',
        name: 'Trn',
        kind: 'git',
        repoPath: repo,
        defaultBranch: 'main',
      });
      const ag = (id: string, adapterId: C.AdapterId, model: string | null) =>
        r.rosterAgents.create({ id, displayName: id, adapterId, model, enabled: true });
      ag('ag_a', 'claude-code', 'claude-sonnet-4-5');
      ag('ag_b', 'codex', 'gpt-5.4');
      ag('ag_c', 'opencode', 'claude-sonnet-4-5');
      ag('ag_o1', 'opencode', null);
      ag('ag_o2', 'opencode', 'x');
      ag('ag_pi', 'pi', 'y');
      const ch = r.channels.create({
        id: 'ch_trn',
        workspaceId: ws.id,
        type: 'planner',
        title: 'P',
        plannerAgentId: 'ag_a',
      });
      const hd = { Authorization: `Bearer ${h.daemonToken}`, 'Content-Type': 'application/json' };
      const tp = `/api/workspaces/${ws.id}/tournaments`;
      const hit = (m: 'GET' | 'POST', p: string, b?: unknown, authed = true) => {
        const body = b !== undefined ? JSON.stringify(b) : undefined;
        return rawHttpRequest(h, {
          method: m,
          path: p,
          headers: authed ? hd : {},
          ...(body ? { body } : {}),
        });
      };
      const ok = <T>(res: { status: number; text: string }, s: { parse: (v: unknown) => T }) => (
        assert.equal(res.status, 200, res.text),
        s.parse(JSON.parse(res.text))
      );
      const run = (b: Record<string, unknown>) =>
        hit('POST', tp, { channelId: ch.id, title: 'R', prompt: 'P', ...b });
      const promo = (id: string, candidateId: string) =>
        hit('POST', `/api/tournaments/${id}/promote`, { candidateId });

      assert.equal((await hit('GET', tp, undefined, false)).status, 401);
      for (const p of [tp, '/api/tournaments/m/promote', '/api/tournaments/m/discard'])
        assert.equal((await hit('POST', p, {}, false)).status, 401);
      const miss = ['/api/workspaces/missing/tournaments', '/api/tournaments/missing/discard'];
      for (const u of miss)
        assert.equal((await hit(u[5] === 'w' ? 'GET' : 'POST', u, {})).status, 404);
      assert.equal((await promo('missing', 'cand_1')).status, 404);
      assert.equal((await hit('POST', tp, { title: 'Bad' })).status, 400);
      for (const p of [
        ['ag_a', 'ag_c'],
        ['ag_o1', 'ag_o2'],
        ['ag_o1', 'ag_pi'],
      ])
        assert.equal((await run({ candidateAgentIds: p })).status, 400);

      assert.equal(ok(await hit('GET', tp), C.ListTournamentsResponseSchema).tournaments.length, 0);
      const t1 = ok(
        await run({
          candidateAgentIds: ['ag_a', 'ag_b'],
          verifyCommand: 'node -e "process.exit(0)"',
        }),
        C.CreateTournamentResponseSchema,
      );
      const tid = t1.tournament.id,
        cA = t1.tournament.candidates[0]!,
        cB = t1.tournament.candidates[1]!;
      assert.equal(t1.tournament.status, 'ready');
      assert.deepEqual([cA.netLines, cA.verifyExitCode], [1, 0]);
      assert.deepEqual([cB.highRiskFuseTriggered, cB.verifyExitCode], [true, -2]);
      assert.equal((await promo(tid, cB.candidateId)).status, 409);

      fs.writeFileSync(app, 'dirty\n');
      assert.equal((await promo(tid, cA.candidateId)).status, 409);
      commit('v0\nconflict\n', 'c');
      assert.equal((await promo(tid, cA.candidateId)).status, 409);
      git(repo, 'reset', '--hard', 'HEAD~1');

      const pr = ok(await promo(tid, cA.candidateId), C.PromoteTournamentResponseSchema);
      assert.deepEqual([pr.tournament.status, pr.recordedDecisionCount], ['promoted', 1]);
      assert.match(fs.readFileSync(app, 'utf8'), /winner/);
      for (const c of t1.tournament.candidates) assert.equal(fs.existsSync(c.worktreePath!), false);
      assert.equal(r.deliberateDecisions.listByWorkspace(ws.id).length, 1);
      assert.ok(r.eventsLog.listAfterSeq(0).some((e) => e.event_type === 'tournament.updated'));
      assert.equal((await hit('POST', `/api/tournaments/${tid}/discard`, {})).status, 409);

      const t2 = ok(
        await run({ candidateAgentIds: ['ag_a', 'ag_b'] }),
        C.CreateTournamentResponseSchema,
      );
      const d2Url = `/api/tournaments/${t2.tournament.id}/discard`;
      const d2 = ok(await hit('POST', d2Url, {}), C.DiscardTournamentResponseSchema);
      assert.equal(d2.tournament.status, 'discarded');
      assert.equal(ok(await hit('GET', tp), C.ListTournamentsResponseSchema).tournaments.length, 2);

      r.executionPlans.create({
        id: 'p0',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: 'ag_a',
        title: 'P',
        summary: 'S',
        status: 'running',
      });
      for (let i = 0; i < 14; i += 1) {
        const wt = path.join(stateDir, 'w', `p${i}`);
        r.worktreeSnapshots.create({
          id: `w${i}`,
          workspaceId: ws.id,
          planId: 'p0',
          worktreePath: wt,
          baseCommit: 'a',
          state: 'active',
        });
      }
      assert.equal((await run({ candidateAgentIds: ['ag_a', 'ag_b'] })).status, 409);
    } finally {
      await h.shutdown();
      cleanupDir(iso.tmp);
    }
  });
});
