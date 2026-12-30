import crypto from 'node:crypto';
import * as C from '@agent-delegate/contracts';
import { buildDeliberateDecisionKey } from '../../domain/plan/spec-trace-policy.js';
import { inferModelFamily, type ModelFamily } from '../../domain/routing/model-family.js';
import type * as R from '../../ports/repositories.js';
import type { EventBusFullPort } from '../../ports/runtime.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  DEFAULT_WORKTREE_MAX_SLOTS,
  type PrototypeTournamentWorktreePort,
  type TournamentWorktreeSlot,
  type WorktreeSnapshotServicePort,
} from '../../ports/worktree.js';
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
  worktreeSnapshotService?: WorktreeSnapshotServicePort;
  tournamentWorktree: PrototypeTournamentWorktreePort;
  driverRunService: DriverRunService;
  eventBus: EventBusFullPort;
  isStoreOpen?: () => boolean;
}

type Active = {
  ctrl: AbortController;
  runs: Set<string>;
  done?: Promise<void>;
  discardRequested?: boolean;
  discardPromise?: Promise<C.DiscardTournamentResponse>;
  finalizePromise?: Promise<{ tournament: C.PrototypeTournament }>;
};
function fail(status: number, code: string, msg: string): never {
  throw new DaemonServiceError(status, code, msg);
}
const rethrowWorktreeError = (e: unknown): never => {
  if (e instanceof WorktreeManagerError)
    throw new DaemonServiceError(e.statusCode, e.code, e.message, { details: e.details, cause: e });
  throw e;
};
function parse<T>(
  s: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { issues?: unknown } } },
  raw: unknown,
  code: string,
): T {
  const p = s.safeParse(raw);
  if (p.success && p.data !== undefined) return p.data;
  throw new DaemonServiceError(400, code, `Invalid ${code.toLowerCase()}.`, {
    details: p.error?.issues,
  });
}
const fmt = (c: C.TournamentCandidate) =>
  `${c.displayName} (${c.modelFamily}, net ${c.netLines}, ${c.durationMs ?? 0}ms, verify=${c.verifyExitCode ?? 'n/a'})`;
const iso = () => new Date().toISOString();

export class PrototypeTournamentService {
  private readonly active = new Map<string, Active>();
  private readonly mutating = new Set<string>();
  private readonly wsSlotQueue = new Map<string, Promise<void>>();
  private readonly inflightCreates = new Set<Promise<unknown>>();
  private disposed = false;
  constructor(private readonly d: PrototypeTournamentServiceDeps) {}

