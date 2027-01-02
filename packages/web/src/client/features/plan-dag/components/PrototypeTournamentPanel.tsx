import type * as C from '@agent-delegate/contracts';
import { type ReactElement, useEffect, useState } from 'react';
import { ApiClientError } from '../../../shared/api/api-client.js';
import * as S from '../../../shared/state/app-store.js';
import { Button } from '../../../shared/ui/index.js';

interface Props {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly planId?: string | null;
  readonly rosterAgents: readonly C.RosterAgent[];
  readonly autoFetch?: boolean;
  readonly initialTournaments?: readonly C.PrototypeTournament[];
  readonly onClose?: () => void;
}
const LBL = {
  running: '竞速执行中',
  ready: '待选型合入',
  promoted: '已合入胜出',
  discarded: '已全部丢弃',
} as const;
const upsert = (xs: readonly C.PrototypeTournament[], n: C.PrototypeTournament) =>
  xs.some((t) => t.id === n.id) ? xs.map((t) => (t.id === n.id ? n : t)) : [n, ...xs];
const meta = (c: C.TournamentCandidate) => {
  const n = c.netLines >= 0 ? `+${c.netLines}` : c.netLines;
  const v =
    c.verifyExitCode === null
      ? '未运行'
      : c.verifyExitCode
        ? `失败 (${c.verifyExitCode})`
        : '通过 (0)';
  return `净增行: ${n} (+${c.additions}/-${c.deletions}, ${c.filesChanged}文件) · 耗时: ${c.durationMs ?? '—'}ms · 测试: ${v}`;
};

