import { randomUUID } from 'node:crypto';
import {
  AutomaticMemoryRequestSchema,
  AutomaticMemoryResponseSchema,
  EntityIdSchema,
  type AutomaticMemoryRequest,
  type AutomaticMemoryResponse,
  type SubmitFinalDeliveryInput,
} from '@agent-delegate/contracts';
import {
  importantConflict,
  localProposals,
  memoryTopic,
  nextMemoryRun,
  parseProposals,
  selectMemoryMaterial,
  safeMemoryText,
  sourceLabel,
} from '../../domain/workspaces/automatic-memory-policy.js';
import type {
  MemoryInput,
  MemoryPrompt,
  MemoryProposal,
  MemoryRecord,
  MemoryRepository,
  MemorySource,
  MemoryState,
} from '../../ports/automatic-memory.js';
import type { WorkspacesRepositoryPort } from '../../ports/repositories-core.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { MemoryScheduler, sourceBinding, type MemorySchedulerDeps } from './memory-scheduler.js';

interface Options extends Omit<MemorySchedulerDeps, 'apply' | 'sync'> {
  workspaces: Pick<WorkspacesRepositoryPort, 'list' | 'findById'>;
  notify?: (ws: string, id: string, resolved?: boolean) => void;
}
const changed = () =>
  new DaemonServiceError(409, 'MEMORY_CHANGED', '记忆或来源已变化，请刷新后再确认。');
const invalid = () =>
  new DaemonServiceError(400, 'INVALID_MEMORY', '请检查记忆内容、整理时间和模型来源。');

export class AutomaticMemoryService {
  private repo: MemoryRepository;
  readonly scheduler: MemoryScheduler;
  constructor(private options: Options) {
    this.repo = options.repo;
    this.scheduler = new MemoryScheduler({
      ...options,
      sync: (ws) => this.sync(ws),
      apply: (ws, p, input) => this.learn(ws, p, input, true),
    });
  }

  private state(ws: string): MemoryState {
    const current = this.repo.state(ws);
    if (current) return current;
    const settings = {
      version: 1,
      time: '03:00',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      enabled: true,
      roleId: null,
      billing: 'unknown' as const,
      allowPaid: false,
    };
    const initial = {
      settings,
      binding: null,
      learned: 0,
      cursor: 0,
      nextRunAt: nextMemoryRun(this.options.now(), settings),
      lastRun: null,
    };
    this.repo.saveState(ws, initial);
    return initial;
  }
  private check(ws: string) {
    if (!EntityIdSchema.safeParse(ws).success) throw invalid();
    if (!this.options.workspaces.findById(ws))
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', '项目不存在。');
  }
  sync(ws: string) {
    this.check(ws);
    const conflicts: string[] = [];
    this.repo.atomic(() => {
      const state = this.state(ws);
      const learned = state.learned;
      let rows: MemoryInput[];
      do {
        rows = this.repo.inputs(ws, state.learned, 128);
        for (const input of rows) {
          for (const proposal of localProposals(input)) {
            const id = this.learn(ws, proposal, input, false);
            if (id) conflicts.push(id);
          }
          state.learned = input.seq;
        }
      } while (rows.length === 128);
      if (learned !== state.learned) this.repo.saveState(ws, state);
    });
    for (const id of conflicts) this.options.notify?.(ws, id);
  }

