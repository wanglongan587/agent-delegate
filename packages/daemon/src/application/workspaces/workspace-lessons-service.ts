import * as C from '@agent-delegate/contracts';
import { extractPathsFromToolInput } from '../../domain/runs/run-policy.js';
import {
  clusterCorrectionSignals,
  summarizePromptTelemetry,
} from '../../domain/workspaces/lessons-cluster-policy.js';
import { computeSkillReadHitRates } from '../../domain/workspaces/prompt-budget-policy.js';
import type {
  SkillsIndexRepositoryPort,
  WorkspacesRepositoryPort,
} from '../../ports/repositories-core.js';
import type { EventBusFullPort } from '../../ports/runtime.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { WorkspaceLessonsRepositoryPort } from '../../ports/workspace-lessons.js';

export interface WorkspaceLessonsServiceOptions {
  readonly workspacesRepo: WorkspacesRepositoryPort;
  readonly workspaceLessonsRepo: WorkspaceLessonsRepositoryPort;
  readonly skillsIndexRepo?: SkillsIndexRepositoryPort;
  readonly eventBus: Pick<EventBusFullPort, 'publish' | 'addListener'>;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
  readonly nowMs?: () => number;
  readonly debounceMs?: number;
  readonly cooldownMs?: number;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
const isId = (v: unknown): v is string => C.EntityIdSchema.safeParse(v).success;
const fail = (status: number, code: string, msg: string, d?: unknown) =>
  new DaemonServiceError(status, code, msg, d !== undefined ? { details: d } : undefined);
const TRIGGERS = new Set([
  'plan.merged',
  'plan.adversarial_review_rejected',
  'turn_snapshot.rolled_back',
  'workspace.snapshot_rolled_back',
]);
function capSet<K, V>(map: Map<K, V>, k: K, v: V, max: number): void {
  if (map.has(k)) map.delete(k);
  else if (map.size >= max) map.delete(map.keys().next().value as K);
  map.set(k, v);
}

export class WorkspaceLessonsService {
  private readonly runMounts = new Map<
    string,
    { workspaceId: string; skills: { name: string; sandboxSkillMdPath: string }[] }
  >();
  private readonly readCache = new Map<
    string,
    { runId: string; workspaceId: string | null; paths: string[] }
  >();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastMs = new Map<string, number>();
  private readonly unsub: () => void;
  private disposed = false;

  constructor(private readonly opts: WorkspaceLessonsServiceOptions) {
    this.unsub = opts.eventBus.addListener((ev) => {
      try {
        this.onEvent(ev);
      } catch {
        /* non-throwing */
      }
    });
  }

  private ws(rawId: string): string {
    const p = C.EntityIdSchema.safeParse(rawId);
    if (!p.success) throw fail(400, 'INVALID_ID', `Invalid workspace id "${rawId}".`);
    if (!this.opts.workspacesRepo.findById(p.data))
      throw fail(404, 'WORKSPACE_NOT_FOUND', `Workspace "${p.data}" not found.`);
    return p.data;
  }

  listLessons(workspaceId: string, rawQuery?: unknown): C.ListWorkspaceLessonsResponse {
    const wsId = this.ws(workspaceId);
    const q = C.ListWorkspaceLessonsQuerySchema.safeParse(rawQuery ?? {});
    if (!q.success) throw fail(400, 'INVALID_QUERY', 'Invalid lessons query.', q.error.issues);
    const all = this.opts.workspaceLessonsRepo.listLessonsByWorkspace(wsId);
    const counts = { observed: 0, promotionReady: 0, hardened: 0, dismissed: 0 };
    for (const l of all) {
      if (l.status === 'observed') counts.observed += 1;
      else if (l.status === 'promotion_ready') counts.promotionReady += 1;
      else if (l.status === 'hardened') counts.hardened += 1;
      else counts.dismissed += 1;
    }
    const lessons = q.data.status ? all.filter((l) => l.status === q.data.status) : all;
    return { workspaceId: wsId, lessons, counts };
  }

