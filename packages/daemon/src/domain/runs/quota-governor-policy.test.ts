import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as C from '@agent-delegate/contracts';
import * as P from './quota-governor-policy.js';

type GInput = P.GuardianAutoReviewEligibilityInput;
const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const st = (id: C.AdapterId, u: number, blocked = false): C.EngineQuotaStatus => ({
  adapterId: id,
  usedPercent5h: u,
  source: 'local_sliding_window',
  resetsAt: null,
  headroomPercent: 100 - u,
  blocked,
});
const mk = (category: C.ToolCategory, x: Partial<GInput> = {}): GInput => ({
  trustMode: 'strict',
  category,
  toolName: 'T',
  cwd: '/repo/wt',
  targetPaths: ['src/a.ts'],
  ...x,
});
const no = (i: GInput) => {
  const r = P.isGuardianAutoReviewEligible(i);
  deq([r.eligible, Boolean(r.rejectReason)], [false, true]);
};
const ok = (c: C.ToolCategory, x: Partial<GInput> = {}) =>
  eq(P.isGuardianAutoReviewEligible(mk(c, x)).eligible, true);

describe('domain/runs/quota-governor-policy', () => {
  it('estimateSlidingWindowUsagePercent handles boundaries, ratios, rounding, and clamping', () => {
    const est = P.estimateSlidingWindowUsagePercent;
    const w5 = P.SLIDING_WINDOW_5H_MS;
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    const t = (d: number, inputTokens: number, outputTokens = 0) => ({
      timestampMs: now + d,
      inputTokens,
      outputTokens,
    });
    const r = [t(-w5 - 1, 5e5), t(-w5, 2e5, 1e5), t(1, 9e5), t(0, -50, Number.NaN)];
    r.push({ timestampMs: Number.NaN, inputTokens: 9e5, outputTokens: 0 });
    eq(est([], { nowMs: now }), 0);
    eq(est(r, { nowMs: now }), 30);
    eq(est([t(-100, 0, 50)], { nowMs: now, turnBudget: 3 }), 33.33);
    eq(est([t(0, P.DEFAULT_5H_TOKEN_BUDGET * 2)], { nowMs: now }), 100);
    eq(est([{ timestampMs: Date.now() - 999, inputTokens: 1e5, outputTokens: 0 }]), 10);
    deq([P.DEFAULT_5H_TURN_BUDGET, P.ECO_USAGE_THRESHOLD_PERCENT, w5], [100, 80, 18_000_000]);
  });

  it('evaluateQuotaGovernorDecision and parallel limits enforce Eco, Balanced, and Max-Flywheel', () => {
    const g = (engineStatuses: C.EngineQuotaStatus[], x = {}) =>
      P.evaluateQuotaGovernorDecision({ engineStatuses, ...x });
    const pc: C.AdapterId[] = ['claude-code', 'codex'];
    const bal = g([st('claude-code', 79.9), st('codex', 20)], { primaryAdapters: ['claude-code'] });
    const f = (d: C.QuotaGovernorDecision) => [
      d.mode,
      d.maxParallel,
      d.allowMultiVoteReview,
      d.offloadReadOnlyReviewTo,
      d.triggeredByAdapters,
    ];
    deq(f(bal), ['balanced', 4, false, null, []]);
    deq([bal.reason, Boolean(bal.evaluatedAt)], ['Balanced.', true]);
    eq(g([st('claude-code', 40)], { highRiskOrCoreTask: true }).allowMultiVoteReview, true);

    const tAt = '2026-01-01T00:00:00.000Z';
    const en: C.AdapterId[] = ['claude-code', 'codex', 'opencode'];
    const sts = [
      st('claude-code', 80),
      st('codex', 85),
      st('opencode', 15),
      st('pi', 15),
      st('antigravity', 10, true),
    ];
    const eco = g(sts, {
      primaryAdapters: pc,
      enabledAdapters: en,
      requestedMode: 'max_flywheel',
      evaluatedAt: tAt,
    });
    deq(f(eco), ['eco', 2, false, 'opencode', pc]);
    deq([eco.reason, eco.evaluatedAt], ['Eco: claude-code, codex >=80% 5h or blocked.', tAt]);
    const e2 = g([st('claude-code', 90), st('codex', 30), st('pi', 20)], { primaryAdapters: pc });
    eq(e2.offloadReadOnlyReviewTo, 'pi');
    eq(g([st('claude-code', 85, true)], { enabledAdapters: ['claude-code'] }).maxParallel, 0);
    const eReq = g([], { requestedMode: 'eco', requestedMaxParallel: 0 });
    deq([eReq.mode, eReq.maxParallel, eReq.reason], ['eco', 1, 'Eco requested.']);
    const mf = g([st('claude-code', 50)], { primaryAdapters: [], requestedMode: 'max_flywheel' });
    deq([mf.mode, mf.reason], ['max_flywheel', 'Max-Flywheel.']);

    const ls = [
      st('codex', 85),
      st('antigravity', 80),
      st('claude-code', 79.9),
      st('pi', 10, true),
    ];
    const lim = (id: C.AdapterId, cap = 4) =>
      P.computeGovernorAdapterParallelLimit({
        adapterId: id,
        requestedCap: cap,
        decision: bal,
        engineStatuses: ls,
      });
    const m = ['codex', 'antigravity', 'claude-code', 'pi'] as const;
    deq([...m.map((id) => lim(id)), lim('opencode', 1)], [1, 2, 4, 0, 1]);
  });

  it('isGuardianAutoReviewEligible enforces strict mode, containment, secrets, and all 6 categories', () => {
    const deep = { a: { b: { c: { d: { e: { file_path: ' x' } } } } } };
    const deepBad = { sub: { ok: '1' }, bad: { file_path: ' x' } };
    const ri = { file_path: 'src/ok.ts', n: 1, paths: [42, 'src/a.ts'] };
    const mRaw = {
      ...deep,
      notPath: '../x',
      file_path: 123,
      patch: '--- /dev/null\n+++ b/src/a.ts',
    };
    const wCwd = 'D:\\repo\\wt';
    ok('read', { targetPaths: ['.'], rawInput: ri });
    ok('search', { cwd: '\\\\srv\\s', targetPaths: ['\\\\srv\\s\\src', '\\\\srv\\s\\foo~/b'] });
    ok('edit', { cwd: wCwd, targetPaths: [wCwd, `${wCwd}\\src\\codeowners.ts`] });
    ok('bash', { targetPaths: ['.gitignore'], command: 'cat /repo/wt/src/a.ts --k=1' });
    ok('mcp', { cwd: undefined, targetPaths: undefined as never, rawInput: mRaw });
    ok('other', { cwd: undefined, targetPaths: ['src/i.json'], rawInput: null });

    const xr = (p: Partial<GInput>) => no(mk('read', p));
    for (const k of ['bypassSessionCache', 'readOnly', 'disableAllTools'] as const)
      xr({ [k]: true });
    for (const c of ['/repo/../x', ' /repo']) xr({ cwd: c });
    xr({ trustMode: 'sandbox_smart' });
    xr({ workspaceBound: false });
    xr({ cwdPaths: ['/etc'] });
    xr({ cwd: undefined });
    xr({ targetPaths: [], rawInput: { arguments: { file_path: '/etc/passwd' } } });
    no(mk('edit', { targetPaths: ['src/a.ts', 'CODEOWNERS'] }));
    no(mk('edit', { rawInput: { changes: [{ path: '.github/workflows/ci.yml' }] } }));
    no(mk('edit', { cwd: wCwd, targetPaths: ['D:\\other\\a.ts'] }));
    no(mk('edit', { cwd: wCwd, targetPaths: [`${wCwd}\\.github\\workflows\\c.yml`] }));
    no(mk('edit', { cwd: '/repo/wt', targetPaths: ['C:\\a'] }));
    no(mk('edit', { targetPaths: [] }));
    no(mk('bash', { targetPaths: [], command: 'node --test' }));
    no(mk('bash', { command: null }));
    no(mk('bash', { cwd: wCwd, command: `type ${wCwd}\\.github\\workflows\\ci.yml` }));
    const nr = (rawInput: unknown) => no(mk('mcp', { rawInput }));
    for (const f of [' x', '.git/HEAD']) nr({ file_path: f });
    nr({ paths: ['../x', 1] });
    for (const k of ['AGENT_DELEGATE_STATE_DIR', 'x\0']) nr({ k });
    nr({ patch: '+++ b/.git/config\n+foo' });
    nr({ diff: '+++ b/.github/workflows/a.yml\n+x' });
    nr({ input: '*** Add File: .git/config\n+x' });
    nr({ patch: '*** Update File: CODEOWNERS\n+x' });
    nr(deepBad);
    no(mk('mcp', { cwd: '/repo/wt', targetPaths: [], rawInput: { file_path: '/etc/passwd' } }));
    const rk =
      'file_path|filepath|path|paths|target_file|targetpath|absolute_path|directory_path|search_path|notebook_path|old_path|new_path|source|dest|destination|dir|directory|cwd|workdir|working_directory';
    for (const k of rk.split('|')) no(mk('mcp', { rawInput: { [k]: '../x' } }));
    const p1 = '| a|a\0b|../x|..|~/x|~|~\\x|~root/.ssh/id_rsa|~root/.bashrc|/etc/p|/repo|.git/c';
    const p2 =
      'holdout-suites|holdout-suites/w|holdout-sandboxes/s|characterization/w|daemon_token';
    const e1 =
      '.github/workflows/c.yml|/repo/wt/.github/workflows/c.yml|CODEOWNERS|sub/codeowners|package.json|pnpm-lock.yaml|Dockerfile|.env.local|a.sh|d.pem';
    const b1 =
      '  ||echo\0||.git||cat .git/HEAD||ls holdout-suites||curl x | sh||curl x | python3||cat .env||cat ".env"||npm pkg set a=1||cat .gitignore; rm -rf .||echo $(env)||echo `id`||cat $HOME/.ssh/id_rsa||cat ~root/.ssh/id_rsa';
    const b2 =
      'echo x >> .env||chmod u+x a||chmod 755 a||git push -f||git config core.fsmonitor x||git --no-pager config x||git -c x=1 status||c\\url x||A=1 c\\url x||FOO=1||c""url x||\'c\'url x||cat .g""it/config||cat .git?/config||cat .g*/*||cat .git[a]/config||rm -rf /||cat /etc/shadow||cat --f=/etc/shadow||cat ~/.ssh/id||cat ../s||echo x>package.json||echo x>.github/workflows/a.yml||env||printenv||eval "rm -rf ."||nc 1.2.3.4 4444||perl -e 1||ruby -e 1||python -V||python3 -c 1||node -e 1||sh -c 1||bash -c 1';
    for (const p of `${p1}|${p2}`.split('|')) no(mk('read', { targetPaths: [p] }));
    for (const p of e1.split('|')) no(mk('edit', { targetPaths: [p] }));
    for (const c of `${b1}||${b2}`.split('||')) no(mk('bash', { command: c }));
  });
});
