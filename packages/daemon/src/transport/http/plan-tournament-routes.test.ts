import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  it('enforces 401/400/404/409, high-risk fuse, dirty/conflict guards, promote ledger, slots & discard', async () => {
    const iso = makeIsolatedEnv('ad-plan-trn-routes-'),
      repo = createTempGitRepo(iso.tmp, 'repo');
    const sf = path.join(iso.tmp, 's.json'),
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
    const h = await startDaemonRuntime({
      stateDir,
      host: '127.0.0.1',
      port: 0,
      env,
      configureServer: m5ConfigureServer({ env, userHomeDir: iso.home }),
    });
    try {
      const r = h.store.repos,
        ws = r.workspaces.create({
          id: 'ws_trn',
          name: 'Trn',
          kind: 'git',
          repoPath: repo,
          defaultBranch: 'main',
        });
      const ags: Array<[string, C.AdapterId, string | null]> = [
        ['ag_a', 'claude-code', 'claude-sonnet-4-5'],
        ['ag_b', 'codex', 'gpt-5.4'],
        ['ag_c', 'opencode', 'claude-sonnet-4-5'],
        ['ag_o1', 'opencode', null],
        ['ag_o2', 'opencode', 'x'],
        ['ag_pi', 'pi', 'y'],
      ];
      for (const [id, adapterId, model] of ags)
        r.rosterAgents.create({ id, displayName: id, adapterId, model, enabled: true });
      const ch = r.channels.create({
        id: 'ch_trn',
        workspaceId: ws.id,
        type: 'planner',
        title: 'P',
        plannerAgentId: 'ag_a',
      });
      const hd = { Authorization: `Bearer ${h.daemonToken}`, 'Content-Type': 'application/json' },
        tp = `/api/workspaces/${ws.id}/tournaments`;
      const hit = (m: 'GET' | 'POST', p: string, b?: unknown, authed = true) =>
        rawHttpRequest(h, {
          method: m,
          path: p,
          headers: authed ? hd : {},
          ...(b !== undefined ? { body: JSON.stringify(b) } : {}),
        });
      const ok = <T>(res: { status: number; text: string }, s: { parse: (v: unknown) => T }) => (
        assert.equal(res.status, 200, res.text),
        s.parse(JSON.parse(res.text))
      );
      const run = (b: Record<string, unknown>) =>
        hit('POST', tp, { channelId: ch.id, title: 'R', prompt: 'P', ...b });
      const runAb = (verifyCommand?: string) =>
        run({ candidateAgentIds: ['ag_a', 'ag_b'], ...(verifyCommand ? { verifyCommand } : {}) });
      const promo = (id: string, candidateId: string) =>
        hit('POST', `/api/tournaments/${id}/promote`, { candidateId });
      const drop = (id: string) => hit('POST', `/api/tournaments/${id}/discard`, {});
      const list = async () =>
        ok(await hit('GET', tp), C.ListTournamentsResponseSchema).tournaments;
      const gone = (t: C.PrototypeTournament) =>
        t.candidates.every((c) => !fs.existsSync(c.worktreePath!));
      const waitRunning = async () => {
        for (let i = 0; i < 80; i += 1) {
          const cur = (await list()).find((t) => t.status === 'running');
          if (cur) return cur;
          await new Promise((res) => setTimeout(res, 25));
        }
        return assert.fail('expected running tournament');
      };

      assert.equal((await hit('GET', tp, undefined, false)).status, 401);
      for (const p of [tp, '/api/tournaments/m/promote', '/api/tournaments/m/discard'])
        assert.equal((await hit('POST', p, {}, false)).status, 401);
      for (const r4 of [
        hit('GET', '/api/workspaces/missing/tournaments'),
        promo('missing', 'cand_1'),
        drop('missing'),
      ])
        assert.equal((await r4).status, 404);
      assert.equal((await hit('POST', tp, { title: 'Bad' })).status, 400);
      for (const p of [
        ['ag_a', 'ag_c'],
        ['ag_o1', 'ag_o2'],
        ['ag_o1', 'ag_pi'],
      ])
        assert.equal((await run({ candidateAgentIds: p })).status, 400);

      assert.equal((await list()).length, 0);
      const t1 = ok(await runAb('node -e "process.exit(0)"'), C.CreateTournamentResponseSchema);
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
      assert.ok(gone(t1.tournament));
      assert.equal(r.deliberateDecisions.listByWorkspace(ws.id).length, 1);
      assert.ok(r.eventsLog.listAfterSeq(0).some((e) => e.event_type === 'tournament.updated'));
      assert.equal((await drop(tid)).status, 409);

      setSc({ 'claude-code': { scenario: 'hang' }, codex: { scenario: 'hang' } });
      const createP = runAb(),
        activeTrn = await waitRunning();
      const d3 = ok(await drop(activeTrn.id), C.DiscardTournamentResponseSchema);
      assert.deepEqual([d3.tournament.status, d3.cleanedWorktreePaths.length], ['discarded', 2]);
      assert.ok(gone(d3.tournament));
      assert.equal(
        ok(await createP, C.CreateTournamentResponseSchema).tournament.status,
        'discarded',
      );

      r.executionPlans.create({
        id: 'p0',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: 'ag_a',
        title: 'P',
        summary: 'S',
        status: 'running',
      });
      for (let i = 0; i < 13; i += 1)
        r.worktreeSnapshots.create({
          id: `w${i}`,
          workspaceId: ws.id,
          planId: 'p0',
          baseCommit: 'a',
          state: 'active',
          worktreePath: path.join(stateDir, 'w', `p${i}`),
        });
      setSc({
        'claude-code': { scenario: 'worktree-edit', editFile: 'app.txt', content: 'v0\nw\n' },
        codex: { scenario: 'worktree-edit', editFile: 'b.txt', content: 'b\n' },
      });
      const pair = await Promise.all([runAb(), runAb()]);
      assert.deepEqual(pair.map((x) => x.status).sort(), [200, 409]);
      const readyId = JSON.parse(pair.find((x) => x.status === 200)!.text).tournament.id as string;
      assert.equal(
        ok(await drop(readyId), C.DiscardTournamentResponseSchema).tournament.status,
        'discarded',
      );

      setSc({ 'claude-code': { scenario: 'hang' }, codex: { scenario: 'hang' } });
      const pShut = runAb().catch(() => null),
        shutTrn = await waitRunning();
      await h.shutdown();
      assert.ok(gone(shutTrn));
      const db = new DatabaseSync(h.paths.dbPath);
      const row = db
        .prepare('SELECT status FROM prototype_tournaments WHERE id = ?')
        .get(shutTrn.id) as { status: string };
      db.close();
      assert.equal(row.status, 'discarded');
      await pShut;
    } finally {
      await h.shutdown().catch(() => {});
      cleanupDir(iso.tmp);
    }
  });
});