  analyzeWorkspaceCorrections(
    workspaceId: string,
    rawBody?: unknown,
  ): C.AnalyzeWorkspaceLessonsResponse {
    const wsId = this.ws(workspaceId);
    const body = C.AnalyzeWorkspaceLessonsRequestSchema.safeParse(rawBody ?? {});
    if (!body.success) throw fail(400, 'INVALID_BODY', 'Invalid analyze body.', body.error.issues);
    const nowIso = body.data.nowIso ?? this.opts.now?.() ?? new Date().toISOString();
    this.lastMs.set(wsId, this.opts.nowMs?.() ?? Date.now());
    const repo = this.opts.workspaceLessonsRepo;
    const res = clusterCorrectionSignals(
      repo.listWorkspaceCorrectionSignals(wsId),
      repo.listLessonsByWorkspace(wsId),
      { nowIso },
    );
    const newlyPromotionReadyIds: string[] = [];
    for (const d of res.drafts) {
      const saved = repo.upsertLesson({ ...d, workspaceId: wsId, updatedAt: nowIso });
      if (d.newlyPromoted) {
        newlyPromotionReadyIds.push(saved.id);
        this.publishPromotion(saved, nowIso);
      }
    }
    return {
      workspaceId: wsId,
      analyzedSignalCount: res.normalizedCount,
      lessons: repo.listLessonsByWorkspace(wsId),
      newlyPromotionReadyIds,
    };
  }

  updateLessonStatus(
    workspaceId: string,
    lessonId: string,
    rawBody: unknown,
  ): C.WorkspaceLessonResponse {
    const wsId = this.ws(workspaceId);
    const lid = C.EntityIdSchema.safeParse(lessonId);
    if (!lid.success) throw fail(400, 'INVALID_ID', `Invalid lesson id "${lessonId}".`);
    const body = C.UpdateWorkspaceLessonStatusRequestSchema.safeParse(rawBody);
    if (!body.success) throw fail(400, 'INVALID_BODY', 'Invalid status body.', body.error.issues);
    const ex = this.opts.workspaceLessonsRepo.findLessonById(lid.data);
    if (!ex || ex.workspaceId !== wsId)
      throw fail(404, 'LESSON_NOT_FOUND', `Lesson "${lid.data}" not found.`);
    const nowIso = this.opts.now?.() ?? new Date().toISOString();
    const updated = this.opts.workspaceLessonsRepo.updateLessonStatus(ex.id, body.data.status, {
      updatedAt: nowIso,
    });
    if (!updated) throw fail(404, 'LESSON_NOT_FOUND', `Lesson "${ex.id}" not found.`);
    if (updated.status === 'promotion_ready' && ex.status !== 'promotion_ready')
      this.publishPromotion(updated, nowIso);
    return { lesson: updated };
  }

