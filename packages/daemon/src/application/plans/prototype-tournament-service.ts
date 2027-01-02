import crypto from 'node:crypto';
import * as C from '@agent-delegate/contracts';
import { buildDeliberateDecisionKey } from '../../domain/plan/spec-trace-policy.js';
import { inferModelFamily, type ModelFamily } from '../../domain/routing/model-family.js';
import type * as R from '../../ports/repositories.js';
import type { EventBusFullPort } from '../../ports/runtime.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';
import type * as W from '../../ports/worktree.js';
import type { DriverRunService } from '../runs/index.js';

interface PrototypeTournamentServiceDeps {
  repos: {
    workspaces: R.WorkspacesRepositoryPort;
    channels: R.ChannelsRepositoryPort;
    rosterAgents: R.RosterAgentsRepositoryPort;
    executionPlans: R.ExecutionPlansRepositoryPort;
    deliberateDecisions?: R.DeliberateDecisionsRepositoryPort;
    prototypeTournaments: R.PrototypeTournamentsRepositoryPort;
    worktreeSnapshots?: R.WorktreeSnapshotsRepositoryPort;
  };
  worktreeSnapshotService?: W.WorktreeSnapshotServicePort;
  tournamentWorktree: W.PrototypeTournamentWorktreePort;
  driverRunService: DriverRunService;
  eventBus: EventBusFullPort;
  isStoreOpen?: () => boolean;
}
type Active = {
  ctrl: AbortController;
  runs: Set<string>;
  done?: Promise<void>;
  discardPromise?: Promise<C.DiscardTournamentResponse>;
  finalizePromise?: Promise<{ tournament: C.PrototypeTournament }>;
};
function fail(status: number, code: string, msg: string): never {
  throw new DaemonServiceError(status, code, msg);
}
const rethrowWt = (e: unknown): never => {
  if (e instanceof WorktreeManagerError)
    throw new DaemonServiceError(e.statusCode, e.code, e.message, { details: e.details, cause: e });
  throw e;
};
function parse<T>(
  s: { safeParse: (v: unknown) => { success: boolean; data?: T } },
  raw: unknown,
  code: string,
): T {
  const p = s.safeParse(raw);
  if (!p.success || p.data === undefined) fail(400, code, code);
  return p.data;
}
const fmt = (c: C.TournamentCandidate) =>
  `${c.displayName} (${c.modelFamily}, net ${c.netLines}, ${c.durationMs ?? 0}ms, verify=${c.verifyExitCode ?? 'n/a'})`;
const iso = () => new Date().toISOString();
const noop = () => undefined;

export class PrototypeTournamentService {
  private readonly active = new Map<string, Active>();
  private readonly mutating = new Set<string>();
  private readonly wsSlotQueue = new Map<string, Promise<void>>();
  private readonly inflightCreates = new Set<Promise<unknown>>();
  private disposed = false;
  constructor(private readonly d: PrototypeTournamentServiceDeps) {}