export function PrototypeTournamentPanel(p: Props): ReactElement {
  const enabled = p.rosterAgents.filter((a) => a.enabled && a.permissionMode !== 'readonly_review');
  const skippedReadonlyCount = p.rosterAgents.filter(
    (a) => a.enabled && a.permissionMode === 'readonly_review',
  ).length;
  const api = S.getSharedApiClient();
  const [trns, setTrns] = useState(p.initialTournaments ?? []);
  const [f, setF] = useState({ title: '', prompt: '', verify: '' });
  const [sel, setSel] = useState<readonly string[]>(() => enabled.slice(0, 2).map((a) => a.id));
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [err, setErr] = useState<string | null>(null);
  const [openDiff, setOpenDiff] = useState<string | null>(null);
  const [fuse, setFuse] = useState<[string, string, C.HighRiskDiffFuseReport] | null>(null);

  useEffect(() => {
    let dead = false;
    if (p.autoFetch)
      api.listTournaments(p.workspaceId).then(
        (r) => !dead && setTrns(r.tournaments),
        (e) => !dead && setErr(String(e)),
      );
    const off = S.registerDomainEventListener((ev) => {
      const t = (ev.payload as { tournament?: C.PrototypeTournament } | null)?.tournament;
      if (ev.event_type === 'tournament.updated' && t?.workspaceId === p.workspaceId)
        setTrns((q) => upsert(q, t));
    });
    return () => ((dead = true), off());
  }, [p.workspaceId, p.autoFetch]);

  const run = (
    key: string,
    fn: () => Promise<{ tournament: C.PrototypeTournament }>,
    onFuse?: (e: ApiClientError) => boolean,
  ) => {
    setBusy((q) => ({ ...q, [key]: true }));
    setErr(null);
    void fn()
      .then(
        (r) => (setFuse(null), setTrns((q) => upsert(q, r.tournament))),
        (e) =>
          !(e instanceof ApiClientError && onFuse?.(e)) &&
          setErr(e instanceof Error ? e.message : '操作失败。'),
      )
      .finally(() => setBusy((q) => ({ ...q, [key]: false })));
  };
  const b = (t: string, fn: () => void, v: 'primary' | 'danger' | 'ghost' = 'ghost', d = false) => (
    <Button size="sm" variant={v} disabled={d} onClick={fn}>
      {t}
    </Button>
  );
  const launch = () => {
    const title = f.title.trim(),
      prompt = f.prompt.trim();
    if (sel.length < 2 || sel.length > 3 || !title || !prompt)
      return setErr('请填写标题、提示词并选择 2–3 个不同模型族的执行者。');
    run('launch', () =>
      api
        .createTournament(p.workspaceId, {
          channelId: p.channelId,
          planId: p.planId ?? null,
          title,
          prompt,
          candidateAgentIds: [...sel],
          verifyCommand: f.verify.trim() || null,
        })
        .then((r) => (setF((q) => ({ ...q, title: '', prompt: '' })), r)),
    );
  };
  const promote = (tid: string, cid: string, fp?: string) =>
    run(
      tid,
      () =>
        api.promoteTournamentCandidate(tid, {
          candidateId: cid,
          highRiskFuseAck: fp ? true : undefined,
          highRiskFuseFingerprint: fp,
        }),
      (e) => {
        const hr = (e.details as { highRiskFuse?: C.HighRiskDiffFuseReport } | null)?.highRiskFuse;
        return e.code === 'HIGH_RISK_DIFF_FUSE' && hr ? (setFuse([tid, cid, hr]), true) : false;
      },
    );
  const field = (k: 'title' | 'verify', label: string, ph: string, cls = '') => (
    <input
      aria-label={label}
      className={`text-input${cls}`}
      placeholder={ph}
      value={f[k]}
      onChange={(e) => setF({ ...f, [k]: e.target.value })}
    />
  );
  const cand = (t: C.PrototypeTournament, c: C.TournamentCandidate) => {
    const k = `${t.id}:${c.candidateId}`,
      win = t.winnerCandidateId === c.candidateId,
      open = openDiff === k,
      pre = open && c.unifiedDiff ? c.unifiedDiff : c.diffSummary,
      warn = c.highRiskFuseTriggered ? `触发高风险熔断 ${c.errorMessage ?? ''}` : c.errorMessage;
    return (
      <div key={c.candidateId} className={`tournament-candidate-col${win ? ' is-winner' : ''}`}>
        <div>
          <strong>{c.displayName}</strong> <span className="chip">{c.modelFamily}</span>
          {win && <span className="chip chip--add">胜出</span>}
        </div>
        <div className="secondary">{meta(c)}</div>
        {warn && <span className="text-danger">{warn}</span>}
        {pre && <pre className="tournament-diff-preview mono">{pre}</pre>}
        {c.unifiedDiff && b(open ? '收起 Diff' : '查看 Diff', () => setOpenDiff(open ? null : k))}
        {t.status === 'ready' &&
          c.status === 'completed' &&
          b('胜出并合入', () => promote(t.id, c.candidateId), 'primary', Boolean(busy[t.id]))}
      </div>
    );
  };
  const ack = () => fuse && promote(fuse[0], fuse[1], fuse[2].fingerprint);
  const drop = (id: string) => () => run(id, () => api.discardTournament(id, {}));
  const noGo = Boolean(busy['launch']) || sel.length < 2 || sel.length > 3;
  const toggle = (id: string) =>
    setSel((q) => (q.includes(id) ? q.filter((x) => x !== id) : q.length >= 3 ? q : [...q, id]));

  return (
    <section className="flat-section" role="region" aria-label="跨模型原型锦标赛">
      <div className="flat-section-head">
        <strong>跨模型原型锦标赛</strong>
        {p.onClose && b('收起', p.onClose)}
      </div>
      {err && (
        <div role="alert" className="fail-line">
          {err}
        </div>
      )}
      <div className="tournament-compare-grid">
        {field('title', '锦标赛标题', '原型方案标题')}
        {field('verify', '验证命令', '验证命令（可选）', ' mono')}
      </div>
      <textarea
        aria-label="锦标赛提示词"
        className="text-input"
        rows={2}
        placeholder="描述待并发探索的原型需求……"
        value={f.prompt}
        onChange={(e) => setF({ ...f, prompt: e.target.value })}
      />
      <div className="row-wrap">
        {enabled.map((a) => (
          <label key={a.id} className="checkbox-label">
            <input type="checkbox" checked={sel.includes(a.id)} onChange={() => toggle(a.id)} />
            {a.displayName} ({a.model ?? a.adapterId})
          </label>
        ))}
        {skippedReadonlyCount > 0 ? (
          <span className="muted text-xs">已自动排除 {skippedReadonlyCount} 个只读审查角色</span>
        ) : null}
        {b(`发起 2–3 路竞速 (${sel.length})`, launch, 'primary', noGo)}
      </div>
      {fuse && (
        <div role="alert" className="surface-card warning">
          <strong>高风险改动熔断</strong>
          <div className="secondary">
            {fuse[2].hits.map((h) => `${h.category}:${h.filePath}`).join(', ')}
          </div>
          <div className="row-wrap">
            {b('确认风险并合入', ack, 'danger', Boolean(busy[fuse[0]]))}
            {b('取消', () => setFuse(null))}
          </div>
        </div>
      )}
      {trns.map((t) => (
        <div key={t.id}>
          <div className="flat-section-head">
            <span>
              <strong>{t.title}</strong> <span className="chip">{LBL[t.status]}</span>
            </span>
            {(t.status === 'running' || t.status === 'ready') &&
              b('全部丢弃', drop(t.id), 'danger', Boolean(busy[t.id]))}
          </div>
          <div className="tournament-compare-grid">{t.candidates.map((c) => cand(t, c))}</div>
        </div>
      ))}
    </section>
  );
}