  getPromptTelemetry(workspaceId: string): C.WorkspacePromptTelemetryResponse {
    const wsId = this.ws(workspaceId);
    return summarizePromptTelemetry(
      wsId,
      this.opts.workspaceLessonsRepo.listSkillTelemetryByWorkspace(wsId),
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsub();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.readCache.clear();
    this.runMounts.clear();
  }

  private ready = () => !this.disposed && (this.opts.isStoreOpen?.() ?? true);

  private publishPromotion(l: C.WorkspaceLesson, nowIso: string): void {
    if (!this.ready()) return;
    const { suggestedCheckScript, howToFix, workspaceId, distinctDays } = l;
    const inboxCardDraft = {
      title: `Seen ${distinctDays.length}x: ${l.title}`,
      summary: `${l.ruleSummary} (${l.observationCount}x / ${distinctDays.length}d)`,
      distinctDaysCount: Math.max(1, distinctDays.length),
      observationCount: Math.max(1, l.observationCount),
      suggestedCheckScript,
      howToFix,
    };
    const payload = { workspaceId, lesson: l, inboxCardDraft, suggestedCheckScript, howToFix };
    try {
      this.opts.eventBus.publish({
        event_type: 'workspace.lesson_promotion_ready',
        workspace_id: workspaceId,
        created_at: nowIso,
        payload,
      });
    } catch {
      /* ignore */
    }
  }

  private scheduleAutoAnalyze(wsId: string): void {
    if (!this.ready() || !isId(wsId) || this.timers.has(wsId)) return;
    const elapsed = Math.max(0, (this.opts.nowMs?.() ?? Date.now()) - (this.lastMs.get(wsId) ?? 0));
    const cd = Math.max(0, this.opts.cooldownMs ?? 60_000);
    const delay = Math.max(this.opts.debounceMs ?? 5000, elapsed < cd ? cd - elapsed : 0, 0);
    // Keep timer ref'd until execution or dispose() (LESSONS.md #1).
    const t = setTimeout(() => {
      this.timers.delete(wsId);
      if (this.ready() && this.opts.workspacesRepo.findById(wsId))
        try {
          this.analyzeWorkspaceCorrections(wsId);
        } catch {
          /* */
        }
    }, delay);
    this.timers.set(wsId, t);
  }

  private onEvent(env: C.EventEnvelope): void {
    if (!this.ready() || typeof env.payload !== 'object' || env.payload === null) return;
    const p = env.payload as Record<string, unknown>;
    const repo = this.opts.workspaceLessonsRepo;
    const et = env.event_type;
    if (et === 'workspace.prompt_budget_evaluated') {
      const wsId = str(p['workspaceId']) ?? env.workspace_id;
      const runId = str(p['runId']) ?? env.run_id;
      if (!isId(wsId) || !runId) return;
      const rawPaths = Array.isArray(p['mountedSkillPaths']) ? p['mountedSkillPaths'] : [];
      const paths = rawPaths.filter((x): x is string => str(x) !== null);
      const skills: { name: string; sandboxSkillMdPath: string }[] = [];
      const names = Array.isArray(p['mountedSkillNames']) ? p['mountedSkillNames'] : [];
      for (let i = 0; i < names.length; i += 1) {
        const name = str(names[i]);
        if (!name) continue;
        const mp = paths.find((x) => x.replace(/\\/g, '/').includes(`/${name}/`)) ?? paths[i] ?? '';
        if (mp) skills.push({ name, sandboxSkillMdPath: mp });
        repo.recordSkillMount({ workspaceId: wsId, skillName: name, mountedAt: env.created_at });
      }
      capSet(this.runMounts, runId, { workspaceId: wsId, skills }, 512);
    } else if (et === 'agent.tool_call_started' || et === 'agent.tool_call_updated') {
      const tcId = str(p['toolCallId']);
      const runId = str(p['runId']) ?? env.run_id;
      if (p['category'] !== 'read' || !tcId || !runId || p['input'] === undefined) return;
      const paths = extractPathsFromToolInput(p['input']);
      if (!paths.length) return;
      const prev = this.readCache.get(tcId);
      const next = {
        runId,
        workspaceId: prev?.workspaceId ?? env.workspace_id,
        paths: [...new Set([...(prev?.paths ?? []), ...paths])],
      };
      capSet(this.readCache, tcId, next, 2048);
    } else if (et === 'agent.tool_call_finished') {
      const tcId = str(p['toolCallId']);
      const cached = tcId ? this.readCache.get(tcId) : undefined;
      if (tcId) this.readCache.delete(tcId);
      if (!cached || p['category'] !== 'read' || p['isError'] !== false || !cached.paths.length)
        return;
      const mount = this.runMounts.get(cached.runId);
      const wsId = cached.workspaceId ?? env.workspace_id ?? mount?.workspaceId ?? null;
      if (!isId(wsId)) return;
      const idx = this.opts.skillsIndexRepo?.list() ?? [];
      const cands = mount?.skills.length
        ? mount.skills
        : idx.map((s) => ({ name: s.name, sandboxSkillMdPath: s.skillMdPath }));
      for (const s of computeSkillReadHitRates(cands, cached.paths).skills) {
        if (s.hitCount > 0)
          repo.recordSkillReadHit({
            workspaceId: wsId,
            skillName: s.name,
            readHitAt: env.created_at,
          });
      }
    } else {
      const wsId = env.workspace_id ?? str(p['workspaceId']);
      const r =
        typeof p['run'] === 'object' && p['run'] !== null
          ? (p['run'] as Record<string, unknown>)
          : null;
      const subFail =
        et === 'subtask_run.finished' &&
        r !== null &&
        (r['status'] === 'failed' ||
          r['status'] === 'timed_out' ||
          (typeof r['verifyExitCode'] === 'number' && r['verifyExitCode'] !== 0));
      if (
        wsId &&
        (TRIGGERS.has(et) ||
          subFail ||
          (et === 'worktree.snapshot_updated' && p['state'] === 'abandoned'))
      )
        this.scheduleAutoAnalyze(wsId);
    }
  }
}