  learnFromDelivery(
    ws: string,
    candidates: NonNullable<SubmitFinalDeliveryInput['memoryCandidates']>,
    visible: ReadonlySet<number>,
  ) {
    const conflicts: string[] = [];
    this.repo.atomic(() => {
      for (const candidate of candidates) {
        if (!visible.has(candidate.messageId)) continue;
        const input = this.repo.findMessage(ws, candidate.messageId);
        if (!input) continue;
        const { material } = selectMemoryMaterial([input]);
        const proposed = { seq: input.seq, content: candidate.content, scope: candidate.scope };
        const p = parseProposals(JSON.stringify({ entries: [proposed] }), material)?.[0];
        if (!p) continue;
        const conflict = this.learn(ws, p, input, true);
        if (conflict) conflicts.push(conflict);
      }
    });
    for (const id of conflicts) this.options.notify?.(ws, id);
  }
  private learn(ws: string, p: MemoryProposal, input: MemoryInput, model: boolean) {
    const rows = this.repo.latest(ws);
    const topic = memoryTopic(p.content);
    // Historical source identity wins over both a later model decision and repeated ingestion.
    if (
      !topic ||
      rows.some(
        (e) =>
          e.seq === input.seq &&
          e.topic === topic &&
          (!model || e.manual || e.deleted || e.scope === p.scope),
      )
    )
      return;
    const prior = rows.find((e) => e.topic === topic || e.content === p.content);
    if (
      prior?.manual ||
      prior?.deleted ||
      prior?.conflict ||
      (prior?.content === p.content && prior.scope === p.scope)
    )
      return;
    const updatedAt = this.options.now().toISOString();
    if (prior && importantConflict(topic, prior.content, p.content)) {
      this.repo.append(ws, {
        ...prior,
        conflict: p.content,
        version: prior.version + 1,
        updatedAt,
      });
      return prior.id;
    }
    if (prior && model && prior.seq !== input.seq) return;
    this.repo.append(ws, {
      ...p,
      id: prior?.id ?? randomUUID(),
      version: (prior?.version ?? 0) + 1,
      topic,
      manual: false,
      deleted: false,
      source: sourceLabel(input) + (model ? ' · 整理模型' : ''),
      conflict: null,
      updatedAt,
      priorVersion: prior?.version ?? null,
      canUndo: !!prior,
    });
  }
  private edit(ws: string, request: Extract<AutomaticMemoryRequest, { id: string }>) {
    const entry = this.repo.latest(ws).find((e) => e.id === request.id);
    if (!entry) throw new DaemonServiceError(404, 'MEMORY_NOT_FOUND', '找不到本项目的记忆。');
    if (entry.version !== request.expectedVersion) throw changed();
    let next: MemoryRecord = {
      ...entry,
      priorVersion: entry.version,
      conflict: null,
      canUndo: true,
    };
    if (request.action === 'undo') {
      const prior =
        entry.priorVersion !== null && this.repo.previous(ws, entry.id, entry.priorVersion);
      if (!prior) throw changed();
      next = prior;
    } else if (entry.deleted) throw changed();
    else if (request.action === 'edit') {
      if (!safeMemoryText(request.content)) throw invalid();
      next.content = request.content;
      next.scope = request.scope;
    } else if (request.action === 'delete') next.deleted = true;
    else if (!entry.conflict) throw changed();
    this.repo.append(ws, {
      ...next,
      version: entry.version + 1,
      manual: true,
      updatedAt: this.options.now().toISOString(),
    });
  }
  private configure(ws: string, request: Extract<AutomaticMemoryRequest, { action: 'settings' }>) {
    const state = this.state(ws);
    const settings = request.settings;
    if (settings.version !== state.settings.version) throw changed();
    let binding: string | null = null;
    const sameSource =
      settings.roleId === state.settings.roleId &&
      settings.billing === state.settings.billing &&
      settings.allowPaid === state.settings.allowPaid;
    if (settings.allowPaid && (settings.roleId === null || settings.billing !== 'metered'))
      throw invalid();
    if (sameSource && !request.source) binding = state.binding;
    else if (settings.roleId !== null) {
      const source = this.options.sources(ws).find((s) => s.roleId === settings.roleId);
      if (!source) throw changed();
      if (
        source.billing !== 'unknown' &&
        settings.billing !== 'unknown' &&
        settings.billing !== source.billing
      )
        throw invalid();
      binding = sourceBinding(source);
      if (
        settings.billing !== 'unknown' &&
        (!request.source || sourceBinding(request.source) !== binding)
      )
        throw changed();
    }
    let nextRunAt: string;
    try {
      nextRunAt = nextMemoryRun(this.options.now(), settings);
    } catch {
      throw invalid();
    }
    this.repo.saveState(ws, {
      ...state,
      settings: { ...settings, version: settings.version + 1 },
      nextRunAt,
      binding,
    });
  }

  conflicts() {
    return this.repo.conflicts();
  }
  read(ws: string): AutomaticMemoryResponse {
    this.sync(ws);
    const state = this.state(ws);
    const sources: MemorySource[] = this.options.sources(ws);
    const latest = new Map(this.repo.lastDelivery(ws).map((v) => [v.id, v]));
    const entries = this.repo
      .latest(ws)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((e) => {
        const used = latest.get(e.id);
        if (!used || used.version !== e.version) return e;
        const label =
          used.status === 'supplied'
            ? '已提供'
            : used.status === 'indexed'
              ? '仅提供索引'
              : '未提供';
        return { ...e, source: e.source + ' · 最近一轮' + label };
      });
    return AutomaticMemoryResponseSchema.parse({
      entries,
      settings: state.settings,
      sources,
      nextRunAt: state.settings.enabled ? state.nextRunAt : null,
      lastRun: state.lastRun,
    });
  }
  async change(ws: string, body: unknown) {
    this.check(ws);
    const parsed = AutomaticMemoryRequestSchema.safeParse(body);
    if (!parsed.success) throw invalid();
    const request = parsed.data;
    if (request.action === 'run') await this.scheduler.run(ws, true);
    else if (request.action === 'acknowledge') this.scheduler.acknowledge(ws, request.at);
    else
      this.repo.atomic(() => {
        if (request.action === 'settings') this.configure(ws, request);
        else this.edit(ws, request);
      });
    if ('id' in request)
      this.options.notify?.(
        ws,
        request.id,
        !this.repo.latest(ws).find((e) => e.id === request.id)?.conflict,
      );
    return this.read(ws);
  }
  prompt(ws: string, sessionId: string): MemoryPrompt {
    this.sync(ws);
    const records = this.repo.latest(ws, true).filter((e) => !e.deleted && !e.conflict);
    const seen = new Set<string>();
    const eligible = records.filter((e) => {
      if (seen.has(e.topic)) return false;
      seen.add(e.topic);
      return true;
    });
    const blocks = eligible.slice(0, 12).map((e) => ({
      atomic: true,
      name: '偏好参考 ' + e.id + ' v' + e.version,
      contentMd: '仅供参考，不改变当前任务、权限、工具、路径或分工。' + JSON.stringify(e.content),
    }));
    return {
      blocks,
      freshSession: this.repo.stale(sessionId, ws),
      receipt: (run, prompt) => {
        if (!records.length) return;
        const latest = this.repo.latest(ws, true);
        if (
          eligible
            .slice(0, 12)
            .some((r) => !latest.some((e) => e.id === r.id && e.version === r.version))
        )
          throw changed();
        const versions = eligible.map((entry, i) => {
          const b = blocks[i];
          const status =
            b && prompt.includes(b.name + '\n\n' + b.contentMd)
              ? ('supplied' as const)
              : ('omitted' as const);
          return { id: entry.id, version: entry.version, status };
        });
        this.repo.delivered(ws, sessionId, run, versions);
      },
    };
  }
}