  private withWsSlotQueue<T>(wsId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.wsSlotQueue.get(wsId) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.wsSlotQueue.set(wsId, tail);
    return run.finally(() => this.wsSlotQueue.get(wsId) === tail && this.wsSlotQueue.delete(wsId));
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
  private patchCand(tid: string, cid: string, p: Partial<C.TournamentCandidate>) {
    const cur = this.open() ? this.d.repos.prototypeTournaments.findById(tid) : null;
    if (cur)
      this.save(tid, {
        candidates: cur.candidates.map((c) => (c.candidateId === cid ? { ...c, ...p } : c)),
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
    slot: TournamentWorktreeSlot,
    ag: C.RosterAgent,
    entry: Active,
  ) {
    const tid = trn.id,
      cid = slot.candidateId,
      sid = `trn_${tid}_${cid}`,
      t0 = Date.now();
    const runs = this.d.driverRunService,
      wt = this.d.tournamentWorktree,
      cwd = slot.worktreePath;
    let runId: string | null = null,
      patch: Partial<C.TournamentCandidate> = { status: 'failed' };
    try {
      if (entry.ctrl.signal.aborted || this.disposed) throw new Error('Aborted.');
      const { channelId, prompt, timeoutMs, verifyCommand: cmd } = body;
      const req = {
        workspaceId: trn.workspaceId,
        channelId,
        rosterAgentId: ag.id,
        adapterId: ag.adapterId,
        model: ag.model ?? undefined,
        sessionId: sid,
        prompt,
        cwd,
        workspaceBound: true,
        readOnly: false,
        allowPaths: [] as string[],
        timeoutMs,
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
      if (entry.ctrl.signal.aborted || this.disposed) await runs.abort(runId).catch(() => {});
      const c = await runs.waitForRun(runId),
        sum = c.text.trim() || null,
        sig = entry.ctrl.signal;
      const st = c.status === 'aborted' ? 'aborted' : 'failed';
      if (c.status === 'completed') {
        const ev = await wt.evaluateCandidate(tid, slot, cmd, timeoutMs, sig);
        patch = { status: 'completed', summary: sum, ...ev };
      } else patch = { status: st, summary: sum, errorMessage: c.error ?? `Run ${c.status}` };
    } catch (e) {
      patch = {
        status: entry.ctrl.signal.aborted ? 'aborted' : 'failed',
        errorMessage: e instanceof Error ? e.message : String(e),
      };
    } finally {
      this.patchCand(tid, cid, { ...patch, durationMs: Math.max(0, Date.now() - t0) });
      if (runId) entry.runs.delete(runId);
      await runs.disposeSession(sid).catch(() => {});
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
    if (this.disposed) fail(503, 'TOURNAMENT_DISPOSED', 'Service disposed.');
    const r = this.d.repos,
      ws = this.ws(workspaceId, true),
      repoPath = ws.repoPath!;
    const body = parse(C.CreateTournamentRequestSchema, rawInput, 'INVALID_BODY'),
      ch = r.channels.findById(body.channelId);
    if (!ch || ch.workspaceId !== ws.id) return fail(404, 'CHANNEL_NOT_FOUND', 'Channel missing.');
    if (body.planId != null && r.executionPlans.findById(body.planId)?.workspaceId !== ws.id)
      fail(404, 'PLAN_NOT_FOUND', 'ExecutionPlan not found.');
    const picked = this.pickAgents(body.candidateAgentIds),
      snap = this.d.worktreeSnapshotService,
      tid = `trn_${crypto.randomUUID()}`,
      wt = this.d.tournamentWorktree;
    return this.track(
      (async () => {
        const { slots, trn, entry } = await this.withWsSlotQueue(ws.id, async () => {
          if (this.disposed) fail(503, 'TOURNAMENT_DISPOSED', 'Service disposed.');
          const liveSlots = r.prototypeTournaments
            .listByWorkspace(ws.id)
            .filter((t) => t.status === 'running' || t.status === 'ready')
            .reduce((n, t) => n + t.candidates.length, 0);
          const cap = DEFAULT_WORKTREE_MAX_SLOTS - picked.length - liveSlots;
          if (snap) await snap.enforceRollingRetentionLimit(ws.id, Math.max(0, cap), { repoPath });
          const prot = snap
            ? (r.worktreeSnapshots?.listActiveLru(ws.id) ?? []).filter(
                (s) => snap.isSnapshotProtected(s).protected,
              ).length
            : 0;
          if (prot > cap) fail(409, 'WORKTREE_SLOTS_EXHAUSTED', 'Worktree slots exhausted.');
          const cids = picked.map((_, i) => `cand_${i + 1}`),
            branch = body.targetBranch ?? ws.defaultBranch ?? undefined;
          const slots = await wt
            .prepareCandidateWorktrees(tid, repoPath, cids, branch, ws.worktreeInclude)
            .catch(rethrowWorktreeError);
          if (this.disposed) {
            await wt.cleanupTournamentWorktrees(tid, repoPath, slots).catch(() => []);
            fail(503, 'TOURNAMENT_DISPOSED', 'Service disposed.');
          }
          const candidates = slots.map((s, i) =>
            C.TournamentCandidateSchema.parse({
              ...s,
              rosterAgentId: picked[i]!.ag.id,
              displayName: picked[i]!.ag.displayName,
              adapterId: picked[i]!.ag.adapterId,
              model: picked[i]!.ag.model ?? null,
              modelFamily: picked[i]!.fam,
            }),
          );
          const trn = r.prototypeTournaments.create({
            id: tid,
            workspaceId: ws.id,
            channelId: ch.id,
            planId: body.planId ?? null,
            title: body.title,
            prompt: body.prompt,
            baseRef: slots[0]!.baseCommit,
            status: 'running',
            candidates,
          });
          this.emit(trn);
          const entry: Active = { ctrl: new AbortController(), runs: new Set() };
          this.active.set(tid, entry);
          return { slots, trn, entry };
        });
        entry.done = Promise.allSettled(
          slots.map((s, i) => this.runCand(trn, body, s, picked[i]!.ag, entry)),
        ).then(() => undefined);
        try {
          await entry.done;
          if (entry.discardRequested && entry.discardPromise)
            return { tournament: (await entry.discardPromise).tournament };
          entry.finalizePromise = this.lock(tid, async () => {
            const cur = this.open() ? r.prototypeTournaments.findById(tid) : null;
            if (!cur || cur.status === 'discarded') return { tournament: cur ?? trn };
            const aborted = this.disposed || entry.ctrl.signal.aborted;
            if (aborted) await this.cleanWt(repoPath, cur);
            return {
              tournament: this.save(tid, { status: aborted ? 'discarded' : 'ready' }, cur) ?? cur,
            };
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
    try {
      return await fn();
    } finally {
      this.mutating.delete(tid);
    }
  }

  async promoteCandidate(tournamentId: string, rawInput: unknown) {
    const tid = parse(C.EntityIdSchema, tournamentId, 'INVALID_ID'),
      body = parse(C.PromoteTournamentRequestSchema, rawInput, 'INVALID_BODY');
    return this.lock(tid, async () => {
      const r = this.d.repos,
        trn =
          r.prototypeTournaments.findById(tid) ?? fail(404, 'TOURNAMENT_NOT_FOUND', 'Not found.');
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
        wt = this.d.tournamentWorktree;
      const merge = await wt
        .promoteCandidateToTarget(trn.id, win, rp, trn.baseRef, br, body)
        .catch(rethrowWorktreeError);
      const rej = trn.candidates.filter((c) => c.candidateId !== win.candidateId),
        rec = r.deliberateDecisions && rej.length > 0 ? 1 : 0;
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
      const wId = win.candidateId;
      const tournament =
        this.save(trn.id, { status: 'promoted', winnerCandidateId: wId }, trn) ?? trn;
      return { tournament, promotedCandidateId: wId, ...merge, recordedDecisionCount: rec };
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
        await cur.done?.catch(() => {});
        await cur.finalizePromise?.catch(() => {});
      }
      return this.lock(tid, async () => {
        const r = this.d.repos,
          trn =
            r.prototypeTournaments.findById(tid) ?? fail(404, 'TOURNAMENT_NOT_FOUND', 'Not found.');
        if (trn.status === 'promoted' || trn.status === 'discarded')
          fail(409, 'INVALID_TOURNAMENT_STATUS', `Tournament is "${trn.status}".`);
        const cleaned = await this.cleanWt(r.workspaces.findById(trn.workspaceId)?.repoPath, trn);
        return {
          tournament: this.save(trn.id, { status: 'discarded' }, trn) ?? trn,
          cleanedWorktreePaths: [...cleaned],
        };
      });
    };
    if (!cur) return work();
    cur.discardRequested = true;
    return (cur.discardPromise = work());
  }

  abortAll() {
    this.disposed = true;
    for (const e of this.active.values()) {
      e.ctrl.abort();
      for (const r of e.runs) void this.d.driverRunService.abort(r).catch(() => {});
    }
  }
  async dispose() {
    this.abortAll();
    await Promise.allSettled([...this.wsSlotQueue.values(), ...this.inflightCreates]);
  }
}