  private chk() {
    if (this.disposed) fail(503, 'TOURNAMENT_DISPOSED', 'Service disposed.');
  }
  private withWsSlotQueue<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.wsSlotQueue.get(id) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(noop, noop);
    this.wsSlotQueue.set(id, tail);
    return run.finally(() => this.wsSlotQueue.get(id) === tail && this.wsSlotQueue.delete(id));
  }
  private track<T>(p: Promise<T>): Promise<T> {
    this.inflightCreates.add(p);
    return p.finally(() => this.inflightCreates.delete(p));
  }
  private open = () => this.d.isStoreOpen?.() ?? true;
  private emit(t: C.PrototypeTournament) {
    try {
      this.d.eventBus.publish({
        event_type: 'tournament.updated',
        workspace_id: t.workspaceId,
        channel_id: t.channelId,
        created_at: t.updatedAt,
        payload: { tournament: t },
      });
    } catch {}
  }
  private save(id: string, p: R.UpdatePrototypeTournamentInputPort, fb?: C.PrototypeTournament) {
    const t = this.open()
      ? this.d.repos.prototypeTournaments.update(id, { ...p, updatedAt: iso() })
      : null;
    if (t) this.emit(t);
    return t ?? fb;
  }
  private get(id: string) {
    return (
      this.d.repos.prototypeTournaments.findById(id) ??
      fail(404, 'TOURNAMENT_NOT_FOUND', 'Not found.')
    );
  }
  private patchCand(tid: string, cid: string, p: Partial<C.TournamentCandidate>) {
    const t = this.open() ? this.d.repos.prototypeTournaments.findById(tid) : null;
    if (t)
      this.save(tid, {
        candidates: t.candidates.map((c) => (c.candidateId === cid ? { ...c, ...p } : c)),
      });
  }
  private ws(id: string, git = false) {
    const ws =
      this.d.repos.workspaces.findById(parse(C.EntityIdSchema, id, 'INVALID_ID')) ??
      fail(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
    if (git && (ws.kind !== 'git' || !ws.repoPath))
      fail(400, 'NOT_GIT_BOUND', 'Workspace is not Git-bound.');
    return ws;
  }
  private pickAgents(ids: readonly string[]) {
    if (new Set(ids).size !== ids.length)
      fail(400, 'SAME_FAMILY_TOURNAMENT_NOT_ALLOWED', 'Duplicate candidate.');
    const fams = new Set<ModelFamily>(),
      other = new Set<C.AdapterId>();
    return ids.map((id) => {
      const ag =
        this.d.repos.rosterAgents.findById(id) ??
        fail(404, 'ROSTER_AGENT_NOT_FOUND', `Missing "${id}".`);
      if (!ag.enabled) fail(400, 'ROSTER_AGENT_DISABLED', `Disabled "${id}".`);
      if (ag.permissionMode === 'readonly_review') {
        fail(
          400,
          'READONLY_CANDIDATE_NOT_ALLOWED',
          `Read-only role "${ag.displayName}" cannot participate in a code tournament.`,
        );
      }
      const fam = inferModelFamily(ag.adapterId, ag.model);
      if ((fam === 'other' && other.has(ag.adapterId)) || fams.has(fam))
        fail(400, 'SAME_FAMILY_TOURNAMENT_NOT_ALLOWED', `Duplicate "${fam}".`);
      if (fam === 'other') other.add(ag.adapterId);
      fams.add(fam);
      return { ag, fam };
    });
  }

  private async runCand(
    trn: C.PrototypeTournament,
    body: C.CreateTournamentRequestInput,
    slot: W.TournamentWorktreeSlot,
    ag: C.RosterAgent,
    entry: Active,
  ) {
    const tid = trn.id,
      cid = slot.candidateId,
      sid = `trn_${tid}_${cid}`,
      t0 = Date.now(),
      runs = this.d.driverRunService,
      cwd = slot.worktreePath,
      sig = entry.ctrl.signal;
    let runId: string | null = null,
      patch: Partial<C.TournamentCandidate> = { status: 'failed' };
    try {
      if (sig.aborted || this.disposed) throw new Error('Aborted.');
      const req = {
        workspaceId: trn.workspaceId,
        channelId: body.channelId,
        rosterAgentId: ag.id,
        adapterId: ag.adapterId,
        model: ag.model ?? undefined,
        sessionId: sid,
        prompt: body.prompt,
        cwd,
        workspaceBound: true,
        readOnly: false,
        allowPaths: [] as string[],
        timeoutMs: body.timeoutMs,
      };
      const opts = {
        mcpSessionRole: 'executor',
        allowWholeWorkspace: true,
        isolationMode: 'worktree',
        worktreePath: cwd,
        suppressBusEvents: true,
      } as const;
      runId = (await runs.create(req, opts)).runId;
      entry.runs.add(runId);
      this.patchCand(tid, cid, { status: 'running', runId });
      if (sig.aborted || this.disposed) await runs.abort(runId).catch(noop);
      const ev = this.d.tournamentWorktree;
      const c = await runs.waitForRun(runId),
        sum = c.text.trim() || null,
        res =
          c.status === 'completed'
            ? await ev.evaluateCandidate(tid, slot, body.verifyCommand, body.timeoutMs, sig)
            : null;
      patch = res
        ? { status: 'completed', summary: sum, ...res }
        : {
            status: c.status === 'aborted' ? 'aborted' : 'failed',
            summary: sum,
            errorMessage: c.error ?? `Run ${c.status}`,
          };
    } catch (e) {
      patch = {
        status: sig.aborted ? 'aborted' : 'failed',
        errorMessage: e instanceof Error ? e.message : String(e),
      };
    } finally {
      this.patchCand(tid, cid, { ...patch, durationMs: Math.max(0, Date.now() - t0) });
      if (runId) entry.runs.delete(runId);
      await runs.disposeSession(sid).catch(noop);
    }
  }

  listTournaments(workspaceId: string) {
    const ws = this.ws(workspaceId);
    return {
      workspaceId: ws.id,
      tournaments: this.d.repos.prototypeTournaments.listByWorkspace(ws.id),
    };
  }

  async createAndRunTournament(workspaceId: string, rawInput: unknown) {
    this.chk();
    const r = this.d.repos,
      pt = r.prototypeTournaments,
      ws = this.ws(workspaceId, true),
      rp = ws.repoPath!;
    const body = parse(C.CreateTournamentRequestSchema, rawInput, 'INVALID_BODY'),
      ch = r.channels.findById(body.channelId);
    if (!ch || ch.workspaceId !== ws.id) fail(404, 'CHANNEL_NOT_FOUND', 'Channel missing.');
    if (body.planId != null && r.executionPlans.findById(body.planId)?.workspaceId !== ws.id)
      fail(404, 'PLAN_NOT_FOUND', 'ExecutionPlan not found.');
    const picked = this.pickAgents(body.candidateAgentIds),
      snap = this.d.worktreeSnapshotService,
      tid = `trn_${crypto.randomUUID()}`,
      wt = this.d.tournamentWorktree;
    return this.track(
      (async () => {
        const { slots, trn, entry } = await this.withWsSlotQueue(ws.id, async () => {
          this.chk();
          let live = 0;
          for (const t of pt.listByWorkspace(ws.id))
            if (t.status === 'running' || t.status === 'ready') live += t.candidates.length;
          const cap = DEFAULT_WORKTREE_MAX_SLOTS - picked.length - live;
          if (snap)
            await snap.enforceRollingRetentionLimit(ws.id, Math.max(0, cap), { repoPath: rp });
          const prot = snap
            ? (r.worktreeSnapshots?.listActiveLru(ws.id) ?? []).filter(
                (s) => snap.isSnapshotProtected(s).protected,
              ).length
            : 0;
          if (prot > cap) fail(409, 'WORKTREE_SLOTS_EXHAUSTED', 'Worktree slots exhausted.');
          const cids = picked.map((_, i) => `cand_${i + 1}`),
            br = body.targetBranch ?? ws.defaultBranch ?? undefined,
            slots = await wt
              .prepareCandidateWorktrees(tid, rp, cids, br, ws.worktreeInclude)
              .catch(rethrowWt);
          if (this.disposed) {
            await wt.cleanupTournamentWorktrees(tid, rp, slots).catch(() => []);
            this.chk();
          }
          const trn = pt.create({
            id: tid,
            workspaceId: ws.id,
            channelId: ch.id,
            planId: body.planId ?? null,
            title: body.title,
            prompt: body.prompt,
            baseRef: slots[0]!.baseCommit,
            status: 'running',
            candidates: slots.map((s, i) =>
              C.TournamentCandidateSchema.parse({
                ...s,
                rosterAgentId: picked[i]!.ag.id,
                displayName: picked[i]!.ag.displayName,
                adapterId: picked[i]!.ag.adapterId,
                model: picked[i]!.ag.model ?? null,
                modelFamily: picked[i]!.fam,
              }),
            ),
          });
          this.emit(trn);
          const entry: Active = { ctrl: new AbortController(), runs: new Set() };
          this.active.set(tid, entry);
          return { slots, trn, entry };
        });
        entry.done = Promise.allSettled(
          slots.map((s, i) => this.runCand(trn, body, s, picked[i]!.ag, entry)),
        ).then(noop);
        try {
          await entry.done;
          if (entry.discardPromise) return { tournament: (await entry.discardPromise).tournament };
          entry.finalizePromise = this.lock(tid, async () => {
            const cur = this.open() ? pt.findById(tid) : null;
            if (!cur || cur.status === 'discarded') return { tournament: cur ?? trn };
            const status = this.disposed || entry.ctrl.signal.aborted ? 'discarded' : 'ready';
            if (status === 'discarded') await this.cleanWt(rp, cur);
            return { tournament: this.save(tid, { status }, cur) ?? cur };
          });
          return await entry.finalizePromise;
        } finally {
          this.active.delete(tid);
        }
      })(),
    );
  }

  private cleanWt(rp: string | null | undefined, t: C.PrototypeTournament) {
    return rp
      ? this.d.tournamentWorktree.cleanupTournamentWorktrees(t.id, rp, t.candidates).catch(() => [])
      : Promise.resolve([]);
  }
  private async lock<T>(tid: string, fn: () => Promise<T>): Promise<T> {
    if (this.mutating.has(tid)) fail(409, 'TOURNAMENT_BUSY', 'Tournament operation in progress.');
    this.mutating.add(tid);
    return fn().finally(() => this.mutating.delete(tid));
  }

  async promoteCandidate(tournamentId: string, rawInput: unknown) {
    const tid = parse(C.EntityIdSchema, tournamentId, 'INVALID_ID'),
      body = parse(C.PromoteTournamentRequestSchema, rawInput, 'INVALID_BODY');
    return this.lock(tid, async () => {
      const r = this.d.repos,
        trn = this.get(tid);
      if (trn.status !== 'ready')
        fail(409, 'INVALID_TOURNAMENT_STATUS', `Tournament is "${trn.status}".`);
      const win =
        trn.candidates.find((c) => c.candidateId === body.candidateId) ??
        fail(404, 'CANDIDATE_NOT_FOUND', 'Candidate not found.');
      if (win.status !== 'completed' || !win.headCommit)
        fail(409, 'CANDIDATE_NOT_READY', `Candidate is "${win.status}".`);
      const ws = this.ws(trn.workspaceId, true),
        rp = ws.repoPath!,
        br = ws.defaultBranch ?? undefined,
        merge = await this.d.tournamentWorktree
          .promoteCandidateToTarget(trn.id, win, rp, trn.baseRef, br, body)
          .catch(rethrowWt);
      const rej = trn.candidates.filter((c) => c.candidateId !== win.candidateId),
        rec = r.deliberateDecisions && rej.length ? 1 : 0;
      if (rec)
        r.deliberateDecisions!.upsert({
          workspaceId: ws.id,
          planId: trn.planId,
          decisionKey: buildDeliberateDecisionKey('tournament_alt', `${trn.id}:${trn.title}`),
          title: `原型锦标赛选型：${trn.title}（胜出：${win.displayName}）`,
          rationale: `Selected ${fmt(win)}.`,
          rejectedAlternatives: rej.map(fmt),
          status: 'active',
          updatedAt: iso(),
        });
      await this.cleanWt(rp, trn);
      const wId = win.candidateId,
        t = this.save(trn.id, { status: 'promoted', winnerCandidateId: wId }, trn) ?? trn;
      return { tournament: t, promotedCandidateId: wId, ...merge, recordedDecisionCount: rec };
    });
  }

  async discardTournament(tournamentId: string, rawInput?: unknown) {
    const tid = parse(C.EntityIdSchema, tournamentId, 'INVALID_ID');
    if (rawInput !== undefined) parse(C.DiscardTournamentRequestSchema, rawInput, 'INVALID_BODY');
    const cur = this.active.get(tid);
    if (cur?.discardPromise) return cur.discardPromise;
    const work = async () => {
      if (cur) {
        cur.ctrl.abort();
        await Promise.allSettled([...cur.runs].map((rid) => this.d.driverRunService.abort(rid)));
        await cur.done?.catch(noop);
        await cur.finalizePromise?.catch(noop);
      }
      return this.lock(tid, async () => {
        const trn = this.get(tid);
        if (trn.status === 'promoted' || trn.status === 'discarded')
          fail(409, 'INVALID_TOURNAMENT_STATUS', `Tournament is "${trn.status}".`);
        const rp = this.d.repos.workspaces.findById(trn.workspaceId)?.repoPath;
        const cleaned = await this.cleanWt(rp, trn);
        return {
          tournament: this.save(trn.id, { status: 'discarded' }, trn) ?? trn,
          cleanedWorktreePaths: [...cleaned],
        };
      });
    };
    return cur ? (cur.discardPromise = work()) : work();
  }

  abortAll() {
    this.disposed = true;
    for (const e of this.active.values()) {
      e.ctrl.abort();
      for (const r of e.runs) void this.d.driverRunService.abort(r).catch(noop);
    }
  }
  async dispose() {
    this.abortAll();
    await Promise.allSettled([...this.wsSlotQueue.values(), ...this.inflightCreates]);
  }
}
