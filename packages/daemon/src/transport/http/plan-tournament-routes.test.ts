import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import * as C from '@agent-delegate/contracts';
import * as TK from '@agent-delegate/test-kit';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['--no-optional-locks', ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });

describe('prototype tournament HTTP routes & E2E engine (2xx & 4xx)', { timeout: 60_000 }, () => {
  it('enforces 401/400/404/409, fuse, dirty/conflict, ledger, slots & discard', async () => {
    const iso = TK.makeIsolatedEnv('ad-plan-trn-routes-'),
      repo = TK.createTempGitRepo(iso.tmp, 'repo'),
      sf = path.join(iso.tmp, 's.json'),
      stateDir = path.join(iso.tmp, 'state'),
      app = path.join(repo, 'app.txt');
    const commit = (s: string, m: string) => {
      fs.writeFileSync(app, s);
      git(repo, 'add', 'app.txt');
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', m);
    };
    const setSc = (o: unknown) => fs.writeFileSync(sf, JSON.stringify(o));
    commit('v0\n', 'init');
    setSc({
      'claude-code': { scenario: 'worktree-edit', editFile: 'app.txt', content: 'v0\nwinner\n' },
      codex: { scenario: 'worktree-edit', editFile: '.github/workflows/ci.yml', content: 'ci\n' },
    });
    const env: NodeJS.ProcessEnv = { ...iso.env, FAKE_CLI_SCENARIO_FILE: sf };
    const host = '127.0.0.1',
      port = 0,
      configureServer = m5ConfigureServer({ env, userHomeDir: iso.home });
    const h = await startDaemonRuntime({ stateDir, host, port, env, configureServer });
    try {
      const r = h.store.repos,
        w = 'ws_trn',
        c = 'ch_trn',
        a0 = 'ag_a',
        wp = path.join(stateDir, 'w');
      r.workspaces.create({ id: w, name: 'T', kind: 'git', repoPath: repo, defaultBranch: 'main' });
      for (const [id, adapterId, model] of [
        ['ag_a', 'claude-code', 'claude-sonnet-4-5'],
        ['ag_b', 'codex', 'gpt-5.4'],
        ['ag_c', 'opencode', 'claude-sonnet-4-5'],
        ['ag_o1', 'opencode', null],
        ['ag_o2', 'opencode', 'x'],
        ['ag_pi', 'pi', 'y'],
      ] as const)
        r.rosterAgents.create({ id, displayName: id, adapterId, model, enabled: true });
      r.channels.create({ id: c, workspaceId: w, type: 'planner', title: 'P', plannerAgentId: a0 });
      const hd = { Authorization: `Bearer ${h.daemonToken}`, 'Content-Type': 'application/json' },
        tp = `/api/workspaces/${w}/tournaments`;
      const hit = async <T = { tournament: C.PrototypeTournament }>(
        m: 'GET' | 'POST',
        p: string,
        b?: unknown,
        s: number | null = 200,
        a = true,
      ) => {
        const body = b === undefined ? undefined : JSON.stringify(b);
        const res = await TK.rawHttpRequest(h, { method: m, path: p, headers: a ? hd : {}, body });
        if (s !== null) assert.equal(res.status, s, res.text);
        return { status: res.status, data: JSON.parse(res.text) as T };
      };
      const promo = (id: string, cid: string, s = 200, a = true) =>
        hit('POST', `/api/tournaments/${id}/promote`, { candidateId: cid }, s, a);
      const drop = (id: string, s = 200, a = true) =>
        hit<C.DiscardTournamentResponse>('POST', `/api/tournaments/${id}/discard`, {}, s, a);
      const base = { channelId: c, title: 'R', prompt: 'P', candidateAgentIds: ['ag_a', 'ag_b'] };
      const gone = (t: C.PrototypeTournament) =>
        t.candidates.every((x) => !fs.existsSync(x.worktreePath!));
      const waitRunning = async () => {
        for (let i = 0; i < 80; i += 1) {
          const { data } = await hit<C.ListTournamentsResponse>('GET', tp);
          const cur = data.tournaments.find((t) => t.status === 'running');
          if (cur) return cur;
          await new Promise((res) => setTimeout(res, 25));
        }
        return assert.fail('running');
      };

      await hit('GET', tp, undefined, 401, false);
      await hit('POST', tp, {}, 401, false);
      await promo('m', 'c1', 401, false);
      await drop('m', 401, false);
      await hit('GET', '/api/workspaces/missing/tournaments', undefined, 404);
      await promo('missing', 'c1', 404);
      await drop('missing', 404);
      for (const ca of ['ag_a,ag_c', 'ag_o1,ag_o2', 'ag_o1,ag_pi'])
        await hit('POST', tp, { ...base, candidateAgentIds: ca.split(',') }, 400);
      await hit('POST', tp, { title: 'Bad' }, 400);

      assert.equal((await hit<C.ListTournamentsResponse>('GET', tp)).data.tournaments.length, 0);
      const t1 = (await hit('POST', tp, { ...base, verifyCommand: 'node -e "process.exit(0)"' }))
        .data.tournament;
      const [cA, cB] = t1.candidates;
      assert.deepEqual([t1.status, cA!.netLines, cA!.verifyExitCode], ['ready', 1, 0]);
      assert.deepEqual([cB!.highRiskFuseTriggered, cB!.verifyExitCode], [true, -2]);
      await promo(t1.id, cB!.candidateId, 409);

      fs.writeFileSync(app, 'dirty\n');
      await promo(t1.id, cA!.candidateId, 409);
      commit('v0\nconflict\n', 'c');
      await promo(t1.id, cA!.candidateId, 409);
      git(repo, 'reset', '--hard', 'HEAD~1');

      const pr = (await promo(t1.id, cA!.candidateId))
        .data as unknown as C.PromoteTournamentResponse;
      assert.deepEqual([pr.tournament.status, pr.recordedDecisionCount], ['promoted', 1]);
      assert.match(fs.readFileSync(app, 'utf8'), /winner/);
      assert.ok(gone(t1));
      assert.equal(r.deliberateDecisions.listByWorkspace(w).length, 1);
      assert.ok(r.eventsLog.listAfterSeq(0).some((e) => e.event_type === 'tournament.updated'));
      await drop(t1.id, 409);

      setSc({ 'claude-code': { scenario: 'hang' }, codex: { scenario: 'hang' } });
      const createP = hit('POST', tp, base),
        activeTrn = await waitRunning(),
        d3 = (await drop(activeTrn.id)).data;
      assert.deepEqual([d3.tournament.status, d3.cleanedWorktreePaths.length], ['discarded', 2]);
      assert.ok(gone(d3.tournament));
      assert.equal((await createP).data.tournament.status, 'discarded');

      const p0 = { id: 'p0', workspaceId: w, plannerChannelId: c, plannerAgentId: a0 };
      const s0 = { workspaceId: w, planId: 'p0', baseCommit: 'a', state: 'active' as const };
      r.executionPlans.create({ ...p0, title: 'P', summary: 'S', status: 'running' });
      for (let i = 0; i < 13; i += 1)
        r.worktreeSnapshots.create({ ...s0, id: `w${i}`, worktreePath: `${wp}/${i}` });
      setSc({
        'claude-code': { scenario: 'worktree-edit', editFile: 'app.txt', content: 'v0\nw\n' },
        codex: { scenario: 'worktree-edit', editFile: 'b.txt', content: 'b\n' },
      });
      const pair = await Promise.all([hit('POST', tp, base, null), hit('POST', tp, base, null)]);
      assert.deepEqual(pair.map((x) => x.status).sort(), [200, 409]);
      const winId = pair.find((x) => x.status === 200)!.data.tournament.id;
      assert.equal((await drop(winId)).data.tournament.status, 'discarded');

      setSc({ 'claude-code': { scenario: 'hang' }, codex: { scenario: 'hang' } });
      const pShut = hit('POST', tp, base, null).catch(() => null),
        shutTrn = await waitRunning();
      await h.shutdown();
      assert.ok(gone(shutTrn));
      const db = new DatabaseSync(h.paths.dbPath);
      const sql = 'SELECT status FROM prototype_tournaments WHERE id = ?';
      assert.equal((db.prepare(sql).get(shutTrn.id) as { status: string }).status, 'discarded');
      db.close();
      await pShut;
    } finally {
      await h.shutdown().catch(() => {});
      TK.cleanupDir(iso.tmp);
    }
  });
});
